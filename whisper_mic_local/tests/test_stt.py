import http.client
import json
import struct
import threading
import unittest
from http.server import HTTPServer

from whisper_mic_stt import Handler


class LocalServerTest(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.server.stt = self.fake_stt
        self.thread = threading.Thread(target=self.server.serve_forever)
        self.thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.thread.join)
        self.addCleanup(self.server.shutdown)

    def fake_stt(self, audio, translate=False):
        self.calls.append((list(audio), translate))
        result = {"lang": "<|ko|>", "transcribe": "안녕하세요"}
        if translate:
            result["translate"] = "Hello"
        return result

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection(*self.server.server_address, timeout=3)
        try:
            conn.request(method, path, body, headers or {})
            response = conn.getresponse()
            return response.status, response.getheader("Content-Type"), response.read()
        finally:
            conn.close()

    def test_serves_only_browser_assets(self):
        for path, mime in [("/", "text/html"), ("/capture.js", "text/javascript"),
                           ("/mic-worklet.js", "text/javascript")]:
            with self.subTest(path=path):
                status, content_type, body = self.request("GET", path)
                self.assertEqual(status, 200)
                self.assertTrue(content_type.startswith(mime))
                self.assertTrue(body)
        self.assertEqual(self.request("GET", "/whisper_mic_stt.py")[0], 404)

    def test_translation_is_opt_in_and_preserves_language_token(self):
        pcm = struct.pack("<2f", -0.25, 0.5)
        headers = {"Content-Type": "application/octet-stream"}
        status, _, result = self.request("POST", "/stt", pcm, headers)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(result), {"lang": "<|ko|>", "transcribe": "안녕하세요"})
        status, _, result = self.request("POST", "/stt?translate=1", pcm, headers)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(result)["translate"], "Hello")
        self.assertEqual(self.calls, [([-0.25, 0.5], False), ([-0.25, 0.5], True)])

    def test_invalid_requests_never_enter_inference(self):
        binary = {"Content-Type": "application/octet-stream"}
        pcm = struct.pack("<f", 0.5)
        for path, body, headers, expected in [
            ("/wrong", pcm, binary, 404),
            ("/stt?translate=yes", pcm, binary, 400),
            ("/stt", pcm, {}, 415),
            ("/stt", b"", binary, 400),
            ("/stt", b"abc", binary, 400),
            ("/stt", pcm, {**binary, "Content-Length": "oops"}, 400),
            ("/stt", pcm, {**binary, "Content-Length": str(12 * 16000 * 4 + 4)}, 413),
            ("/stt", struct.pack("<f", float("nan")), binary, 400),
            ("/stt", struct.pack("<f", float("inf")), binary, 400),
        ]:
            with self.subTest(path=path, body=body, headers=headers):
                self.assertEqual(self.request("POST", path, body, headers)[0], expected)
        self.assertEqual(self.calls, [])


if __name__ == "__main__":
    unittest.main()
