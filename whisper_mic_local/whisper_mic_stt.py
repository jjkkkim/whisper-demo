"""
Whisper 마이크 → 텍스트 (로컬 실행판)
논문: Robust Speech Recognition via Large-Scale Weak Supervision (Radford et al., 2022)

실행:  python whisper_mic_stt.py          (기본: whisper-small)
       python whisper_mic_stt.py tiny     (가벼운 모델: tiny / base / small)
→ 브라우저가 자동으로 열림 (http://127.0.0.1:8000)
→ Start 클릭 및 마이크 권한 허용 → 실시간 임시 자막과 구간별 확정 전사

| 논문                         | 이 예제에서                                              |
|------------------------------|----------------------------------------------------------|
| 3.1절 Zero-shot              | 공개 모델을 학습 없이 그대로 사용                          |
| 2.2절 입력                   | 16kHz 음성 → log-Mel 스펙트로그램                          |
| 2.3절 멀티태스크 형식 (그림 1) | <|ko|><|transcribe|> / <|translate|> 특수 토큰만 바꿔 전사·번역 |
"""
import json
import sys
import traceback
import webbrowser
from array import array
from http.server import HTTPServer, BaseHTTPRequestHandler
from math import isfinite
from pathlib import Path

PORT = 8000
SAMPLE_RATE = 16000
MAX_BYTES = 12 * SAMPLE_RATE * 4
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/capture.js": ("capture.js", "text/javascript; charset=utf-8"),
    "/mic-worklet.js": ("mic-worklet.js", "text/javascript; charset=utf-8"),
}


def load_stt(model_name):
    import numpy as np
    import torch
    from transformers import WhisperProcessor, WhisperForConditionalGeneration
    from transformers.utils import logging

    logging.set_verbosity_error()
    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"모델 불러오는 중: {model_name} ({device}) ...")
    # 공개 모델을 추가 학습 없이 사용 [논문 표 1, 3.1절]
    processor = WhisperProcessor.from_pretrained(model_name, token=False)
    model = WhisperForConditionalGeneration.from_pretrained(model_name, token=False).to(device)

    @torch.inference_mode()
    def stt(audio, translate=False):
        # ① 음성(16kHz 모노) → log-Mel 스펙트로그램 [논문 2.2절]
        feats = processor(np.asarray(audio), sampling_rate=SAMPLE_RATE,
                          return_tensors="pt").input_features.to(device)

        # ② 시작 토큰 다음에 올 언어 토큰 판별 [논문 2.3절, 그림 1]
        lang = processor.decode(model.detect_language(feats)[0])  # 예: <|ko|>
        result = {"lang": lang}

        # ③ 작업 토큰을 선택해 전사 또는 영어 번역 [논문 2.3절, 그림 1]
        tasks = ("transcribe", "translate") if translate else ("transcribe",)
        for task in tasks:
            ids = model.generate(feats, language=lang, task=task)
            result[task] = processor.decode(ids[0], skip_special_tokens=True).strip()
            print(f"{lang}<|{task}|> → {result[task]}")
        return result

    return stt


class Handler(BaseHTTPRequestHandler):
    timeout = 10

    def do_GET(self):
        asset = STATIC.get(self.path.partition("?")[0])
        if asset is None:
            self.send_error(404)
            return
        filename, content_type = asset
        self.reply(Path(__file__).with_name(filename).read_bytes(), content_type)

    def do_POST(self):
        path, _, query = self.path.partition("?")
        if path != "/stt":
            self.send_error(404)
            return
        if query not in ("", "translate=1"):
            self.send_error(400, "Expected translate=1 or no query")
            return
        if self.headers.get_content_type() != "application/octet-stream":
            self.send_error(415, "Expected application/octet-stream")
            return
        lengths = self.headers.get_all("Content-Length", [])
        if self.headers.get("Transfer-Encoding") is not None or len(lengths) != 1:
            self.send_error(400, "Expected one Content-Length")
            return
        try:
            length = int(lengths[0])
        except ValueError:
            length = 0
        if length > MAX_BYTES:
            self.send_error(413, "Audio exceeds 12 seconds")
            return
        if length < 4 or length % 4:
            self.send_error(400, "Expected nonempty float32 PCM")
            return

        try:
            body = self.rfile.read(length)
        except TimeoutError:
            self.send_error(408)
            return
        if len(body) != length:
            self.send_error(400, "Incomplete PCM body")
            return
        audio = array("f")
        audio.frombytes(body)
        if sys.byteorder != "little":
            audio.byteswap()
        if not all(isfinite(sample) for sample in audio):
            self.send_error(400, "PCM samples must be finite")
            return
        try:
            result = self.server.stt(audio, translate=query == "translate=1")
        except Exception:
            traceback.print_exc()
            self.send_error(500, "Whisper inference failed")
            return
        self.reply(json.dumps(result, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def reply(self, body, ctype):
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass  # 페이지 이동으로 브라우저가 요청을 취소할 수 있음

    def log_message(self, *args):         # 요청 로그 숨김
        pass


if __name__ == "__main__":
    name = "openai/whisper-" + (sys.argv[1] if len(sys.argv) > 1 else "small")
    stt = load_stt(name)
    url = f"http://127.0.0.1:{PORT}"
    with HTTPServer(("127.0.0.1", PORT), Handler) as server:
        server.stt = stt
        print(f"실행 중: {url}  (끝내려면 Ctrl+C)")
        webbrowser.open(url)
        server.serve_forever()
