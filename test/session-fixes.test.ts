import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { runProcess, wavComplete } from "../src/render.js";
import { describeInvalidInput } from "../src/server.js";
import { musicSchemas } from "../src/music.js";
import { ReaperService } from "../src/service.js";
import { Workspace } from "../src/workspace.js";

// A minimal 16-bit mono WAV. `claimed` is the RIFF size field; a finished file has claimed === size - 8.
function wav(samples: number, claimed?: number): Buffer {
  const data = samples * 2, b = Buffer.alloc(44 + data);
  b.write("RIFF", 0, "latin1"); b.writeUInt32LE(claimed ?? 36 + data, 4); b.write("WAVE", 8, "latin1");
  b.write("fmt ", 12, "latin1"); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(44100, 24); b.writeUInt32LE(88200, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36, "latin1"); b.writeUInt32LE(data, 40);
  return b;
}

test("a finished WAV counts as a successful render even when the process exits with an error", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "reaper-mcp-fix-"));
  const done = path.join(dir, "done.wav"), partial = path.join(dir, "partial.wav"), empty = path.join(dir, "empty.wav");
  await writeFile(done, wav(100));
  await writeFile(partial, wav(100, 0)); // header never finalised: the render was cut short
  await writeFile(empty, wav(0));
  assert.equal(await wavComplete(done), true);
  assert.equal(await wavComplete(partial), false);
  assert.equal(await wavComplete(empty), false);
  assert.equal(await wavComplete(path.join(dir, "missing.wav")), false);
  const crash = ["-e", "process.exit(3)"];
  await runProcess(process.execPath, crash, 5000, done);
  await assert.rejects(runProcess(process.execPath, crash, 5000, partial), /unsuccessfully/);
  await assert.rejects(runProcess(process.execPath, crash, 5000, path.join(dir, "missing.wav")), /unsuccessfully/);
  await assert.rejects(runProcess(process.execPath, crash, 5000), /unsuccessfully/);
});

test("an invalid-input error names the rule that was broken, without echoing values", () => {
  const missing = musicSchemas.live_set_fx_parameter.safeParse({ track: 0, fx: 0, parameter: 0, normalized: 0.5 });
  assert.equal(missing.success, false);
  const message = describeInvalidInput(missing.error!);
  assert.match(message, /^Input does not match the described schema: /);
  assert.match(message, /exactly one of fxGuid or fxName/);
  const secret = musicSchemas.live_add_track.safeParse({ name: "ok", note: "do-not-echo-this-value" });
  assert.ok(!describeInvalidInput(secret.error!).includes("do-not-echo-this-value"));
  const many = musicSchemas.live_insert_midi.safeParse({ track: "x", name: 5, startBeat: -1, lengthBeats: 0, notes: [], extra: 1 });
  assert.match(describeInvalidInput(many.error!), /\(\+\d+ more\)$/);
});

test("describing a capability returns its description", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "reaper-mcp-fix-"));
  const service = new ReaperService(new Workspace(dir));
  const described = service.describe("live_set_fx_parameter") as { description?: string };
  assert.match(described.description ?? "", /fxGuid/);
});

test("the bridge releases the previous project, retries an unreadable request and reports open projects", () => {
  const lua = readFileSync(new URL("../../bridge/reaper-mcp.lua", import.meta.url), "utf8");
  // new and open both release the tab they leave behind, and only when REAPER reports it unmodified
  assert.match(lua, /define\("project_new"[\s\S]{0,400}release_previous\(p,result\)/);
  assert.match(lua, /define\("project_open"[\s\S]{0,400}release_previous\(p,result\)/);
  assert.match(lua, /IsProjectDirty\(prev\)==0[\s\S]{0,200}Main_OnCommand\(40860,0\)/);
  assert.match(lua, /openProjects=open_projects\(\)/);
  // a request file that cannot be opened is put back for a later tick, not answered as an empty request
  assert.match(lua, /if not f then[\s\S]{0,200}os\.rename\(claimed,root\.\."\/"\.\.name\)/);
  assert.ok(!lua.includes("Request is empty or exceeds 1 MB"));
});
