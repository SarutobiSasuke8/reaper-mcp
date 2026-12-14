import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";

const result = z.object({}).passthrough();
type Entry = { uri: string; frontmatter: { name: string; description: string }; resources: { uri: string; size: number; digest: string }[] };

test("installed stdio skills discovery, direct lookup and exact byte manifests without REAPER", async () => {
  const client = new Client({ name: "skill-test", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL("../src/stdio.js", import.meta.url))],
    env: { ...getDefaultEnvironment(), REAPER_MCP_WORKSPACE: await mkdtemp(path.join(os.tmpdir(), "reaper-skills-")), REAPER_MCP_ALLOW_WRITES: "true" }, stderr: "pipe" });
  await client.connect(transport);
  try {
    const rpc = (method: string, params = {}) => client.request({ method, params }, result);
    const discovery = await rpc("server/discover");
    assert.deepEqual((discovery.capabilities as any).extensions["io.modelcontextprotocol/skills"], {});
    assert.ok((discovery.capabilities as any).resources);
    assert.equal((await client.listTools()).tools.length, 14);
    // Lookup before listing proves it does not depend on a prior list/cursor.
    const direct = await rpc("skills/get", { uri: "skill://reaper-mcp/mix-check/SKILL.md" });
    assert.equal((direct.skill as Entry).frontmatter.name, "mix-check");
    const listing = await rpc("skills/list");
    assert.equal(listing.resultType, "complete");
    assert.equal(listing.cacheScope, "public");
    assert.equal(listing.ttlMs, 300000);
    assert.equal(listing.nextCursor, undefined);
    const entries = listing.skills as Entry[];
    assert.deepEqual(entries.map(s => s.frontmatter.name), ["mix-check", "reference-match", "safe-live-fx", "dance-arrangement"]);
    assert.equal((await client.listResources()).resources.length, 4);
    for (const entry of entries) {
      const get = await rpc("skills/get", { uri: entry.uri });
      assert.deepEqual(get.skill, entry);
      assert.equal(get.resultType, "complete");
      assert.equal(get.ttlMs, listing.ttlMs);
      assert.equal(get.cacheScope, listing.cacheScope);
      assert.equal(entry.resources.length, 1);
      assert.ok(entry.uri.endsWith(`/${entry.frontmatter.name}/SKILL.md`));
      for (const file of entry.resources) {
        const read = await rpc("resources/read", { uri: file.uri });
        const content = (read.contents as any[])[0];
        assert.equal(content.mimeType, "text/markdown");
        const bytes = Buffer.from(content.text, "utf8");
        assert.equal(bytes.length, file.size);
        assert.equal(`sha256:${createHash("sha256").update(bytes).digest("hex")}`, file.digest);
        assert.deepEqual(bytes, await readFile(new URL(`../../skills/${entry.frontmatter.name}/SKILL.md`, import.meta.url)));
        assert.ok(content.text.includes(`name: ${entry.frontmatter.name}`));
        assert.ok(content.text.includes(`description: ${entry.frontmatter.description}`));
      }
    }
    for (const [method, params] of [
      ["skills/get", { uri: "skill://reaper-mcp/missing/SKILL.md" }],
      ["skills/get", {}],
      ["resources/read", { uri: "file:///etc/passwd" }],
      ["resources/read", { uri: "skill://reaper-mcp/mix-check/../../package.json" }],
      ["skills/list", { cursor: "invalid" }],
    ] as const) {
      await assert.rejects(rpc(method, params), (e: any) => e.code === -32602);
    }
    assert.equal((await client.listTools()).tools.length, 14);
  } finally { await client.close(); }
});
