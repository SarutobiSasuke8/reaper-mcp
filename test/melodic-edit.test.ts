import test from "node:test";
import assert from "node:assert/strict";
import { melodicEdit, editMelody } from "../src/melodic-edit.js";
const run = (a: unknown) => editMelody(melodicEdit.schema.parse(a));
const theme = [0, 2, 5, 8].map((beat, i) => ({
  beat,
  pitch: [62, 65, 69, 67][i],
  duration: 1,
  velocity: 88,
  channel: 0,
}));
test("answers differ, resolve against the bar chord, respect rests and preserve outer notes", () => {
  const notes = [...theme, { ...theme[0]!, beat: 32 }];
  const args = {
    operation: "answers",
    notes,
    theme,
    from: 16,
    to: 32,
    tonic: 2,
    scale: "minor",
    chords: Array(9).fill("Gm"),
    low: 55,
    high: 81,
    landing: "third",
    breath: 1,
  };
  const { takes } = run(args);
  assert.equal(new Set(takes.map((t) => JSON.stringify(t.notes))).size, 3);
  for (const t of takes) {
    assert.deepEqual(
      t.notes.filter((n) => n.beat < 16 || n.beat >= 32),
      notes,
    );
    const final = t.notes.at(-2)!;
    assert.equal(final.pitch % 12, 10);
    assert.equal(final.beat + final.duration, 31);
  }
  assert.throws(() => run({ ...args, from: 0.5 }), /boundaries/);
});
test("timing variants preserve pitches and edit only the chosen window", () => {
  const a = run({
    operation: "timing",
    notes: theme,
    from: 1,
    to: 7,
    bpm: 60,
    attackMs: 100,
    gate: 0.5,
  });
  assert.equal(a.takes[1]!.notes[1]!.beat, 1.9);
  assert.equal(a.takes[2]!.notes[1]!.duration, 0.5);
  for (const t of a.takes) {
    assert.deepEqual(
      t.notes.map((n) => n.pitch),
      theme.map((n) => n.pitch),
    );
    assert.deepEqual(t.notes.at(-1), theme.at(-1));
  }
});
