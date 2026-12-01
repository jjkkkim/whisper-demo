"""
Whisper 마이크 → 텍스트 (터미널판, 브라우저 없이 VS Code 터미널에서 실행)
논문: Robust Speech Recognition via Large-Scale Weak Supervision (Radford et al., 2022)

실행:  python whisper_mic_terminal.py           (기본: whisper-small)
       python whisper_mic_terminal.py medium    (tiny / base / small / medium / large-v3-turbo)
→ Enter: 녹음 시작 → 말하기 → Enter: 멈추고 텍스트로 변환,  q + Enter: 종료
"""
import sys
import numpy as np
import sounddevice as sd
import torch
from transformers import WhisperProcessor, WhisperForConditionalGeneration
from transformers.utils import logging; logging.set_verbosity_error()   # 경고 메시지 숨김

MODEL = "openai/whisper-" + (sys.argv[1] if len(sys.argv) > 1 else "small")
SR = 16000                                   # Whisper 입력: 16kHz 모노 [논문 2.2절]

# 68만 시간 약지도 학습으로 공개된 모델을 그대로 사용 (zero-shot) [논문 3.1절]
device = "cuda" if torch.cuda.is_available() else "cpu"
print(f"모델 불러오는 중: {MODEL} ({device}) ...")
processor = WhisperProcessor.from_pretrained(MODEL)
model = WhisperForConditionalGeneration.from_pretrained(MODEL).to(device)


def record():
    """Enter를 누를 때까지 마이크 소리를 모은다."""
    chunks = []
    with sd.InputStream(samplerate=SR, channels=1, dtype="float32",
                        callback=lambda data, *_: chunks.append(data.copy())):
        input("● 녹음 중... 말한 뒤 Enter")
    return np.concatenate(chunks)[:, 0] if chunks else np.zeros(0, np.float32)


def stt(audio):
    # ① 음성 → log-Mel 스펙트로그램 (30초 길이로 맞춤, 80채널) [논문 2.2절]
    feats = processor(audio, sampling_rate=SR, return_tensors="pt").input_features.to(device)

    # ② 언어 판별: 시작 토큰 다음에 올 '언어 토큰'을 모델이 예측 [논문 2.3절, 그림 1]
    lang = processor.decode(model.detect_language(feats)[0])
    print(f"  언어 토큰  {lang}")

    # ③ 같은 모델에 '작업 토큰'만 바꿔 전사 / 영어 번역 [논문 2.3절, 그림 1]
    #    language="ko": 짧은 말에서 언어를 잘못 판별하는 것을 막음
    #    num_beams=5  : 논문처럼 빔 서치(후보 5개)로 디코딩 [논문 4.5절]
    for task in ["transcribe", "translate"]:
        ids = model.generate(feats, task=task, language="ko", num_beams=5)
        print(f"  <|{task}|>  {processor.decode(ids[0], skip_special_tokens=True).strip()}")


if __name__ == "__main__":
    while input("\nEnter: 녹음 시작 (q: 종료) > ").strip().lower() != "q":
        audio = record()
        if len(audio) < SR * 0.5:
            print("  녹음이 너무 짧습니다.")
            continue
        print(f"  {len(audio) / SR:.1f}초 녹음 → 변환 중...")
        stt(audio[: SR * 30])                # Whisper는 한 번에 30초까지 처리
