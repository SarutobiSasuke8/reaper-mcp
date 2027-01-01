import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";

type Match = { name: string; description: string; kind?: string };

async function withClient<T>(run: (call: (name: string, args?: object) => Promise<any>) => Promise<T>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "reaper-discovery-"));
  const client = new Client({ name: "reaper-test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../src/stdio.js", import.meta.url))],
      env: { ...getDefaultEnvironment(), REAPER_MCP_WORKSPACE: root, REAPER_MCP_ALLOW_WRITES: "false" },
      stderr: "pipe",
    }),
  );
  try {
    return await run(async (name, args = {}) => {
      const reply = await client.callTool({ name, arguments: { mode: "offline", ...args } });
      assert.ok(!reply.isError, JSON.stringify(reply.content));
      return (reply.structuredContent as { result: unknown }).result;
    });
  } finally {
    await client.close();
  }
}

const find = (call: (name: string, args?: object) => Promise<any>, query: string) =>
  call("reaper_find_capability", { query }) as Promise<Match[]>;
const text = (m: Match) => (m.name + " " + m.description).toLowerCase();

test("describing with no subject lists the tools, capabilities and live paths", async () => {
  await withClient(async (call) => {
    const overview = await call("reaper_describe");
    assert.ok(overview.tools.includes("reaper_find_capability"));
    assert.ok(overview.capabilities.includes("live_add_sidechain"));
    assert.ok(overview.capabilities.includes("live_add_gain_ride"));
    assert.ok(overview.live.get.includes("/project"));
    assert.ok(overview.definition);
  });
});

test("a one-word search returns only capabilities that mention the word", async () => {
  await withClient(async (call) => {
    const matches = await find(call, "sidechain");
    assert.ok(matches.some((m) => m.name === "live_add_sidechain"));
    assert.ok(matches.every((m) => text(m).includes("sidechain")));
  });
});

test("a multi-word search needs every word, in any order and any case", async () => {
  await withClient(async (call) => {
    const matches = await find(call, "gain ride");
    assert.ok(matches.some((m) => m.name === "live_add_gain_ride"));
    assert.ok(matches.every((m) => text(m).includes("gain") && text(m).includes("ride")));
    const swapped = await find(call, "RIDE  Gain");
    assert.deepEqual(swapped.map((m) => m.name), matches.map((m) => m.name));
    assert.ok(matches.length < (await find(call, "gain")).length);
  });
});

test("a search for rendering stems leads with the direct render tool", async () => {
  await withClient(async (call) => {
    const [first] = await find(call, "render stems");
    assert.equal(first?.name, "reaper_render");
    assert.equal(first?.kind, "tool");
  });
});

test("a search with no match returns an empty list instead of an error", async () => {
  await withClient(async (call) => {
    assert.deepEqual(await find(call, "zzqxv nothing matches this"), []);
  });
});
