// @ts-nocheck Synthetic fixtures ported from the attributed LMMS source.
import test from 'node:test';
import assert from 'node:assert/strict';
import { advise, analyze, clipCheck } from '../../vendor/lmms-mcp/audio.mjs';

const SR = 48000;
const N = SR * 2;
function sine(hz, n, amp = 0.5, ph = 0, off = 0) {
  return Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / SR + ph) + off);
}
const clamp = (x) => x.map((v) => Math.max(-1, Math.min(1, v)));
const EMPTY = { samplePeakDb: null, truePeakDb: null, clippedSamples: 0, clipRuns: 0, dcOffset: null, overs: false, clipped: false, dcWarning: false };
test('bad options throw RangeError', () => {
  const a = { sampleRate: SR, channels: [sine(1000, N)] };
  assert.throws(() => clipCheck({ sampleRate: 0, channels: [sine(1000, N)] }), RangeError);
  assert.throws(() => clipCheck(a, { oversample: 0 }), RangeError);
  assert.throws(() => clipCheck(a, { oversample: 2.5 }), RangeError);
  assert.throws(() => clipCheck(a, { clipThreshold: 0 }), RangeError);
});
test('no channels and silent stereo: EMPTY, no throw', () => {
  assert.deepEqual(clipCheck({ sampleRate: SR, channels: [] }), EMPTY);
  assert.deepEqual(clipCheck({ sampleRate: SR, channels: [new Float32Array(N), new Float32Array(N)] }), EMPTY);
});
test('clean -6 dB sine: no flags', () => {
  const x = sine(1000, N);
  assert.deepEqual(clipCheck({ sampleRate: SR, channels: [x, x] }),
    { samplePeakDb: -6, truePeakDb: -6, clippedSamples: 0, clipRuns: 0, dcOffset: 0, overs: false, clipped: false, dcWarning: false });
});
test('hard-clipped sine: clipped and overs', () => {
  const p = clipCheck({ sampleRate: SR, channels: [clamp(sine(1000, N, 2))] });
  assert.equal(p.samplePeakDb, 0);
  assert.ok(p.truePeakDb > 0, JSON.stringify(p));
  assert.equal(p.clipped, true);
  assert.equal(p.overs, true);
  assert.equal(p.clipRuns, 4000);
});
test('inter-sample peak: true peak above sample peak, oversample 1 disables it', () => {
  const x = sine(SR / 4, N, 0.9, Math.PI / 4);
  const p = clipCheck({ sampleRate: SR, channels: [x] });
  assert.equal(p.samplePeakDb, -3.9);
  assert.ok(p.truePeakDb >= -1.0 && p.truePeakDb <= -0.6, JSON.stringify(p));
  assert.equal(p.overs, true);
  assert.equal(p.clipped, false);
  assert.equal(clipCheck({ sampleRate: SR, channels: [x] }, { oversample: 1 }).truePeakDb, -3.9);
});
test('runs shorter than 3 samples do not count as clipping', () => {
  const s = new Float32Array(N);
  s[100] = 1; s[101] = 1; s[5000] = 1; s[5001] = 1; s[5002] = 1; s[5003] = 1;
  const p = clipCheck({ sampleRate: SR, channels: [s] });
  assert.equal(p.clippedSamples, 6);
  assert.equal(p.clipRuns, 1);
  assert.equal(p.clipped, true);
});
test('DC offset and unequal lengths', () => {
  const p = clipCheck({ sampleRate: SR, channels: [sine(1000, N, 0.3, 0, 0.05)] });
  assert.equal(p.dcOffset, 0.05);
  assert.equal(p.dcWarning, true);
  assert.equal(p.overs, false);
  const q = clipCheck({ sampleRate: SR, channels: [sine(1000, N), sine(1000, N / 2, 0.25)] });
  assert.equal(q.samplePeakDb, -6);
  assert.equal(q.dcWarning, false);
});

const clippingNote = 'The render hard-clips: lower the master or the limiter ceiling until no runs of clipped samples remain.';
const oversNote = "True peak is above -1 dBTP: set the limiter ceiling to -1 dBTP so streaming encoders don't distort it.";
const dcNote = 'The render carries DC offset: add a high-pass or DC filter on the master.';
const clipNotes = [clippingNote, oversNote, dcNote];
const reportOf = signal => analyze({ sampleRate: SR, frames: signal.length, channels: [signal] });

test('analyze: clean -6 dB sine has no clip flags or clip advice', () => {
  const report = reportOf(sine(1000, N));
  assert.deepEqual(report.clip,
    { samplePeakDb: -6, truePeakDb: -6, clippedSamples: 0, clipRuns: 0, dcOffset: 0, overs: false, clipped: false, dcWarning: false });
  assert.deepEqual(advise(report).filter(note => clipNotes.includes(note)), []);
});

test('analyze: hard-clipped sine advises about clipping and suppresses the overs advice', () => {
  const report = reportOf(clamp(sine(1000, N, 2)));
  assert.equal(report.clip.clipped, true);
  assert.equal(report.clip.overs, true);
  assert.deepEqual(advise(report).filter(note => clipNotes.includes(note)), [clippingNote]);
});

test('analyze: silence returns the empty clip block without clip advice', () => {
  const report = reportOf(new Float32Array(N));
  assert.deepEqual(report.clip, EMPTY);
  assert.deepEqual(advise(report).filter(note => clipNotes.includes(note)), []);
});
