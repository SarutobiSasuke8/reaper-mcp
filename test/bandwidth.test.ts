// @ts-nocheck Synthetic fixtures ported from the attributed LMMS source.
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze, advise, bandWidth } from '../../vendor/lmms-mcp/audio.mjs';
const SR = 48000;
const N = SR * 2;

function noise(seed, n, amp = 0.3) {
  const x = new Float32Array(n);
  let state = seed >>> 0;
  for (let i = 0; i < n; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    x[i] = amp * (2 * (state / 4294967296) - 1);
  }
  return x;
}

function sine(hz, n, { amp = 0.5, phase = 0 } = {}) {
  return Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / SR + phase));
}

function add(...channels) {
  const mix = new Float32Array(channels[0].length);
  for (const channel of channels) {
    for (let i = 0; i < mix.length; i++) mix[i] += channel[i];
  }
  return mix;
}

test('bad crossovers throw RangeError', () => {
  const a = { sampleRate: SR, channels: [noise(1, N), noise(1, N)] };
  assert.throws(() => bandWidth(a, { lowCut: 0 }), RangeError);
  assert.throws(() => bandWidth(a, { lowCut: 4000, highCut: 4000 }), RangeError);
  assert.throws(() => bandWidth(a, { highCut: 24000 }), RangeError);
});
test('mono input and silent stereo: nulls, no throw', () => {
  assert.deepEqual(bandWidth({ sampleRate: SR, channels: [noise(1, N)] }),
    { stereo: false, low: null, mid: null, high: null, lowMono: true, widthRising: null });
  const e = { correlation: null, sideToMidDb: null };
  assert.deepEqual(bandWidth({ sampleRate: SR, channels: [new Float32Array(N), new Float32Array(N)] }),
    { stereo: true, low: e, mid: e, high: e, lowMono: true, widthRising: null });
});
test('identical channels: every band fully mono', () => {
  const x = noise(7, N);
  const p = bandWidth({ sampleRate: SR, channels: [x, x] });
  for (const b of [p.low, p.mid, p.high]) assert.deepEqual(b, { correlation: 1, sideToMidDb: -90 });
  assert.equal(p.lowMono, true);
  assert.equal(p.widthRising, true);
});
test('polarity-flipped channels: every band side only', () => {
  const x = noise(7, N);
  const p = bandWidth({ sampleRate: SR, channels: [x, x.map(v => -v)] });
  for (const b of [p.low, p.mid, p.high]) assert.deepEqual(b, { correlation: -1, sideToMidDb: 90 });
  assert.equal(p.lowMono, false);
  assert.equal(p.widthRising, true);
});
test('club-style mix: mono bass, wide top', () => {
  const bass = sine(55, N);
  const p = bandWidth({ sampleRate: SR, channels: [add(bass, noise(11, N, 0.2)), add(bass, noise(12, N, 0.2))] });
  assert.ok(p.low.correlation >= 0.9 && p.low.sideToMidDb <= -15, JSON.stringify(p.low));
  assert.ok(Math.abs(p.high.correlation) < 0.2, JSON.stringify(p.high));
  assert.ok(p.high.sideToMidDb > -3, JSON.stringify(p.high));
  assert.equal(p.lowMono, true);
  assert.equal(p.widthRising, true);
});
test('wide bass (quadrature 55 Hz): lowMono false', () => {
  const top = noise(5, N, 0.1);
  const p = bandWidth({ sampleRate: SR, channels: [add(sine(55, N), top), add(sine(55, N, { phase: Math.PI / 2 }), top)] });
  assert.ok(Math.abs(p.low.correlation) < 0.3, JSON.stringify(p.low));
  assert.equal(p.lowMono, false);
  assert.equal(p.widthRising, false);
});
test('unequal lengths use the shorter channel', () => {
  const x = noise(3, N);
  const p = bandWidth({ sampleRate: SR, channels: [x, x.slice(0, N / 2)] });
  assert.deepEqual(p.low, { correlation: 1, sideToMidDb: -90 });
  assert.equal(p.lowMono, true);
});

const warning = 'The stereo image does not widen with frequency: keep the bass narrow and push width into the highs.';
const lowEndWarning = 'The low end below 120 Hz is not mono-safe: centre the bass and kick or narrow the low band.';
const reportOf = channels => analyze({ sampleRate: SR, frames: channels[0].length, channels });

test('analyze: mono bass and wide noise increase stereo width without advice', () => {
  const bass = sine(55, N);
  const report = reportOf([add(bass, noise(11, N, 0.2)), add(bass, noise(12, N, 0.2))]);
  assert.equal(report.bandWidth.widthRising, true);
  assert.ok(!advise(report).includes(warning));
});

test('analyze: quadrature bass under shared noise triggers the width advice once', () => {
  const top = noise(5, N, 0.1);
  const report = reportOf([add(sine(55, N), top), add(sine(55, N, { phase: Math.PI / 2 }), top)]);
  assert.equal(report.bandWidth.widthRising, false);
  const notes = advise(report);
  assert.equal(notes.filter(note => note === warning).length, 1);
  assert.equal(notes.filter(note => note === lowEndWarning).length, 1);
});

test('analyze: mono input has no stereo-width advice', () => {
  const report = reportOf([sine(55, N)]);
  assert.equal(report.bandWidth.stereo, false);
  assert.ok(!advise(report).includes(warning));
});

test('analyze: keeps reporting at the 8 kHz Nyquist boundary', () => {
  const channel = Float32Array.from({ length: 8000 }, (_, i) => Math.sin(2 * Math.PI * 55 * i / 8000));
  const report = analyze({ sampleRate: 8000, frames: channel.length, channels: [channel, channel] });
  assert.equal(report.bandWidth.stereo, true);
  assert.equal(report.bandWidth.widthRising, null);
  assert.ok(!advise(report).includes(warning));
});
