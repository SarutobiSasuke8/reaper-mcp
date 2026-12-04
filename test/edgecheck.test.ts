// @ts-nocheck Synthetic fixtures ported from the attributed LMMS source.
import test from 'node:test';
import assert from 'node:assert/strict';
import { advise, analyze, edgeCheck } from '../../vendor/lmms-mcp/audio.mjs';

const SR = 48000;
const N = SR * 2;
function sine(n, amp = 0.5) {
  return Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * 1000 * i / SR));
}
function pad(signal, lead, tail, floor = 0) {
  const padded = new Float32Array(lead + signal.length + tail);
  padded.fill(floor, 0, lead);
  padded.set(signal, lead);
  return padded;
}
const EMPTY = { leadSilenceSec: null, tailSilenceSec: null, startLevelDb: null, endLevelDb: null, abruptStart: false, abruptEnd: false, padded: false };
test('bad options throw RangeError', () => {
  const a = { sampleRate: SR, channels: [sine(N)] };
  assert.throws(() => edgeCheck({ sampleRate: 0, channels: [sine(N)] }), RangeError);
  assert.throws(() => edgeCheck(a, { gateDb: 0 }), RangeError);
  assert.throws(() => edgeCheck(a, { edgeMs: 0 }), RangeError);
  assert.throws(() => edgeCheck(a, { edgeMs: NaN }), RangeError);
});
test('no channels and silent stereo: EMPTY, no throw', () => {
  assert.deepEqual(edgeCheck({ sampleRate: SR, channels: [] }), EMPTY);
  assert.deepEqual(edgeCheck({ sampleRate: SR, channels: [new Float32Array(N), new Float32Array(N)] }), EMPTY);
});
test('short silent lead and tail: measured, not padded, not abrupt', () => {
  const x = pad(sine(SR), SR / 2, SR);
  assert.deepEqual(edgeCheck({ sampleRate: SR, channels: [x, x] }),
    { leadSilenceSec: 0.5, tailSilenceSec: 1, startLevelDb: null, endLevelDb: null, abruptStart: false, abruptEnd: false, padded: false });
});
test('full-length sine: abrupt start and end at -6 dB', () => {
  assert.deepEqual(edgeCheck({ sampleRate: SR, channels: [sine(N)] }),
    { leadSilenceSec: 0, tailSilenceSec: 0, startLevelDb: -6, endLevelDb: -6, abruptStart: true, abruptEnd: true, padded: false });
});
test('long lead or tail silence sets padded', () => {
  const p = edgeCheck({ sampleRate: SR, channels: [pad(sine(SR), SR, 4 * SR)] });
  assert.equal(p.leadSilenceSec, 1);
  assert.equal(p.tailSilenceSec, 4);
  assert.equal(p.padded, true);
  assert.equal(p.abruptStart, false);
  assert.equal(edgeCheck({ sampleRate: SR, channels: [pad(sine(SR), 0, 0)] }).padded, false);
});
test('noise floor below the gate counts as silence; a lower gate hears it', () => {
  const x = pad(sine(SR), SR / 2, 0, 0.0003);
  const p = edgeCheck({ sampleRate: SR, channels: [x] });
  assert.equal(p.leadSilenceSec, 0.5);
  assert.equal(p.startLevelDb, -70.5);
  assert.equal(p.abruptStart, false);
  const q = edgeCheck({ sampleRate: SR, channels: [x] }, { gateDb: -80 });
  assert.equal(q.leadSilenceSec, 0);
  assert.equal(q.abruptStart, false);
});
test('max across channels and unequal lengths use the shortest channel', () => {
  const p = edgeCheck({ sampleRate: SR, channels: [new Float32Array(N), sine(N)] });
  assert.equal(p.leadSilenceSec, 0);
  assert.equal(p.abruptStart, true);
  const q = edgeCheck({ sampleRate: SR, channels: [pad(sine(SR), 0, SR), sine(N / 2)] }, { edgeMs: 1 });
  assert.equal(q.tailSilenceSec, 0);
  assert.equal(q.endLevelDb, -6);
  assert.equal(q.abruptEnd, true);
});

const abruptStartNote = "The render starts abruptly: add a short fade-in or trim to a zero crossing so it doesn't click.";
const abruptEndNote = 'The render ends abruptly: add a fade-out or let the tail ring out instead of cutting it off.';
const paddedNote = 'The render carries long dead air at the start or end: trim the silence before export.';
const edgeNotes = [abruptStartNote, abruptEndNote, paddedNote];
const reportOf = signal => analyze({ sampleRate: SR, frames: signal.length, channels: [signal] });

test('analyze: faded sine with a short silent lead and tail has no edge flags or advice', () => {
  const signal = sine(N);
  const fadeFrames = SR * 0.05;
  for (let frame = 0; frame < fadeFrames; frame++) {
    const gain = frame / fadeFrames;
    signal[frame] *= gain;
    signal[signal.length - 1 - frame] *= gain;
  }
  const report = reportOf(pad(signal, SR * 0.2, SR * 0.2));
  assert.deepEqual(report.edges, {
    leadSilenceSec: 0.2, tailSilenceSec: 0.2, startLevelDb: null, endLevelDb: null,
    abruptStart: false, abruptEnd: false, padded: false,
  });
  assert.deepEqual(advise(report).filter(note => edgeNotes.includes(note)), []);
});

test('analyze: full-length sine reports both abrupt edges without padding', () => {
  const report = reportOf(sine(N));
  assert.deepEqual(report.edges, {
    leadSilenceSec: 0, tailSilenceSec: 0, startLevelDb: -6, endLevelDb: -6,
    abruptStart: true, abruptEnd: true, padded: false,
  });
  assert.deepEqual(advise(report).filter(note => edgeNotes.includes(note)), [abruptStartNote, abruptEndNote]);
});

test('analyze: silent input produces the empty edge block without edge advice', () => {
  const report = reportOf(new Float32Array(N));
  assert.deepEqual(report.edges, EMPTY);
  assert.deepEqual(advise(report).filter(note => edgeNotes.includes(note)), []);
});
