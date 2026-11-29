import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { call } from "../dist/src/server.js";
import { Workspace } from "../dist/src/workspace.js";
import { ReaperService } from "../dist/src/service.js";
import { readRpp } from "../dist/src/rpp/index.js";
if (!process.env.REAPER_MCP_FATHOM_ROOT)
  throw Error("Set REAPER_MCP_FATHOM_ROOT before the integration check");
const ws = await Workspace.open(
  await mkdtemp(path.join(os.tmpdir(), "atelier-check-")),
);
try {
  const svc = new ReaperService(ws, true);
  async function tool(name, args) {
    const r = await call(svc, name, { mode: "offline", ...args });
    assert.ok(!r.isError, r.content[0].text);
    return r.structuredContent.result;
  }
  await tool("reaper_enable_toolset", { name: "editing" });
  const run = (args, dryRun = false) =>
    tool("reaper_run", { capability: "fathom_arp_studio", args, dryRun });
  const list = await run({ operation: "list" });
  assert.ok(list.presets.some((p) => p.name === "Chrome Relay"));
  const design = {
    operation: "design",
    bars: 1,
    chords: [[62, 65, 69]],
    pattern: { rate: 4, ratchets: [1, 1, 1, 2], seed: 14 },
  };
  const { notes } = await run(design);
  assert.deepEqual(notes, (await run(design)).notes);
  const request = {
    operation: "audition",
    bpm: 140,
    bars: 1,
    notes,
    variants: [
      { name: "FM", layers: [{ preset: "Chrome Relay" }] },
      {
        name: "stack",
        layers: [
          { preset: "Chrome Relay" },
          { preset: "Night Bus Pulse", pan: 0.4 },
        ],
      },
    ],
  };
  await run(request, true);
  const result = await run(request);
  const songs = await Promise.all(
    result.projects.map(async (p) =>
      readRpp((await ws.read(p.project)).toString()),
    ),
  );
  assert.deepEqual(songs[0].tracks[0].items, songs[1].tracks[0].items);
  assert.ok(result.projects.every((p) => p.arpRmsDb > -90));
  assert.ok(Math.abs(result.loudness[0] - result.loudness[1]) <= 0.5);
  assert.notDeepEqual(
    await ws.read(result.projects[0].mix),
    await ws.read(result.projects[1].mix),
  );
  const rack = readRpp((await ws.read(result.switchboard)).toString());
  assert.equal(rack.tracks[0].sends.length, 3);
  assert.ok(
    (await readFile(await ws.resolve(result.midi)))
      .subarray(0, 4)
      .equals(Buffer.from("MThd")),
  );
  console.log(
    "PASS: editable source, layered routing, MIDI, native Fathom audio and listening levels",
  );
} finally {
  await rm(ws.root, { recursive: true, force: true, maxRetries: 3 });
}
