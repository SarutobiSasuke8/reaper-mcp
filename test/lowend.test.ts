// @ts-nocheck Synthetic fixtures ported from the attributed LMMS source.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lowEndMono } from '../../vendor/lmms-mcp/audio.mjs';
const SR = 48000;
function noise(seed, n, amp = 0.3) { const x = new Float32Array(n); let s = seed >>> 0;
  for (let i = 0; i < n; i++) { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; x[i] = amp * (2 * (s / 4294967296) - 1); } return x; }
function sine(hz, n, { amp = 0.5, phase = 0, sign = 1 } = {}) { const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = sign * amp * Math.sin(2 * Math.PI * hz * i / SR + phase); return x; }
const N = SR * 2;
test('bad cutoff or window throws RangeError', () => {
  const a = { sampleRate: SR, channels: [sine(60, N), sine(60, N)] };
  assert.throws(() => lowEndMono(a, { cutoff: 0 }), RangeError);
  assert.throws(() => lowEndMono(a, { cutoff: 24000 }), RangeError);
  assert.throws(() => lowEndMono(a, { window: 0 }), RangeError);
});
test('mono input and silent stereo: null measures, no throw', () => {
  assert.deepEqual(lowEndMono({ sampleRate: SR, channels: [sine(60, N)] }),
    { stereo: false, correlation: null, sideToMidDb: null, minWindowCorrelation: null, monoLowEnd: true });
  assert.deepEqual(lowEndMono({ sampleRate: SR, channels: [new Float32Array(N), new Float32Array(N)] }),
    { stereo: true, correlation: null, sideToMidDb: null, minWindowCorrelation: null, monoLowEnd: true });
});
test('identical 60 Hz bass: fully mono low end', () => {
  const p = lowEndMono({ sampleRate: SR, channels: [sine(60, N), sine(60, N)] });
  assert.equal(p.correlation, 1); assert.equal(p.sideToMidDb, -90);
  assert.equal(p.minWindowCorrelation, 1); assert.equal(p.monoLowEnd, true);
});
test('polarity-flipped bass: correlation -1, side only, not mono', () => {
  const p = lowEndMono({ sampleRate: SR, channels: [sine(60, N), sine(60, N, { sign: -1 })] });
  assert.equal(p.correlation, -1); assert.equal(p.sideToMidDb, 90); assert.equal(p.monoLowEnd, false);
});
test('wide hats over mono bass: low band stays mono, full band does not', () => {
  const l = sine(60, N), r = sine(60, N), hl = noise(1, N), hr = noise(2, N);
  for (let i = 0; i < N; i++) { l[i] += hl[i]; r[i] += hr[i]; }
  const low = lowEndMono({ sampleRate: SR, channels: [l, r] });
  assert.ok(low.correlation >= 0.9, String(low.correlation)); assert.equal(low.monoLowEnd, true);
  const full = lowEndMono({ sampleRate: SR, channels: [l, r] }, { cutoff: 20000 });
  assert.ok(full.correlation < 0.9, String(full.correlation));
});
test('90-degree phase offset: near-zero correlation, side about level with mid', () => {
  const p = lowEndMono({ sampleRate: SR, channels: [sine(60, N), sine(60, N, { phase: Math.PI / 2 })] });
  assert.ok(Math.abs(p.correlation) <= 0.05, String(p.correlation));
  assert.ok(Math.abs(p.sideToMidDb) <= 0.5, String(p.sideToMidDb)); assert.equal(p.monoLowEnd, false);
});
test('windowed minimum catches a section that flips polarity', () => {
  const l = sine(60, N), r = sine(60, N);
  for (let i = N / 2; i < N; i++) r[i] = -r[i];
  const p = lowEndMono({ sampleRate: SR, channels: [l, r] });
  assert.ok(Math.abs(p.correlation) <= 0.1, String(p.correlation));
  assert.ok(p.minWindowCorrelation <= -0.95, String(p.minWindowCorrelation)); assert.equal(p.monoLowEnd, false);
});

import { analyze, advise } from '../../vendor/lmms-mcp/audio.mjs';
const warning = 'The low end below 120 Hz is not mono-safe: centre the bass and kick or narrow the low band.';
const reportOf = channels => analyze({ sampleRate: SR, frames: channels[0].length, channels });
test('analyze: identical 60 Hz bass is mono-safe with no low-end note', () => {
  const report = reportOf([sine(60, N), sine(60, N)]);
  assert.equal(report.lowEnd.monoLowEnd, true);
  assert.ok(!advise(report).includes(warning));
});
test('analyze: polarity-flipped 60 Hz bass is unsafe with exact low-end note', () => {
  const report = reportOf([sine(60, N), sine(60, N, { sign: -1 })]);
  assert.equal(report.lowEnd.monoLowEnd, false);
  assert.equal(advise(report).filter(n => n === warning).length, 1);
});
test('analyze: mono input has lowEnd.stereo false with no throw or note', () => {
  const report = reportOf([sine(60, N)]);
  assert.equal(report.lowEnd.stereo, false);
  assert.ok(!advise(report).includes(warning));
});
test('low-end window rejects a sub-sample length rather than hanging', () => {
  assert.throws(() => lowEndMono({ sampleRate: SR, channels: [sine(60, N), sine(60, N)] }, { window: 1e-9 }), RangeError);
});
