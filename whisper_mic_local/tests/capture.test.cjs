const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const source = readFileSync('capture.js', 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

function capture({ blocked = false, fetch } = {}) {
  const elements = new Map();
  const $ = id => {
    if (!elements.has(id)) elements.set(id, {
      textContent: '', hidden: true, checked: false,
      append(node) { this.firstChild ??= node; this.textContent += node.text; },
    });
    return elements.get(id);
  };
  const tracks = [];
  const events = new Map();
  const commands = [];
  let context, worklet, retryTimer, attempts = 0;
  class AudioContext {
    state = blocked ? 'suspended' : 'running';
    audioWorklet = { addModule: async () => {} };
    constructor() { context = this; }
    createMediaStreamSource() {
      return { connect: node => node, disconnect() {} };
    }
    resume() {
      if (++attempts === 1) return new Promise(() => {});
      this.state = 'running';
      return Promise.resolve();
    }
    async close() { this.state = 'closed'; }
  }
  class AudioWorkletNode {
    port = { close() {}, postMessage: ({ type }) => commands.push(type) };
    constructor() { worklet = this; }
    connect() {}
    disconnect() {}
  }
  runInNewContext(source, {
    AbortController, AudioContext, AudioWorkletNode, fetch,
    document: { getElementById: $, createTextNode: text => ({ text }) },
    navigator: { mediaDevices: { getUserMedia: async () => {
      const track = { readyState: 'live', stop() { this.readyState = 'ended'; } };
      tracks.push(track);
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    } } },
    window: { addEventListener: (event, handler) => events.set(event, handler) },
    setTimeout: fn => { retryTimer = fn; return 1; },
    clearTimeout: () => {},
  });
  return {
    $, tracks, commands,
    start: () => $('start').onclick(),
    stop: () => $('stop').onclick(),
    attempts: () => attempts,
    expireStartupTimer: () => retryTimer(),
    hidePage: () => events.get('pagehide')(),
    state: () => context.state,
    fromWorklet: (type, pcm, id) => worklet.port.onmessage({ data: { type, pcm, id } }),
    worklet: () => worklet,
  };
}

test('gesture retry appears only after startup stalls and disappears once audio resumes', async () => {
  const app = capture({ blocked: true });
  await tick();
  assert.equal(app.tracks.length, 0);
  app.start();
  await tick();
  const retry = app.$('audio-retry');
  assert.equal(app.attempts(), 1);
  assert.equal(retry.hidden, true);
  app.expireStartupTimer();
  assert.equal(retry.hidden, false);
  retry.onclick();
  await tick();
  assert.equal(retry.hidden, true);
  assert.match(app.$('msg').textContent, /듣는 중/);
  app.hidePage();
  assert.equal(app.tracks[0].readyState, 'ended');
  assert.equal(app.state(), 'closed');
});

test('segments stay ordered through track end, with opt-in translation and overload feedback', async () => {
  const requests = [];
  const app = capture({ fetch: (url, options) => new Promise(resolve => {
    requests.push({ url, ...options, reply: result => resolve({ ok: true, json: async () => result }) });
  }) });
  app.start();
  await tick();
  const pcm = new Float32Array([0.2]);
  assert.match(app.$('msg').textContent, /듣는 중/);
  app.fromWorklet('segment', pcm, 1);
  app.$('translate-option').checked = true;
  app.fromWorklet('segment', pcm, 2);
  app.fromWorklet('overload', undefined, 3);
  assert.match(app.$('overload').textContent, /건너뛰었습니다/);
  assert.deepEqual(requests.map(request => request.url), ['/stt']);
  app.tracks[0].readyState = 'ended';
  app.tracks[0].onended();
  assert.deepEqual(app.commands, ['finish']);
  app.fromWorklet('finished');
  assert.equal(app.state(), 'closed');
  requests[0].reply({ lang: '<|en|>', transcribe: 'One' });
  await tick();
  assert.deepEqual(requests.map(request => request.url), ['/stt', '/stt?translate=1']);
  requests[1].reply({ lang: '<|ko|>', transcribe: '둘', translate: 'Two' });
  await tick();
  assert.equal(app.$('transcribe').textContent, 'One\n둘');
  assert.equal(app.$('translate').textContent, 'Two');
  assert.equal(app.$('lang').textContent, '<|ko|>');
  assert.match(app.$('msg').textContent, /마이크 연결이 종료/);
});

test('only the newest partial waits, finals take priority, and stale partials stay hidden', async () => {
  const requests = [];
  const app = capture({ fetch: (url, { body }) => new Promise(resolve => {
    requests.push({ url, sample: new Float32Array(body)[0], reply: text => resolve({
      ok: true, json: async () => ({ transcribe: text, translate: 'English' }),
    }) });
  }) });
  app.start();
  await tick();
  app.$('translate-option').checked = true;
  const send = (type, id, sample) => app.fromWorklet(type, new Float32Array([sample]), id);
  send('partial', 1, 1);
  send('partial', 1, 2);
  send('partial', 1, 3);
  assert.deepEqual(requests.map(r => r.sample), [1]);
  requests[0].reply('첫 초안');
  await tick();
  assert.equal(app.$('partial').textContent, '첫 초안');
  assert.equal(app.$('translate').textContent, '');
  assert.equal(app.$('transcribe').textContent, '');
  assert.deepEqual(requests.map(r => r.sample), [1, 3]);
  requests[1].reply('수정 초안');
  await tick();
  assert.equal(app.$('partial').textContent, '수정 초안');
  send('partial', 1, 4);
  send('segment', 1, 5);
  send('partial', 2, 6);
  assert.equal(app.$('partial').textContent, '');
  requests[2].reply('오래된 초안');
  await tick();
  assert.equal(app.$('partial').textContent, '');
  assert.deepEqual(requests.map(r => r.sample), [1, 3, 4, 5]);
  requests[3].reply('첫 확정');
  await tick();
  assert.deepEqual(requests.map(r => r.url), ['/stt', '/stt', '/stt', '/stt?translate=1', '/stt']);
  requests[4].reply('다음 초안');
  await tick();
  assert.equal(app.$('transcribe').textContent, '첫 확정');
  assert.equal(app.$('partial').textContent, '다음 초안');
  assert.equal(app.$('translate').textContent, 'English');
});

test('Stop drains the final, releases audio, and a new Start ignores the old worklet', async () => {
  const requests = [];
  const app = capture({ fetch: (_url, { signal }) => new Promise(resolve => {
    requests.push({ signal, reply: text => resolve({ ok: true, json: async () => ({ transcribe: text }) }) });
  }) });
  app.start();
  await tick();
  const oldMessage = app.worklet().port.onmessage;
  const pcm = new Float32Array([1]);
  app.fromWorklet('partial', pcm, 1);
  app.stop();
  assert.equal(app.commands.at(-1), 'finish');
  app.fromWorklet('segment', pcm, 1);
  app.fromWorklet('finished');
  assert.equal(app.tracks[0].readyState, 'ended');
  assert.equal(app.state(), 'closed');
  assert.equal(app.$('start').disabled, true);
  assert.equal(requests[0].signal.aborted, false);
  requests[0].reply('오래된 초안');
  await tick();
  assert.equal(app.$('partial').textContent, '');
  requests[1].reply('마지막 확정');
  await tick();
  assert.equal(app.$('start').disabled, false);
  app.start();
  await tick();
  assert.equal(app.tracks.length, 2);
  oldMessage({ data: { type: 'partial', id: 1, pcm } });
  assert.equal(requests.length, 2);
  app.fromWorklet('segment', pcm, 1);
  requests[2].reply('새 확정');
  await tick();
  assert.equal(app.$('transcribe').textContent, '마지막 확정\n새 확정');
  app.hidePage();
  assert.equal(app.tracks[1].readyState, 'ended');
});
