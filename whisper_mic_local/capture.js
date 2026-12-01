const $ = id => document.getElementById(id);
const retry = $('audio-retry');
const start = $('start');
const stop = $('stop');
let activeCapture;

function appendResult(id, text) {
  if (!text) return;
  const target = $(id);
  target.append(document.createTextNode(target.firstChild ? `\n${text}` : text));
}

async function startCapture() {
  if (activeCapture) return;
  const abort = new AbortController();
  const finals = [];
  let partial;
  let activeSegment = 0;
  let closedSegment = 0;
  let stream, ctx, source, worklet;
  let sending = false;
  let stopping = false;
  let started = false;
  let startupTimer, finishTimer;
  let startupDelayed = false;
  let status = '마이크 권한을 확인하는 중…';
  let endStatus;
  const session = { finishCapture, cancel };
  activeCapture = session;
  start.disabled = true;
  stop.disabled = false;
  $('notice').textContent = '';
  $('overload').textContent = '';

  function isCurrent() {
    return activeCapture === session;
  }

  function showStatus() {
    $('msg').textContent = sending ? `${status} · 음성 변환 중…` : status;
    if (stopping && !worklet && !sending) {
      activeCapture = undefined;
      start.disabled = false;
    }
  }

  function stopTracks() {
    stream?.getTracks().forEach(track => {
      track.onended = null;
      if (track.readyState !== 'ended') track.stop();
    });
  }

  function releaseMic() {
    clearTimeout(startupTimer);
    clearTimeout(finishTimer);
    retry.hidden = true;
    retry.onclick = null;
    if (ctx) ctx.onstatechange = null;
    source?.disconnect();
    if (worklet) {
      worklet.onprocessorerror = null;
      worklet.disconnect();
      worklet.port.close();
      worklet = null;
    }
    stopTracks();
    if (ctx && ctx.state !== 'closed') ctx.close().catch(() => {});
  }

  function cancel() {
    activeCapture = undefined;
    abort.abort();
    finals.length = 0;
    clearPartial();
    releaseMic();
    start.disabled = false;
    stop.disabled = true;
    $('msg').textContent = 'Start를 누르면 듣기 시작합니다.';
  }

  function clearPartial() {
    partial = undefined;
    $('partial').textContent = '';
  }
  showStatus();

  async function sendSegments() {
    if (sending) return;
    sending = true;
    showStatus();
    while (isCurrent() && (finals.length || partial)) {
      const final = finals.shift();
      const { id, pcm, translate } = final || partial;
      if (!final) partial = undefined;
      try {
        const response = await fetch(translate ? '/stt?translate=1' : '/stt', {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: pcm.buffer,
          signal: abort.signal,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const result = await response.json();
        if (!isCurrent()) return;
        if (final) {
          $('lang').textContent = result.lang;
          appendResult('transcribe', result.transcribe);
          if (translate) appendResult('translate', result.translate);
        } else if (!stopping && id === activeSegment && id > closedSegment) {
          $('partial').textContent = result.transcribe || '';
        }
      } catch (error) {
        if (isCurrent() && final) {
          $('notice').textContent = `음성 구간 변환 실패 (${error.message}). 서버를 확인하세요.`;
        }
      } finally {
        if (final) worklet?.port.postMessage({ type: 'ack' });
      }
    }
    sending = false;
    if (isCurrent()) showStatus();
  }

  function audioState() {
    if (!isCurrent() || stopping) return;
    if (ctx.state === 'running') {
      started = true;
      clearTimeout(startupTimer);
    }
    retry.hidden = started || !startupDelayed;
    if (ctx.state === 'running') status = '듣는 중…';
    else if (!started) status = startupDelayed ? '브라우저가 오디오 시작을 기다리는 중입니다.' : '오디오 시작 중…';
    else status = '오디오가 일시 중단되었습니다.';
    showStatus();
  }

  function resumeAudio() {
    // resume()은 브라우저가 사용자 동작을 기다리는 동안 완료되지 않을 수 있습니다.
    ctx.resume().then(audioState, audioState);
    audioState();
  }

  function closeInput(message) {
    stopping = true;
    stop.disabled = true;
    clearPartial();
    releaseMic();
    status = message;
    showStatus();
  }

  function finishCapture(message = '마이크를 중지했습니다.') {
    if (stopping) return;
    if (!worklet || (!started && ctx.state !== 'running')) {
      closeInput(message);
      return;
    }
    stopping = true;
    stop.disabled = true;
    retry.hidden = true;
    clearPartial();
    status = '녹음을 마무리하는 중…';
    endStatus = message;
    showStatus();
    worklet.port.postMessage({ type: 'finish' });
    stopTracks();
    // 중단된 오디오 그래프에도 워크릿이 마지막 버퍼를 보낼 기회를 줍니다.
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
    finishTimer = setTimeout(() => closeInput('마지막 오디오 버퍼를 가져오지 못했습니다.'), 2000);
  }

  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
    if (!isCurrent()) {
      stopTracks();
      return;
    }
    // 장치의 기본 샘플링 레이트를 사용하고 워크릿에서 16kHz 모노로 변환합니다.
    ctx = new AudioContext();
    await ctx.audioWorklet.addModule('/mic-worklet.js');
    if (!isCurrent()) return;
    source = ctx.createMediaStreamSource(stream);
    worklet = new AudioWorkletNode(ctx, 'whisper-mic', { channelCount: 1, channelCountMode: 'explicit' });
    worklet.port.onmessage = ({ data }) => {
      if (!isCurrent() || !worklet) return;
      const { type, id, pcm } = data;
      if (type === 'partial') {
        worklet.port.postMessage({ type: 'partial-ack' });
        if (stopping || id <= closedSegment || id < activeSegment) return;
        activeSegment = id;
        partial = { id, pcm };
        void sendSegments();
      } else if (type === 'segment' || type === 'overload') {
        if (id <= closedSegment) return;
        closedSegment = id;
        if (activeSegment <= id) clearPartial();
        if (type === 'overload') {
          $('overload').textContent = '처리가 밀려 일부 새 음성 구간을 건너뛰었습니다.';
          return;
        }
        finals.push({ id, pcm, translate: $('translate-option').checked });
        void sendSegments();
      } else if (type === 'finished') {
        closeInput(endStatus);
      }
    };
    worklet.onprocessorerror = () => {
      if (isCurrent() && worklet) closeInput('마이크 오디오 처리에 실패했습니다.');
    };
    const [track] = stream.getAudioTracks();
    source.connect(worklet).connect(ctx.destination);
    track.onended = () => finishCapture('마이크 연결이 종료되었습니다.');
    if (track.readyState === 'ended') {
      track.onended();
      return;
    }
    ctx.onstatechange = audioState;
    retry.onclick = resumeAudio;
    if (ctx.state === 'running') audioState();
    else {
      startupTimer = setTimeout(() => {
        startupDelayed = true;
        audioState();
      }, 300);
      resumeAudio();
    }
  } catch (error) {
    if (isCurrent()) closeInput(`마이크를 열 수 없습니다 (${error.name}). 브라우저의 마이크 권한과 AudioWorklet 지원을 확인하세요.`);
  }
}

start.onclick = startCapture;
stop.onclick = () => activeCapture?.finishCapture();
window.addEventListener('pagehide', () => activeCapture?.cancel());
