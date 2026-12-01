Whisper 마이크 → 텍스트 (로컬 실행판)
논문: Robust Speech Recognition via Large-Scale Weak Supervision (Radford et al., 2022)
코랩 예제(colab\3_whisper_마이크STT_colab.ipynb)를 내 PC에서 실행하도록 옮긴 것

[파일]
  whisper_mic_stt.py : Whisper 모델 + 로컬 웹서버 (http://127.0.0.1:8000)
  index.html         : Start/Stop 버튼, 자막, 영어 번역 옵션
  capture.js         : 마이크 시작과 종료, 요청 순서 관리, 자막 표시
  mic-worklet.js     : 음성 구간 감지, 스냅샷 생성, 16kHz 모노 변환
  requirements.txt   : 필요한 패키지 (CPU용 torch, transformers)

[처음 한 번만 - 설치]
  Windows 명령 프롬프트에서 이 README가 있는 whisper_mic_local 폴더로 이동합니다.
  python -m venv .venv
  .venv\Scripts\python -m pip install -r requirements.txt

[실행]
  같은 폴더에서 다음 명령 중 하나로 실행합니다.
  .venv\Scripts\python whisper_mic_stt.py          (기본 whisper-small)
  .venv\Scripts\python whisper_mic_stt.py tiny     (가볍고 빠름, 정확도 낮음)
  브라우저가 자동으로 열리지 않으면 http://127.0.0.1:8000/ 에 접속합니다.
  이 버전은 로컬 Python 서버가 필요합니다. GitHub Pages나 index.html 직접 열기로는 실행되지 않습니다.

  1) 브라우저가 열리면 [Start]를 누르고 마이크 권한을 허용합니다.
     [Start]를 누르기 전까지는 마이크 권한을 요청하지 않습니다.
  2) 말하는 동안 회색 임시 자막이 새 결과로 바뀝니다. 약 600ms 동안 말을
     쉬거나 구간이 12초에 도달하면 확정 자막이 순서대로 쌓입니다.
     [오디오 활성화]가 보이면 눌러 오디오를 시작할 수 있습니다.
  3) [Stop]을 누르면 마이크를 해제하고 마지막 발화까지 처리합니다. 처리가
     끝나면 [Start]로 다시 들을 수 있으며 기존 확정 자막은 계속 표시됩니다.
     탭을 닫거나 다른 페이지로 이동해도 마이크가 해제됩니다. 서버 종료는 Ctrl+C입니다.
  * 처음 실행할 때 공개 모델을 내려받음 (small 약 1GB). 음성과 추론은 로컬 PC에서 처리
  * 발화 중 약 500ms 간격으로 임시 전사 후보를 만듭니다. 실제 표시 간격은 모델 속도에 따라 달라집니다.
  * 서버 요청은 한 번에 하나씩 보냅니다. 확정 후보를 우선하고 대기 중인 임시 후보는 최신 것만 보관합니다.
  * 처리 중인 확정 구간을 포함해 평소 최대 3개를 보관합니다. 초과한 구간은 건너뛰고 화면에 알립니다.
    Stop에서 아직 열려 있는 마지막 발화는 별도 한 자리로 처리합니다.

[결과 화면]
  최근 언어 토큰         <|ko|>
  <|transcribe|> 전사     말한 한국어 문장
  <|translate|> 영어 번역  확정 시 옵션이 켜진 구간의 영어 번역 (기본 꺼짐)
  → 모델은 하나이고 앞머리 "언어 토큰 + 작업 토큰"만 바꿈 = 논문 그림 1의 멀티태스크 형식

[이전 수동 변환 예제의 측정값] (Windows 음성합성 한국어 음성, whisper-small, CPU)
  <|ko|><|transcribe|> → 안녕하세요. 오늘은 위스퍼 논문 리뷰를 발표하겠습니다.
  <|ko|><|translate|>  → Hello. Today, we will announce the Whisper-Nord Moon Review.
  변환 시간 약 8.6초 (전사 + 번역)
  ※ small 모델의 번역은 전사보다 정확도가 낮음 (논문 그림 8: 모델이 클수록 번역 성능 향상)

https://jjkkkim.github.io/whisper-demo/

[자동 테스트] (모델 다운로드와 실제 마이크 입력 없이 실행)
  .venv\Scripts\python -B -m unittest discover -s tests
  node --test tests/worklet.test.cjs tests/capture.test.cjs tests/browser.test.cjs
  브라우저 테스트는 Windows 기본 설치 경로의 Chrome을 사용. 다른 Chromium 실행 파일은
  해당 명령에 WHISPER_TEST_BROWSER 환경 변수로 지정할 수 있음.

[터미널판 - 브라우저 없이 VS Code 터미널에서]
  whisper_mic_terminal.py : 마이크 녹음을 파이썬(sounddevice)으로 직접 받음
  .venv\Scripts\python whisper_mic_terminal.py           (기본 whisper-small)
  .venv\Scripts\python whisper_mic_terminal.py medium    (더 정확, CPU에선 느림)
  1) Enter → 녹음 시작, 말하기
  2) Enter → 멈추고 변환 (언어 토큰 / 전사 / 영어 번역 출력)
  3) q + Enter → 종료
  * 한국어 고정(language="ko") + 빔 서치(num_beams=5)로 언어 오판별을 막고 논문처럼 디코딩
  * CPU에서 9초 녹음 기준 변환 약 16초 (전사 + 번역, whisper-small)
