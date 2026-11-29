import test from "node:test";
import assert from "node:assert/strict";
import { assess, perform } from "../src/performance-pass.js";

test("both performances keep the played motif and fit the changing harmony", () => {
  const source = [62, 65, 63].map((pitch, i) => ({
    pitch,
    tick: i * 240,
    duration: 110,
    velocity: 90 - i * 5,
    channel: 0,
  }));
  const spec = {
    preserveNotes: 3,
    scale: [2, 3, 5, 7, 9, 10, 0],
    harmony: [
      { beats: 8, root: 2, tones: [2, 5, 9] },
      { beats: 8, root: 0, tones: [0, 3, 7] },
    ],
  };
  const shape = { attackMs: 25, releaseMs: 60 };
  const takes = (["Connected", "Rhythmic"] as const).map((style) =>
    perform(spec, source, 140, shape, style, undefined, 480),
  );
  for (const notes of takes) {
    assert.deepEqual(notes.slice(0, 3), source);
    assert.equal(notes.at(-1)!.pitch % 12, 0);
    assert.ok(notes.at(-1)!.tick + notes.at(-1)!.duration <= 16 * 480);
    assert.equal(assess(notes, source, spec, 140, 480, shape).belowAttack, 0);
  }
  assert.ok(takes[0]!.length < takes[1]!.length);
});
