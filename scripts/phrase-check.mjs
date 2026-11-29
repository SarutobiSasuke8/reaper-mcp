// Run from a checkout after npm run build, or inside the installed package.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { call } from "../dist/src/server.js";
import { ReaperService } from "../dist/src/service.js";
import { Workspace } from "../dist/src/workspace.js";
import { readRpp } from "../dist/src/rpp/index.js";
const root = await mkdtemp(path.join(os.tmpdir(), "phrase-native-"));
try {
  const service = new ReaperService(await Workspace.open(root), true);
  async function tool(name, args) {
    const result = await call(service, name, { mode: "offline", ...args });
    assert.ok(!result.isError, result.content?.[0]?.text);
    return result.structuredContent.result;
  }
  await tool("reaper_enable_toolset", { name: "editing" });
  const run = (args) =>
    tool("reaper_run", { capability: "phrase_workbench", args, dryRun: false });
  const hook = [
    { beat: 0, pitch: 62, duration: 0.4 },
    { beat: 1, pitch: 65, duration: 0.3 },
  ];
  const { session } = await run({
    operation: "compose",
    spec: {
      project: "Native check",
      bpm: 140,
      bars: 2,
      tonic: 2,
      scale: "minor",
      hook,
      hookBeats: 2,
    },
  });
  const options = { baseline: true };
  if (process.argv.includes("--plugin"))
    options.instrument = { plugin: "ReaSynth" };
  const { manifest, listening } = await run({
    operation: "audition",
    session,
    options,
  });
  assert.equal(listening.length, 4);
  const levels = listening.map((l) => l.lufs);
  assert.ok(Math.max(...levels) - Math.min(...levels) <= 0.5);
  const { selection, preference } = await run({
    operation: "prefer",
    manifest,
    blind: 1,
  });
  assert.ok(preference && selection.project.endsWith(".rpp"));
  if (!options.instrument) {
    const item = readRpp(
      await readFile(path.join(root, selection.project), "utf8"),
    ).tracks[0].items[0];
    assert.equal(item.kind, "midi");
    assert.equal(item.notes[0].pitch, 62);
    const verified = await run({ operation: "verify", manifest, blind: 1 });
    assert.ok(verified.identical, JSON.stringify(verified));
  }
  console.log(
    "Rendered and selected a blind editable phrase in REAPER",
    levels,
  );
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
