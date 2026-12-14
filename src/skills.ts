import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpError, ErrorCode, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { packageVersion } from "./version.js";

const names = ["mix-check", "reference-match", "safe-live-fx", "dance-arrangement"];
const cache = { resultType: "complete" as const, ttlMs: 300000, cacheScope: "public" as const };

// Resolve from the installed package, never from a client-supplied filesystem path.
function catalogue() {
  return names.map(name => {
    const bytes = readFileSync(new URL(`../../skills/${name}/SKILL.md`, import.meta.url));
    const text = bytes.toString("utf8");
    const match = /^---\r?\nname: ([a-z-]+)\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n/.exec(text);
    if (!match || match[1] !== name) throw new Error(`Invalid bundled skill: ${name}`);
    const uri = `skill://reaper-mcp/${name}/SKILL.md`;
    return { text, entry: { uri, frontmatter: { name, description: match[2]! }, resources: [
      { uri, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, size: bytes.length },
    ] } };
  });
}

export function attachSkills(server: McpServer): void {
  const skills = catalogue();
  const resources = Object.fromEntries(skills.map(skill => [skill.entry.uri, skill.text]));
  server.server.registerCapabilities({ resources: {}, experimental: { "io.modelcontextprotocol/skills": {} } });
  const register = <T extends z.ZodRawShape>(method: string, shape: T,
    handler: (params: z.infer<z.ZodObject<T>>) => Record<string, unknown>) => {
    // SDK v1 maps schema parse errors to -32603; validate params here so malformed
    // extension requests receive the spec-required InvalidParams error instead.
    server.server.setRequestHandler(z.object({ method: z.literal(method), params: z.unknown().optional() }), async req => {
      const parsed = z.object(shape).passthrough().safeParse(req.params ?? {});
      if (!parsed.success) throw new McpError(ErrorCode.InvalidParams, "Invalid request parameters");
      return handler(parsed.data);
    });
  };
  const invalid = (message: string): never => { throw new McpError(ErrorCode.InvalidParams, message); };
  // Additive custom methods on SDK v1. Keep the legacy initialize/tool handlers intact.
  register("server/discover", {}, () => ({
    ...cache, supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
    capabilities: { tools: { listChanged: true }, resources: {}, extensions: { "io.modelcontextprotocol/skills": {} } },
    _meta: { "io.modelcontextprotocol/serverInfo": { name: "reaper-mcp", version: packageVersion } },
  }));
  register("skills/list", { cursor: z.string().optional() }, req => {
    // Four atomic entries fit one page. A cursor is never issued by this catalogue.
    if (req.cursor !== undefined) invalid("Unknown skills cursor");
    return { ...cache, skills: skills.map(s => s.entry) };
  });
  register("skills/get", { uri: z.string() }, req => {
    const skill = skills.find(s => s.entry.uri === req.uri);
    if (!skill) return invalid("Unknown skill URI");
    return { ...cache, skill: skill.entry };
  });
  register("resources/list", { cursor: z.string().optional() }, req => {
    if (req.cursor !== undefined) invalid("Unknown resources cursor");
    return { ...cache, resources: skills.map(s => ({ uri: s.entry.uri, name: s.entry.frontmatter.name, mimeType: "text/markdown" })) };
  });
  register("resources/read", { uri: z.string() }, req => {
    const uri = req.uri;
    if (!uri || !Object.hasOwn(resources, uri)) return invalid("Unknown skill file URI");
    return { ...cache, contents: [{ uri, mimeType: "text/markdown", text: resources[uri]! }] };
  });
}
