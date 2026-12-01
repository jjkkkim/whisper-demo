const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { access, mkdtemp, readFile, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join, relative, resolve } = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');
const { test } = require('node:test');
const assert = require('node:assert/strict');

async function until(description, check) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = check();
    if (result) return result;
    await pause(100);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

const syntheticMicrophone = `
  let microphoneRequests = 0;
  navigator.mediaDevices.getUserMedia = async () => {
    microphoneRequests++;
    const ctx = new AudioContext();
    await ctx.resume();
    const output = ctx.createMediaStreamDestination();
    const track = output.stream.getAudioTracks()[0];
    const stop = track.stop.bind(track);
    track.stop = () => { stop(); ctx.close(); navigator.sendBeacon('/stopped'); };
    window.speak = duration => {
      const tone = ctx.createOscillator();
      const gain = ctx.createGain();
      gain.gain.value = 0.12;
      tone.connect(gain).connect(output);
      tone.start();
      tone.stop(ctx.currentTime + duration);
    };
    return output.stream;
  };

  (async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async (description, check) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await check()) return;
        await wait(50);
      }
      throw new Error(description);
    };
    const element = id => document.getElementById(id);
    const text = id => element(id)?.textContent || '';
    const report = body => fetch('/report', { method: 'POST', body: JSON.stringify(body) });
    try {
      await until('page ready', () => element('start')?.onclick);
      const requestsBeforeStart = microphoneRequests;
      const stopInitiallyDisabled = element('stop').disabled;
      const option = element('translate-option');
      const translationDefault = option.checked;
      element('start').click();
      await until('Start listening', () => text('msg').includes('듣는 중'));
      option.checked = true;
      speak(1.32);
      await until('first partial', () => text('partial') === '문장 1');
      await until('replaced partial', () => text('partial') === '문장 2');
      const beforeSilence = [text('transcribe'), text('translate')];
      await until('silence final', () => text('transcribe') === '문장 3');
      speak(3);
      await until('second utterance partial', () => text('partial') === '문장 4');
      element('stop').click();
      await until('Stop final and restart available', () => !element('start').disabled);
      await until('Stop released the track', async () => (await fetch('/stopped-once')).ok);
      element('start').click();
      await until('listening again', () => text('msg').includes('듣는 중'));
      await report({
        requestsBeforeStart, stopInitiallyDisabled, translationDefault, beforeSilence, microphoneRequests,
        lang: text('lang'), partial: text('partial'), transcribe: text('transcribe'), translate: text('translate'),
      });
      location.href = '/done';
    } catch (error) {
      await report({ error: error.message, status: text('msg'), notice: text('notice') });
    }
  })();
`;

test('browser starts on click, shows live captions, and releases synthetic tracks on Stop and navigation',
  { timeout: 30000 }, async t => {
    const chrome = process.env.WHISPER_TEST_BROWSER ||
      'C:/Program Files/Google/Chrome/Application/chrome.exe';
    try { await access(chrome); } catch {
      t.skip('Set WHISPER_TEST_BROWSER to an installed Chromium executable');
      return;
    }

    const calls = [];
    const paths = new Set();
    let report, stopped = 0, navigated = false;
    const server = createServer(async (req, res) => {
      paths.add(req.url);
      if (req.url === '/stt' || req.url === '/stt?translate=1') {
        let bytes = 0;
        for await (const chunk of req) bytes += chunk.length;
        calls.push({ url: req.url, bytes });
        const number = calls.length;
        const result = { lang: '<|ko|>', transcribe: `문장 ${number}` };
        if (req.url.includes('?')) result.translate = `Sentence ${number}`;
        res.end(JSON.stringify(result));
        return;
      }
      if (req.url === '/stopped-once') {
        res.writeHead(stopped >= 1 ? 204 : 404).end();
        return;
      }
      if (req.url === '/report') {
        let body = '';
        for await (const chunk of req) body += chunk.toString('utf8');
        report = JSON.parse(body);
      }
      if (req.url === '/stopped') stopped++;
      if (req.url === '/done') navigated = true;
      const files = { '/': 'index.html', '/capture.js': 'capture.js', '/mic-worklet.js': 'mic-worklet.js' };
      const file = files[req.url];
      try {
        if (!file) { res.end(); return; }
        let body = await readFile(file, 'utf8');
        const html = file === 'index.html';
        if (html) body = body.replace('<head>', `<head><script>${syntheticMicrophone}</script>`);
        res.setHeader('Content-Type', html ? 'text/html; charset=utf-8' : 'text/javascript');
        res.end(body);
      } catch (error) {
        paths.add(`${req.url}: ${error.message}`);
        res.writeHead(404).end();
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const url = `http://127.0.0.1:${server.address().port}`;

    const profile = await mkdtemp(join(tmpdir(), 'whisper-browser-'));
    assert.match(relative(resolve(tmpdir()), resolve(profile)), /^whisper-browser-[^\\/]+$/);
    const browser = spawn(chrome, ['--headless', '--no-first-run', '--mute-audio',
      '--disable-gpu', '--in-process-gpu', '--disable-extensions',
      '--disable-background-networking', '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--enable-logging=stderr', `--user-data-dir=${profile}`, url],
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let browserLog = '';
    browser.stderr.setEncoding('utf8').on('data', chunk => { browserLog = (browserLog + chunk).slice(-4000); });
    const browserExit = once(browser, 'exit');
    t.after(async () => {
      if (browser.exitCode === null) browser.kill();
      await browserExit;
      await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });

    let result;
    try { result = await until('browser test results', () => report); }
    catch (error) { throw new Error(`${error.message}\nServed: ${[...paths].join(', ')}\n${browserLog}`); }
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.deepEqual(result, {
      requestsBeforeStart: 0, stopInitiallyDisabled: true, translationDefault: false,
      beforeSilence: ['', ''], microphoneRequests: 2, lang: '<|ko|>', partial: '',
      transcribe: '문장 3\n문장 5', translate: 'Sentence 3\nSentence 5',
    });
    assert.deepEqual(calls.map(call => call.url),
      ['/stt', '/stt', '/stt?translate=1', '/stt', '/stt?translate=1']);
    assert.ok(calls[0].bytes > 16000 && calls[0].bytes < calls[1].bytes);
    assert.ok(calls[1].bytes < calls[2].bytes);
    assert.ok(calls[3].bytes <= calls[4].bytes);
    await until('the track to stop on navigation', () => stopped === 2 && navigated);
  });
