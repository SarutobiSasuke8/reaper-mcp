import test from "node:test";
import assert from "node:assert/strict";
import { parseNotes, resolveBar } from "../src/bar-refinement.js";

const midi = [
  "      <SOURCE MIDI",
  "        HASDATA 1 960 QN",
  ...Array.from({ length: 6 }, (_, i) => [
    "        E 0 92 " + (60 + i).toString(16) + " 60",
    "        E 240 82 " + (60 + i).toString(16) + " 20",
  ]).flat(),
  "        E 0 b0 7b 00",
  "      >",
].join("\n");
test("three endings protect the opening and a note sustained into the following bar", () => {
  const notes = parseNotes(midi);
  const before = structuredClone(notes);
  const result = resolveBar(
    notes,
    0,
    1300,
    3,
    [0, 4, 7],
    [0, 2, 4, 5, 7, 9, 11],
  );
  assert.deepEqual(notes, before);
  assert.equal(result.choices.length, 3);
  for (const [i, c] of result.choices.entries()) {
    assert.deepEqual(c.pitches.slice(0, 3), [60, 61, 62]);
    assert.equal(c.pitches[5], 65);
    assert.equal(c.pitches[4]! % 12, [0, 4, 7][i]);
  }
  assert.deepEqual(
    resolveBar(notes, 0, 480, 3, [0, 4, 7], [0, 4, 7]).choices,
    [],
  );
});
test("unsupported MIDI and duplicate destinations are rejected", () => {
  assert.throws(() => parseNotes(midi.replace("E 0 92", "E 0 b0")));
  assert.throws(() =>
    resolveBar(parseNotes(midi), 0, 960, 0, [0, 0, 7], [0, 7]),
  );
});
