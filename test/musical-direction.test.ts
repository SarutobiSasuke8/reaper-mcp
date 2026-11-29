import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { Workspace } from "../src/workspace.js";
import { musicalDirection, runDirection } from "../src/musical-direction.js";
import { controls, reviewPhrase } from "../src/musical-role.js";
import { perform } from "../src/performance-pass.js";
const spec = {
  project: "song.rpp",
  region: "drop",
  track: "lead",
  preserveNotes: 1,
  scale: [0, 2, 4, 5, 7, 9, 11],
  harmony: [
    { beats: 8, root: 0, tones: [0, 4, 7] },
    { beats: 8, root: 5, tones: [5, 9, 0] },
  ],
};
test("role affects the performance after the locked motif", () => {
  const source = [
    { tick: 0, pitch: 60, duration: 240, velocity: 84, channel: 0 },
  ];
  const takes = (["hook", "counterline", "arp", "sustained lead"] as const).map(
    (r) => {
      const c = controls(r, []);
      const notes = perform(
        spec,
        source,
        120,
        { attackMs: 15, releaseMs: 100 },
        c.style,
        undefined,
        960,
        c,
      );
      assert.deepEqual(notes[0], source[0]);
      assert.ok(
        reviewPhrase(notes, 960, spec.harmony, 1).responseRestFraction > 0,
      );
      return JSON.stringify(notes);
    },
  );
  assert.equal(new Set(takes).size, 4);
});
test("only independent development feedback transfers and pending votes remain unscored", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "direction-test-"));
  try {
    const ws = await Workspace.open(root);
    const run = (a: unknown, dry = false) =>
      runDirection(ws, musicalDirection.schema.parse(a), dry);
    await ws.writeNew("song.rpp", "test fixture");
    const t = {
      cue: "Rain",
      family: "Rain",
      role: "hook",
      split: "development",
      A: "Directed",
      planHash: "example",
      version: 1,
    };
    await ws.writeNew("trial.json", JSON.stringify(t));
    await ws.writeNew(
      "performance.json",
      JSON.stringify({
        checks: {
          Baseline: { openingPreserved: true },
          Directed: { openingPreserved: true },
        },
        mix: { Baseline: {}, Directed: {} },
        musicalReview: {
          Baseline: { tensions: [] },
          Directed: { tensions: [] },
        },
        levels: [],
      }),
    );
    const bench = async () => {
      const r = await run({ operation: "benchmark", trials: ["trial.json"] });
      assert.ok("development" in r && r.development);
      return r.development;
    };
    assert.equal((await bench()).directedKeepRate, null);
    const v = {
      operation: "feedback",
      trial: "trial.json",
      preferred: "A",
      A: { decision: "keep" },
      B: { decision: "edit", editMinutes: 3 },
      advice: ["more space"],
      reason: "Leave time for the bass answer",
    };
    await run(v);
    await assert.rejects(run(v));
    assert.equal((await bench()).directedKeepRate, 1);
    const plan = async (family: string, role = "hook") => {
      const r = await run(
        {
          operation: "plan",
          output: "unused.json",
          family,
          cue: family,
          role,
          split: "holdout",
          intent: "support the bass",
          spec,
        },
        true,
      );
      assert.ok("plan" in r && r.plan);
      return r.plan;
    };
    assert.equal((await plan("Elsewhere")).controls.stride, 2);
    assert.equal((await plan("RAIN")).evidence.length, 0);
    assert.equal((await plan("Elsewhere", "arp")).evidence.length, 0);
    await ws.writeNew(
      "holdout.json",
      JSON.stringify({ ...t, split: "holdout", family: "B" }),
    );
    await run({ ...v, trial: "holdout.json" });
    assert.equal((await plan("Elsewhere")).evidence.length, 1);
    await assert.rejects(
      run({ operation: "benchmark", trials: ["trial.json", "trial.json"] }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
