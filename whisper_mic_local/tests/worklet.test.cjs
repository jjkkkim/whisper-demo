const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert/strict');

function capture(rate) {
  const messages = [];
  let processor;
  class AudioWorkletProcessor {
    port = { postMessage: message => messages.push(message) };
  }
  runInNewContext(readFileSync('mic-worklet.js', 'utf8'), {
    AudioWorkletProcessor, sampleRate: rate,
    registerProcessor: (_name, Constructor) => { processor = new Constructor(); },
  });
  return {
    messages,
    feed(seconds, amplitude) {
      for (let remaining = Math.round(rate * seconds); remaining > 0; remaining -= 128) {
        const chunk = new Float32Array(Math.min(128, remaining)).fill(amplitude);
        processor.process([[chunk]]);
      }
    },
    command(type) { processor.port.onmessage({ data: { type } }); },
    segments() { return messages.filter(message => message.type === 'segment').map(message => message.pcm); },
  };
}

test('silence and brief noise do not send; speech flushes after trailing silence', () => {
  const mic = capture(16000);
  mic.feed(2, 0);
  mic.feed(0.02, 0.2);
  mic.feed(1, 0);
  assert.equal(mic.segments().length, 0);
  mic.feed(0.3, 0.2);
  mic.feed(0.4, 0);
  assert.equal(mic.segments().length, 0);
  mic.feed(0.2, 0);
  const [pcm] = mic.segments();
  assert.equal(mic.segments().length, 1);
  assert.equal(pcm[0], 0);
  assert.ok(Math.abs(pcm[3200] - 0.2) < 1e-6);
  mic.feed(2, 0);
  assert.equal(mic.segments().length, 1);
});

test('continuous speech is split at 12 seconds; end flushes remaining audio at 16 kHz', () => {
  const mic = capture(48000);
  mic.feed(13.01, 0.2);
  assert.equal(mic.segments().length, 1);
  assert.equal(mic.segments()[0].length, 12 * 16000);
  mic.command('finish');
  assert.equal(mic.segments().length, 2);
  assert.equal(mic.segments()[1].length, 16160);
  assert.equal(mic.messages.at(-1).type, 'finished');
});

test('snapshots grow within a segment and are bounded across the worklet port', () => {
  const mic = capture(48000);
  const partials = () => mic.messages.filter(message => message.type === 'partial');
  mic.feed(0.4, 0.2);
  assert.equal(partials().length, 0);
  mic.feed(0.2, 0.2);
  assert.equal(partials().length, 1);
  mic.feed(1, 0.2);
  assert.equal(partials().length, 1);
  mic.command('partial-ack');
  mic.feed(0.5, 0.2);
  assert.equal(partials().length, 2);
  assert.equal(partials()[0].id, partials()[1].id);
  assert.ok(partials()[1].pcm.length > partials()[0].pcm.length);
  mic.feed(0.6, 0);
  assert.equal(mic.segments().length, 1);
  assert.equal(mic.messages.at(-1).id, partials()[0].id);
  mic.command('finish');
  assert.equal(mic.segments().length, 1);
});

test('at most three regular finals are outstanding, with room to flush active speech on Stop', () => {
  const mic = capture(44100);
  for (let i = 0; i < 6; i++) {
    mic.feed(0.2, 0.2);
    mic.feed(0.8, 0);
  }
  assert.equal(mic.segments().length, 3);
  assert.ok(mic.messages.some(message => message.type === 'overload'));
  mic.command('ack');
  mic.feed(0.2, 0.2);
  mic.feed(0.8, 0);
  assert.equal(mic.segments().length, 4);
  mic.feed(0.2, 0.2);
  mic.command('finish');
  mic.command('finish');
  assert.equal(mic.segments().length, 5);
  assert.equal(mic.messages.at(-1).type, 'finished');
});
