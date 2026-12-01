import test from "node:test";
import assert from "node:assert/strict";
import { finishFindings, barSimilarity, type FinishTrack } from "../src/finish-rules.js";
import { checkAudio, checkFinishedPiece, finishCheckCapability, readSavedMidi } from "../src/finish-check.js";
import { lintTracks, type LiveNote } from "../src/lint.js";
import { capabilityCatalogue } from "../src/contract.js";
import type { Workspace } from "../src/workspace.js";
// @ts-ignore Source-attributed vendored JS.
import { encodeWav } from "../../vendor/lmms-mcp/audio.mjs";

const note = (startBeat: number, length: number, pitch: number, velocity = 80): LiveNote => ({ startBeat, endBeat: startBeat + length, pitch, velocity });
const options = { beatsPerBar: 4, bars: 16, bpm: 120 };
const rules = (tracks: FinishTrack[], extra: Partial<typeof options & { loop: boolean; endBeat: number }> = {}) =>
  finishFindings(tracks, { ...options, ...extra }).map((f) => f.rule);
// A two-feel bass (root on 1, fifth on 3) and a held chord in every bar.
const twoFeel = (bars: number, root = 41) => Array.from({ length: bars }, (_, b) => [note(b * 4, 1.5, root), note(b * 4 + 2, 1.5, root + 7)]).flat();
const chords = (bars: number, low = 52) => Array.from({ length: bars }, (_, b) => [low, low + 5, low + 8, low + 12].map((p) => note(b * 4, 3.5, p, 50))).flat();

test("a bass note above the lowest chord note is flagged; an octave doubling under the bass is not", () => {
  const bass = twoFeel(2);
  bass.push(note(8, 1.5, 57)); // A3 over a chord on E3
  const piano = chords(3);
  const found = finishFindings([{ name: "Bass", role: "bass", notes: bass }, { name: "Piano", role: "harmony", notes: piano }], options);
  const above = found.find((f) => f.rule === "bass.above-harmony")!;
  assert.deepEqual(above.bars, [2]);
  assert.match(above.message, /A3 over E3/);
  // The chord's lowest note is the bass pitch an octave down: a doubled root, not an inversion.
  const doubled = [note(0, 3.5, 40, 50), note(0, 3.5, 55, 50)];
  assert.ok(!rules([{ name: "Bass", role: "bass", notes: [note(0, 2, 52)] }, { name: "Piano", role: "harmony", notes: doubled }]).includes("bass.above-harmony"));
});

test("bass leaps over an octave are noted; an octave jump is not", () => {
  const leap = [note(0, 1, 53), note(1, 1, 57), note(2, 1, 40)]; // F3, A3, then E2: 17 semitones
  const found = finishFindings([{ name: "Bass", role: "bass", notes: leap }], options).find((f) => f.rule === "bass.leap")!;
  assert.match(found.message, /A3 to E2 \(17 semitones\)/);
  assert.ok(!rules([{ name: "Bass", role: "bass", notes: [note(0, 1, 41), note(1, 1, 53)] }]).includes("bass.leap"));
});

test("a later section copied from an earlier one is noted, with humanised timing still matching", () => {
  const melody = (b: number, shift = 0) => [60, 64, 67, 72].map((p, i) => note(b * 4 + i + shift, 0.9, p + b));
  const notes = Array.from({ length: 16 }, (_, b) => melody(b)).flat();
  // Bars 12-15 copy bars 0-3 with a little late timing.
  const copied = notes.filter((n) => n.startBeat < 48).concat(Array.from({ length: 4 }, (_, b) => melody(b, 0.08).map((n) => ({ ...n, startBeat: n.startBeat + 48, endBeat: n.endBeat + 48 }))).flat());
  const found = finishFindings([{ name: "Lead", role: "lead", notes: copied }], options).filter((f) => f.rule === "section.copied");
  assert.equal(found.length, 1);
  assert.deepEqual(found[0]!.bars, [12, 13, 14, 15]);
  assert.match(found[0]!.message, /Bars 12-15 repeat bars 0-3/);
  // Changing every other bar breaks the copy.
  const varied = copied.map((n) => (n.startBeat >= 48 && Math.floor(n.startBeat / 4) % 2 === 0 ? { ...n, pitch: n.pitch + 2 } : n));
  assert.ok(!rules([{ name: "Lead", role: "lead", notes: varied }]).includes("section.copied"));
  assert.equal(barSimilarity(new Map([["a", 1]]), new Map([["a", 1]])), 1);
  assert.equal(barSimilarity(new Map([["a", 1]]), new Map([["b", 1]])), 0);
});

test("one rhythm for a whole bass part is noted; a varied bass is not", () => {
  assert.ok(rules([{ name: "Bass", role: "bass", notes: twoFeel(16) }]).includes("rhythm.unvaried"));
  const walking = Array.from({ length: 16 }, (_, b) =>
    b % 2 ? [0, 1, 2, 3].map((i) => note(b * 4 + i, 0.9, 41 + i)) : b % 4 ? [note(b * 4, 1.5, 41), note(b * 4 + 2.5, 1, 48)] : [note(b * 4, 3, 41)]).flat();
  assert.ok(!rules([{ name: "Bass", role: "bass", notes: walking.concat(twoFeel(1).map((n) => ({ ...n, startBeat: n.startBeat + 0.5, endBeat: n.endBeat + 0.5 }))) }]).includes("rhythm.unvaried"));
  // Shorter pieces are not judged.
  assert.ok(!finishFindings([{ name: "Bass", role: "bass", notes: twoFeel(8) }], { ...options, bars: 8 }).some((f) => f.rule === "rhythm.unvaried"));
});

test("a fixed late offset is noted; early compensation and a real spread are not", () => {
  const late = twoFeel(16).map((n) => ({ ...n, startBeat: n.startBeat + 0.06, endBeat: n.endBeat + 0.06 })); // 30 ms at 120 BPM
  const found = finishFindings([{ name: "Bass", role: "bass", notes: late }], options).find((f) => f.rule === "timing.fixed-offset")!;
  assert.match(found.message, /30 ms late/);
  const early = twoFeel(16).map((n) => ({ ...n, startBeat: n.startBeat - 0.06 + 1e-9 }));
  assert.ok(!rules([{ name: "Bass", role: "bass", notes: early }]).includes("timing.fixed-offset"));
  const loose = twoFeel(16).map((n, i) => ({ ...n, startBeat: n.startBeat + [0.0, 0.08, 0.02, 0.12, -0.03][i % 5]! }));
  assert.ok(!rules([{ name: "Bass", role: "bass", notes: loose }]).includes("timing.fixed-offset"));
  // Without a tempo there are no milliseconds to judge.
  assert.ok(!finishFindings([{ name: "Bass", role: "bass", notes: late }], { beatsPerBar: 4, bars: 16 }).some((f) => f.rule === "timing.fixed-offset"));
});

test("dead air before the loop point and flat velocities are reported", () => {
  const tracks = [{ name: "Bass", role: "bass", notes: twoFeel(16).filter((n) => n.startBeat < 62) }];
  assert.ok(rules(tracks, { loop: true, endBeat: 64 }).includes("loop.gap"));
  assert.ok(!rules(tracks, { loop: false, endBeat: 64 }).includes("loop.gap"));
  assert.ok(!rules([{ name: "Bass", role: "bass", notes: twoFeel(16) }], { loop: true, endBeat: 64 }).includes("loop.gap"));
  assert.ok(rules(tracks).includes("dynamics.flat-velocity"));
  const shaped = twoFeel(16).map((n) => ({ ...n, velocity: n.startBeat >= 32 && n.startBeat < 48 ? 110 : 70 }));
  assert.ok(!rules([{ name: "Bass", role: "bass", notes: shaped }]).includes("dynamics.flat-velocity"));
});

test("live_lint_arrangement output carries the finish rules with the vendored ones", () => {
  const result = lintTracks([
    { index: 0, name: "Piano", notes: chords(16) },
    { index: 1, name: "Upright Bass", notes: twoFeel(16) },
  ], { bpm: 120 });
  assert.ok(result.findings.some((f) => f.rule === "rhythm.unvaried" && f.tracks[0]!.index === 1));
  assert.equal(result.counts.note, result.findings.filter((f) => f.severity === "note").length);
});

// A saved project like the ones agents write: an instrument plugin, no effects, MIDI as E rows.
const rpp = (fx = "") => `<REAPER_PROJECT 0.1 "7.0" 1
  TEMPO 120 4 4
  RENDER_RANGE 0 0 8 0 0
  <TRACK
    NAME "Upright Bass"
    <FXCHAIN
      SHOW 0
      <VST "VST3i: sfizz (SFZTools)" sfizz.vst3 0 "" 1110523426{E8FAB71815ED46E38B5983101E12993F} ""
        Ij4xQu5e7f4AAAAAAgAAAAEAAAAAAAAAAgAAAAAAAAAaAQAAAQAAAP//AAA=
      >
${fx}    >
    <ITEM
      POSITION 0.5
      LENGTH 4
      <SOURCE MIDI
        HASDATA 1 960 QN
        E 0 90 29 64
        E 960 80 29 00
        E 960 90 30 50
        E 1920 80 30 00
        E 0 b0 7b 00
      >
    >
  >
>
`;
const reverb = `      <VST "VST3: ReaVerbate (Cockos)" reaverbate.vst3 0 "" 0 ""
        AAAA
      >
`;

test("a saved project with third-party plugins is read: notes in beats, instruments, effects and the render end", () => {
  const saved = readSavedMidi(rpp());
  assert.equal(saved.bpm, 120);
  assert.equal(saved.endSeconds, 8);
  const [track] = saved.tracks;
  assert.deepEqual(track!.instruments, ["VST3i: sfizz (SFZTools)"]);
  assert.deepEqual(track!.effects, []);
  // POSITION 0.5 s at 120 BPM is beat 1.
  assert.deepEqual(track!.notes, [note(1, 1, 41, 100), note(3, 2, 48, 80)]);
  assert.deepEqual(readSavedMidi(rpp(reverb)).tracks[0]!.effects, ["VST3: ReaVerbate (Cockos)"]);
});

const sampleRate = 8000;
// Sections of a bass tone with a quieter mid tone, optionally with silence at the end.
function tone(seconds: number, { bass = 0.5, mid = 0.02, gains = [1], tail = 0 } = {}) {
  const frames = Math.round(seconds * sampleRate), ch = new Float32Array(frames);
  const playing = frames - Math.round(tail * sampleRate);
  for (let i = 0; i < playing; i++) {
    const gain = gains[Math.min(gains.length - 1, Math.floor((i / playing) * gains.length))]!;
    ch[i] = gain * (bass * Math.sin((2 * Math.PI * 100 * i) / sampleRate) + mid * Math.sin((2 * Math.PI * 1000 * i) / sampleRate));
  }
  return { sampleRate, frames, channels: [ch, Float32Array.from(ch)] };
}
const audioRules = (audio: ReturnType<typeof tone>, loop = true) =>
  checkAudio(audio, { loop, bpm: 120, beatsPerBar: 4, sectionBars: 4 }).findings.map((f) => f.rule);

test("the render check finds a silent seam, a buried mid band and flat sections", () => {
  // 32 bars at 120 BPM is 64 s.
  const bad = audioRules(tone(64, { tail: 1.5 }));
  assert.ok(bad.includes("loop.silent-seam"));
  assert.ok(bad.includes("mix.bass-over-mid"));
  assert.ok(bad.includes("dynamics.flat-sections"));
  const report = checkAudio(tone(64, { tail: 1.5 }), { loop: true, bpm: 120, beatsPerBar: 4, sectionBars: 4 });
  assert.equal(report.findings.find((f) => f.rule === "mix.bass-over-mid")!.severity, "error");
  assert.ok(Math.abs(report.measurements.trailingSilenceSeconds! - 1.5) < 0.01);
  // Balanced bands and a loud middle section pass.
  const good = audioRules(tone(64, { bass: 0.2, mid: 0.2, gains: [0.5, 0.5, 1, 1, 0.5, 0.5, 0.7, 0.7] }));
  assert.deepEqual(good.filter((r) => r !== "mix.dull"), []);
  // Silence at the end is not a problem when the piece is not a loop.
  assert.ok(!audioRules(tone(64, { tail: 1.5 }), false).includes("loop.silent-seam"));
  assert.deepEqual(audioRules({ sampleRate, frames: 800, channels: [new Float32Array(800)] }), ["render.silent"]);
});

test("check_finished_piece reads both files from the workspace and fails on errors", async () => {
  const files: Record<string, Buffer> = {
    "piece.rpp": Buffer.from(rpp()),
    "piece.wav": encodeWav(tone(8, { tail: 1 })),
  };
  const workspace = { read: async (p: string) => files[p] ?? assert.fail(`unexpected read ${p}`) } as unknown as Workspace;
  const result = await checkFinishedPiece(workspace, finishCheckCapability.schema.parse({ project: "piece.rpp", render: "piece.wav", loop: true }));
  assert.equal(result.pass, false);
  const found = result.findings.map((f) => f.rule);
  for (const rule of ["loop.silent-seam", "mix.bass-over-mid", "mix.no-effects", "loop.gap"]) assert.ok(found.includes(rule), rule);
  assert.equal(result.findings[0]!.severity, "error");
  assert.equal((result.project as any).bpm, 120);
  await assert.rejects(checkFinishedPiece(workspace, finishCheckCapability.schema.parse({})), /Pass project/);
  assert.throws(() => finishCheckCapability.schema.parse({ project: "piece.wav" }));
  const entry = capabilityCatalogue.find((c) => c.name === "check_finished_piece")!;
  assert.deepEqual([entry.maturity, entry.acceptance], ["experimental", "test/finish-check.test.ts"]);
});
