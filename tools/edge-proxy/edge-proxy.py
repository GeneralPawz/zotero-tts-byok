#!/usr/bin/env python3
"""
Edge TTS proxy — exposes Microsoft Edge's online neural voices as an
OpenAI-compatible TTS server, so any OpenAI-compatible client (Read Aloud
BYOK's "OpenAI-compatible" provider, for example) can use them.

Microsoft's protocol (the Sec-MS-GEC token, the WebSocket message flow) changes
from time to time and is maintained upstream in `edge-tts`
(https://github.com/rany2/edge-tts); this proxy delegates all of it to that
library and only speaks HTTP here. No API key, no cost.

Usage:
    pip install edge-tts
    python3 edge-proxy.py [port]          # default port 8766

Endpoints:
    GET  /v1/models          -> {"data": [{"id": "edge-tts"}]}
    GET  /v1/audio/voices    -> {"voices": [{"id", "name", "locales"}]}
    POST /v1/audio/speech    -> {"model", "input", "voice", "response_format"}
                                answers with the mp3 bytes

Keep it on localhost; it forwards text to Microsoft without authentication.
"""

import asyncio
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    import edge_tts
except ImportError:
    sys.exit("edge-tts is not installed: pip install edge-tts")

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8766

_voices_cache = None


def _fetch_voices():
    global _voices_cache
    if _voices_cache is None:
        _voices_cache = asyncio.run(edge_tts.list_voices())
    out = []
    for v in _voices_cache:
        locale = v.get("Locale", "")
        out.append({
            "id": v.get("ShortName", ""),
            "name": "{} ({} · {})".format(v.get("ShortName", ""),
                                           locale, v.get("Gender", "")),
            "locales": [locale.split("-")[0].lower()] if locale else [],
        })
    return out


def _synthesize(text, voice):
    async def run():
        chunks = []
        communicate = edge_tts.Communicate(text, voice)
        async for chunk in communicate.stream():
            if chunk["type"] == "audio":
                chunks.append(chunk["data"])
        return b"".join(chunks)
    return asyncio.run(run())


class Handler(BaseHTTPRequestHandler):
    server_version = "EdgeTTSProxy/1.0"

    def _send(self, status, body, ctype="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _json(self, status, obj):
        self._send(status, json.dumps(obj).encode("utf-8"))

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/v1/models":
            self._json(200, {"data": [{"id": "edge-tts"}]})
        elif path == "/v1/audio/voices":
            try:
                self._json(200, {"voices": _fetch_voices()})
            except Exception as e:  # noqa: BLE001 - the client shows the message
                self._json(502, {"error": {"message": str(e)}})
        else:
            self._json(404, {"error": {"message": "unknown path " + path}})

    def do_POST(self):
        path = self.path.split("?")[0]
        if path != "/v1/audio/speech":
            self._json(404, {"error": {"message": "unknown path " + path}})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length) or b"{}")
            text = body.get("input") or ""
            voice = body.get("voice") or edge_tts.DEFAULT_VOICE
            if not text.strip():
                self._json(400, {"error": {"message": "empty input"}})
                return
            audio = _synthesize(text, voice)
            if not audio:
                self._json(502, {"error": {"message": "the service returned no audio"}})
                return
            self._send(200, audio, "audio/mpeg")
        except Exception as e:  # noqa: BLE001 - the client shows the message
            self._json(502, {"error": {"message": str(e)}})

    def log_message(self, fmt, *args):  # keep the console readable
        sys.stderr.write("[edge-proxy] %s\n" % (fmt % args))


if __name__ == "__main__":
    print("Edge TTS proxy listening on http://127.0.0.1:%d/v1" % PORT)
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()