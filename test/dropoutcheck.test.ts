// @ts-nocheck Synthetic fixtures ported from the attributed LMMS source.
import test from 'node:test';
import assert from 'node:assert/strict';
import { advise, analyze, dropoutCheck } from '../../vendor/lmms-mcp/audio.mjs';

const SR = 48000;
function sine(frames, amplitude = 0.5) {
  return Float32Array.from({ length: frames }, (_, frame) => amplitude * Math.sin(2 * Math.PI * 1000 * frame / SR));
}

function cat(...parts) {
  const signal = new Float32Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    signal.set(part, offset);
    offset += part.length;
  }
  return signal;
}

function gap(frames, floor = 0) {
  return new Float32Array(frames).fill(floor);
}

const EMPTY = { gapCount: 0, longestGapSec: null, totalGapSec: 0, gaps: [], dropouts: false };
test('bad options throw RangeError', () => {
  const a = { sampleRate: SR, channels: [sine(SR)] };
  assert.throws(() => dropoutCheck({ sampleRate: 0, channels: [sine(SR)] }), RangeError);
  assert.throws(() => dropoutCheck(a, { gateDb: 0 }), RangeError);
  assert.throws(() => dropoutCheck(a, { minGapMs: 0 }), RangeError);
  assert.throws(() => dropoutCheck(a, { minGapMs: NaN }), RangeError);
  assert.throws(() => dropoutCheck(a, { maxGaps: 0 }), RangeError);
  assert.throws(() => dropoutCheck(a, { maxGaps: 1.5 }), RangeError);
});
test('no channels and silent stereo: EMPTY, no throw', () => {
  assert.deepEqual(dropoutCheck({ sampleRate: SR, channels: [] }), EMPTY);
  assert.deepEqual(dropoutCheck({ sampleRate: SR, channels: [gap(SR), gap(SR)] }), EMPTY);
});
test('lead and tail silence are not dropouts', () => {
  const x = cat(gap(SR), sine(2 * SR), gap(2 * SR));
  assert.deepEqual(dropoutCheck({ sampleRate: SR, channels: [x, x] }), EMPTY);
});
test('one mid-render gap is measured', () => {
  const x = cat(sine(SR), gap(SR / 4), sine(SR));
  assert.deepEqual(dropoutCheck({ sampleRate: SR, channels: [x] }),
    { gapCount: 1, longestGapSec: 0.25, totalGapSec: 0.25, gaps: [{ startSec: 1, durSec: 0.25 }], dropouts: true });
});
test('a gap shorter than minGapMs is ignored; a smaller minGapMs catches it', () => {
  const x = cat(sine(SR), gap(SR / 20), sine(SR));
  assert.deepEqual(dropoutCheck({ sampleRate: SR, channels: [x] }), EMPTY);
  const q = dropoutCheck({ sampleRate: SR, channels: [x] }, { minGapMs: 20 });
  assert.equal(q.gapCount, 1);
  assert.equal(q.longestGapSec, 0.05);
  assert.equal(q.dropouts, true);
});
test('maxGaps caps the list but not the count or total', () => {
  const parts = [sine(SR / 2)];
  for (let k = 0; k < 5; k++) parts.push(gap(SR / 5), sine(SR / 2));
  const p = dropoutCheck({ sampleRate: SR, channels: [cat(...parts)] }, { maxGaps: 2 });
  assert.equal(p.gapCount, 5);
  assert.equal(p.gaps.length, 2);
  assert.equal(p.totalGapSec, 1);
  assert.equal(p.longestGapSec, 0.2);
  assert.deepEqual(p.gaps[0], { startSec: 0.5, durSec: 0.2 });
});
test('max across channels, shortest channel, and the noise-floor gate', () => {
  const holed = cat(sine(SR), gap(SR / 2), sine(SR));
  assert.deepEqual(dropoutCheck({ sampleRate: SR, channels: [holed, sine(SR * 2.5)] }), EMPTY);
  assert.equal(dropoutCheck({ sampleRate: SR, channels: [holed, gap(SR * 5)] }).gapCount, 1);
  const hum = cat(sine(SR), gap(SR / 2, 0.0003), sine(SR));
  assert.equal(dropoutCheck({ sampleRate: SR, channels: [hum] }).gapCount, 1);
  assert.deepEqual(dropoutCheck({ sampleRate: SR, channels: [hum] }, { gateDb: -80 }), EMPTY);
});

const reportOf = signal => analyze({ sampleRate: SR, frames: signal.length, channels: [signal] });
const dropoutNotes = report => advise(report).filter(note => note.startsWith('The render drops out mid-track'));

test('analyze: half-second lead and tail silence do not trigger dropout advice', () => {
  const report = reportOf(cat(gap(SR / 2), sine(SR), gap(SR / 2)));
  assert.equal(report.dropouts.dropouts, false);
  assert.deepEqual(dropoutNotes(report), []);
});

test('analyze: a quarter-second interior gap is measured and included in advice', () => {
  const report = reportOf(cat(sine(SR), gap(SR / 4), sine(SR)));
  assert.equal(report.dropouts.gapCount, 1);
  assert.equal(report.dropouts.longestGapSec, 0.25);
  assert.deepEqual(dropoutNotes(report), [
    'The render drops out mid-track (1 gap(s), longest 0.25 s): check for muted buses, samples that stop early or render glitches.',
  ]);
});

test('analyze: silent audio returns empty dropout measurements without advice', () => {
  const report = reportOf(gap(SR));
  assert.deepEqual(report.dropouts, EMPTY);
  assert.deepEqual(dropoutNotes(report), []);
});
