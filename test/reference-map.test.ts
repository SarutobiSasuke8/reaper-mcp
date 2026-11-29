import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { Workspace } from "../src/workspace.js";
import {
  recordMap,
  captureMap,
  applyMap,
  rebuild,
  sections,
} from "../src/reference-map.js";
// @ts-ignore Vendored audio encoder
import { encodeWav } from "../../vendor/lmms-mcp/audio.mjs";

test("reference capture measures each span and rebuild marks the original MIDI project", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "reference-test-"));
  try {
    const ws = await Workspace.open(dir);
    const ch = new Float32Array(40000);
    ch.fill(0.25, 8000, 24000);
    ch.fill(0.5, 24000);
    await writeFile(
      path.join(dir, "ref.wav"),
      encodeWav({ sampleRate: 8000, channels: [ch] }),
    );
    const a = captureMap.parse({
      operation: "map_reference",
      output: "map.json",
      map: {
        title: "Study",
        tempo: 120,
        bars: 2,
        reference: { wav: "ref.wav", startSeconds: 1 },
        sections: [1, 2].map((bar) => ({
          bar,
          name: "Entry " + bar,
          theme: "Held",
          drums: "Pulse",
          bass: "Pedal",
        })),
      },
    });
    const res = await recordMap(ws, a, true);
    assert.ok(Math.abs(res.measurements![1]!.rms - 0.5) < 0.001);
    await assert.rejects(ws.read("map.json"));
    await recordMap(ws, a, false);
    const req = rebuild.parse({
      operation: "rebuild",
      map: "map.json",
      project: "song.rpp",
      source: "Lead",
      region: "Test",
      library: "bank.json",
      patches: ["One", "Two"],
    });
    const raw =
      '<REAPER_PROJECT 0.1 "7" 1\n  TEMPO 120 4 4\n  MARKER 1 4 "Test" 1\n  MARKER 1 8 "" 1\n>\n';
    const m = await applyMap(ws, req, raw);
    assert.match(m.project, /MARKER 3 6 "Bar 2 - Entry 2"/);
    await assert.rejects(
      applyMap(ws, { ...req, patches: ["One", "One"] }, raw),
      /distinct/,
    );
    await assert.rejects(
      applyMap(ws, req, raw.replace("120 4 4", "140 4 4")),
      /tempo/,
    );
    assert.throws(
      () => sections({ ...a.map, sections: a.map.sections.slice(1) }),
      /first section/,
    );
    await writeFile(path.join(dir, "ref.wav"), "changed");
    await assert.rejects(applyMap(ws, req, raw), /Reference audio changed/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
