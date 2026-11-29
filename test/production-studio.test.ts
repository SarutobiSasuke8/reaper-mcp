import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Workspace } from "../src/workspace.js";
import { studio, runStudio, diagnostics } from "../src/production-studio.js";
import {
  buildCandidate,
  shapeItem,
  performance,
  variant,
  section,
  tracks,
  namedTrack,
} from "../src/studio-project.js";

const item = [
  "    <ITEM",
  "      POSITION 0",
  "      LENGTH 4",
  "      LOOP 0",
  "      SOFFS 0",
  "      PLAYRATE 1 1",
  "      <SOURCE MIDI",
  "        HASDATA 1 960 QN",
  "        E 0 90 3c 64",
  "        E 480 80 3c 00",
  "        E 480 90 3e 64",
  "        E 480 80 3e 00",
  "      >",
  "    >",
].join("\n");
const fx =
  '    <FXCHAIN\n      BYPASS 0 0 0\n      <VST "Surge XT" ""\n        opaque-data\n      >\n      WAK 0 0\n    >';
const lead =
  '  <TRACK\n    NAME "Lead"\n    MUTESOLO 0 0 0\n    VOLPAN 1 0 -1 -1 1\n' +
  fx +
  "\n" +
  item +
  "\n  >";
const bed =
  '  <TRACK\n    NAME "Kick"\n    MUTESOLO 0 0 0\n    MAINSEND 1 0\n  >';
const project =
  '<REAPER_PROJECT 0.1 "7" 1\n  TEMPO 120 4 4\n  MARKER 1 0 "Intro" 1\n  MARKER 1 4 "" 1\n' +
  lead +
  "\n" +
  bed +
  "\n>\n";
test("patch alternatives keep source and route layered MIDI through editable buses", () => {
  const v = variant.parse({
    name: "Layer",
    layers: [
      {
        patch: "Brass",
        controls: [{ parameter: 12, points: [{ seconds: 1, value: 0.52 }] }],
      },
      { patch: "Brass", octave: 1 },
    ],
    finish: { room: 0.2, delay: 0.1, duck: 0.3, sidechainTrack: "Kick" },
  });
  const out = buildCandidate(project, "Lead", v, new Map([["Brass", fx]]));
  assert.equal(tracks(out).length, 7);
  assert.deepEqual(section(out, "Intro"), { start: 0, end: 4 });
  assert.ok(namedTrack(out, "Lead").includes("MUTESOLO 1"));
  assert.equal(namedTrack(out, "Kick"), bed);
  assert.match(out, /PARMENV 12 0 1 0/);
  assert.match(out, /E 0 90 48 64/);
  assert.match(namedTrack(out, "Instrument bus"), /AUXRECV 1 0 1 0 0 0 0 0 2/);
  assert.match(namedTrack(out, "Room return"), /AUXRECV 4 /);
  assert.match(namedTrack(out, "Tempo delay return"), /AUXRECV 4 /);
  assert.throws(
    () => buildCandidate(project, "Lead", v, new Map()),
    /Unknown texture/,
  );
});
test("attack, gate, velocity and expression preserve the locked opening note", () => {
  const perf = performance.parse({
    attackMs: 50,
    gate: 0.5,
    velocity: 0.8,
    preserveNotes: 1,
    expression: 100,
    bend: 512,
  });
  const result = shapeItem(item, 120, 0, perf);
  assert.match(result, /E 0 90 3c 64\n        E 480 80 3c 00/);
  assert.match(result, /E 384 b0 0b 64/);
  assert.match(result, /E 0 90 3e 50/);
  assert.match(result, /E 240 e0 00 40/);
  assert.equal(shapeItem(item, 120, 0), item);
  assert.throws(
    () => shapeItem(item.replace("LOOP 0", "LOOP 1"), 120, 1),
    /unlooped/,
  );
});
test("index and search recallable tracks and validate audition plans without writes", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "studio-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ws = await Workspace.open(root);
  await ws.writeNew("song.rpp", project);
  const run = (a: unknown, dry = false) =>
    runStudio(ws, studio.schema.parse(a), dry);
  await run({
    operation: "index",
    projects: ["song.rpp"],
    output: "library.json",
  });
  const result = await run({
    operation: "search",
    library: "library.json",
    query: "Surge",
  });
  assert.ok("curated" in result && result.curated?.[0]?.id === "Lead");
  const args = {
    operation: "audition",
    library: "library.json",
    project: "song.rpp",
    source: "Lead",
    region: "Intro",
    variants: [
      { name: "Single", layers: [{ patch: "Lead" }] },
      { name: "Octave", layers: [{ patch: "Lead", octave: 1 }] },
    ],
  };
  const preview = await run(args, true);
  assert.ok("patches" in preview);
  await assert.rejects(run({ ...args, region: "Outro" }, true), /region/);
  await assert.rejects(
    run({ operation: "index", projects: ["song.rpp"], output: "library.json" }),
    /exists/,
  );
});
test("anti-phase stereo reveals a mono fold-down loss", () => {
  const a = Float32Array.of(1, -1, 1, -1);
  const d = diagnostics({
    sampleRate: 48000,
    frames: 4,
    channels: [a, a.map((x) => -x)],
  });
  assert.equal(d.correlation, -1);
  assert.equal(d.sideEnergyFraction, 1);
  assert.ok(d.monoFoldDb < -90);
});

test("layer expression follows the selected region and leaves the core and backing intact", () => {
  const full = variant.parse({
    name: "Stack",
    layers: [
      { patch: "Brass", role: "Centre" },
      {
        patch: "Brass",
        role: "Halo",
        expression: [
          { beat: 0, gainDb: -12 },
          { beat: 4, gainDb: 0 },
        ],
      },
    ],
  });
  const fxMap = new Map([["Brass", fx]]);
  const result = buildCandidate(project, "Lead", full, fxMap, 0, {
    start: 10,
    end: 14,
  });
  assert.ok(namedTrack(result, "Centre").includes(item));
  assert.ok(namedTrack(result, "Halo").includes(item));
  assert.equal(namedTrack(result, "Kick"), bed);
  assert.match(namedTrack(result, "Halo"), /PT 10 0\.251[\d]+ 0/);
  assert.match(namedTrack(result, "Halo"), /PT 12 1 0/);
  assert.doesNotMatch(namedTrack(result, "Centre"), /VOLENV/);
  assert.throws(
    () =>
      buildCandidate(project, "Lead", full, fxMap, 0, { start: 10, end: 11 }),
    /within the region/,
  );
  full.layers[1]!.expression![1]!.beat = 0;
  assert.throws(
    () =>
      buildCandidate(project, "Lead", full, fxMap, 0, { start: 10, end: 14 }),
    /ascend/,
  );
});
