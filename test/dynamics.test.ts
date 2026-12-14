// @ts-nocheck Synthetic fixtures ported from the attributed LMMS source.
import test from 'node:test';
import assert from 'node:assert/strict';
import { advise, analyze, dynamics } from '../../vendor/lmms-mcp/audio.mjs';
const SR = 48000;
const N = SR * 2;
function noise(seed, length, amp = 0.3) {
  const samples = new Float32Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    samples[i] = amp * (2 * (state / 4294967296) - 1);
  }
  return samples;
}

function sine(hz, length, amp = 0.5) {
  return Float32Array.from({ length }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / SR));
}

function cat(a, b) {
  const samples = new Float32Array(a.length + b.length);
  samples.set(a);
  samples.set(b, a.length);
  return samples;
}
const EMPTY = { peakDb: null, rmsDb: null, crestDb: null, rangeDb: null, windows: 0, squashed: false };
test('bad options throw RangeError', () => {
  const a = { sampleRate: SR, channels: [sine(1000, N)] };
  assert.throws(() => dynamics(a, { windowSec: 0 }), RangeError);
  assert.throws(() => dynamics(a, { windowSec: 1e-6 }), RangeError);
  assert.throws(() => dynamics({ sampleRate: 0, channels: [sine(1000, N)] }), RangeError);
});
test('no channels and silent stereo: nulls, no throw', () => {
  assert.deepEqual(dynamics({ sampleRate: SR, channels: [] }), EMPTY);
  assert.deepEqual(dynamics({ sampleRate: SR, channels: [new Float32Array(N), new Float32Array(N)] }), EMPTY);
});
test('steady sine: crest 3 dB, zero range, squashed', () => {
  const x = sine(1000, N);
  assert.deepEqual(dynamics({ sampleRate: SR, channels: [x, x] }),
    { peakDb: -6, rmsDb: -9, crestDb: 3, rangeDb: 0, windows: 5, squashed: true });
});
test('polarity-flipped stereo cancels in the mono fold', () => {
  const x = sine(1000, N);
  assert.deepEqual(dynamics({ sampleRate: SR, channels: [x, x.map((v) => -v)] }), EMPTY);
});
test('20 dB step: range 20, not squashed', () => {
  const x = cat(sine(1000, SR, 0.5), sine(1000, SR, 0.05));
  assert.deepEqual(dynamics({ sampleRate: SR, channels: [x, x] }, { windowSec: 0.25 }),
    { peakDb: -6, rmsDb: -12, crestDb: 6, rangeDb: 20, windows: 8, squashed: false });
});
test('near-silent tail is gated out', () => {
  const x = cat(sine(1000, SR, 0.5), sine(1000, SR, 0.00001));
  const p = dynamics({ sampleRate: SR, channels: [x] });
  assert.equal(p.windows, 3);
  assert.equal(p.rangeDb, 3);
});
test('uniform noise mono and unequal lengths', () => {
  const p = dynamics({ sampleRate: SR, channels: [noise(9, N)] });
  assert.ok(p.crestDb > 4.5 && p.crestDb < 5, JSON.stringify(p));
  assert.equal(p.windows, 5);
  assert.equal(p.squashed, true);
  const x = noise(3, N);
  assert.equal(dynamics({ sampleRate: SR, channels: [x, x.slice(0, N / 2)] }).windows, 2);
});

const warning = 'The mix is heavily compressed (low crest factor and little loudness movement): ease the bus limiter or let sections breathe.';
const reportOf = channels => analyze({ sampleRate: SR, frames: channels[0].length, channels });

test('analyze: steady sine triggers the compression advice once', () => {
  const signal = sine(1000, N);
  const report = reportOf([signal, signal]);
  assert.deepEqual(report.dynamics, { peakDb: -6, rmsDb: -9, crestDb: 3, rangeDb: 0, windows: 5, squashed: true });
  assert.equal(advise(report).filter(note => note === warning).length, 1);
});

test('analyze: a 20 dB step does not trigger compression advice', () => {
  const signal = cat(sine(1000, SR, 0.5), sine(1000, SR, 0.05));
  const report = reportOf([signal, signal]);
  assert.equal(report.dynamics.rangeDb, 20);
  assert.equal(report.dynamics.squashed, false);
  assert.ok(!advise(report).includes(warning));
});

test('analyze: silence returns the empty dynamics block without compression advice', () => {
  const signal = new Float32Array(N);
  const report = reportOf([signal, signal]);
  assert.deepEqual(report.dynamics, EMPTY);
  assert.ok(!advise(report).includes(warning));
});
