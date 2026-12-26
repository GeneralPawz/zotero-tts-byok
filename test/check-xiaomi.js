/*
	Read Aloud BYOK — Xiaomi MiMo provider.  Run with:  node test/check-xiaomi.js

	MiMo's gateway has no /audio/speech route: the text goes as an assistant message to
	/v1/chat/completions and the mp3 comes back as base64 in choices[0].message.audio.data.
	These checks hold that shape down, together with the documented-voice fallback for
	"Load voices", which MiMo has no endpoint for.
*/

const fs = require('fs');
const vm = require('vm');
const path = require('path');

const ROOT = path.join(__dirname, '..');

let checks = 0;
let failures = 0;
function check(label, actual, expected) {
	checks++;
	let ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (!ok) {
		failures++;
		console.log(`  FAIL  ${label}\n        expected ${JSON.stringify(expected)}\n        got      ${JSON.stringify(actual)}`);
	}
	else {
		console.log(`  ok    ${label}`);
	}
}

const AUDIO_BYTES = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x42]);
const B64 = AUDIO_BYTES.toString('base64');

function makeSandbox(state) {
	const sandbox = {
		console,
		Blob,
		atob: (s) => Buffer.from(s, 'base64').toString('binary'),
		PathUtils: { join: (...p) => p.join('/') },
		Zotero: {
			Prefs: { get: k => state.prefs[k], set: (k, v) => { state.prefs[k] = v; } },
			Profile: { dir: '/tmp/profile' },
			HTTP: { request: (method, url, opts) => state.request(method, url, opts) },
			logError: () => {},
			debug: () => {}
		}
	};
	vm.createContext(sandbox);
	vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', 'lib', 'byok-tts.js'), 'utf8'), sandbox);
	return sandbox;
}

function basePrefs() {
	return {
		'extensions.zotero.byokTTS.enabled': true,
		'extensions.zotero.byokTTS.provider': 'xiaomi',
		'extensions.zotero.byokTTS.apiKey': 'test-key',
		'extensions.zotero.byokTTS.model': '',
		'extensions.zotero.byokTTS.baseUrl': '',
		'extensions.zotero.byokTTS.stylePrompt': '',
		'extensions.zotero.byokTTS.styleMode': 'prepend',
		'extensions.zotero.byokTTS.extraBody': '',
		'extensions.zotero.byokTTS.voices': '[]'
	};
}

(async () => {
	console.log('Xiaomi MiMo synthesis request');
	{
		let state = { prefs: basePrefs(), last: null };
		state.request = async (method, url, opts) => {
			state.last = { method, url, headers: opts.headers, body: JSON.parse(opts.body) };
			return { response: { choices: [{ message: { audio: { data: B64, transcript: null } } }] } };
		};
		let T = makeSandbox(state).Zotero.BYOKTTS;
		let blob = await T.synthesize('你好，世界', { id: '冰糖' }, 'zh');

		check('POSTs to the chat completions endpoint',
			state.last.method + ' ' + state.last.url,
			'POST https://api.xiaomimimo.com/v1/chat/completions');
		check('sends the bearer key', state.last.headers.Authorization, 'Bearer test-key');
		check('defaults to mimo-v2.5-tts', state.last.body.model, 'mimo-v2.5-tts');
		check('text travels as an assistant message',
			state.last.body.messages, [{ role: 'assistant', content: '你好，世界' }]);
		check('voice and format in the audio block', state.last.body.audio, { format: 'mp3', voice: '冰糖' });
		check('the reply is returned as an mp3 blob', blob.type, 'audio/mpeg');
		check('base64 audio survives the round trip byte for byte',
			Buffer.from(await blob.arrayBuffer()).equals(AUDIO_BYTES), true);
	}

	console.log('\nan explicit base URL and model are honoured');
	{
		let state = { prefs: basePrefs(), last: null };
		state.prefs['extensions.zotero.byokTTS.baseUrl'] = 'https://gateway.example.com/mimo/v1/';
		state.prefs['extensions.zotero.byokTTS.model'] = 'mimo-v2.5-tts-voiceclone';
		state.request = async (method, url, opts) => {
			state.last = { url, body: JSON.parse(opts.body) };
			return { response: { choices: [{ message: { audio: { data: B64 } } }] } };
		};
		let T = makeSandbox(state).Zotero.BYOKTTS;
		await T.synthesize('x', { id: 'mimo_default' }, 'en');
		check('trailing slash on the base URL is dropped', state.last.url,
			'https://gateway.example.com/mimo/v1/chat/completions');
		check('the configured model is sent', state.last.body.model, 'mimo-v2.5-tts-voiceclone');
	}

	console.log('\nreplies without audio are an error, not silence');
	{
		let state = { prefs: basePrefs() };
		state.request = async () => ({ response: { choices: [{ message: {} }] } });
		let T = makeSandbox(state).Zotero.BYOKTTS;
		let message = '';
		try { await T.synthesize('x', { id: 'mimo_default' }, 'en'); }
		catch (e) { message = e.message; }
		check('a reply carrying no audio raises a readable error', /no audio/i.test(message), true);
	}

	console.log('\nvoice discovery falls back to the documented voices');
	{
		let state = { prefs: basePrefs() };
		state.request = async () => { throw new Error('MiMo has no voice-list endpoint to call'); };
		let T = makeSandbox(state).Zotero.BYOKTTS;
		let voices = await T.fetchRemoteVoices();
		check('the documented built-ins are offered without a network call',
			voices.map(v => v.id),
			['mimo_default', '冰糖', '茉莉', '苏打', '白桦', 'Mia', 'Chloe', 'Milo', 'Dean']);
	}

	console.log(failures ? `\n${failures} of ${checks} checks failed` : `\n${checks}/${checks} checks passed`);
	process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
