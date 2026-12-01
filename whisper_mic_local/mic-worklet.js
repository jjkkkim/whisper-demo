const OUTPUT_RATE = 16000;
const PRE_ROLL = 10;       // 200ms
const SPEECH_START = 3;   // 60ms
const SILENCE_END = 30;   // 600ms
const MAX_FRAMES = 600;   // 12초
const PARTIAL_FRAMES = 25; // 500ms
const MAX_PENDING = 3;    // 전송 중인 확정 구간 포함, 종료 시 한 구간 추가

class MicWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    const frameSize = Math.floor(sampleRate / 50);
    this.frame = new Float32Array(frameSize);
    this.preRoll = new Float32Array(frameSize * PRE_ROLL);
    this.segment = new Float32Array(frameSize * MAX_FRAMES);
    this.frameLength = 0;
    this.preRollLength = 0;
    this.preRollPosition = 0;
    this.segmentLength = 0;
    this.voiceFrames = 0;
    this.silentFrames = 0;
    this.pending = 0;
    this.partialPending = false;
    this.segmentId = 0;
    this.continuing = false;
    this.finished = false;
    this.port.onmessage = ({ data }) => {
      if (data.type === 'ack') {
        this.pending--;
      } else if (data.type === 'partial-ack') {
        this.partialPending = false;
      } else if (data.type === 'finish' && !this.finished) {
        this.finished = true;
        if (this.frameLength) this.acceptFrame(this.frame.subarray(0, this.frameLength));
        this.flush();
        this.port.postMessage({ type: 'finished' });
      }
    };
  }

  process(inputs) {
    if (this.finished) return false;
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (let offset = 0; offset < channel.length;) {
      const count = Math.min(channel.length - offset, this.frame.length - this.frameLength);
      this.frame.set(channel.subarray(offset, offset + count), this.frameLength);
      offset += count;
      this.frameLength += count;
      if (this.frameLength === this.frame.length) {
        this.acceptFrame(this.frame);
        this.frameLength = 0;
      }
    }
    return true;  // 출력 버퍼는 기본값인 무음으로 유지
  }

  acceptFrame(frame) {
    let energy = 0;
    for (const sample of frame) energy += sample * sample;
    const voiced = energy / frame.length >= 0.012 ** 2;
    this.voiceFrames = voiced ? this.voiceFrames + 1 : 0;

    if (!this.segmentLength) {
      const start = this.voiceFrames >= SPEECH_START || (this.continuing && voiced);
      this.continuing = false;
      if (!start) {
        this.preRoll.set(frame, this.preRollPosition);
        this.preRollPosition = (this.preRollPosition + this.frame.length) % this.preRoll.length;
        this.preRollLength = Math.min(this.preRoll.length, this.preRollLength + this.frame.length);
        return;
      }
      const startPosition = (this.preRollPosition + this.preRoll.length - this.preRollLength) % this.preRoll.length;
      const firstLength = Math.min(this.preRollLength, this.preRoll.length - startPosition);
      this.segment.set(this.preRoll.subarray(startPosition, startPosition + firstLength));
      this.segment.set(this.preRoll.subarray(0, this.preRollLength - firstLength), firstLength);
      this.segmentLength = this.preRollLength;
      this.segmentId++;
      this.nextPartial = this.segmentLength + PARTIAL_FRAMES * this.frame.length;
    }

    this.segment.set(frame, this.segmentLength);
    this.segmentLength += frame.length;
    this.silentFrames = voiced ? 0 : this.silentFrames + 1;
    const atLimit = this.segmentLength === this.segment.length;
    if (atLimit || this.silentFrames >= SILENCE_END) {
      this.flush();
      this.continuing = atLimit && voiced;
    } else if (voiced && !this.finished && !this.partialPending && this.segmentLength >= this.nextPartial) {
      this.partialPending = true;
      this.nextPartial = this.segmentLength + PARTIAL_FRAMES * this.frame.length;
      this.sendAudio('partial');
    }
  }

  sendAudio(type) {
    const pcm = this.resample();
    this.port.postMessage({ type, id: this.segmentId, pcm }, [pcm.buffer]);
  }

  flush() {
    if (!this.segmentLength) return;
    if (this.pending < MAX_PENDING || this.finished) {
      this.pending++;
      this.sendAudio('segment');
    } else {
      this.port.postMessage({ type: 'overload', id: this.segmentId });
    }
    this.segmentLength = 0;
    this.preRollLength = 0;
    this.preRollPosition = 0;
    this.voiceFrames = 0;
    this.silentFrames = 0;
  }

  resample() {
    if (sampleRate === OUTPUT_RATE) return this.segment.slice(0, this.segmentLength);
    const ratio = sampleRate / OUTPUT_RATE;
    const pcm = new Float32Array(Math.floor(this.segmentLength / ratio));
    // 각 출력 샘플이 차지하는 입력 구간을 평균해 16kHz로 변환합니다.
    for (let i = 0; i < pcm.length; i++) {
      const start = i * ratio;
      const end = Math.min((i + 1) * ratio, this.segmentLength);
      let sum = 0;
      for (let j = Math.floor(start); j < end; j++) {
        sum += this.segment[j] * (Math.min(j + 1, end) - Math.max(j, start));
      }
      pcm[i] = sum / ratio;
    }
    return pcm;
  }
}

registerProcessor('whisper-mic', MicWorklet);
