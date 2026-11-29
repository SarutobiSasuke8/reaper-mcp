import path from "node:path";
import { z } from "zod";
import { decodeWav } from "./audio.js";
import { ToolError } from "./errors.js";
import { Workspace } from "./workspace.js";

const schema = z.object({
  project: z.string().regex(/\.rpp$/i),
  output: z.string().regex(/\.rpp$/i),
  stems: z.array(z.object({
    name: z.string().trim().min(1).max(128),
    file: z.string().regex(/\.wav$/i),
    gainDb: z.number().min(-90).max(12).default(0),
    pan: z.number().min(-1).max(1).default(0),
    positionSeconds: z.number().nonnegative().default(0),
    mute: z.boolean().default(false),
  }).strict()).min(1).max(64),
}).strict();

export const stemMixCapability = {
  name: "assemble_stem_mix", schema, toolset: "editing", modes: ["offline"],
  description: "Add individually editable WAV tracks to a new sibling copy of a saved project. Preserve MIDI, native instrument states, routing and automation. Stems default to the project start.",
};

function quoted(value: string) {
  if (/["\x00-\x1f]/.test(value)) throw new ToolError("invalid_value", "Unsupported character in track name or media path");
  return '"' + value + '"';
}

export async function assembleStemMix(ws: Workspace, request: z.infer<typeof schema>, dryRun: boolean) {
  const source = await ws.resolve(request.project);
  const output = await ws.resolve(request.output, true);
  if (path.dirname(source) !== path.dirname(output) || source === output)
    throw new ToolError("invalid_path", "Choose a new sibling project to preserve relative media references");
  const project = (await ws.read(request.project)).toString("utf8").trimEnd();
  if (!project.startsWith("<REAPER_PROJECT ") || !/\n>$/.test(project))
    throw new ToolError("invalid_project", "Expected a complete REAPER project");
  const blocks: string[] = [];
  const tracks = [];
  for (const stem of request.stems) {
    const media = await ws.resolve(stem.file);
    const relative = path.relative(path.dirname(output), media).split(path.sep).join("/");
    const audio = decodeWav(await ws.read(stem.file, 128_000_000));
    const seconds = audio.frames / audio.sampleRate;
    if (!Number.isFinite(seconds) || seconds <= 0) throw new ToolError("invalid_audio", "Expected a non-empty WAV");
    blocks.push([
      "  <TRACK", "    NAME " + quoted(stem.name),
      "    VOLPAN " + 10 ** (stem.gainDb / 20) + " " + stem.pan + " -1 -1 1",
      "    MUTESOLO " + Number(stem.mute) + " 0 0", "    MAINSEND 1 0",
      "    <ITEM", "      POSITION " + stem.positionSeconds, "      LENGTH " + seconds,
      "      LOOP 0", "      <SOURCE WAVE", "        FILE " + quoted(relative),
      "      >", "    >", "  >",
    ].join("\n"));
    tracks.push({ ...stem, seconds });
  }
  if (!dryRun) await ws.writeNew(request.output, project.slice(0,-1) + blocks.join("\n") + "\n>\n");
  return { output: request.output, dryRun, tracks };
}
