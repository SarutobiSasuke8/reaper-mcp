import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { assembleStemMix, stemMixCapability } from "../src/stem-mix.js";
import { Workspace } from "../src/workspace.js";

test("stem mixing keeps native project data and never overwrites a project", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "stem-mix-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ws = await Workspace.open(root);
  const original = '<REAPER_PROJECT 0.1 "7" 1\n  <TRACK\n    <FXCHAIN\n      UNKNOWN opaque-state\n    >\n  >\n>\n';
  await ws.writeNew("base.rpp", original);
  const wav = Buffer.alloc(48);
  wav.write("RIFF"); wav.writeUInt32LE(40,4); wav.write("WAVEfmt ",8);
  wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(8000,24); wav.writeUInt32LE(16000,28); wav.writeUInt16LE(2,32);
  wav.writeUInt16LE(16,34); wav.write("data",36); wav.writeUInt32LE(4,40);
  await writeFile(path.join(root,"pad.wav"),wav);
  const args = stemMixCapability.schema.parse({project:"base.rpp", output:"mix.rpp",
    stems:[{name:"Pad", file:"pad.wav", positionSeconds:2, gainDb:-6, pan:-0.5}]});
  await assembleStemMix(ws,args,true);
  await assert.rejects(readFile(path.join(root,"mix.rpp")));
  await assembleStemMix(ws,args,false);
  const result = (await ws.read("mix.rpp")).toString();
  assert.ok(result.startsWith(original.slice(0,-2)));
  assert.match(result,/POSITION 2\n +LENGTH 0.00025/);
  assert.match(result,/FILE "pad.wav"/);
  assert.equal((await ws.read("base.rpp")).toString(),original);
  await assert.rejects(assembleStemMix(ws,args,false));
  await assert.rejects(assembleStemMix(ws,{...args,output:"base.rpp"},false));
});
