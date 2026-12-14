// Repeatable stdio agent trace: load mix-check, then analyse a known WAV.
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { encodeWav } from "../vendor/lmms-mcp/audio.mjs";

const workspace = await mkdtemp(join(tmpdir(), "reaper-skill-demo-"));
const sampleRate = 48000;
const left = Float32Array.from({ length: sampleRate * 4 }, (_, i) => 0.2 * Math.sin(2 * Math.PI * 440 * i / sampleRate));
await writeFile(join(workspace, "mix.wav"), encodeWav({ sampleRate, channels: [left, left.map(v => -v)] }));
const client = new Client({ name: "mix-check-demo", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath,
  args: [fileURLToPath(new URL("../dist/src/stdio.js", import.meta.url))],
  env: { ...getDefaultEnvironment(), REAPER_MCP_WORKSPACE: workspace, REAPER_MCP_ALLOW_WRITES: "false" }, stderr: "pipe" }));
try {
  const metadata = await client.request({ method: "skills/get", params: { uri: "skill://reaper-mcp/mix-check/SKILL.md" } }, z.object({}).passthrough());
  const entry = metadata.skill;
  const read = await client.readResource({ uri: entry.uri });
  const bytes = Buffer.from(read.contents[0].text);
  assert.equal(bytes.length, entry.resources[0].size);
  assert.equal(`sha256:${createHash("sha256").update(bytes).digest("hex")}`, entry.resources[0].digest);
  const measured = await client.callTool({ name: "reaper_analyze", arguments: { mode: "offline", file: "mix.wav" } });
  assert.notEqual(measured.isError, true);
  const report = measured.structuredContent.result;
  assert.equal(report.stereo.monoCancels, true);
  console.log(JSON.stringify({ skill: entry.frontmatter.name, source: "4-second synthetic stereo tone; opposite polarity", measured: report.stereo,
    interpretation: "The mix loses substantial level when folded to mono: check stereo widening and polarity.",
    next: "Listen in mono and inspect polarity before any edit; no project changed." }, null, 2));
} finally { await client.close(); }
