export const STALE_RECORDING_MS = 25_000;

export function recordingStatus(meta, now = Date.now()) {
  if (meta.status === 'recording' && now - meta.lastCaptureAt > STALE_RECORDING_MS) {
    return 'interrupted';
  }
  return meta.status ?? 'complete';
}

export function reportPending(meta) {
  if (meta.importProgress?.next < meta.importProgress?.total || recordingStatus(meta) === 'recording') return true;
  return meta.meeting
    ? meta.meeting.turns.some((turn) => !String(turn.correction ?? turn.text ?? '').trim())
    : Boolean(meta.segments?.some((part) => part.state !== 'ready'));
}
