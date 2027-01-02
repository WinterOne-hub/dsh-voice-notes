import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, mkdir, writeFile, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { EventEmitter, once } from 'node:events';
import { createHash } from 'node:crypto';
import { createSystemAudio, verifiedHelper } from '../system-audio.js';
import { createRecordingStore } from '../storage.js';
import { pcmWaveHeader, PCM_BYTES_PER_SECOND, SYSTEM_AUDIO_SECONDS } from '../pcm.js';
import pkg from '../package.json' with { type: 'json' };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'voice-system-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const recordings = createRecordingStore(join(root, 'recordings'));
  await recordings.initialize();
  return { root, recordings };
}
function response() {
  const chunks = [];
  const stream = new Writable({ write(chunk, _, done) { chunks.push(Buffer.from(chunk)); done(); } });
  stream.writeHead = (status, headers) => { stream.status = status; stream.headers = headers; };
  return { stream, bytes: () => Buffer.concat(chunks) };
}
const generator = `
let n = 0;
const timer = setInterval(() => { process.stdout.write(Buffer.alloc(640, 1)); if (++n === 150) { clearInterval(timer); process.exit(0); } }, 10);
process.stdin.once('data', () => { clearInterval(timer); process.exit(0); });
`;
test('computer audio requires confirmation, archives PCM, and stops without model or microphone access', async (t) => {
  const { recordings } = await fixture(t);
  const capture = createSystemAudio({ recordings, getHelper: async () => process.execPath, args: ['-e', generator] });
  t.after(() => capture.dispose());
  await assert.rejects(capture.start({}), { code: 'confirmation' });
  const session = await capture.start({ confirmed: true, language: 'en', recordingScene: 'self-study', reportKind: 'learning' });
  assert.equal(session.sampleRate, 16000);
  await assert.rejects(capture.start({ confirmed: true }), { code: 'busy' });
  const out = response(); capture.stream(session.id, out.stream);
  await new Promise((resolve) => setTimeout(resolve, 65));
  const ended = once(out.stream, 'finish');
  const stopped = await capture.stop(session.id); await ended;
  assert.equal(stopped.active, false); assert.equal(stopped.code, null);
  const meta = await recordings.get(session.recordingId);
  assert.equal(meta.source, 'system'); assert.equal(meta.systemPcm, true);
  assert.equal(meta.recordingScene, 'self-study');
  assert.equal(meta.reportKind, 'learning');
  assert.ok(meta.size > 0); assert.equal(out.bytes().length, meta.size);
  assert.equal(out.stream.headers['cache-control'], 'private, no-store, no-transform');
  const info = await recordings.audioStat(meta);
  const wave = Buffer.concat(await Array.fromAsync(recordings.audioStream(meta, { start: 0, end: info.size - 1 })));
  assert.deepEqual(wave.subarray(0, 44), pcmWaveHeader(meta.size));
  assert.deepEqual(wave.subarray(44), out.bytes());
  const range = Buffer.concat(await Array.fromAsync(recordings.audioStream(meta, { start: 39, end: 51 })));
  assert.deepEqual(range, wave.subarray(39, 52));
  const restarted = createRecordingStore(recordings.root); await restarted.initialize();
  assert.equal((await restarted.audioStat(await restarted.get(meta.id))).size, wave.length);
  assert.equal((await capture.stop(session.id)).active, false);
});
test('disconnect closes native input and preserves an interrupted archive', async (t) => {
  const { recordings } = await fixture(t);
  const capture = createSystemAudio({ recordings, getHelper: async () => process.execPath, args: ['-e', generator] });
  t.after(() => capture.dispose());
  const session = await capture.start({ confirmed: true });
  const out = response(); capture.stream(session.id, out.stream);
  out.stream.destroy();
  const stopped = await capture.stop(session.id);
  assert.equal(stopped.code, 'disconnected');
  assert.equal((await recordings.get(session.recordingId)).status, 'interrupted');
});

test('crossing the system PCM limit retains exactly the last complete sample', { timeout: 5000 }, async (t) => {
  const cap = SYSTEM_AUDIO_SECONDS * PCM_BYTES_PER_SECOND;
  const attached = Promise.withResolvers();
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stderr = new PassThrough();
  child.stdout = Readable.from((async function* () {
    yield Buffer.alloc(2);
    await attached.promise;
    const block = Buffer.alloc(1024 * 1024);
    let remaining = cap - 3;
    while (remaining > 0) {
      const size = Math.min(block.length, remaining);
      yield block.subarray(0, size);
      remaining -= size;
    }
    yield Buffer.from([0x7f, 0xaa, 0xbb]);
    child.emit('close', 0);
  })());
  let archived = 0, streamed = 0, lastByte;
  const record = { id: 'test' };
  const capture = createSystemAudio({
    recordings: {
      save: async () => record, get: async () => record,
      async appendChunk(_id, _sequence, bytes) { archived += bytes.length; lastByte = bytes.at(-1); },
    },
    getHelper: async () => 'synthetic', launch: () => child,
  });
  t.after(() => capture.dispose());
  const session = await capture.start({ confirmed: true });
  const response = new Writable({ write(bytes, _, done) { streamed += bytes.length; done(); } });
  response.writeHead = () => {};
  const finished = once(response, 'finish');
  capture.stream(session.id, response);
  attached.resolve();
  await finished;
  assert.equal(archived, cap);
  assert.equal(streamed, cap);
  assert.equal(lastByte, 0x7f);
  assert.equal(capture.snapshot(session.id).code, 'limit');
  assert.equal(capture.snapshot(session.id).seconds, SYSTEM_AUDIO_SECONDS);
});
test('native verification rejects missing, changed, unexpected or linked components', async (t) => {
  const { root } = await fixture(t);
  await assert.rejects(verifiedHelper('linux', 'x64', root), { code: 'unsupported' });
  await assert.rejects(verifiedHelper('win32', 'x64', root), { code: 'missing' });
  await mkdir(join(root, 'win32-x64'));
  const relative = 'win32-x64/system-audio.exe';
  await writeFile(join(root, relative), 'synthetic native fixture');
  const hash = createHash('sha256').update(await readFile(join(root, relative))).digest('hex');
  const manifest = { version: pkg.version, files: { [relative]: hash } };
  await writeFile(join(root, 'win32-x64.json'), JSON.stringify(manifest));
  assert.equal(await verifiedHelper('win32', 'x64', root), join(root, relative));
  await writeFile(join(root, relative), 'changed');
  await assert.rejects(verifiedHelper('win32', 'x64', root), { code: 'unverified' });
  if (process.platform !== 'win32') {
    await rm(join(root, relative));
    await writeFile(join(root, 'outside'), 'synthetic native fixture');
    await symlink(join(root, 'outside'), join(root, relative));
    await assert.rejects(verifiedHelper('win32', 'x64', root), { code: 'unverified' });
  }
  assert.throws(() => pcmWaveHeader(3)); assert.throws(() => pcmWaveHeader(3600 * 32000 + 2));
});

test('a device error leaves the final transcript writable while an attached client finishes', async (t) => {
  const { recordings } = await fixture(t);
  const script = `process.stdout.write(Buffer.alloc(32000)); setTimeout(() => { process.stderr.write('{"event":"error","code":"deviceChanged"}\\n'); process.exit(1); }, 80);`;
  const capture = createSystemAudio({ recordings, getHelper: async () => process.execPath, args: ['-e', script] });
  t.after(() => capture.dispose());
  const session = await capture.start({ confirmed: true });
  const out = response(), ended = once(out.stream, 'finish');
  capture.stream(session.id, out.stream); await ended;
  assert.equal(capture.snapshot(session.id).code, 'deviceChanged');
  assert.equal((await recordings.get(session.recordingId)).status, 'recording');
  await recordings.saveSegment(session.recordingId, 0, Buffer.concat([pcmWaveHeader(32000), Buffer.alloc(32000)]), { start: 0, end: 1, checkpoint: false });
  await recordings.update(session.recordingId, { status: 'interrupted' });
});

test('the built platform helper emits only synthetic PCM in self-test mode', async (t) => {
  let executable;
  try { executable = await verifiedHelper(); } catch (error) {
    if (error.code === 'missing' || error.code === 'unsupported') { t.skip('Build the native component to run its synthetic self-test'); return; }
    throw error;
  }
  const { recordings } = await fixture(t);
  const capture = createSystemAudio({ recordings, getHelper: async () => executable, args: ['--self-test'] });
  t.after(() => capture.dispose());
  const session = await capture.start({ confirmed: true });
  const out = response(), ended = once(out.stream, 'finish'); capture.stream(session.id, out.stream);
  await ended;
  assert.equal(out.bytes().length, 96000);
  assert.equal(capture.snapshot(session.id).code, null);
});

test('stalled capture stops and preserves audio even before the first full chunk', { timeout: 12_000 }, async (t) => {
  const { recordings } = await fixture(t);
  const script = 'process.stdout.write(Buffer.alloc(640)); process.stdin.resume(); process.stdin.once("end", () => process.exit(0));';
  const capture = createSystemAudio({ recordings, getHelper: async () => process.execPath, args: ['-e', script] });
  t.after(() => capture.dispose());
  const session = await capture.start({ confirmed: true });
  const out = response();
  const finished = once(out.stream, 'finish');
  capture.stream(session.id, out.stream);
  await finished;
  assert.equal(capture.snapshot(session.id).code, 'noSamples');
  assert.equal(capture.snapshot(session.id).active, false);
  assert.equal(out.bytes().length, 640);
  assert.equal((await recordings.get(session.recordingId)).size, 640);
});

test('system pause drops audio before streaming and storage, including split PCM samples', { timeout: 3000 }, async t => {
  const { recordings } = await fixture(t);
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  child.stdin.once('data', () => { child.stdout.end(); child.emit('close', 0); });
  const capture = createSystemAudio({ recordings, getHelper: async () => 'test', launch: () => child });
  t.after(() => capture.dispose());
  const opening = capture.start({ confirmed: true });
  child.stdout.write(Buffer.from([1, 2, 3]));
  const { id, recordingId } = await opening;
  const out = response();
  capture.stream(id, out.stream);
  assert.throws(() => capture.setPaused(id, 'true'));
  assert.equal(capture.setPaused(id, true).seconds, 2 / PCM_BYTES_PER_SECOND);
  child.stdout.write(Buffer.from([4, 5, 6, 7]));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(capture.setPaused(id, false).seconds, 2 / PCM_BYTES_PER_SECOND);
  child.stdout.write(Buffer.from([8, 9, 10]));
  capture.setPaused(id, true);
  child.stdout.write(Buffer.from([11, 12]));
  const stopped = await capture.stop(id);
  assert.equal(stopped.code, null);
  assert.equal(stopped.seconds, 4 / PCM_BYTES_PER_SECOND);
  assert.deepEqual(out.bytes(), Buffer.from([1, 2, 9, 10]));
  const meta = await recordings.get(recordingId);
  assert.equal(meta.size, 4);
  const stored = Buffer.concat(await Array.fromAsync(recordings.audioStream(meta, { start: 44, end: 47 })));
  assert.deepEqual(stored, out.bytes());
  assert.throws(() => capture.setPaused(id, false));
});
