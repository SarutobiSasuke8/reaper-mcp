import { refinement, runRefinement } from "./bar-refinement.js";
import {musicalDirection,runDirection} from "./musical-direction.js";
import { performancePass, runPerformance } from "./performance-pass.js";
import { attachSkills } from "./skills.js";
import { lab, runLab } from "./mix-lab.js";
import { arrangement, runArrangement } from "./arrangement.js";
import { studio, runStudio } from "./production-studio.js";
import { assembleStemMix, stemMixCapability } from "./stem-mix.js";
import { melodicEdit, editMelody } from "./melodic-edit.js";
import { fathomCapability, runFathom } from "./fathom.js";
import { phraseCapability, runPhraseWorkbench } from "./phrase-workbench.js";
import { variations, planLeadVariations } from "./lead-variations.js";
import { auditionRevision, fxAuditionCapability, revisionCapability } from "./revision.js";
import { probeCapability, probeInstrument } from "./instrument-probe.js";
import { startJobCapability, controlJobCapability, startRenderJob, controlRenderJob, jobStatus, listJobs } from "./render-job.js";
import { passageCapability, inspectPassage } from "./passage.js";
import { candidateCapability, forkSavedProject } from "./candidate.js";
import { capabilityCatalogue } from "./contract.js";
import { verifyAuditionCapability, verifyAuditionRender, verifyReopenedProject, selectAuditionCapability, selectAuditionRender, auditionCapability, createAudition } from "./audition.js";
import { autoMixCapability, autoMix } from "./automix.js";
import { lintCapability, lintArrangement } from "./lint.js";
import { finishCheckCapability, checkFinishedPiece } from "./finish-check.js";
import { loopPackCapability, exportLoopPack } from "./loop-pack.js";
import { grooveCapability, applyGroove } from "./groove.js";
import { djAnalyzeCapability, djBuildCapability, djAnalyze, djBuild } from "./dj.js";
import { isLibraryPath, readLibrary, libraryPaths } from "./compose.js";
import { sectionSchema } from "./music.js";
// House-template contract annotations and safe-error wrapper adapted for SDK 1.x.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ToolError } from "./errors.js";
import { packageVersion } from "./version.js";
import {
  instruments,
  runMusic,
  liveProject,
  renderLive,
} from "./music.js";
import {
  ReaperService,
  modeSchema,
  pathSchema,
  type Mode,
} from "./service.js";

const string = z.string().min(1).max(4096);
const mode = { mode: modeSchema };
const file = { file: string.describe("Workspace-relative filename") };
const index = z
  .number()
  .int()
  .min(0)
  .max(255)
  .describe("zero-based track index");
const seconds = z
  .number()
  .finite()
  .min(0)
  .max(86400)
  .describe("seconds")
  .default(0);
const definitions = {
  reaper_health: {
    writes: false,
    description:
      "Report offline/live availability and REAPER installation status.",
    schema: z.object(mode),
  },
  reaper_list_toolsets: {
    writes: false,
    description:
      "List supported capability groups and whether they are enabled.",
    schema: z.object(mode),
  },
  reaper_enable_toolset: {
    writes: true,
    description: "Enable a supported capability group for this server session.",
    schema: z.object({ ...mode, name: z.enum(["editing"]) }),
  },
  reaper_describe: {
    writes: false,
    description:
      "Describe a song, object path or capability, including schema units and bounds.",
    schema: z.object({ ...mode, subject: z.string().min(1).max(256).default("/project") }),
  },
  reaper_find_capability: {
    writes: false,
    description:
      "Search the available capabilities without expanding the top-level tool list.",
    schema: z.object({ ...mode, query: z.string().max(200) }),
  },
  reaper_get: {
    writes: false,
    description:
      "Read a supported object path. Track and item indexes start at zero.",
    schema: z.object({ ...mode, path: pathSchema }),
  },
  reaper_list: {
    writes: false,
    description: "List a bounded page from an array object path.",
    schema: z.object({
      ...mode,
      path: pathSchema,
      region: z.object({
        name: z.string().trim().min(1).max(200),
        occurrence: z.number().int().min(1).max(2048).optional(),
      }).strict().optional().describe("Live session track pages only. Match a named region, optionally by its one-based occurrence in timeline order."),
      offset: z
        .number()
        .int()
        .min(0)
        .max(100000)
        .describe("item offset")
        .default(0),
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .describe("item count")
        .default(100),
    }),
  },
  reaper_set: {
    writes: true,
    description:
      "Set an existing object path; validates the complete song before committing. dryRun performs validation only.",
    schema: z.object({
      ...mode,
      path: pathSchema,
      value: z.unknown(),
      dryRun: z.boolean().default(false),
    }),
  },
  reaper_project: {
    writes: true,
    description:
      "Create, open or save a song JSON/RPP project. Save creates a new file; it never overwrites.",
    schema: z.object({
      ...mode,
      operation: z.enum(["new", "open", "save"]),
      file: string.optional(),
      song: z.unknown().optional(),
    }),
  },
  reaper_import_midi: {
    writes: true,
    description:
      "Import MIDI notes with explicit PPQ; new empty songs also import tempo and meter maps.",
    schema: z.object({ ...mode, ...file, position: seconds }),
  },
  reaper_import_audio: {
    writes: true,
    description:
      "Import a WAV file as an audio item; create a new track when track is omitted.",
    schema: z.object({
      ...mode,
      ...file,
      track: index.optional(),
      position: seconds,
    }),
  },
  reaper_render: {
    writes: true,
    description:
      "Render an isolated REAPER job to WAV: mix, source stems through buses, or regions. Requires a separately installed REAPER.",
    schema: z.object({
      ...mode,
      target: z.enum(["mix", "stems", "regions"]).default("mix"),
      section: sectionSchema.optional(),
      stemTrack: z.object({index, guid: string.max(200)}).strict().optional().describe("Live stems require the index and GUID of one track"),
      fresh: z.boolean().optional().describe("Force a new offline render even for an identical audio-only mix"),
      timeoutMs: z
        .number()
        .int()
        .min(1000)
        .max(600000)
        .describe("milliseconds for the complete batch")
        .default(300000),
    }),
  },
  reaper_analyze: {
    writes: false,
    description:
      "Measure a WAV file with the ported LMMS audio analyser; LUFS and true peak are estimates.",
    schema: z.object({ ...mode, ...file, referencePath: string.optional().describe("Optional workspace-relative reference WAV"),
      section: auditionCapability.schema.shape.section.describe("Optional interval in seconds, applied to both input and reference") }),
  },
  reaper_run: {
    writes: true,
    description:
      "Run an enabled capability after describe. Arguments must match its schema. dryRun validates without mutation.",
    schema: z.object({
      ...mode,
      capability: z.string().min(1).max(100),
      args: z.unknown(),
      dryRun: z.boolean().default(false),
    }),
  },
};
function isCapability(subject: string): boolean {
  return capabilityCatalogue.some((c) => c.name === subject);
}

// Validation rules that a JSON schema cannot express (for example "give exactly one of fxGuid or fxName") are only
// visible in the validator's own messages, so include them. Values are never echoed, only field paths and rule text.
export function describeInvalidInput(error: z.ZodError): string {
  const parts = error.issues.slice(0, 4).map((issue) => {
    const where = issue.path.length ? issue.path.join(".") + ": " : "";
    return (where + issue.message).replace(/[\r\n]+/g, " ").slice(0, 160);
  });
  const more = error.issues.length > 4 ? ` (+${error.issues.length - 4} more)` : "";
  return "Input does not match the described schema" + (parts.length ? ": " + parts.join("; ") + more : "");
}

export const TOOL_CONTRACTS = Object.fromEntries(
  Object.entries(definitions).map(([name, d]) => [
    name,
    {
      ...d,
      annotations: {
        readOnlyHint: !d.writes,
        destructiveHint: d.writes,
        idempotentHint: !d.writes,
        openWorldHint: false,
      },
    },
  ]),
);
export type ToolName = keyof typeof definitions;
export async function call(
  service: ReaperService,
  name: ToolName,
  raw: unknown,
): Promise<CallToolResult> {
  try {
    if (Buffer.byteLength(JSON.stringify(raw) ?? "") > 2_000_000)
      throw new ToolError("limit", "Request exceeds 2 MB");
    const args = definitions[name].schema.strict().parse(raw) as Record<
      string,
      unknown
    >;
    const recovery = name === "reaper_get" && /^\/operations(?:\/|$)/.test(String(args.path));
    const selected = recovery ? "offline" :
      name === "reaper_health"
        ? (await service.live?.available())
          ? "live"
          : "offline"
        : await service.selectMode(args.mode as Mode);
    if (definitions[name].writes && !service.allowWrites)
      throw new ToolError("writes_disabled", "Writes are disabled");
    let value: unknown;
    if (args.region && (selected !== "live" || !["/project/session/tracks", "/project/session/selected_tracks"].includes(String(args.path))))
      throw new ToolError("invalid_path", "Use region with a live session track page");
    const common = new Set([
      "reaper_health",
      "reaper_list_toolsets",
      "reaper_enable_toolset",
      "reaper_describe",
      "reaper_find_capability",
    ]);
    if (recovery) {
      if (!service.live) throw new ToolError("live_unavailable", "No bridge directory configured");
      value = await service.live.outcomes(String(args.path).split("/")[2]);
    } else if ((name === "reaper_get" || name === "reaper_list") && String(args.path).startsWith("/render_jobs")) {
      const id=String(args.path).split("/")[2];
      if(id && name==="reaper_list")throw new ToolError("invalid_path","Use get for an individual job");
      if(id)value=await jobStatus(service.workspace,id);
      else{
        const jobs=await listJobs(service.workspace);
        const offset=Number(args.offset??0);
        value=name==="reaper_get"?jobs:{total:jobs.length,offset,items:jobs.slice(offset,offset+Number(args.limit))};
      }
    } else if(name==="reaper_run" && args.capability===refinement.name){
      if(!service.enabled.has("editing"))throw new ToolError("toolset_disabled","Enable the editing toolset first");
      value=await runRefinement(service.workspace,refinement.schema.parse(args.args),Boolean(args.dryRun));
    } else if(name==="reaper_run" && args.capability===musicalDirection.name){
      if(!service.enabled.has("editing"))throw new ToolError("toolset_disabled","Enable the editing toolset first");
      value=await runDirection(service.workspace,musicalDirection.schema.parse(args.args),Boolean(args.dryRun));
    } else if(name==="reaper_run" && args.capability===performancePass.name){
      if(!service.enabled.has("editing"))throw new ToolError("toolset_disabled","Enable the editing toolset first");
      value=await runPerformance(service.workspace,performancePass.schema.parse(args.args),Boolean(args.dryRun));
    } else if(name==="reaper_run" && args.capability===lab.name){
      if(!service.enabled.has("editing"))throw new ToolError("toolset_disabled","Enable the editing toolset first");
      value=await runLab(service.workspace,lab.schema.parse(args.args),Boolean(args.dryRun));
    } else if(name==="reaper_run" && args.capability===arrangement.name){
      if(!service.enabled.has("editing"))throw new ToolError("toolset_disabled","Enable the editing toolset first");
      value=await runArrangement(service.workspace,arrangement.schema.parse(args.args),Boolean(args.dryRun));
    } else if(name==="reaper_run" && args.capability===studio.name){
      if(!service.enabled.has("editing")) throw new ToolError("toolset_disabled","Enable the editing toolset first");
      value=await runStudio(service.workspace,studio.schema.parse(args.args),Boolean(args.dryRun));
    } else if(name==="reaper_run" && args.capability===stemMixCapability.name){
      if(!service.enabled.has("editing")) throw new ToolError("toolset_disabled","Enable the editing toolset first");
      value=await assembleStemMix(service.workspace,stemMixCapability.schema.parse(args.args),Boolean(args.dryRun));
    } else if(name==="reaper_run" && args.capability===melodicEdit.name){
      if(!service.enabled.has("editing"))throw new ToolError("toolset_disabled","Enable the editing toolset first");
      value=editMelody(melodicEdit.schema.parse(args.args));
    } else if (name==="reaper_run" && args.capability===fathomCapability.name) {
      if(!service.enabled.has("editing"))throw new ToolError("toolset_disabled","Enable the editing toolset first");
      value=await runFathom(service.workspace,fathomCapability.schema.parse(args.args),Boolean(args.dryRun));
    } else if (name==="reaper_run" && args.capability===phraseCapability.name) {
      if(!service.enabled.has("editing")) throw new ToolError("toolset_disabled","Enable the editing toolset first");
      value=await runPhraseWorkbench(service.workspace,phraseCapability.schema.parse(args.args),Boolean(args.dryRun),selected==="live"?service.live:undefined);
    } else if (name==="reaper_run" && args.capability===variations.name) {
      if (!service.enabled.has("editing")) throw new ToolError("toolset_disabled","Enable the editing toolset first");
      value = await planLeadVariations(variations.schema.parse(args.args),selected === "live" ? service.live : undefined,service.workspace);
    } else if (name==="reaper_run" && (args.capability===revisionCapability.name || args.capability===fxAuditionCapability.name)) {
      if(!service.enabled.has("editing"))throw new ToolError("toolset_disabled","Enable the editing toolset first");
      const recipe = args.capability===fxAuditionCapability.name ? fxAuditionCapability : revisionCapability;
      value=await auditionRevision(service.workspace,recipe.schema.parse(args.args),Boolean(args.dryRun));
    } else if (name==="reaper_run" && args.capability===probeCapability.name) {
      if(!service.enabled.has("editing"))throw new ToolError("toolset_disabled","Enable the editing toolset first");
      value=await probeInstrument(service.workspace,probeCapability.schema.parse(args.args),Boolean(args.dryRun));
    } else if (name==="reaper_run" && args.capability===controlJobCapability.name) {
      if(!service.enabled.has("editing"))throw new ToolError("toolset_disabled","Enable the editing toolset first");
      value=await controlRenderJob(service.workspace,controlJobCapability.schema.parse(args.args),Boolean(args.dryRun));
    } else if (name==="reaper_run" && args.capability===startJobCapability.name) {
      if(!service.enabled.has("editing"))throw new ToolError("toolset_disabled","Enable the editing toolset first");
      if(selected!=="live")throw new ToolError("unsupported_offline","Starting a render job requires a live project");
      value=await startRenderJob(service.live!,service.workspace,startJobCapability.schema.parse(args.args),Boolean(args.dryRun));
    } else if ((name === "reaper_get" || name === "reaper_list") && isLibraryPath(args.path)) {
      const found = readLibrary(args.path);
      if (found === undefined) throw new ToolError("not_found", "Unknown library path; use /styles, /personas or /personas/{id}");
      if (name === "reaper_get") value = found;
      else {
        if (!Array.isArray(found)) throw new ToolError("invalid_path", "List requires an array path");
        const offset = args.offset as number;
        value = { total: found.length, offset, items: found.slice(offset, offset + (args.limit as number)) };
      }
    } else if (name === "reaper_run" && args.capability === djAnalyzeCapability.name) {
      if (!service.enabled.has("editing")) throw new ToolError("toolset_disabled", "Enable the editing toolset first");
      value = await djAnalyze(service.workspace, djAnalyzeCapability.schema.parse(args.args));
    } else if (name === "reaper_run" && args.capability === candidateCapability.name) {
      if (!service.enabled.has("editing")) throw new ToolError("toolset_disabled", "Enable the editing toolset first");
      value = await forkSavedProject(service.workspace, candidateCapability.schema.parse(args.args), args.dryRun as boolean);
    } else if (name === "reaper_run" && args.capability === finishCheckCapability.name) {
      if (!service.enabled.has("editing")) throw new ToolError("toolset_disabled", "Enable the editing toolset first");
      value = await checkFinishedPiece(service.workspace, finishCheckCapability.schema.parse(args.args));
    } else if (name === "reaper_run" && args.capability === loopPackCapability.name) {
      if (!service.enabled.has("editing")) throw new ToolError("toolset_disabled", "Enable the editing toolset first");
      value = await exportLoopPack(service.workspace, loopPackCapability.schema.parse(args.args), Boolean(args.dryRun));
    } else if (name==="reaper_run" && args.capability===passageCapability.name) {
      if(!service.enabled.has("editing")) throw new ToolError("toolset_disabled","Enable editing first");
      value=await inspectPassage(service.workspace,passageCapability.schema.parse(args.args),Boolean(args.dryRun));
    } else if (name === "reaper_run" && args.capability === auditionCapability.name) {
      if (!service.enabled.has("editing")) throw new ToolError("toolset_disabled", "Enable the editing toolset first");
      value = await createAudition(service.workspace, auditionCapability.schema.parse(args.args), args.dryRun as boolean);
    } else if (name === "reaper_run" && args.capability === verifyAuditionCapability.name) {
      if (!service.enabled.has("editing")) throw new ToolError("toolset_disabled", "Enable the editing toolset first");
      const request = verifyAuditionCapability.schema.parse(args.args);
      value = "reopen" in request
        ? await verifyReopenedProject(service.workspace, request.receipt, Boolean(args.dryRun))
        : await verifyAuditionRender(service.workspace, request);
    } else if (name === "reaper_run" && args.capability === selectAuditionCapability.name) {
      if (!service.enabled.has("editing")) throw new ToolError("toolset_disabled", "Enable the editing toolset first");
      value = await selectAuditionRender(service.workspace, selectAuditionCapability.schema.parse(args.args), args.dryRun as boolean);
    } else if (selected === "live" && !common.has(name)) {
      if (
        (name === "reaper_get" || name === "reaper_list") &&
        args.path === "/instruments"
      ) {
        const all = await instruments();
        value =
          name === "reaper_get"
            ? all
            : {
                total: all.length,
                offset: args.offset,
                items: all.slice(
                  args.offset as number,
                  (args.offset as number) + (args.limit as number),
                ),
              };
      } else if (name === "reaper_run") {
        if (!service.enabled.has("editing"))
          throw new ToolError(
            "toolset_disabled",
            "Enable the editing toolset first",
          );
        if (args.capability === lintCapability.name)
          value = await lintArrangement(service.live!, lintCapability.schema.parse(args.args));
        else if (args.capability === grooveCapability.name)
          value = await applyGroove(service.live!, grooveCapability.schema.parse(args.args), args.dryRun as boolean);
        else if (args.capability === djBuildCapability.name)
          value = await djBuild(service.live!, service.workspace, djBuildCapability.schema.parse(args.args), args.dryRun as boolean);
        else if (args.capability === autoMixCapability.name)
          value = await autoMix(service.live!, service.workspace, autoMixCapability.schema.parse(args.args), args.dryRun as boolean);
        else value = await runMusic(
          service.live!,
          args.capability as string,
          args.args,
          args.dryRun as boolean,
          service.workspace,
        );
      } else if (name === "reaper_project") {
        value = await liveProject(
          service.live!,
          service.workspace,
          args.operation as string,
          args.file as string | undefined,
          args.song,
        );
      } else if (name === "reaper_render") {
        if (args.target === "stems" && !args.stemTrack)
          throw new ToolError("invalid_input", "Live stem rendering requires stemTrack index and GUID");
        if (args.target !== "stems" && args.stemTrack)
          throw new ToolError("invalid_input", "stemTrack requires target stems");
        if (args.target === "regions")
          throw new ToolError(
            "unsupported_live",
            "Live region rendering requires explicit section bounds with target mix",
          );
        value = await renderLive(
          service.live!,
          service.workspace,
          args.timeoutMs as number,
          args.section as z.infer<typeof sectionSchema> | undefined,
          args.stemTrack as { index: number; guid: string } | undefined,
        );
      } else if (name === "reaper_analyze") {
        value = await service.analyze(args.file as string, args.referencePath as string | undefined, args.section as {startSeconds:number;endSeconds:number}|undefined);
      } else if (name === "reaper_get")
        value = await service.live!.get(args.path as string);
      else if (name === "reaper_list") {
        value = await service.live!.list(args.path as string, args.offset as number, args.limit as number, args.region as {name: string; occurrence?: number} | undefined);
      } else if (name === "reaper_set")
        value = await service.live!.set(
          args.path as string,
          args.value,
          args.dryRun as boolean,
        );
      else
        throw new ToolError(
          "unsupported_live",
          "Capability is not implemented live; select offline explicitly if appropriate",
        );
    } else
      switch (name) {
        case "reaper_health":
          value = await service.health();
          break;
        case "reaper_list_toolsets":
          value = [
            {
              name: "editing",
              enabled: service.enabled.has("editing"),
              capabilities: capabilityCatalogue.map(
                (c) => c.name,
              ),
            },
          ];
          break;
        case "reaper_enable_toolset":
          service.enabled.add(args.name as string);
          value = { enabled: args.name };
          break;
        case "reaper_describe":
          value = {
            supportedModes: ["offline", "live"],
            ...(args.subject === "/project" && { capabilities: capabilityCatalogue.map(c => c.name), tools: Object.keys(definitions) }),
            definition: args.subject === "reaper_render"
              ? { name: "reaper_render", description: definitions.reaper_render.description, schema: z.toJSONSchema(definitions.reaper_render.schema) }
              : service.describe(args.subject as string),
            // The path list is the same for every subject, so a capability gets a pointer to it instead of a copy.
            live: isCapability(args.subject as string) ? { paths: 'Describe "/project" for the readable and settable live paths' } : {
              get: [
                "/project",
                "/operations",
                "/operations/{operationId}",
                "/project/tempo",
                "/project/tempo_map",
                "/project/transport",
                "/project/master/fx",
                "/project/master/fx/{fx}/parameters",
                "/project/master/fx/{fx}/parameters/{parameter}",
                "/project/master/fx/{fx}/parameters/{parameter}/envelope",
                "/markers",
                "/tracks/{index}/items",
                "/tracks/{index}/items/{item}",
                "/tracks/{index}/notes",
                "/tracks",
                "/tracks/{index}",
                "/tracks/{index}/sends",
                "/tracks/{index}/receives",
                "/tracks/{index}/fx",
                "/tracks/{index}/fx/{fx}/parameters",
                "/tracks/{index}/fx/{fx}/parameters/{parameter}",
                "/tracks/{index}/fx/{fx}/parameters/{parameter}/envelope",
              ],
              library: libraryPaths,
              list: ["/project/session/tracks", "/project/session/selected_tracks"],
              trackAddressing:
                "{index} is zero-based; a track GUID in braces from /tracks works in its place and survives reordering",
              transactions:
                "live_batch runs several edit capabilities as one undo step and rolls back on failure",
              set: [
                "/tracks/{index}/name",
                "/tracks/{index}/volume_db",
                "/tracks/{index}/pan",
                "/tracks/{index}/mute",
                "/tracks/{index}/solo",
              ],
            },
          };
          break;
        case "reaper_find_capability":
          const terms = (args.query as string).toLowerCase().split(/[\s_-]+/).filter(Boolean);
          const matches = capabilityCatalogue
            .filter(c => {
              const haystack = (c.name + " " + c.description).toLowerCase();
              return terms.every(term => haystack.includes(term));
            })
            .map((c) => ({
              name: c.name,
              description: c.description,
              toolset: c.toolset,
              modes: c.modes,
              maturity: c.maturity,
              acceptance: c.acceptance,
            }));
          // Keep the empty catalogue enumerable by reaper_run clients.
          value = terms.includes("render") && terms.every(t => definitions.reaper_render.description.toLowerCase().includes(t))
            ? [{name:"reaper_render", kind:"tool", description:"Call reaper_render directly. " + definitions.reaper_render.description}, ...matches]
            : matches;
          break;
        case "reaper_get":
          value = service.get(args.path as string);
          break;
        case "reaper_list":
          value = service.list(
            args.path as string,
            args.offset as number,
            args.limit as number,
          );
          break;
        case "reaper_set":
          value = service.set(
            args.path as string,
            args.value,
            args.dryRun as boolean,
          );
          break;
        case "reaper_project":
          value = await service.project(
            args.operation as "new" | "open" | "save",
            args.file as string | undefined,
            args.song,
          );
          break;
        case "reaper_import_midi":
          value = await service.importMidi(
            args.file as string,
            args.position as number,
          );
          break;
        case "reaper_import_audio":
          value = await service.importAudio(
            args.file as string,
            args.track as number | undefined,
            args.position as number,
          );
          break;
        case "reaper_render":
          if (args.stemTrack) throw new ToolError("unsupported_offline", "stemTrack requires live mode");
          if (args.section) throw new ToolError("unsupported_offline", "Section rendering requires live mode");
          value = await service.render(
            args.target as "mix" | "stems" | "regions",
            args.timeoutMs as number,
            Boolean(args.fresh),
          );
          break;
        case "reaper_analyze":
          value = await service.analyze(args.file as string, args.referencePath as string | undefined, args.section as {startSeconds:number;endSeconds:number}|undefined);
          break;
        case "reaper_run":
          value = service.run(
            args.capability as string,
            args.args,
            args.dryRun as boolean,
          );
          break;
      }
    const result = { mode: selected, result: value };
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
    };
  } catch (error) {
    const code =
      error instanceof ToolError
        ? error.code
        : error instanceof z.ZodError
          ? "invalid_input"
          : "internal_error";
    const message =
      error instanceof ToolError
        ? error.message
        : error instanceof z.ZodError
          ? describeInvalidInput(error)
          : "Operation failed; inspect local inputs and server configuration";
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            mode: "unresolved",
            error: { code, message },
          }),
        },
      ],
    };
  }
}
export function createMcpServer(service: ReaperService): McpServer {
  const server = new McpServer({
    name: "reaper-mcp",
    version: packageVersion,
  });
  // Serialize calls so async imports cannot overwrite edits made while reading files.
  let queue: Promise<unknown> = Promise.resolve();
  for (const [name, contract] of Object.entries(TOOL_CONTRACTS)) {
    if (contract.writes && !service.allowWrites) continue;
    server.registerTool(
      name,
      {
        description: contract.description,
        inputSchema: contract.schema,
        annotations: contract.annotations,
      },
      async (args: unknown) => {
        const result = queue.then(() => call(service, name as ToolName, args));
        queue = result.catch(() => {});
        return result;
      },
    );
  }
  attachSkills(server);
  return server;
}
