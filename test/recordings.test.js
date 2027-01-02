import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, link, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import pkg from '../package.json' with { type: 'json' };
import { apply } from '../index.js';
import { planTurns, PCM_RATE } from '../meeting.js';
import { checkSource } from '../meeting-check.js';
import { createRecordingStore, recordingStatus, STALE_RECORDING_MS } from '../storage.js';

const API = '/api/voice-live';

function wave(seconds = 1) {
  const bytes = Buffer.alloc(44 + 32_000 * seconds);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16_000, 24);
  bytes.writeUInt32LE(32_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}

async function fixture(t) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'voice-notes-test-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const routes = [];
  const model = { provider: 'test-provider', model: 'test-model' };
  const host = '127.0.0.1:38123';
  const browserPeer = {};
  const connection = {
    browserPeer,
    admit({ headers }) {
      if (headers.origin && headers.origin !== `http://${host}`) return { rejection: 403 };
      if (headers.cookie === 'fixture=session') return { peer: browserPeer };
      if (headers.authorization === 'fixture-api') return { peer: {} };
      return { rejection: 401 };
    },
  };
  const state = { fail: false, modelCalls: 0, speechCalls: [] };
  const speech = {
    snapshot: () => ({
      providers: [{ id: 'sensevoice-local', preparation: { phase: 'ready' } }],
      selection: { providerId: 'sensevoice-local' },
    }),
    resolve: (input) => input,
    async transcribe({ language }) {
      state.speechCalls.push(language);
      if (state.wait) await state.wait;
      if (state.fail) throw new Error('test ASR failure');
      return { text: state.speechText ?? 'Raw model output' };
    },
  };
  async function registerHost(profile = 'desktop') {
    routes.length = 0;
    await apply({
      get: (name) => ({
        speechToText: speech,
        connection,
        profileContext: { name: profile },
        agentDefaultModel: { currentSelection: () => model },
        llm: { prepareCall: async (spec, signal) => {
          state.modelCalls += 1;
          state.modelSignal = signal;
          if (state.waitModel) await state.waitModel;
          return { async *stream(options) {
            state.lastModelInput = options.messages[0].content[0].text;
            state.lastModelSystem = options.system;
            yield { type: 'text-delta', text: state.checkResult ? state.checkResult(options) : 'Edited output' };
          } };
        } },
      })[name],
      effect: (effect) => effect(),
      webServer: { getOrigin: () => `http://${host}`, register: (route) => routes.push(route) },
    }, { dataRoot });
  }
  await registerHost();

  async function call(path, method = 'GET', body, headers = {}, address = '127.0.0.1') {
    const pathname = path.split('?')[0];
    const route = routes.find((r) => r.kind === 'exact' && r.path === pathname)
      ?? routes.filter((r) => r.kind === 'prefix' && (r.path === pathname || pathname.startsWith(r.path + '/')))
        .sort((a, b) => b.path.length - a.path.length)[0];
    assert.ok(route, path);
    const bytes = body === undefined ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))];
    const req = Object.assign(Readable.from(bytes), {
      url: path, socket: { remoteAddress: address }, method,
      headers: {
        host,
        cookie: 'fixture=session',
        ...(body !== undefined ? { 'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' } : {}),
        ...headers,
      },
    });
    const output = [];
    const res = new Writable({
      write(chunk, encoding, done) { output.push(chunk); done(); },
    });
    res.writeHead = (status, headers) => {
      Object.assign(res, { status, headers, headersSent: true });
    };
    if (path.endsWith('/check') && method === 'POST') state.checkResponse = res;
    if (path.endsWith('/interpretation') && method === 'POST') state.interpretationResponse = res;
    const finished = once(res, 'finish');
    await route.handler(req, res);
    await finished;
    const raw = Buffer.concat(output);
    const data = res.headers['content-type']?.includes('application/json') ? JSON.parse(raw) : raw;
    return { status: res.status, data, headers: res.headers };
  }

  return { call, state, model, dataRoot, registerHost, routes, speech };
}

test('checkpoints and byte ranges survive a Host restart; recovery keeps old entries readable', async (t) => {
  const { call, dataRoot, registerHost } = await fixture(t);
  const archive = `${API}/recordings`;
  const store = createRecordingStore(join(dataRoot, 'recordings'));
  const legacy = await store.save({ text: 'Legacy transcript', audio: Buffer.alloc(64), mimeType: 'audio/webm' });
  const { data: { recording } } = await call(`${archive}/live`, 'POST', { language: 'en', mimeType: 'audio/webm' });
  const path = `${archive}/${recording.id}`;
  const chunks = [Buffer.from('header'), Buffer.from('body'), Buffer.from('tail')];
  for (const [sequence, bytes] of chunks.entries()) {
    assert.equal((await call(`${path}/chunks/${sequence}?duration=${sequence + 1}`, 'PUT', bytes)).status, 200);
  }
  assert.equal((await call(`${path}/chunks/1?duration=9`, 'PUT', chunks[1])).status, 200);
  assert.equal((await call(`${path}/chunks/5?duration=9`, 'PUT', chunks[2])).status, 409);
  assert.equal((await call(`${path}/segments/0?start=0&end=1&checkpoint=1`, 'PUT', wave())).status, 200);
  assert.equal((await call(`${path}/segments/0/retry`, 'POST')).status, 409);
  const meta = await store.get(recording.id);
  assert.equal(recordingStatus(meta, meta.lastCaptureAt + STALE_RECORDING_MS + 1), 'interrupted');
  await registerHost();
  const recovered = await call(path);
  assert.equal(recovered.data.recording.pendingCount, 1);
  const full = await call(`${path}/audio`);
  assert.deepEqual(full.data, Buffer.concat(chunks));
  const range = await call(`${path}/audio`, 'GET', undefined, { range: 'bytes=4-11' });
  assert.equal(range.status, 206);
  assert.equal(range.headers['content-range'], 'bytes 4-11/14');
  assert.equal(range.data.toString(), 'erbodyta');
  const old = await call(`${archive}/${legacy.id}/audio`);
  assert.equal(old.data.length, 64);
});

test('failed segment can be retried and concurrent derived updates preserve the raw transcript', async (t) => {
  const { call, state, model } = await fixture(t);
  const archive = `${API}/recordings`;
  const { data: { recording } } = await call(`${archive}/live`, 'POST', { language: 'en' });
  const path = `${archive}/${recording.id}`;
  await call(`${path}/chunks/0?duration=2`, 'PUT', Buffer.from('synthetic audio'));
  await call(`${path}/segments/0?start=0&end=1&checkpoint=1`, 'PUT', wave());
  await call(`${path}/segments/0?start=0&end=2&checkpoint=0`, 'PUT', wave(2));
  await call(`${path}/segments/0?start=0&end=1&checkpoint=1`, 'PUT', wave());
  state.fail = true;
  const failed = await call(`${path}/segments/0/retry?live=1`, 'POST');
  assert.equal(failed.data.segment.state, 'failed');
  assert.equal(failed.data.segment.end, 2);
  await Promise.all([
    call(path, 'PATCH', { status: 'complete', duration: 2 }),
    call(path, 'PATCH', { title: 'My recording', report: 'Meeting notes' }),
    call(path, 'PATCH', { translation: 'Translation' }),
    call(path, 'PATCH', { editedText: 'Edited text' }),
  ]);
  state.fail = false;
  const retried = await call(`${path}/segments/0/retry`, 'POST');
  const saved = retried.data.recording;
  assert.equal(saved.status, 'complete');
  assert.equal(saved.pendingCount, 0);
  assert.equal(saved.title, 'My recording');
  assert.equal(saved.text, 'Raw model output');
  assert.equal(saved.editedText, 'Edited text');
  assert.equal(saved.translation, 'Translation');
  assert.equal(saved.report, 'Meeting notes');
  assert.equal(saved.derivedStale, true);
  assert.deepEqual(state.speechCalls, ['en', 'en']);
  assert.equal(state.modelCalls, 0);
  const search = await call(`${archive}?q=meeting+notes&limit=25`);
  assert.equal(search.data.total, 1);
  assert.equal(search.data.recordings[0].id, saved.id);
  assert.equal(search.data.recordings[0].segments, undefined);
  const wrongModel = await call(`${API}/normalize`, 'POST', { text: saved.text, language: 'en', model: { provider: 'other', model: model.model } });
  assert.equal(wrongModel.status, 409);
  assert.equal(state.modelCalls, 0);
});

async function bootClient(t, call, preferences = {}, runtime = {}) {
  const rawSource = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  const source = rawSource.replace(/^    return \{\r?\n      inject: \['slots',/m, (registration) =>
    '    globalThis.voice = { store, engine, begin, finish, togglePause, markMoment, captureQuality, retryArchive, finalizeSegment, ingestSamples, sendPartial, handleDictationShortcut, mountRecordingIndicator, mountDesktopCaptions, segmentAtTime, importAudio, cancelImport, resumeImport, importedMime, openTranscriptDraft, readTranscriptSelection, CheckGauge, MeetingCheck, MeetingInterpretation, UpdateControl, HistoryItem, ReportBody, resolveReportLanguage, translate };\n' + registration);
  assert.ok(source !== rawSource, 'The test harness must expose the client factory helpers');
  const methods = { connect() {}, disconnect() {} };
  const stream = { getTracks: () => [] };
  class AudioContext {
    sampleRate = 16000;
    state = 'running';
    createMediaStreamSource() { return methods; }
    createGain() { return { ...methods, gain: {} }; }
    createScriptProcessor() { return { ...methods }; }
  }
  class OfflineAudioContext {
    async decodeAudioData() {
      return runtime.decodedAudio ?? {
        sampleRate: 16000, numberOfChannels: 2, length: 480000, duration: 30,
        getChannelData: () => new Float32Array(480000),
      };
    }
  }
  class MediaRecorder extends EventTarget {
    mimeType = 'audio/webm';
    state = 'inactive';
    static isTypeSupported() { return true; }
    start() { this.state = 'recording'; }
    pause() { assert.equal(this.state, 'recording'); this.state = 'paused'; }
    resume() { assert.equal(this.state, 'paused'); this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable({ data: new Blob(['tail']) });
      this.dispatchEvent(new Event('stop'));
    }
  }
  class Element extends EventTarget {
    children = [];
    append(...children) { this.children.push(...children); }
    setAttribute() {}
    remove() { this.removed = true; }
  }
  const body = new Element();
  const sandbox = {
    AbortController, AbortSignal, Blob, DataView, Range: { START_TO_START: 0, END_TO_END: 2 }, MediaRecorder, OfflineAudioContext, URLSearchParams, btoa, crypto,
    setInterval: runtime.setInterval ?? setInterval, clearInterval: runtime.clearInterval ?? clearInterval,
    setTimeout, clearTimeout, queueMicrotask, Date: runtime.Date ?? Date, performance: runtime.performance ?? performance,
    document: { body, createElement: () => new Element() },
    navigator: { mediaDevices: { ...runtime.devices, getUserMedia: async () => { if (runtime.forbidMicrophone) throw new Error('Microphone must remain off'); return runtime.microphone ?? stream; } } },
    window: {
      AudioContext: runtime.AudioContext ?? AudioContext,
      confirm: runtime.confirm, getSelection: runtime.getSelection,
      localStorage: { getItem: () => JSON.stringify({ sourceLanguage: 'en', ...preferences }) },
      __ModuleLoader__: { load: ({ factory }) => factory(() => runtime.React ?? {}) },
    },
    async fetch(path, options = {}) {
      const custom = await runtime.fetch?.(path, options);
      if (custom) return custom;
      const body = typeof options.body === 'string' ? JSON.parse(options.body)
        : options.body instanceof Blob ? Buffer.from(await options.body.arrayBuffer())
        : options.body ? Buffer.from(options.body) : undefined;
      const { status, data } = await call(path, options.method, body);
      return { status, ok: status < 400, json: async () => data };
    },
  };
  runInNewContext(source, sandbox);
  t.after(() => {
    sandbox.voice.engine.timers.forEach(sandbox.clearInterval);
    clearTimeout(sandbox.voice.engine.noticeTimer);
  });
  return { ...sandbox.voice, body };
}

function waitFor(store, predicate) {
  if (predicate(store.get())) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = store.subscribe(() => {
      if (!predicate(store.get())) return;
      unsubscribe();
      resolve();
    });
  });
}

async function captionFixture(t) {
  const { call } = await fixture(t);
  const opened = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const replies = [];
  const displayed = Array.from({ length: 9 }, () => Promise.withResolvers());
  const { store, engine, mountDesktopCaptions } = await bootClient(t, call, {}, {
    fetch(path, options) {
      assert.equal(path, API + '/desktop-captions');
      const input = JSON.parse(options.body);
      if (options.method === 'POST') {
        opened.resolve(input);
        return { ok: true, body: new ReadableStream({
          start(stream) { options.signal.addEventListener('abort', () => { stream.close(); closed.resolve(); }); },
        }) };
      }
      assert.equal(options.method, 'PATCH');
      replies.push({ ...input, at: performance.now() });
      displayed[replies.length - 1]?.resolve();
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  t.after(mountDesktopCaptions());
  return { store, engine, replies, displayed, opened, closed };
}

test('live captions follow interim revisions without replaying the finalized slice', { timeout: 3000 }, async (t) => {
  const { store, replies, displayed } = await captionFixture(t);
  store.set({ phase: 'recording', captionMode: 'original', partialSegment: 0, partialText: '第一句' });
  await displayed[0].promise;
  store.set({ partialText: '第一句。下一句' });
  await displayed[1].promise;
  store.set({ partialText: '', captionOriginal: { segment: 0, text: '第一句。下一句。', paused: true } });
  await displayed[2].promise;
  assert.deepEqual(replies.map(item => item.text), ['第一句', '下一句', '下一句。']);
  assert.ok(replies[2].at - replies[0].at < 1000);
});

test('desktop captions preserve queued sentences and give the final sentence reading time', { timeout: 17000 }, async (t) => {
  const { store, replies, displayed, opened, closed } = await captionFixture(t);
  assert.equal(store.get().captionMode, 'off');
  store.set({ phase: 'recording', captionMode: 'original', partialText: '临时字幕。' });
  const first = await opened.promise;
  assert.match(first.text, /等待语音/);
  store.set({ captionOriginal: { text: '第一句。第二句！最后', paused: false } });
  await displayed[0].promise;
  assert.equal(replies[0].text, '第一句。');
  store.set({ partialText: '正在改写的字幕！', captionOriginal: { text: '一句', paused: true } });
  await displayed[1].promise;
  await displayed[2].promise;
  assert.deepEqual(replies.map(({ text }) => text), ['第一句。', '第二句！', '最后一句']);
  assert.ok(replies.every(({ id }) => id === first.id));
  assert.ok(replies[1].at - replies[0].at >= 1100);
  store.set({ phase: 'finishing' });
  store.set({ captionOriginal: { text: '积压一。积压二。积压三。积压四。积压五。录音末段', paused: true, segment: 2 } });
  store.set({ phase: 'result' });
  await displayed[4].promise;
  assert.deepEqual(replies.slice(3).map(({ text }) => text), ['积压五。', '录音末段']);
  await closed.promise;
  assert.ok(performance.now() - replies[4].at >= 1100);
  assert.equal(store.get().captionError, '');
});

test('desktop captions in translation mode fall back to the current segment when translation is late', { timeout: 4500 }, async (t) => {
  const { call } = await fixture(t);
  const first = Promise.withResolvers();
  const next = Promise.withResolvers();
  const { store, mountDesktopCaptions } = await bootClient(t, call, {}, {
    fetch(_path, options) {
      if (options.method === 'POST') return { ok: true, body: new ReadableStream({
        start(stream) { options.signal.addEventListener('abort', () => stream.close()); },
      }) };
      const { text } = JSON.parse(options.body);
      if (text === 'First translation.') first.resolve();
      else next.resolve(text);
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  t.after(mountDesktopCaptions());
  store.set({ phase: 'recording', captionMode: 'translation', translate: true, targetLanguage: 'en',
    captionOriginal: { text: '第一句。', paused: true, segment: 0 },
    captionTranslation: { text: 'First translation.', paused: true, segment: 0 } });
  await first.promise;
  store.set({ captionOriginal: { text: '后面一句。', paused: true, segment: 1 } });
  assert.equal(await next.promise, '后面一句。');
});

test('rapid caption segments keep their order while individual translations are pending', { timeout: 7500 }, async (t) => {
  const captions = [];
  const displayed = Array.from({ length: 3 }, () => Promise.withResolvers());
  const { store, mountDesktopCaptions } = await bootClient(t, undefined, {}, {
    fetch(_path, options) {
      if (options.method === 'POST') return { ok: true, body: new ReadableStream({
        start(stream) { options.signal.addEventListener('abort', () => stream.close()); },
      }) };
      captions.push(JSON.parse(options.body).text);
      displayed[captions.length - 1]?.resolve();
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  t.after(mountDesktopCaptions());
  store.set({ phase: 'recording', captionMode: 'translation', translate: true, targetLanguage: 'en' });
  for (const [segment, text] of ['第一句。', '第二句。', '第三句。'].entries()) {
    store.set({ captionOriginal: { segment, text, paused: true } });
  }
  store.set({ captionTranslation: { segment: 1, text: 'Second sentence.', target: 'en', paused: true } });
  await displayed[0].promise;
  store.set({ captionTranslation: { segment: 0, text: 'Late translation.', target: 'en', paused: true } });
  await displayed[2].promise;
  assert.deepEqual(captions, ['第一句。', 'Second sentence.', '第三句。']);
});

test('manual update check visibly confirms the installed version when current', async (t) => {
  const { call } = await fixture(t);
  let view;
  const effects = [];
  const calls = [];
  const React = {
    createElement(type, props, ...children) { return { type, props, children }; },
    useState(initial) { view ??= initial; return [view, (next) => { view = next; }]; },
    useEffect(effect) { effects.push(effect); },
  };
  const { store, UpdateControl, translate } = await bootClient(t, call, {}, {
    React,
    fetch(path) {
      calls.push(path);
      return { ok: true, json: async () => ({ ok: true, state: 'current', current: pkg.version }) };
    },
  });
  const render = () => UpdateControl({ state: store.get(), t: translate });
  render();
  effects[0]();
  await new Promise((resolve) => setImmediate(resolve));
  const passive = render();
  assert.equal(passive.children[0].props.className, 'vls-sr-only');
  const button = passive.children.find((item) => item?.type === 'button');
  button.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  const manual = render().children[0];
  assert.equal(manual.props.className, 'vls-sub');
  assert.ok(manual.children[0].includes(pkg.version));
  assert.deepEqual(calls, [API + '/update', API + '/update?refresh=1']);
});

test('updating can be cancelled before unsaved recording audio is discarded', async (t) => {
  const { call } = await fixture(t);
  const messages = [];
  const React = {
    createElement(type, props, ...children) { return { type, props, children }; },
    useState() { return [{ state: 'available', canInstall: true, version: '0.1.2' }, () => {}]; },
    useEffect() {},
  };
  const { store, UpdateControl, translate } = await bootClient(t, call, {}, {
    React,
    fetch() { assert.fail('Cancelled update reached the installer'); },
    confirm(message) { messages.push(message); return false; },
  });
  store.set({ archiveRecoveries: [{ id: 'fixture', saving: false }] });
  const view = UpdateControl({ state: store.get(), t: translate });
  const button = view.children.find((item) => item?.type === 'button');
  await button.props.onClick();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /1 条录音待保存/);
  assert.equal(store.get().updating, false);
});

test('quiet audio keeps recording while missing frames stop and preserve the archive', { timeout: 3000 }, async (t) => {
  const { call, dataRoot } = await fixture(t);
  let now = 0, tick;
  const { engine, store, begin, ingestSamples } = await bootClient(t, call, {}, {
    performance: { now: () => now },
    setInterval(fn) { tick = fn; return 1; },
    clearInterval() { tick = undefined; },
  });
  await begin(null, undefined, false, 'studio');
  const { id } = engine.run;
  const input = (signal) => ingestSamples(new Float32Array(3200).fill(signal), engine.generation);
  tick();
  assert.equal(store.get().captureSignal, 'waiting');
  input(0.1);
  tick();
  assert.equal(store.get().captureSignal, 'active');
  for (now = 2000; now <= 14_000; now += 2000) {
    input(0);
    tick();
    assert.equal(store.get().captureSignal, 'quiet');
    assert.equal(store.get().phase, 'recording');
  }
  now = 24_000;
  tick();
  await waitFor(store, (s) => s.phase === 'result');
  assert.match(store.get().captureWarning, /音频输入中断/);
  assert.equal(store.get().latency, null);
  const archive = createRecordingStore(join(dataRoot, 'recordings'));
  const saved = await archive.get(id);
  assert.equal(saved.status, 'interrupted');
  assert.ok(saved.size > 0);
  assert.equal(saved.text, 'Raw model output');
});

test('latency diagnostics summarize visible captions, final text and translation independently', { timeout: 3000 }, async (t) => {
  const { call, model, state, dataRoot } = await fixture(t);
  let now = 1000;
  const prefs = { targetLanguage: 'zh', modelPermission: JSON.stringify([model.provider, model.model]) };
  const { engine, store, begin, finish, ingestSamples, sendPartial, finalizeSegment } = await bootClient(t, call, prefs, {
    performance: { now: () => now },
  });
  assert.equal(store.get().measureLatency, false);
  store.set({ measureLatency: true });
  await begin(null, undefined, false, 'studio');
  const { run, generation } = engine;
  const input = new Float32Array(8000).fill(0.1);
  ingestSamples(input, generation);
  now = 1250;
  await sendPartial(generation);
  now = 1400;
  await sendPartial(generation);

  for (const [lastSound, final, translation] of [[1500, 2000, 2650], [3000, 3900, 4300]]) {
    now = lastSound;
    ingestSamples(input, generation);
    const speech = Promise.withResolvers();
    const modelReply = Promise.withResolvers();
    const modelCalls = state.modelCalls;
    state.wait = speech.promise;
    state.waitModel = modelReply.promise;
    t.after(() => { speech.resolve(); modelReply.resolve(); });
    finalizeSegment(generation, run);
    now = final;
    speech.resolve();
    await engine.finalChain;
    while (state.modelCalls === modelCalls) await new Promise((resolve) => setImmediate(resolve));
    now = translation;
    modelReply.resolve();
    await run.translateChain;
  }
  await finish('stop');
  assert.equal(JSON.stringify(store.get().latency), JSON.stringify({
    partial: { n: 1, p50: 250, p95: 250 },
    final: { n: 2, p50: 700, p95: 900 },
    translation: { n: 2, p50: 1225, p95: 1300 },
  }));
  const archive = createRecordingStore(join(dataRoot, 'recordings'));
  assert.equal((await archive.get(run.id)).latency, undefined);
  await begin(null, undefined, false, 'studio');
  assert.equal(store.get().latency, null);
  await finish('stop');
});

test('client archives the audio and raw text without model editing when a later segment fails', async (t) => {
  const { call, state, dataRoot } = await fixture(t);
  const { engine, store, begin, finish, ingestSamples, finalizeSegment } = await bootClient(t, call);
  store.set({ reportMode: true });
  await begin(null, undefined, false, 'studio');
  engine.capture.recorder.ondataavailable({ data: new Blob(['head']) });
  ingestSamples(new Float32Array(16000), engine.generation);
  finalizeSegment(engine.generation, engine.run);
  await engine.finalChain;
  state.fail = true;
  ingestSamples(new Float32Array(16000), engine.generation);
  await finish('stop');
  assert.equal(store.get().phase, 'result');
  assert.equal(store.get().pendingSegments, 1);
  assert.match(store.get().reportError, /补转/);
  assert.equal(state.modelCalls, 0);
  const archive = createRecordingStore(join(dataRoot, 'recordings'));
  const [saved] = await archive.list();
  assert.equal(saved.status, 'complete');
  assert.equal(saved.text, 'Raw model output');
  assert.equal(saved.segments[1].state, 'failed');
  assert.equal(saved.size, 8);
});

test('retrying an earlier archive preserves its audio and leaves the current recording alone', { timeout: 3000 }, async (t) => {
  const { call } = await fixture(t);
  let rejectChunks = true;
  const resumeWrites = Promise.withResolvers();
  const firstWrite = Promise.withResolvers();
  const { engine, store, begin, finish, retryArchive } = await bootClient(t, call, {}, {
    async fetch(path) {
      if (!path.includes('/chunks/')) return;
      if (rejectChunks) throw new Error('Temporary archive failure');
      firstWrite.resolve();
      await resumeWrites.promise;
    },
  });
  t.after(resumeWrites.resolve);

  await begin(null, undefined, false, 'studio');
  const first = engine.run.id;
  const recovery = () => store.get().archiveRecoveries.find((entry) => entry.id === first);
  engine.capture.recorder.ondataavailable({ data: new Blob(['head']) });
  await finish('stop');
  assert.equal(store.get().archiveStage, 'failed');
  assert.ok(recovery());

  await begin(null, undefined, false, 'studio');
  const second = engine.run.id;
  assert.notEqual(second, first);
  await retryArchive(first);
  assert.match(recovery().error, /Temporary archive failure/);
  assert.equal(store.get().archiveError, '');

  rejectChunks = false;
  const retries = [retryArchive(first), retryArchive(first)];
  await firstWrite.promise;
  assert.equal(recovery().saving, true);
  assert.equal(store.get().retrySaving, false);
  resumeWrites.resolve();
  await Promise.all(retries);

  const saved = await call(`${API}/recordings/${first}`);
  assert.equal(saved.data.recording.status, 'complete');
  const audio = await call(saved.data.recording.audioUrl);
  assert.equal(audio.status, 200);
  assert.deepEqual(audio.data, Buffer.from('headtail'));
  assert.equal(recovery(), undefined);
  assert.equal(engine.run.id, second);
  assert.equal(store.get().phase, 'recording');
  assert.equal(store.get().archiveStage, '');
  assert.equal(store.get().archiveError, '');
  assert.equal(store.get().lastRecording, null);
  await finish('stop');
  assert.deepEqual((await call(`${API}/recordings/${second}/audio`)).data, Buffer.from('tail'));
});

test('the recorder confirms a durable archive while transcription is still in flight', { timeout: 3000 }, async (t) => {
  const { call, state } = await fixture(t);
  const { engine, store, body, begin, ingestSamples, mountRecordingIndicator } = await bootClient(t, call);
  t.after(mountRecordingIndicator(() => {}));
  await begin(null, undefined, false, 'studio');
  const [banner] = body.children;
  const [, label, , stop] = banner.children;
  assert.equal(banner.hidden, false);
  assert.equal(label.textContent, '录音中');
  const speech = Promise.withResolvers();
  state.wait = speech.promise;
  t.after(speech.resolve);
  ingestSamples(new Float32Array(16000), engine.generation);
  stop.dispatchEvent(new Event('click'));
  await waitFor(store, (s) => s.archiveStage === 'saved');
  assert.equal(store.get().phase, 'finishing');
  assert.equal(store.get().transcribingSegments, 1);
  assert.equal(stop.hidden, true);
  assert.equal(label.textContent, '录音已保存 · 1 段正在转写');
  speech.resolve();
  await waitFor(store, (s) => s.phase === 'result');
  assert.equal(label.textContent, '录音已保存');
});

test('the dictation shortcut starts local-only capture and can stop after switching conversations', { timeout: 3000 }, async (t) => {
  const { call, dataRoot, state } = await fixture(t);
  const { engine, store, ingestSamples, handleDictationShortcut, segmentAtTime } =
    await bootClient(t, call, { dictationHistory: false, shortcut: 'KeyY' });
  const inserted = [];
  const composer = (sessionId) => ({
    sessionId,
    inputActions: {
      captureInsertion: () => ({ caret: 0 }),
      insertText: (text) => { inserted.push([sessionId, text]); return true; },
    },
  });
  let consumed = 0;
  const shortcut = { code: 'KeyY', ctrlKey: true, shiftKey: true, preventDefault: () => { consumed += 1; } };
  engine.activeComposer = composer('original');
  handleDictationShortcut(shortcut);
  await waitFor(store, (s) => s.phase === 'recording');
  assert.equal(engine.capture.recorder, undefined);
  ingestSamples(new Float32Array(16000), engine.generation);
  engine.activeComposer = composer('other');
  handleDictationShortcut(shortcut);
  await waitFor(store, (s) => s.phase === 'result');
  assert.equal(consumed, 2);
  assert.deepEqual(inserted, []);
  assert.equal(store.get().result.text, 'Raw model output');
  assert.equal(state.modelCalls, 0);
  const archive = createRecordingStore(join(dataRoot, 'recordings'));
  assert.deepEqual(await archive.list(), []);
  const parts = [{ start: 0, end: 1, sequence: 0 }, { start: 1, end: 2, sequence: 1 }];
  assert.equal(segmentAtTime(parts, 0.5), 0);
  assert.equal(segmentAtTime(parts, 1), 1);
  assert.equal(segmentAtTime(parts, 2), null);

  engine.activeComposer = composer('original');
  handleDictationShortcut(shortcut);
  await waitFor(store, (s) => s.phase === 'recording');
  ingestSamples(new Float32Array(16000), engine.generation);
  handleDictationShortcut(shortcut);
  await waitFor(store, (s) => s.phase === 'idle');
  assert.deepEqual(inserted, [['original', 'Raw model output']]);
  assert.equal(store.get().savedNotice, '已插入草稿');
});

test('segment corrections remain separate from original text and are searchable and exportable', async (t) => {
  const { call, dataRoot } = await fixture(t);
  const archive = `${API}/recordings`;
  const { data: { recording } } = await call(`${archive}/live`, 'POST', { language: 'en' });
  const path = `${archive}/${recording.id}`;
  assert.equal((await call(`${path}/segments/0?start=0&end=1`, 'PUT', wave())).status, 200);
  assert.equal((await call(`${path}/segments/0/retry?live=1`, 'POST')).status, 200);
  assert.equal((await call(`${path}/segments/0`, 'PATCH', { correction: 'Mariana Trench' })).status, 409);
  await call(path, 'PATCH', { status: 'complete' });
  const { data } = await call(`${path}/segments/0`, 'PATCH', { correction: 'Mariana Trench' });
  assert.equal(data.recording.text, 'Raw model output');
  assert.equal(data.recording.segments[0].text, 'Raw model output');
  assert.equal(data.recording.correctedText, 'Mariana Trench');
  const matches = await call(`${archive}?q=Mariana&limit=25`);
  assert.equal(matches.data.recordings[0].correctedText, 'Mariana Trench');
  assert.equal(matches.data.recordings[0].matchingSegments, 1);
  const original = await call(`${path}/transcript?variant=original`);
  assert.equal(original.data.toString(), 'Raw model output');
  assert.match(original.headers['content-disposition'], /attachment.*original\.txt/);
  const corrected = await call(`${path}/transcript?variant=corrected`);
  assert.equal(corrected.data.toString(), 'Mariana Trench');
  assert.equal((await call(`${path}/segments/0`, 'PATCH', { correction: null })).data.recording.hasCorrections, false);

  const store = createRecordingStore(join(dataRoot, 'recordings'));
  const legacy = await store.save({ text: 'Legacy transcript' });
  const legacyPath = `${archive}/${legacy.id}`;
  const edited = await call(legacyPath, 'PATCH', { correction: 'Legacy correction' });
  assert.equal(edited.data.recording.text, 'Legacy transcript');
  assert.equal(edited.data.recording.correctedText, 'Legacy correction');
});

test('every voice endpoint requires the signed desktop browser session and rejects forwarded or cross-site requests', async (t) => {
  const { call, model, state, registerHost, routes } = await fixture(t);
  const records = `${API}/recordings`;
  const { data: { recording } } = await call(`${records}/live`, 'POST', {});
  const path = `${records}/${recording.id}`;
  await call(`${path}/chunks/0?duration=1`, 'PUT', Buffer.from('fixture audio'));
  const targets = [
    ['/status', 'GET'],
    ['/system-audio', 'GET'],
    ['/system-audio', 'POST', { confirmed: true, language: 'en' }],
    ['/system-audio/00000000-0000-0000-0000-000000000000', 'DELETE'],
    ['/system-audio/00000000-0000-0000-0000-000000000000/stream', 'GET'],
    ['/open-state', 'GET'],
    ['/open', 'POST'],
    ['/update', 'GET'],
    ['/cleanup', 'POST', { confirmed: true }],
    ['/meeting-models', 'GET'],
    ['/meeting-models', 'POST'],
    ['/meeting-models', 'PUT', wave()],
    [`/recordings/${recording.id}/meeting`, 'POST', wave()],
    [`/recordings/${recording.id}/meeting`, 'PATCH', {}],
    ['/update', 'POST', { version: '0.0.3' }],
    ['/prepare', 'POST', {}],
    ['/cancel', 'POST', {}],
    ['/translate', 'POST', { text: 'fixture', target: 'zh', model }],
    ['/normalize', 'POST', {}],
    ['/report', 'POST', {}],
    [`/recordings/${recording.id}/check`, 'GET'],
    [`/recordings/${recording.id}/check`, 'POST', {}],
    [`/recordings/${recording.id}/check`, 'PATCH', {}],
    [`/recordings/${recording.id}/interpretation`, 'GET'],
    [`/recordings/${recording.id}/interpretation?format=txt`, 'GET'],
    [`/recordings/${recording.id}/interpretation`, 'POST', {}],
    ['/transcribe', 'POST', {}],
    ['/recordings', 'GET'],
    ['/recordings', 'POST', { text: 'fixture' }],
    ['/recordings/live', 'POST', {}],
    [`/recordings/${recording.id}`, 'PATCH', { title: 'fixture' }],
    [`/recordings/${recording.id}`, 'DELETE'],
    [`/recordings/${recording.id}/audio`, 'GET'],
    [`/recordings/${recording.id}/transcript`, 'GET'],
    [`/recordings/${recording.id}/segments/0/retry`, 'POST'],
  ];
  for (const [route, method, body] of targets) {
    assert.equal((await call(API + route, method, body, { cookie: undefined })).status, 401, route);
    assert.equal((await call(API + route, method, body, { 'x-forwarded-for': '192.0.2.5' })).status, 403, route);
    assert.equal((await call(API + route, method, body, { origin: 'https://example.invalid' })).status, 403, route);
    assert.equal((await call(API + route, method, body, {}, '192.0.2.5')).status, 403, route);
  }
  assert.equal((await call(records, 'GET', undefined, { host: 'example.invalid' })).status, 403);
  assert.equal((await call(records, 'GET', undefined, { 'sec-fetch-site': 'same-site' })).status, 403);
  assert.equal((await call(records, 'GET', undefined, { cookie: undefined, authorization: 'fixture-api' })).status, 403);
  assert.equal((await call(records, 'POST', { text: 'fixture' }, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await call(`${path}/chunks/1`, 'PUT', Buffer.from('fixture'), { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await call(`${path}/audio`)).headers['cache-control'], 'private, no-store');
  assert.equal((await call(`${path}/audio`)).data.toString(), 'fixture audio');
  assert.equal(state.modelCalls, 0);
  await registerHost('web');
  assert.equal(routes.length, 0);
});

test('model work requires a confirmed model and rejects a fourth concurrent request', { timeout: 3000 }, async (t) => {
  const { call, model, state } = await fixture(t);
  const url = `${API}/translate`;
  const source = { text: 'fixture text', target: 'zh' };
  assert.equal((await call(url, 'POST', source)).status, 400);
  const gate = Promise.withResolvers();
  state.waitModel = gate.promise;
  t.after(gate.resolve);
  const running = Array.from({ length: 3 }, () => call(url, 'POST', { ...source, model }));
  while (state.modelCalls !== 3) await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await call(url, 'POST', { ...source, model })).status, 429);
  gate.resolve();
  assert.deepEqual((await Promise.all(running)).map((response) => response.status), [200, 200, 200]);
});

test('the guide uses the selected interface language independently of audio language', async (t) => {
  const { call } = await fixture(t);
  const { store, translate } = await bootClient(t, call, { uiLanguage: 'en', sourceLanguage: 'zh' });
  assert.equal(translate('help.title'), 'How to use Voice Notes');
  assert.equal(store.get().sourceLanguage, 'zh');
  store.set({ uiLanguage: 'zh' });
  assert.equal(translate('help.title'), '使用说明');
  assert.equal(store.get().sourceLanguage, 'zh');
});

test('private defaults do not carry legacy model consent into new dictation', async (t) => {
  const { call } = await fixture(t);
  const { store } = await bootClient(t, call, { targetLanguage: 'zh', editMode: true, reportMode: true });
  assert.equal(store.get().dictationHistory, false);
  assert.equal(store.get().translate, false);
  assert.equal(store.get().editMode, false);
  assert.equal(store.get().reportMode, false);
});

test('startup migrates POSIX file permissions and refuses symbolic links', { skip: process.platform === 'win32' }, async (t) => {
  const { call, dataRoot, registerHost } = await fixture(t);
  const root = join(dataRoot, 'recordings');
  const store = createRecordingStore(root);
  const original = await store.save({ text: 'fixture', audio: Buffer.alloc(64), mimeType: 'audio/webm' });
  const metadata = join(root, original.id + '.json');
  const audio = join(root, original.audioFile);
  await chmod(root, 0o755);
  await chmod(metadata, 0o644);
  await chmod(audio, 0o644);
  await registerHost();
  assert.equal((await stat(root)).mode & 0o777, 0o700);
  for (const path of [metadata, audio]) assert.equal((await stat(path)).mode & 0o777, 0o600);
  const outside = join(dataRoot, 'not-recorded.txt');
  await writeFile(outside, 'fixture outside recording directory', { mode: 0o644 });
  await rm(audio);
  await symlink(outside, audio);
  await registerHost();
  assert.equal((await call(`${API}/recordings/${original.id}/audio`)).status, 404);
  assert.equal((await stat(outside)).mode & 0o777, 0o644);
});

test('archive playback refuses a file linked to data outside the archive', async (t) => {
  const { call, dataRoot } = await fixture(t);
  const store = createRecordingStore(join(dataRoot, 'recordings'));
  const original = await store.save({ audio: Buffer.alloc(64), mimeType: 'audio/webm' });
  const saved = join(dataRoot, 'recordings', original.audioFile);
  const outside = join(dataRoot, 'outside.txt');
  await writeFile(outside, 'outside the archive');
  await rm(saved);
  await link(outside, saved);
  assert.equal((await call(`${API}/recordings/${original.id}/audio`)).status, 404);
  assert.equal(await readFile(outside, 'utf8'), 'outside the archive');
});

test('file import persists audio and timestamps and re-transcription keeps the earlier corrected entry', async (t) => {
  const { call, dataRoot, state } = await fixture(t);
  const { store, importAudio, importedMime } = await bootClient(t, call);
  const audio = new Blob(['fixture audio bytes'], { type: 'audio/flac' });
  const mimeType = importedMime({ name: 'Sample.FLAC' });
  assert.equal(mimeType, 'audio/flac');
  assert.equal(importedMime({ name: 'Sample.exe' }), null);
  const id = await importAudio(() => audio, { title: 'Imported test', mimeType, language: 'en', source: 'import' });
  const path = `${API}/recordings/${id}`;
  const { data } = await call(path);
  assert.equal(data.recording.status, 'complete');
  assert.equal(data.recording.title, 'Imported test');
  assert.deepEqual(data.recording.segments.map(({ start, end }) => [start, end]), [[0, 28], [28, 30]]);
  assert.equal((await call(`${path}/audio`)).data.toString(), 'fixture audio bytes');
  assert.equal((await call(`${path}/audio`)).headers['content-type'], 'audio/flac');
  await call(`${path}/segments/0`, 'PATCH', { correction: 'Earlier corrected text' });
  state.speechText = 'New transcript';
  const newId = await importAudio(() => audio, {
    title: 'Imported test (new transcription)', mimeType, language: 'zh', source: 'retranscription', reportKind: 'learning',
  });
  assert.notEqual(newId, id);
  const archives = await createRecordingStore(join(dataRoot, 'recordings')).list();
  assert.equal(archives.length, 2);
  const earlier = archives.find((item) => item.id === id);
  const newer = archives.find((item) => item.id === newId);
  assert.equal(earlier.segments[0].correction, 'Earlier corrected text');
  assert.equal(newer.segments[0].text, 'New transcript');
  assert.equal(newer.reportKind, 'learning');
  assert.deepEqual(state.speechCalls, ['en', 'en', 'zh', 'zh']);
  assert.equal(state.modelCalls, 0);
  assert.equal(store.get().importError, '');
});

test('cancelled imports resume in place after restart, including an interrupted last checkpoint', async (t) => {
  const { call, registerHost, state } = await fixture(t);
  let first;
  first = await bootClient(t, async (path, method, body) => {
    const result = await call(path, method, body);
    if (path.endsWith('/segments/0/retry?live=1')) first.cancelImport();
    return result;
  });
  const audio = new Blob(['original']);
  await first.importAudio(() => audio, { mimeType: 'audio/wav', source: 'import', language: 'en' });
  const { data: { recordings } } = await call(API + '/recordings?limit=10');
  assert.equal(recordings.length, 1);
  const [paused] = recordings;
  assert.equal(paused.status, 'interrupted');
  assert.equal(paused.importProgress.next, 0);
  assert.equal(paused.importProgress.expectedBytes, paused.size);
  assert.equal(paused.segmentCount, 1);
  await registerHost();
  const second = await bootClient(t, call, {}, { fetch: async (path) => {
    if (path === paused.audioUrl) return new Response((await call(path)).data);
  } });
  assert.equal(await second.resumeImport(paused), paused.id);
  const { data: { recording } } = await call(API + '/recordings/' + paused.id);
  assert.equal(recording.status, 'complete');
  assert.equal(recording.importProgress.next, 2);
  assert.equal(recording.pendingCount, 0);
  assert.deepEqual(recording.segments.map((part) => part.sequence), [0, 1]);
  assert.deepEqual(state.speechCalls, ['en', 'en']);
  assert.equal((await call(API + '/recordings?limit=10')).data.total, 1);
});

test('an incomplete imported source stays unavailable and cannot be marked complete', async (t) => {
  const { call } = await fixture(t);
  const input = { mimeType: 'audio/wav', source: 'import', importProgress: { total: 2, expectedBytes: 8 } };
  const { data: { recording } } = await call(API + '/recordings/live', 'POST', input);
  const path = API + '/recordings/' + recording.id;
  assert.equal((await call(path + '/chunks/0?duration=1', 'PUT', Buffer.from('part'))).status, 200);
  assert.equal((await call(path)).data.recording.audioUrl, null);
  assert.equal((await call(path + '/audio')).status, 409);
  assert.equal((await call(path + '/import-progress', 'PUT', { sequence: 0, skipped: true })).status, 409);
  assert.equal((await call(path, 'PATCH', { status: 'complete' })).status, 409);
  assert.equal((await call(path + '/chunks/1?duration=2', 'PUT', Buffer.from('tail!'))).status, 409);
  await call(path, 'PATCH', { status: 'interrupted' });
  assert.equal((await call(path)).data.recording.status, 'interrupted');
});

test('lecture uses longer pauses and keeps the snapshot and report template from the start of recording', async (t) => {
  const { call } = await fixture(t);
  let now = 10_000, tick;
  const { store, engine, begin, ingestSamples, finish } = await bootClient(t, call, { recordingScene: 'lecture' }, {
    Date: class extends Date { static now() { return now; } },
    setInterval(fn) { tick = fn; return 1; },
    clearInterval() { tick = undefined; },
  });
  await begin(null, undefined, false, 'studio');
  const id = engine.run.id;
  assert.equal(engine.run.meetingSpeakers, undefined);
  const input = new Float32Array(8000).fill(0.1);
  ingestSamples(input, engine.generation);
  store.set({ recordingScene: 'meeting' });
  now += 1500;
  tick();
  assert.equal(engine.segment.id, 0);
  now += 750;
  tick();
  assert.equal(engine.segment.id, 1);
  await finish('stop');
  const { data } = await call(`${API}/recordings/${id}`);
  assert.equal(data.recording.recordingScene, 'lecture');
  assert.equal(data.recording.reportKind, 'lecture');
});

test('self-study skips digitally silent blocks while preserving audio and recording timestamps', async (t) => {
  const { call, state } = await fixture(t);
  const samples = new Float32Array(30 * PCM_RATE);
  samples.fill(0.1, 28 * PCM_RATE);
  const { importAudio } = await bootClient(t, call, {}, {
    decodedAudio: { duration: 30, sampleRate: PCM_RATE, length: samples.length,
      numberOfChannels: 1, getChannelData: () => samples },
  });
  const audio = new Blob(['study fixture'], { type: 'audio/wav' });
  const id = await importAudio(() => audio, { mimeType: audio.type, language: 'en',
    source: 'import', recordingScene: 'self-study', reportKind: 'learning' });
  const { data: { recording } } = await call(`${API}/recordings/${id}`);
  assert.equal(recording.recordingScene, 'self-study');
  assert.equal(recording.duration, 30);
  assert.deepEqual(recording.segments.map(({ start, end }) => [start, end]), [[28, 30]]);
  assert.equal((await call(`${API}/recordings/${id}/audio`)).data.toString(), 'study fixture');
  assert.deepEqual(state.speechCalls, ['en']);
});

test('reports honor the selected output language without a standalone model question route', async (t) => {
  const { call, model, state } = await fixture(t);
  const report = await call(`${API}/report`, 'POST', { text: 'Fixture', language: 'ja', model });
  assert.equal(report.status, 200);
  assert.equal(report.data.language, '日本語');
  assert.match(state.lastModelInput, /日本語/);
  const { data: { recording } } = await call(`${API}/recordings/live`, 'POST', {});
  assert.equal((await call(`${API}/recordings/${recording.id}/ask`, 'POST', {
    question: 'Fixture question', model,
  })).status, 404);
  assert.equal(state.modelCalls, 1);
});

test('the studio saves the template and language used to generate its report', { timeout: 3000 }, async (t) => {
  const { call, model } = await fixture(t);
  const { store, engine, begin, finish, ingestSamples } = await bootClient(t, call, {
    reportMode: true, reportKind: 'lecture', reportLanguage: 'ja',
    modelPermission: JSON.stringify([model.provider, model.model]),
  });
  await begin(null, undefined, false, 'studio');
  ingestSamples(new Float32Array(16000).fill(0.1), engine.generation);
  const path = API + '/recordings/' + engine.run.id;
  await finish('stop');
  await waitFor(store, (state) => Boolean(state.report || state.reportError));
  assert.equal(store.get().reportError, '');
  const { data: { recording } } = await call(path);
  assert.equal(recording.generatedReportKind, 'lecture');
  assert.equal(recording.generatedReportLanguage, 'ja');
  assert.equal(recording.reportStale, false);
});

test('transcript sharing confirms the active workspace before creating an unsent draft', async (t) => {
  const { call, state } = await fixture(t);
  const { openTranscriptDraft } = await bootClient(t, call);
  const events = [];
  const binding = {};
  let draft = 'Earlier draft';
  const services = {
    sessions: {
      list: { getSnapshot: () => ({ byId: {
        active: { updatedAt: 200, retainedBy: { mainView: 1 } },
        recent: { updatedAt: 400, retainedBy: {} },
      } }) },
      async create(options) {
        assert.equal(options.workspaceId, 'active-workspace');
        assert.equal(options.sessionId, undefined);
        events.push('create');
        return 'fresh-session';
      },
      async using(id, options, work) {
        assert.equal(id, 'fresh-session');
        assert.equal(options.source, 'controllerOperation');
        await work({ binding });
      },
    },
    conversation: { input: { requestDraftInitialization(target, options) {
      assert.equal(target, binding);
      assert.equal(options.whenDraftExists, 'keep');
      if (draft) return 'preserved';
      draft = options.prompt;
      events.push('draft');
      return 'applied';
    } } },
    workspace: { openSession(id) {
      assert.equal(id, 'fresh-session');
      events.push('open');
    } },
    workspaces: { list: { getSnapshot: () => ({ phase: 'ready', items: [
      { workspaceId: 'active-workspace', createdAt: new Date(200).toISOString(), sessionIds: ['active'] },
      { workspaceId: 'recent-workspace', createdAt: new Date(100).toISOString(), sessionIds: ['recent'] },
    ] }) } },
  };
  const tKey = (key, vars) => vars?.title ? `${key} ${vars.title}` : key;
  const chooseWorkspace = (items, initial) => {
    assert.equal(items.length, 2);
    assert.equal(initial, 'active-workspace');
    return initial;
  };
  const noWorkspace = { ...services, workspaces: { list: { getSnapshot: () => ({ phase: 'ready', items: [] }) } } };
  await assert.rejects(openTranscriptDraft(noWorkspace, { text: 'Selected line' }, tKey, chooseWorkspace), /share.workspaceRequired/);
  await openTranscriptDraft(services, { text: 'Cancelled draft' }, tKey, () => null);
  const noActive = { ...services, sessions: { ...services.sessions, list: { getSnapshot: () => ({ byId: {} }) } } };
  await openTranscriptDraft(noActive, { text: 'Cancelled draft' }, tKey, (items, initial) => {
    assert.equal(items.length, 2);
    assert.equal(initial, undefined);
    return null;
  });
  assert.deepEqual(events, []);
  await assert.rejects(openTranscriptDraft(services, { text: 'Selected line', title: 'Fixture title', excerpt: true }, tKey, chooseWorkspace));
  assert.equal(draft, 'Earlier draft');
  assert.deepEqual(events, ['create']);
  draft = '';
  await openTranscriptDraft(services, { text: 'Selected line', title: 'Fixture title', excerpt: true }, tKey, chooseWorkspace);
  assert.deepEqual(events, ['create', 'create', 'draft', 'open']);
  assert.match(draft, /Selected line/);
  assert.match(draft, /share.selectedIntro/);
  assert.equal(state.modelCalls, 0);
  draft = '';
  await openTranscriptDraft(services, { text: 'Full transcript', title: 'Fixture title' }, tKey, chooseWorkspace);
  assert.match(draft, /Full transcript/);
  assert.match(draft, /share.intro/);
});

test('the selection toolbar reads only selected transcript text inside the expanded card', async (t) => {
  const { call } = await fixture(t);
  const { readTranscriptSelection } = await bootClient(t, call);
  const region = {};
  const inside = { nodeType: 3, parentElement: { closest: () => region } };
  const outside = { nodeType: 3 };
  const root = {
    contains: (node) => node === inside || node === region,
    getBoundingClientRect: () => ({ top: 10, bottom: 100 }),
  };
  const selection = {
    anchorNode: inside, focusNode: inside, rangeCount: 1, isCollapsed: false,
    getRangeAt: () => ({ getBoundingClientRect: () => ({ left: 10, right: 20, top: 40, bottom: 50 }) }),
    toString: () => '  Partial transcript  ',
  };
  assert.equal(readTranscriptSelection(root, selection).text, 'Partial transcript');
  region.dataset = { meetingPrefix: '[0:23] Speaker 2: ' };
  assert.equal(readTranscriptSelection(root, selection).text, '[0:23] Speaker 2: Partial transcript');
  assert.equal(readTranscriptSelection(root, { ...selection, focusNode: outside }), null);
  assert.equal(readTranscriptSelection(root, { ...selection, isCollapsed: true }), null);
});


test('speaker boundaries preserve crosstalk, separate silence, and bound transcription input', () => {
  const plan = planTurns([
    { start: 39, end: 60, speaker: 8 },
    { start: 0, end: 3, speaker: 9 },
    { start: 2, end: 8, speaker: 8 },
    { start: 9, end: 69, speaker: 8 },
  ], 68 * PCM_RATE);
  assert.deepEqual(plan.speakers, [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(plan.turns.slice(0, 3).map((part) => [
    part.startFrame / PCM_RATE, part.endFrame / PCM_RATE, part.speakerId, part.overlap,
  ]), [[0, 2, 1, false], [2, 3, null, true], [3, 8, 2, false]]);
  assert.equal(plan.turns[3].startFrame, 9 * PCM_RATE);
  assert.equal(plan.turns.at(-1).endFrame, 68 * PCM_RATE);
  assert.ok(plan.turns.every((part) => part.endFrame - part.startFrame <= 28 * PCM_RATE));
});

test('speaker edits and failed replacements preserve the original recording and invalidate stale reports', async (t) => {
  const { call, dataRoot } = await fixture(t);
  const store = createRecordingStore(join(dataRoot, 'recordings'));
  const original = await store.save({ text: 'Original transcript', audio: wave(), duration: 1, mimeType: 'audio/wav' });
  const path = `${API}/recordings/${original.id}`;
  const meeting = `${path}/meeting`;
  await store.saveMeeting(original.id, {
    revision: 1, speakers: [{ id: 1 }, { id: 2 }],
    turns: [{ id: 1, start: 0.15, end: 0.95, speakerId: null, overlap: true, text: 'Raw speaker text' }],
  });
  assert.equal((await call(meeting, 'PATCH', { revision: 1, kind: 'turn', turnId: 1, speakerId: 3 })).status, 404);
  const rename = await call(meeting, 'PATCH', { revision: 1, kind: 'speaker', speakerId: 2, name: 'Reviewer' });
  assert.equal(rename.data.recording.meeting.revision, 2);
  assert.equal((await call(meeting, 'PATCH', { revision: 1, kind: 'turn', turnId: 1, speakerId: 2 })).status, 409);
  await call(path, 'PATCH', { report: 'Report at revision 2', meetingRevision: 2 });
  const edited = await call(meeting, 'PATCH', {
    revision: 2, kind: 'turn', turnId: 1, speakerId: 2, correction: 'Reviewed content',
  });
  assert.equal(edited.data.recording.meetingReportStale, true);
  assert.equal(edited.data.recording.meeting.turns[0].text, 'Raw speaker text');
  assert.equal(edited.data.recording.text, 'Original transcript');
  assert.equal((await call(`${path}/transcript?variant=meeting&locale=en`)).data.toString(),
    '[00:00:00] Reviewer: Reviewed content');
  const list = await call(`${API}/recordings?limit=10&q=Reviewed+content`);
  assert.equal(list.data.recordings[0].hasMeeting, true);
  assert.equal(list.data.recordings[0].meeting, undefined);
  const failed = await call(meeting + '?frames=16000&speakers=2&revision=3', 'POST', Buffer.alloc(8));
  assert.equal(failed.status, 400);
  assert.equal((await call(path)).data.recording.meeting.revision, 3);
  assert.equal((await call(`${path}/transcript`)).data.toString(), 'Original transcript');
  assert.equal((await call(path + '/audio')).data.length, wave().length);
});


test('multispeaker import sends bounded PCM only after the original audio is saved', async (t) => {
  const { call } = await fixture(t);
  const processing = [];
  const { store, importAudio } = await bootClient(t, async (url, method, body) => {
    if (url === `${API}/meeting-models`) {
      assert.equal(method ?? 'GET', 'GET');
      return { status: 200, data: { supported: true, ready: true } };
    }
    if (url.includes('/meeting?')) {
      assert.equal(method, 'POST');
      const endpoint = new URL(url, 'http://localhost');
      assert.equal(endpoint.searchParams.get('speakers'), '2');
      assert.equal(endpoint.searchParams.get('frames'), '480000');
      assert.equal(body.length, 960000);
      const path = endpoint.pathname.slice(0, -'/meeting'.length);
      const { data } = await call(path);
      assert.equal(data.recording.status, 'complete');
      assert.equal((await call(path + '/audio')).data.toString(), 'original bytes');
      processing.push(data.recording.id);
      return { status: 201, data };
    }
    return call(url, method, body);
  });

  const id = await importAudio(() => new Blob(['original bytes']), {
    title: 'Meeting fixture', mimeType: 'audio/wav', language: 'en', source: 'import', meetingSpeakers: 2,
  });
  await waitFor(store, ({ meetingJob }) => !!meetingJob && !meetingJob.active);
  assert.equal(store.get().meetingJob.phase, 'ready');
  assert.deepEqual(processing, [id]);
});


test('meeting check requires model confirmation, validates coverage and recomputes retained text', async (t) => {
  const { call, state, dataRoot, model } = await fixture(t);
  const store = createRecordingStore(join(dataRoot, 'recordings'));
  const text = '本次会议确认接口的部署时间和联调安排，测试负责人需要准备相应的案例。'.repeat(12);
  const meta = await store.save({ text, mimeType: 'audio/wav', audio: wave(), duration: 1 });
  const path = `${API}/recordings/${meta.id}/check`;
  const preview = await call(path);
  const { hash, units } = preview.data.source;
  assert.equal(preview.data.check, null);
  assert.equal(state.modelCalls, 0);
  const input = { sourceHash: hash, topic: '', language: 'zh' };
  assert.equal((await call(path, 'POST', input)).status, 400);
  assert.equal(state.modelCalls, 0);
  state.checkResult = () => '[]';
  assert.equal((await call(path, 'POST', { ...input, model })).status, 502);
  assert.equal((await call(path)).data.check, null);
  state.checkResult = (options) => JSON.stringify(JSON.parse(options.messages[0].content[0].text).classify
    .map((id) => ({ id, category: id === 1 ? 'repeat' : 'keep', reason: 'Synthetic explanation' })));
  const generated = await call(path, 'POST', { ...input, model });
  assert.equal(generated.status, 201);
  const result = generated.data.check;
  assert.equal(result.units[0].text, units[0].text);
  assert.ok(result.percent > 0);
  assert.equal(result.total, preview.data.source.chars);
  const patched = await call(path, 'PATCH', { analysisId: result.id, unitId: 1, retained: true });
  assert.equal(patched.data.check.percent, 0);
  assert.equal(patched.data.check.compact, text);
  assert.equal(state.modelCalls, 2, 'retaining a unit is local');
  state.checkResult = () => '[]';
  assert.equal((await call(path, 'POST', { ...input, model, analysisId: result.id, revision: patched.data.check.revision })).status, 502);
  assert.equal((await call(path)).data.check.id, result.id);
  assert.equal((await call(path)).data.check.units[0].retained, true);
  assert.equal((await call(`${API}/recordings?limit=10`)).data.recordings[0].check, undefined);
  await call(`${API}/recordings/${meta.id}`, 'PATCH', { correction: text + '更新后的结论。' });
  assert.equal((await call(path)).data.check.stale, true);
  assert.equal((await call(path)).data.check.percent, null);
  assert.equal((await call(path, 'PATCH', { analysisId: result.id, unitId: 1, retained: false })).status, 409);
  assert.equal((await call(path, 'POST', { ...input, model })).status, 409);
  assert.equal((await store.get(meta.id)).text, text);
});

test('meeting check never calls a model for short or pending transcripts', async (t) => {
  const { call, dataRoot, state, model } = await fixture(t);
  const store = createRecordingStore(join(dataRoot, 'recordings'));
  const short = await store.save({ text: 'Too short.' });
  const body = { sourceHash: checkSource(short).hash, topic: '', language: 'en', model };
  const result = await call(`${API}/recordings/${short.id}/check`, 'POST', body);
  assert.equal(result.status, 422);
  assert.equal(result.data.error.code, 'short');
  const { data: { recording } } = await call(`${API}/recordings/live`, 'POST', { language: 'en', mimeType: 'audio/webm' });
  const pending = await call(`${API}/recordings/${recording.id}/check`, 'POST', body);
  assert.equal(pending.status, 422);
  assert.equal(pending.data.error.code, 'pending');
  assert.equal(state.modelCalls, 0);
});

test('an in-flight analysis cannot overwrite changed source text or manual decisions', { timeout: 3000 }, async (t) => {
  const { call, dataRoot, state, model } = await fixture(t);
  const store = createRecordingStore(join(dataRoot, 'recordings'));
  const meta = await store.save({ text: '会议安排与测试确认。'.repeat(30) });
  const source = checkSource(meta);
  const path = `${API}/recordings/${meta.id}/check`;
  const input = { sourceHash: source.hash, topic: '', language: 'zh', model };
  state.checkResult = (options) => JSON.stringify(JSON.parse(options.messages[0].content[0].text).classify
    .map((id) => ({ id, category: 'repeat', reason: '合成测试：相同内容重复。' })));
  const original = (await call(path, 'POST', input)).data.check;
  const gate = Promise.withResolvers();
  state.waitModel = gate.promise;
  t.after(gate.resolve);
  const running = call(path, 'POST', { ...input, analysisId: original.id, revision: 0 });
  while (state.modelCalls !== 2) await new Promise((resolve) => setImmediate(resolve));
  await call(path, 'PATCH', { analysisId: original.id, unitId: 1, retained: true });
  gate.resolve();
  assert.equal((await running).status, 409);
  let saved = (await call(path)).data.check;
  assert.equal(saved.id, original.id);
  assert.equal(saved.units[0].retained, true);
  const sourceGate = Promise.withResolvers();
  state.waitModel = sourceGate.promise;
  t.after(sourceGate.resolve);
  const stale = call(path, 'POST', { ...input, analysisId: saved.id, revision: saved.revision });
  while (state.modelCalls !== 3) await new Promise((resolve) => setImmediate(resolve));
  await call(`${API}/recordings/${meta.id}`, 'PATCH', { correction: meta.text + '新增结论。' });
  sourceGate.resolve();
  assert.equal((await stale).status, 409);
  saved = (await call(path)).data.check;
  assert.equal(saved.id, original.id);
  assert.equal(saved.stale, true);
  assert.equal(saved.percent, null);
});


test('closing an active analysis aborts its model signal and preserves the saved result', { timeout: 3000 }, async (t) => {
  const { call, state, dataRoot, model } = await fixture(t);
  const meta = await createRecordingStore(join(dataRoot, 'recordings')).save({ text: '会议安排与测试确认。'.repeat(30) });
  const input = { sourceHash: checkSource(meta).hash, topic: '', language: 'zh', model };
  const path = `${API}/recordings/${meta.id}/check`;
  state.checkResult = (options) => JSON.stringify(JSON.parse(options.messages[0].content[0].text).classify
    .map((id) => ({ id, category: 'keep', reason: '合成测试。' })));
  const saved = (await call(path, 'POST', input)).data.check;
  const gate = Promise.withResolvers();
  state.waitModel = gate.promise;
  t.after(gate.resolve);
  const running = call(path, 'POST', { ...input, analysisId: saved.id, revision: saved.revision });
  while (state.modelCalls !== 2) await new Promise((resolve) => setImmediate(resolve));
  state.checkResponse.emit('close');
  assert.equal(state.modelSignal.aborted, true);
  gate.resolve();
  assert.ok((await running).status >= 400);
  assert.equal((await call(path)).data.check.id, saved.id);
});

test('analysis panels require consent; the dial and uncertain interpretations render correctly', async (t) => {
  const { call, state, dataRoot } = await fixture(t);
  const saved = await createRecordingStore(join(dataRoot, 'recordings')).save({ text: '会议安排与测试确认。'.repeat(80) });
  const slots = [], effects = [];
  let index = 0, approved = false;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = initial;
      return [slots[slot], (value) => { slots[slot] = typeof value === 'function' ? value(slots[slot]) : value; }];
    },
    useRef: (value) => ({ current: value }),
    useEffect: (effect) => effects.push(effect),
  };
  const voice = await bootClient(t, call, {}, { React, confirm: () => approved });
  const tLabel = voice.translate;
  const nodes = (node) => !node || typeof node !== 'object' ? []
    : [node, ...node.children.flatMap(nodes)];
  for (const percent of [0, 100, null]) {
    const tree = voice.CheckGauge({ percent, t: tLabel, state: 'waiting' });
    const needle = nodes(tree).find((node) => node.type === 'line');
    assert.equal(Boolean(needle), percent !== null);
    if (needle) assert.ok(Number.isFinite(needle.props.x2) && Number.isFinite(needle.props.y2));
  }
  for (const Component of [voice.MeetingCheck, voice.MeetingInterpretation]) {
    slots.length = 0; effects.length = 0;
    const render = () => {
      index = 0;
      return Component({ id: saved.id, t: tLabel, seek() {}, onChanged() {} });
    };
    render();
    const cleanup = effects.shift()();
    const deadline = Date.now() + 2000;
    while (!slots[0] && Date.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
    let tree = render();
    let generate = nodes(tree).find((node) => node.type === 'button' && node.children.includes('开始分析'));
    assert.equal(generate.props.disabled, false);
    await generate.props.onClick();
    assert.equal(state.modelCalls, 0);
    assert.equal(voice.store.get().checkJobs, 0);
    if (Component === voice.MeetingInterpretation) {
      assert.ok(nodes(tree).some((node) => node.children.includes('表达解读（潜台词）')));
      approved = true;
      state.checkResult = () => interpretationFixture('uncertain');
      nodes(tree).find((node) => node.type === 'select').props.onChange({ target: { value: 'en' } });
      tree = render();
      generate = nodes(tree).find((node) => node.type === 'button' && node.children.includes('开始分析'));
      await generate.props.onClick();
      tree = render();
      assert.equal(state.modelCalls, 1);
      assert.match(state.lastModelSystem, /English/);
      assert.ok(nodes(tree).some((node) => node.children.includes('无法判断')));
      assert.ok(nodes(tree).some((node) => node.type === 'a' && node.props.href.includes('format=txt')));
      assert.equal(voice.store.get().checkJobs, 0);
    }
    cleanup();
  }
});

const interpretationFixture = (status = 'possible') => JSON.stringify({ items: [{
  unitIds: [1], status, literal: '明确提出了测试安排。',
  possible: status === 'uncertain' ? null : '可能希望先核实范围，再确定时间。',
  alternatives: ['也可能只是按字面说明测试安排。'], uncertainty: '缺少后续确认内容。', question: '需要先确认哪些测试事项？',
}] });

test('interpretation requires consent, preserves quotes and other reports, and exports locally', async (t) => {
  const { call, dataRoot, model, state } = await fixture(t);
  const store = createRecordingStore(join(dataRoot, 'recordings'));
  const meta = await store.save({ text: '本次会议确认接口的部署时间和联调安排，测试负责人需要准备相应的案例。'.repeat(12), report: 'Existing factual notes' });
  const path = `${API}/recordings/${meta.id}/interpretation`;
  const preview = await call(path);
  assert.equal(preview.data.report, null);
  assert.equal(state.modelCalls, 0);
  const input = { sourceHash: preview.data.source.hash, topic: '', language: 'en' };
  assert.equal((await call(path, 'POST', input)).status, 400);
  assert.equal((await call(path, 'POST', { ...input, model: { provider: 'other', model: model.model } })).status, 409);
  assert.equal(state.modelCalls, 0);
  state.checkResult = () => interpretationFixture();
  const generated = await call(path, 'POST', { ...input, model });
  assert.equal(generated.status, 201);
  const report = generated.data.report;
  assert.equal(report.items[0].quote, preview.data.source.units[0].text);
  assert.equal(report.language, 'en');
  assert.match(state.lastModelSystem, /English/);
  const exported = await call(path + '?format=txt&locale=en');
  assert.equal(exported.status, 200);
  assert.match(exported.data.toString(), /Possible meaning \(inference\)/);
  assert.match(exported.data.toString(), /not verified intent or facts/);
  assert.equal(exported.headers['cache-control'], 'private, no-store');
  assert.equal(state.modelCalls, 1, 'reading or exporting a report does not call a model');
  assert.equal((await call(`${API}/recordings?limit=10`)).data.recordings[0].interpretation, undefined);
  assert.equal((await call(`${API}/recordings/${meta.id}`)).data.recording.interpretation, undefined);
  assert.equal((await store.get(meta.id)).report, 'Existing factual notes');
  assert.equal((await store.get(meta.id)).text, meta.text);
  state.checkResult = () => '{"items": [{"unitIds": [9999]}]}';
  assert.equal((await call(path, 'POST', { ...input, model, analysisId: report.id })).status, 502);
  assert.equal((await call(path)).data.report.id, report.id);
  state.checkResult = () => '{"items":[]}';
  const empty = await call(path, 'POST', { ...input, model, analysisId: report.id });
  assert.equal(empty.status, 201);
  assert.deepEqual(empty.data.report.items, []);
  await call(`${API}/recordings/${meta.id}`, 'PATCH', { correction: meta.text + '新增结论。' });
  assert.equal((await call(path)).data.report.stale, true);
  assert.equal((await call(path + '?format=txt')).status, 409);
  assert.equal((await call(path, 'POST', { ...input, model, analysisId: empty.data.report.id })).status, 409);
  await call(`${API}/recordings/${meta.id}`, 'DELETE');
  assert.equal((await call(path)).status, 404);
});

test('interpretation rejects short, incomplete and oversized text before any model call', async (t) => {
  const { call, dataRoot, model, state } = await fixture(t);
  const store = createRecordingStore(join(dataRoot, 'recordings'));
  for (const [text, code] of [['太短。', 'short'], ['字'.repeat(40_001), 'tooLong']]) {
    const saved = await store.save({ text });
    const result = await call(`${API}/recordings/${saved.id}/interpretation`, 'POST', { sourceHash: checkSource(saved).hash, model, topic: '', language: 'zh' });
    assert.equal(result.status, 422);
    assert.equal(result.data.error.code, code);
  }
  const { data: { recording } } = await call(`${API}/recordings/live`, 'POST', { language: 'en', mimeType: 'audio/webm' });
  const pending = await call(`${API}/recordings/${recording.id}/interpretation`, 'POST', { model });
  assert.equal(pending.data.error.code, 'pending');
  assert.equal(state.modelCalls, 0);
});

test('interpretation cancellation and competing replacements preserve the last saved report', { timeout: 3000 }, async (t) => {
  const { call, dataRoot, model, state } = await fixture(t);
  const saved = await createRecordingStore(join(dataRoot, 'recordings')).save({ text: '会议安排与测试确认。'.repeat(30) });
  const path = `${API}/recordings/${saved.id}/interpretation`;
  const input = { sourceHash: checkSource(saved).hash, model, topic: '', language: 'zh' };
  state.checkResult = () => interpretationFixture();
  const first = (await call(path, 'POST', input)).data.report;
  const gate = Promise.withResolvers();
  state.waitModel = gate.promise;
  t.after(gate.resolve);
  const canceled = call(path, 'POST', { ...input, analysisId: first.id });
  while (state.modelCalls !== 2) await new Promise((resolve) => setImmediate(resolve));
  state.interpretationResponse.emit('close');
  assert.equal(state.modelSignal.aborted, true);
  gate.resolve();
  assert.ok((await canceled).status >= 400);
  assert.equal((await call(path)).data.report.id, first.id);
  const concurrentGate = Promise.withResolvers();
  state.waitModel = concurrentGate.promise;
  t.after(concurrentGate.resolve);
  const pendingReplacements = [1, 2].map(() => call(path, 'POST', { ...input, analysisId: first.id }));
  while (state.modelCalls !== 4) await new Promise((resolve) => setImmediate(resolve));
  concurrentGate.resolve();
  const replacements = await Promise.all(pendingReplacements);
  assert.deepEqual(replacements.map((result) => result.status).sort(), [201, 409]);
  const current = (await call(path)).data.report;
  const changedGate = Promise.withResolvers();
  state.waitModel = changedGate.promise;
  t.after(changedGate.resolve);
  const changed = call(path, 'POST', { ...input, analysisId: current.id });
  while (state.modelCalls !== 5) await new Promise((resolve) => setImmediate(resolve));
  await call(`${API}/recordings/${saved.id}`, 'PATCH', { correction: saved.text + '修改的原话。' });
  changedGate.resolve();
  assert.equal((await changed).status, 409);
  assert.equal((await call(path)).data.report.id, current.id);
});

async function checkComputerAudio(t, { code = null, manual = !code, readFailure = false } = {}) {
  const { call, dataRoot, state } = await fixture(t);
  const empty = code === 'noSamples';
  const archive = createRecordingStore(join(dataRoot, 'recordings'));
  const pcm = Buffer.alloc(32000);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(4096, i);
  let controller, id, confirmations = 0, meetingStarts = 0;
  const json = (data) => ({ ok: true, status: 200, json: async () => ({ ok: true, ...data }) });
  const { store, begin, finish, engine } = await bootClient(t, call, {}, {
    forbidMicrophone: true,
    confirm: () => { confirmations++; return true; },
    async fetch(path, options) {
      if (path === `${API}/meeting-models`) {
        meetingStarts++;
        return json({ supported: false });
      }
      if (!path.startsWith(`${API}/system-audio`)) return;
      if (path.endsWith('/system-audio') && options.method === 'GET') return json({ ready: true });
      if (options.method === 'POST') {
        assert.equal(JSON.parse(options.body).confirmed, true);
        const recording = await archive.save({ live: true, source: 'system', systemPcm: true, mimeType: 'audio/wav', language: 'en' });
        id = recording.id;
        if (!empty) await archive.appendChunk(id, 0, pcm, 1);
        return json({ id: 'test-capture', recording, sampleRate: 16000 });
      }
      if (path.endsWith('/stream')) return { ok: true, body: new ReadableStream({
        start(value) {
          controller = value;
          if (!empty) { value.enqueue(pcm.subarray(0, 3)); value.enqueue(pcm.subarray(3)); }
        },
      }) };
      if (options.method === 'DELETE' && manual) controller.close();
      return json({ active: false, code, seconds: empty ? 0 : 1 });
    },
  });
  assert.equal(store.get().captureSource, 'microphone');
  store.set({ captureSource: 'system', recordingScene: code === 'limit' ? 'meeting' : 'auto' });
  await begin(null, null, false, 'studio');
  const expectedSamples = empty ? 0 : 16000;
  while (!controller || engine.pcmSamples < expectedSamples) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(engine.pcmSamples, expectedSamples); assert.equal(engine.capture.recorder, undefined);
  if (!manual) {
    if (readFailure) controller.error(new Error('Stream failed'));
    else controller.close();
    await waitFor(store, (s) => s.phase === 'result');
  } else {
    await finish('stop');
  }
  if (empty) assert.match(store.get().captureWarning, /未收到电脑声音/);
  else if (code === 'deviceChanged') assert.match(store.get().captureWarning, /输出设备已变化/);
  else if (readFailure) assert.match(store.get().captureWarning, /电脑声音录制失败/);
  else if (code === 'limit') assert.match(store.get().captureWarning, /60 分钟/);
  else assert.equal(store.get().captureWarning, '');
  assert.equal(confirmations, 1);
  assert.equal(store.get().phase, 'result');
  const recording = await archive.get(id);
  assert.equal(recording.status, readFailure || (code && code !== 'limit') ? 'interrupted' : 'complete');
  assert.equal(meetingStarts, Number(code === 'limit' && !readFailure));
  if (code === 'limit' && !readFailure) assert.equal(recording.duration, 1);
  assert.equal(recording.text, empty ? '' : 'Raw model output');
  if (empty) {
    assert.equal(store.get().archiveStage, 'empty');
    assert.equal(store.get().savedNotice, '');
  }
  assert.equal(state.modelCalls, 0);
}

test('computer audio streams odd byte boundaries without opening a microphone', { timeout: 4000 },
  (t) => checkComputerAudio(t));
test('computer audio device changes stop capture and preserve audio and transcription', { timeout: 4000 },
  (t) => checkComputerAudio(t, { code: 'deviceChanged' }));
test('computer audio with no samples reports an empty recording', { timeout: 4000 },
  (t) => checkComputerAudio(t, { code: 'noSamples' }));
test('the computer audio limit completes recording and starts speaker analysis', { timeout: 4000 },
  (t) => checkComputerAudio(t, { code: 'limit' }));
test('manual stop racing the computer audio limit also completes recording', { timeout: 4000 },
  (t) => checkComputerAudio(t, { code: 'limit', manual: true }));
test('a failed PCM stream at the limit still marks the recording interrupted', { timeout: 4000 },
  (t) => checkComputerAudio(t, { code: 'limit', readFailure: true }));

test('computer audio session URLs reach the plugin under Harness prefix matching', async (t) => {
  const { call } = await fixture(t);
  const session = `${API}/system-audio/00000000-0000-0000-0000-000000000000`;
  for (const [path, method] of [[session, 'GET'], [session + '/stream', 'GET'], [session, 'DELETE']]) {
    const { status, data } = await call(path, method);
    assert.equal(status, 404);
    assert.equal(data.error.code, 'missingSession');
  }
});

test('learning notes honor language and require selected-model confirmation for both partial and merged reports', async (t) => {
  const { call, model, state } = await fixture(t);
  assert.equal((await call(`${API}/report`, 'POST', { kind: 'learning', text: 'Quote', language: 'en' })).status, 400);
  assert.equal(state.modelCalls, 0);
  for (const mode of ['part', 'merge']) {
    assert.equal((await call(`${API}/report`, 'POST', { kind: 'learning', text: 'Source only', language: 'en', model, mode })).status, 200);
    assert.match(state.lastModelInput, /learning notes in English/);
    assert.match(state.lastModelInput, /Review Questions/);
    assert.match(state.lastModelInput, /Only use supplied facts/);
    assert.equal((await call(`${API}/report`, 'POST', { kind: 'lecture', text: '[00:28] Sample', language: 'en', model, mode })).status, 200);
    assert.match(state.lastModelInput, /chronological lecture notes in English/);
    assert.match(state.lastModelInput, /\[00:28\] Sample/);
  }
  assert.equal((await call(`${API}/system-audio`, 'POST', { confirmed: false, language: 'en' })).status, 400);
  assert.equal((await call(`${API}/system-audio/not-a-session`, 'DELETE')).status, 404);
});

test('computer audio confirmation discloses enabled model processing and cancel does not start capture', async (t) => {
  const { call, model, state } = await fixture(t);
  let confirmation = '', nativeRequests = 0;
  const { store, begin, engine } = await bootClient(t, call, {
    modelPermission: JSON.stringify([model.provider, model.model]), reportMode: true,
  }, {
    forbidMicrophone: true,
    confirm: (message) => { confirmation = message; return false; },
    fetch(path) { if (path.includes('/system-audio')) nativeRequests++; },
  });
  store.set({ captureSource: 'system' });
  await begin(null, null, false, 'studio');
  assert.match(confirmation, /test-provider/); assert.match(confirmation, /test-model/);
  assert.match(confirmation, /转写文字发送/);
  assert.equal(store.get().phase, 'idle'); assert.equal(engine.capture, null);
  assert.equal(nativeRequests, 0); assert.equal(state.modelCalls, 0);
});

test('cross-segment sharing excludes folded original wording but includes it when opened', async (t) => {
  const { call } = await fixture(t);
  const { readTranscriptSelection } = await bootClient(t, call);
  let closed = true;
  const details = { children: [] };
  const block = (text, folded = false) => ({
    text, closest: (selector) => folded && closed && selector.startsWith('details') ? details : null,
  });
  const first = block('Blue apples'), original = block('Red apples', true), last = block('Green pears');
  const blocks = [first, original, last];
  const bounds = { left: 10, right: 50, top: 20, bottom: 40 };
  const root = {
    contains: () => true, querySelectorAll: () => blocks, getBoundingClientRect: () => bounds,
  };
  const selection = {
    anchorNode: { nodeType: 3, parentElement: { closest: () => first } },
    focusNode: { nodeType: 3, parentElement: { closest: () => last } },
    rangeCount: 1, isCollapsed: false,
    getRangeAt: () => ({
      intersectsNode: () => true, getBoundingClientRect: () => bounds,
      cloneRange: () => {
        let selected;
        return { selectNodeContents: (node) => { selected = node; }, compareBoundaryPoints: () => 0, toString: () => selected.text };
      },
    }),
  };
  assert.equal(readTranscriptSelection(root, selection).text, 'Blue apples\nGreen pears');
  closed = false;
  assert.equal(readTranscriptSelection(root, selection).text, 'Blue apples\nRed apples\nGreen pears');
});

test('microphone initialization failure releases the acquired track', async (t) => {
  const { call } = await fixture(t);
  let stopped = 0;
  const { begin, store } = await bootClient(t, call, {}, {
    microphone: { getTracks: () => [{ stop: () => { stopped++; } }] },
    AudioContext: class { state = 'suspended'; async resume() { throw new Error('Initialization failed'); } },
  });
  await begin(null, undefined, false, 'studio');
  assert.equal(store.get().phase, 'error');
  assert.equal(stopped, 1);
});

test('a custom recording title survives transcription updates and is searchable', async (t) => {
  const { call } = await fixture(t);
  const { data: { recording } } = await call(API + '/recordings/live', 'POST', { mimeType: 'audio/webm' });
  const path = API + '/recordings/' + recording.id;
  const renamed = await call(path, 'PATCH', { title: '  Lecture title  ' });
  assert.equal(renamed.data.recording.customTitle, true);
  assert.equal((await call(path + '/segments/0?start=0&end=1', 'PUT', wave())).status, 200);
  assert.equal((await call(path + '/segments/0/retry?live=1', 'POST')).data.segment.state, 'ready');
  const results = await call(API + '/recordings?q=Lecture%20title');
  assert.equal(results.data.recordings.length, 1);
  assert.equal(results.data.recordings[0].title, 'Lecture title');
  assert.equal(results.data.recordings[0].customTitle, true);
});

test('reports become stale after correction and stale work cannot overwrite them', async (t) => {
  const { call } = await fixture(t);
  const { data: { recording: { id } } } = await call(API + '/recordings', 'POST', { text: 'Friday', report: 'Deliver Friday' });
  const path = API + '/recordings/' + id;
  const before = (await call(path)).data.recording;
  const corrected = (await call(path, 'PATCH', { correction: 'Monday' })).data.recording;
  assert.equal(corrected.reportStale, true);
  await call(path, 'PATCH', { reportKind: 'learning' });
  assert.equal((await call(path)).data.recording.reportKind, 'learning');
  assert.notEqual(corrected.reportSource, before.reportSource);
  assert.equal((await call(path, 'PATCH', { report: 'Late Friday result', reportSource: before.reportSource })).status, 409);
  assert.equal((await call(path)).data.recording.report, 'Deliver Friday');
  const updated = (await call(path, 'PATCH', {
    report: 'Deliver Monday', reportKind: 'learning', reportSource: corrected.reportSource,
  })).data.recording;
  assert.equal(updated.reportStale, false);
  assert.equal(updated.reportKind, 'learning');
  assert.equal((await call(path, 'PATCH', { correction: 'Tuesday' })).data.recording.reportStale, true);
});

test('history search returns the matching source and context beyond the preview', async (t) => {
  const { call, dataRoot } = await fixture(t);
  const store = createRecordingStore(join(dataRoot, 'recordings'));
  const item = await store.save({ title: 'Synthetic class', text: 'Earlier material. '.repeat(60) + 'Deep-ocean topic',
    report: 'Report-only detail: seawater salinity', translation: '译文里有浮游生物。' });
  await store.update(item.id, { correction: '校对稿中的海水温度。' });
  for (const [q, source] of [['salinity', 'report'], ['浮游生物', 'translation'], ['海水温度', 'transcript'], ['Deep-ocean', 'original']]) {
    const result = await call(`${API}/recordings?limit=25&q=${encodeURIComponent(q)}`);
    assert.equal(result.status, 200);
    assert.equal(result.data.total, 1);
    const match = result.data.recordings[0].searchMatch;
    assert.equal(match.source, source);
    assert.ok(match.snippet.includes(q));
    assert.ok(match.snippet.length <= q.length + 162);
    assert.equal((await store.get(item.id)).searchMatch, undefined);
  }
});

test('automatic report language follows explicit input and lets the model identify unknown languages', async (t) => {
  const { call, state, model } = await fixture(t);
  const { resolveReportLanguage } = await bootClient(t, call);
  assert.equal(resolveReportLanguage('auto', 'yue'), 'yue');
  assert.equal(resolveReportLanguage('auto', 'en'), 'en');
  assert.equal(resolveReportLanguage('de', 'en'), 'de');
  assert.equal(resolveReportLanguage('auto', 'auto'), 'auto');
  state.checkResult = () => '<!-- voice-notes-language: fr -->\n# Notes\nLa réunion commence.';
  const result = await call(API + '/report', 'POST', { text: 'La réunion commence.', language: 'auto', model });
  assert.equal(result.status, 200);
  assert.equal(result.data.languageCode, 'fr');
  assert.equal(result.data.report, '# Notes\nLa réunion commence.');
  assert.match(state.lastModelSystem, /predominant transcript language/);
  state.checkResult = () => '# Notes sans métadonnées';
  const unlabelled = await call(API + '/report', 'POST', { text: 'Bonjour.', language: 'auto', model });
  assert.equal(unlabelled.data.languageCode, undefined);
  assert.equal(unlabelled.data.report, '# Notes sans métadonnées');
});

test('report playback links accept only timestamps present in the original transcript', async (t) => {
  const React = { createElement: (type, props, ...children) => ({ type, props, children }) };
  const { ReportBody } = await bootClient(t, undefined, {}, { React });
  const played = [];
  const tree = ReportBody({ text: '# Ocean\n- **Definition [0:28]**\nExample [0:29]\nAnother [1:00:00]\nInvalid [0:99]',
    timestamps: [28.4, 3600], seek: (seconds) => played.push(seconds) });
  const buttons = [];
  function visit(node) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    if (node.type === 'button') buttons.push(node);
    visit(node.children);
  }
  visit(tree);
  assert.deepEqual(buttons.map((button) => button.children[0]), ['[0:28]', '[1:00:00]']);
  buttons.forEach((button) => button.props.onClick());
  assert.deepEqual(played, [28.4, 3600]);
});

test('the history copy action uses the corrected transcript and keeps an explicit original action', async (t) => {
  const { call } = await fixture(t);
  const raw = (await call(API + '/recordings', 'POST', { text: 'Name: Jon', title: 'Synthetic naming' })).data.recording;
  const corrected = (await call(API + '/recordings/' + raw.id, 'PATCH', { correction: 'Name: John' })).data.recording;
  let firstState = true;
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(value) {
      const current = firstState ? corrected : value;
      firstState = false;
      return [current, () => {}];
    },
    useRef: () => ({ current: null }),
    useEffect() {},
  };
  const { HistoryItem } = await bootClient(t, call, {}, { React });
  const values = [];
  const tree = HistoryItem({ item: corrected, t: (key) => key, query: '',
    copy: async (text) => values.push(text), onChanged() {} });
  const buttons = [];
  function visit(node) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    if (node.type === 'button') buttons.push(node);
    visit(node.children);
  }
  visit(tree);
  buttons.find((button) => button.children[0] === 'studio.copy').props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  buttons.find((button) => button.children[0] === 'history.copyOriginal').props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(values, ['Name: John', 'Name: Jon']);
});

test('search result actions open the report independently of transcript expansion', async (t) => {
  const { call } = await fixture(t);
  const recording = (await call(API + '/recordings', 'POST', {
    title: 'Synthetic lecture', text: 'Opening remarks', report: 'Salinity is discussed.',
  })).data.recording;
  const item = (await call(API + '/recordings?limit=25&q=salinity')).data.recordings[0];
  const state = [];
  let cursor = 0;
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const index = cursor++;
      if (!(index in state)) state[index] = index === 0 ? recording : initial;
      return [state[index], (value) => { state[index] = value; }];
    },
    useEffect() {}, useRef: () => ({ current: null }),
  };
  const { HistoryItem } = await bootClient(t, call, {}, { React });
  const render = () => {
    cursor = 0;
    return HistoryItem({ item, t: (key) => key, query: 'salinity', onChanged() {} });
  };
  function find(node, predicate) {
    if (Array.isArray(node)) return node.map((child) => find(child, predicate)).find(Boolean);
    if (!node || typeof node !== 'object') return undefined;
    return predicate(node) ? node : find(node.children, predicate);
  }
  const tree = render();
  find(tree, (node) => node.type === 'button' && node.children[0] === 'history.match.report').props.onClick();
  const opened = render();
  assert.ok(find(opened, (node) => node.type === 'section' && node.props['data-search-source'] === 'report'));
  assert.equal(find(opened, (node) => node.props?.['data-search-source'] === 'transcript'), undefined);
});

test('all sentences in a single preview survive revision and finalization', { timeout: 6000 }, async t => {
  const { store, replies, displayed } = await captionFixture(t);
  store.set({ phase: 'recording', captionMode: 'original', partialSegment: 0, partialText: '第一句。第二句。第三' });
  await displayed[0].promise;
  store.set({ partialText: '第一句。第二句。第三句' });
  store.set({ partialText: '', captionOriginal: { segment: 0, text: '第一句。第二句。第三句。', paused: true } });
  await displayed[2].promise;
  assert.deepEqual(replies.map(row => row.text), ['第一句。', '第二句。', '第三句。']);
});

test('an unpunctuated original is visible immediately and can receive a late bilingual revision', { timeout: 4000 }, async t => {
  const { store, replies, displayed } = await captionFixture(t);
  store.set({ phase: 'recording', captionMode: 'bilingual', translate: true, targetLanguage: 'en',
    captionOriginal: { segment: 0, text: '现在开始', paused: false } });
  await displayed[0].promise;
  assert.equal(replies[0].text, '现在开始');
  await new Promise(resolve => setTimeout(resolve, 1650));
  store.set({ captionTranslation: { segment: 0, target: 'en', text: 'Start now.' } });
  await displayed[1].promise;
  assert.equal(replies[1].text, '现在开始  ·  Start now.');
});

test('deletion is refused while recording, importing, or retrying a segment', async t => {
  const { call, state } = await fixture(t);
  const archive = API + '/recordings';
  const { data: { recording } } = await call(archive + '/live', 'POST', {});
  const path = archive + '/' + recording.id;
  assert.equal((await call(path, 'DELETE')).status, 409);
  assert.equal((await call(path + '/chunks/0?duration=1', 'PUT', Buffer.from('data'))).status, 200);
  await call(path + '/segments/0?start=0&end=1', 'PUT', wave());
  await call(path, 'PATCH', { status: 'complete' });
  const wait = Promise.withResolvers();
  state.wait = wait.promise;
  t.after(() => wait.resolve());
  const retry = call(path + '/segments/0/retry', 'POST');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await call(path, 'DELETE')).status, 409);
  wait.resolve();
  await retry;
  assert.equal((await call(path, 'DELETE')).status, 200);
  const imported = await call(archive + '/live', 'POST', { source: 'import', importProgress: { total: 1, expectedBytes: 4 } });
  const item = archive + '/' + imported.data.recording.id;
  await call(item + '/chunks/0?duration=1', 'PUT', Buffer.from('data'));
  await call(item, 'PATCH', { status: 'interrupted' });
  assert.equal((await call(item + '/resume', 'POST', {})).status, 200);
  assert.equal((await call(item + '/resume', 'POST', {})).status, 409);
  assert.equal((await call(item, 'DELETE')).status, 409);
});

test('cleanup requires confirmation and keeps orphaned audio, recent and nonempty recordings', async t => {
  const { call, dataRoot } = await fixture(t);
  const store = createRecordingStore(join(dataRoot, 'recordings'));
  const entries = [];
  for (let i = 0; i < 4; i++) {
    const item = await store.save({ live: true, text: i === 3 ? 'keep' : '' });
    entries.push(item.id);
    const meta = await store.update(item.id, { status: 'interrupted' });
    if (i !== 2) {
      meta.lastCaptureAt = Date.now() - 90000000;
      await writeFile(join(store.root, item.id + '.json'), JSON.stringify(meta));
    }
  }
  await writeFile(join(store.root, entries[1] + '.parts', 'recovery.wav'), wave());
  assert.equal((await call(API + '/cleanup', 'POST', {})).status, 400);
  const clean = () => call(API + '/cleanup', 'POST', { confirmed: true });
  assert.equal((await clean()).data.recordings, 1);
  assert.equal((await clean()).data.recordings, 0);
  await assert.rejects(store.get(entries[0]), { status: 404 });
  for (const id of entries.slice(1)) assert.equal((await store.get(id)).id, id);
});

test('pause excludes microphone samples and time, protects the archive, and preserves markers', async t => {
  const { call } = await fixture(t);
  let tick, now = 0, heartbeat;
  const track = Object.assign(new EventTarget(), { enabled: true, stop() {} });
  const voice = await bootClient(t, (...args) => {
    const response = call(...args);
    if (args[0].endsWith('/heartbeat')) heartbeat = response;
    return response;
  }, {}, {
    microphone: { getTracks: () => [track] },
    performance: { now: () => now }, setInterval(fn) { tick = fn; return 1; }, clearInterval() {},
  });
  const { begin, engine, store, togglePause, markMoment, ingestSamples, finish } = voice;
  await begin(null, null, false, 'studio');
  const path = API + '/recordings/' + engine.run.id;
  const samples = new Float32Array(16000).fill(0.1);
  now = 1000;
  ingestSamples(samples, engine.generation);
  await markMoment();
  assert.equal(store.get().markerCount, 1);
  await togglePause();
  assert.equal(track.enabled, false);
  assert.equal(engine.capture.recorder.state, 'paused');
  now += 32000;
  ingestSamples(samples, engine.generation);
  tick();
  await Promise.resolve();
  assert.equal((await heartbeat).status, 200);
  await markMoment();
  assert.equal(engine.pcmSamples, 16000);
  assert.equal(store.get().elapsed, 1);
  assert.equal((await call(path, 'DELETE')).status, 409);
  await togglePause();
  assert.equal(track.enabled, true);
  assert.equal(engine.capture.recorder.state, 'recording');
  tick();
  assert.equal(store.get().captureSignal, 'waiting');
  now += 1000;
  ingestSamples(samples, engine.generation);
  await togglePause();
  now += 9000;
  await finish('stop');
  const saved = (await call(path)).data.recording;
  assert.equal(saved.status, 'complete');
  assert.equal(saved.duration, 2);
  assert.deepEqual(saved.segments.map(s => [s.start, s.end]), [[0, 1], [1, 2]]);
  assert.deepEqual(saved.markers.map(m => m.seconds), [1]);
  const id = saved.markers[0].id;
  const edit = body => call(path + '/markers', 'PATCH', body);
  assert.equal((await edit({ kind: 'add', seconds: 2 })).status, 409);
  assert.equal((await edit({ kind: 'rename', id, label: 'a'.repeat(81) })).status, 400);
  assert.equal((await edit({ kind: 'rename', id, label: 'A\nB' })).data.markers[0].label, 'A B');
  assert.deepEqual((await edit({ kind: 'remove', id })).data.markers, []);
  assert.equal((await call(path + '/heartbeat', 'POST', {})).status, 409);
});

test('quality distinguishes low audio, clipping and silence without stopping', async t => {
  const { captureQuality } = await bootClient(t);
  const run = { lastFrameAt: 20000, captureStartedAt: 0 };
  assert.equal(captureQuality(run, 20000), 'silentMic');
  run.source = 'system';
  assert.equal(captureQuality(run, 20000), 'silentSystem');
  run.audibleAt = 19900;
  assert.equal(captureQuality(run, 20000), 'low');
  run.clippedAt = run.lastSignalAt = 20000;
  assert.equal(captureQuality(run, 20100), 'clipping');
  run.lastSignalAt = 22000;
  assert.equal(captureQuality(run, 22500), 'active');
});

test('default microphone changes warn, removal stops and releases the device listener', async t => {
  const { call } = await fixture(t);
  const track = Object.assign(new EventTarget(), { getSettings: () => ({ deviceId: 'usb' }), stop() {} });
  let inputs = ['usb', 'built-in'], change;
  const { store, begin } = await bootClient(t, call, {}, {
    microphone: { getTracks: () => [track] },
    devices: {
      enumerateDevices: async () => inputs.map(deviceId => ({ deviceId, kind: 'audioinput' })),
      addEventListener(name, fn) { assert.equal(name, 'devicechange'); change = fn; },
      removeEventListener(name, fn) { assert.equal(fn, change); change = null; },
    },
  });
  await begin(null, null, false, 'studio');
  inputs.reverse();
  await change();
  assert.match(store.get().deviceNotice, /麦克风/);
  inputs.pop();
  await change();
  await waitFor(store, s => s.phase === 'result');
  assert.ok(store.get().captureWarning);
  assert.equal(change, null);
});

test('history supports marker playback, adjustable speed and transcript following without stealing selection', async t => {
  const item = { id: 'test', text: 'A B', audioUrl: '/audio', status: 'complete',
    markers: [{ id: 'm', seconds: 1.2, label: 'Here' }],
    segments: [{ sequence: 0, start: 0, end: 1, state: 'ready', text: 'A' },
      { sequence: 1, start: 1, end: 3, state: 'ready', text: 'B' }] };
  const state = [], refs = [], effects = [];
  let cursor, r, selected = false;
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const i = cursor++;
      if (!(i in state)) state[i] = i === 0 ? item : initial;
      return [state[i], value => { state[i] = value; }];
    },
    useRef() { return refs[r++] ??= { current: null }; },
    useEffect(work) { effects.push(work); },
  };
  const { HistoryItem } = await bootClient(t, undefined, {}, {
    React, getSelection: () => ({ isCollapsed: !selected }),
  });
  function render() {
    cursor = r = effects.length = 0;
    const nodes = [];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== 'object') return;
      nodes.push(node);
      visit(node.children);
    }
    visit(HistoryItem({ item, t: key => key, query: '', onChanged() {} }));
    return predicate => nodes.find(predicate);
  }
  let find = render();
  const audio = { currentTime: 0, async play() {} };
  find(n => n.type === 'audio').props.ref.current = audio;
  find(n => n.type === 'button' && n.children[0] === 'history.expandTranscript').props.onClick();
  find(n => n.type === 'button' && n.children.includes(' · Here')).props.onClick();
  assert.equal(audio.currentTime, 1.2);
  find = render();
  const speed = find(n => n.type === 'select' && n.props.value === 1);
  speed.props.onChange({ target: { value: '1.5' } });
  assert.equal(audio.playbackRate, 1.5);
  const first = find(n => n.props?.className === 'vls-jump-text');
  selected = true;
  first.props.onClick({ detail: 1 });
  assert.equal(audio.currentTime, 1.2);
  selected = false;
  first.props.onClick({ detail: 1 });
  assert.equal(audio.currentTime, 0);
  audio.currentTime = 1.9;
  find(n => n.type === 'audio').props.onPlay({ currentTarget: audio });
  find = render();
  assert.equal(find(n => n.props?.['aria-current'] === 'true').props['data-sequence'], 1);
  const pane = { scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 100, height: 100 }),
    querySelector: () => ({ getBoundingClientRect: () => ({ top: 200, bottom: 220, height: 20 }) }) };
  find(n => n.props?.['data-search-source'] === 'transcript').props.ref.current = pane;
  const follow = () => effects.find(fn => fn.toString().includes('pane.scrollTop'))();
  follow();
  assert.equal(pane.scrollTop, 160);
  find(n => n.type === 'input' && n.props.type === 'checkbox').props.onChange({ target: { checked: false } });
  render();
  follow();
  assert.equal(pane.scrollTop, 160);
});

test('resuming captions skips pre-pause text and late revisions', { timeout: 3000 }, async t => {
  const { store, engine, replies, displayed, closed } = await captionFixture(t);
  store.set({ phase: 'recording', captionMode: 'original', partialSegment: 0, partialText: 'Before' });
  await displayed[0].promise;
  store.set({ paused: true });
  await closed.promise;
  engine.run = { captionStart: 1 };
  store.set({ paused: false, captionOriginal: { segment: 0, text: 'Old.' } });
  store.set({ captionOriginal: { segment: 0, text: 'Late.' }, partialSegment: 1, partialText: 'After' });
  await displayed[1].promise;
  assert.deepEqual(replies.map(row => row.text), ['Before', 'After']);
});

test('Harness auto selection cannot route audio to the cloud or change the plugin model', async t => {
  const { call, speech, state } = await fixture(t);
  const local = { id: 'sensevoice-local', location: 'host-local', preparation: { phase: 'ready' } };
  const remote = { id: 'deepseek-asr', location: 'cloud' };
  const selection = { mode: 'auto', providerId: remote.id };
  speech.snapshot = () => ({ providers: [remote, local], selection });
  speech.resolve = input => ({ ...input, provider: { info: input.providerId === local.id ? local : remote } });
  const status = await call(API + '/status');
  assert.equal(status.data.selection.providerId, local.id);
  assert.deepEqual(status.data.providers.map(p => p.id), [local.id]);
  const transcribe = () => call(API + '/transcribe', 'POST', { audioBase64: wave().toString('base64'), language: 'zh' });
  assert.equal((await transcribe()).status, 200);
  assert.equal((await call(API + '/prepare', 'POST', { providerId: remote.id })).status, 404);
  assert.equal((await call(API + '/cancel', 'POST', { providerId: remote.id })).status, 404);
  speech.resolve = input => ({ ...input, provider: { info: remote } });
  assert.equal((await transcribe()).status, 503);
  speech.snapshot = () => ({ providers: [remote], selection });
  assert.equal((await transcribe()).status, 503);
  assert.equal(selection.providerId, remote.id);
  assert.deepEqual(state.speechCalls, ['zh']);
});
