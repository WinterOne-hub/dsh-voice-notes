import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRecordingStore, reportSource, reportTemplateStale } from '../storage.js';

async function archive(t) {
  const root = await mkdtemp(join(tmpdir(), 'voice-notes-report-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return createRecordingStore(root);
}

test('changing a template preserves the saved report and rejects late generation results', async (t) => {
  const store = await archive(t);
  const recording = await store.save({ text: 'Class starts Monday', reportKind: 'lecture' });
  const generated = {
    report: 'Course schedule', generatedReportKind: 'lecture', generatedReportLanguage: 'en',
    expectedReportKind: 'lecture', reportSource: reportSource(recording),
  };
  await store.update(recording.id, generated);
  await store.update(recording.id, { reportKind: 'meeting' });
  await assert.rejects(store.update(recording.id, { ...generated, report: 'Late result' }), { status: 409 });
  const saved = await createRecordingStore(store.root).get(recording.id);
  assert.equal(saved.report, generated.report);
  assert.equal(saved.generatedReportKind, 'lecture');
  assert.equal(saved.generatedReportLanguage, 'en');
  assert.equal(saved.reportKind, 'meeting');
  assert.equal(reportTemplateStale(saved), true);
  assert.equal(reportTemplateStale(await store.update(recording.id, { reportKind: 'lecture' })), false);
});

test('old reports retain unknown provenance and support templates and older clients', async (t) => {
  const store = await archive(t);
  const recording = await store.save({ text: 'Topic', source: 'system', report: 'Old notes' });
  const changed = await store.update(recording.id, { reportKind: 'lecture' });
  assert.equal(changed.generatedReportKind, undefined);
  assert.equal(changed.generatedReportLanguage, undefined);
  assert.equal(reportTemplateStale(changed), true);
  assert.equal(changed.report, 'Old notes');
  await assert.rejects(store.update(recording.id, {
    expectedReportKind: null, generatedReportKind: 'learning', generatedReportLanguage: 'ja', report: 'Late notes',
  }), { status: 409 });
  assert.equal(reportTemplateStale(await store.update(recording.id, { reportKind: 'learning' })), false);
  const oldClient = await store.update(recording.id, { reportKind: 'lecture', report: 'New lecture notes' });
  assert.equal(oldClient.generatedReportKind, 'lecture');
  assert.equal(reportTemplateStale(oldClient), false);
  assert.equal(oldClient.generatedReportLanguage, undefined);
});
