import path from "node:path";
import { z } from "zod";
import { Workspace } from "./workspace.js";
import { bank, chunks, fail, label, tracks } from "./studio-project.js";

export const indexRequest = z
  .object({
    operation: z.literal("index"),
    projects: z
      .array(z.string().regex(/\.rpp$/i))
      .min(1)
      .max(128),
    output: z.string().regex(/\.json$/i),
  })
  .strict();
export async function indexProjects(
  ws: Workspace,
  a: z.infer<typeof indexRequest>,
  dry: boolean,
) {
  const entries: z.infer<typeof bank> = [],
    seen = new Set<string>();
  for (const project of a.projects) {
    const p = (await ws.read(project)).toString("utf8");
    for (const t of tracks(p)) {
      const fx = chunks(t, "FXCHAIN", 4)[0];
      if (!fx) continue;
      const engine = fx.includes("Surge XT")
        ? "Surge XT"
        : fx.includes("Reason Rack Plugin")
          ? "Reason Rack"
          : /<JS "?Atelier-/i.test(fx)
            ? "Fathom Atelier"
            : undefined;
      if (!engine) continue;
      const name = t
        .match(/^    NAME (?:"([^"]+)"|([^\n]+))/m)
        ?.slice(1)
        .find(Boolean);
      if (!name) continue;
      let id = name;
      if (seen.has(id)) id = path.basename(project, ".rpp") + " " + name;
      if (seen.has(id)) fail("Duplicate patch name in project list: " + id);
      seen.add(id);
      entries.push({
        id,
        engine,
        track: name,
        project,
        tags: name.split(/\W+/).filter(Boolean),
        controls:
          engine === "Fathom Atelier" ? ["fine tune", "low-pass", "drive"] : [],
      });
    }
  }
  if (!entries.length)
    fail("No named Surge, Reason or Atelier instrument tracks were found");
  const result = bank.parse(entries);
  if (!dry) await ws.writeNew(a.output, JSON.stringify(result, null, 2));
  return { library: a.output, entries: result, dryRun: dry };
}
