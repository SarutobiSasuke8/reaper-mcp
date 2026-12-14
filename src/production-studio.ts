import {
  captureMap,
  rebuild,
  recordMap,
  applyMap,
  markSections,
} from "./reference-map.js";
import { surgeRequest, loadSurge, surgeRoots } from "./studio-surge.js";
import { indexRequest, indexProjects } from "./studio-library.js";
import path from "node:path";
import os from "node:os";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { z } from "zod";
import { Workspace } from "./workspace.js";
import { decodeWav } from "./audio.js";
// @ts-ignore Vendored PCM encoder.
import * as studioAudio from "../../vendor/lmms-mcp/audio.mjs";
const { detectOnsets, encodeWav, spectrum } = studioAudio;
import { matchListeningCopies, measureListeningAudio } from "./audition.js";
import { digest } from "./render-job.js";
import { locateReaper } from "./render.js";
import { liveIni } from "./profile.js";
import { renderSavedCandidate } from "./phrase-audition.js";
import {
  bank,
  buildCandidate,
  chunks,
  fail,
  label,
  layer,
  muted,
  namedTrack,
  section,
  tracks,
  variant,
} from "./studio-project.js";

const file = z.string().min(1).max(4096);
const input = z
  .object({
    operation: z.literal("audition"),
    project: file,
    library: file,
    source: label,
    region: label,
    rhythmGuide: z
      .object({ file: file, startSeconds: z.number().nonnegative().default(0) })
      .optional(),
    variants: z.array(variant).min(2).max(4),
    targetLeadLufs: z.number().min(-45).max(-12).default(-24),
  })
  .strict();
const layerLead = input
  .pick({
    project: true,
    library: true,
    source: true,
    region: true,
    targetLeadLufs: true,
  })
  .extend({
    operation: z.literal("layer_lead"),
    core: layer,
    supports: z.array(layer).min(1).max(3),
  })
  .strict();
const enrich = z
  .object({
    operation: z.literal("attach_previews"),
    library: file,
    receipts: z.array(file).min(1).max(64),
    output: file.regex(/\.json$/i),
  })
  .strict();
const catalogue = z
  .object({
    operation: z.literal("search"),
    library: file,
    query: z.string().default(""),
    pitch: z.number().int().min(0).max(127).optional(),
    preferences: z.array(file).max(64).default([]),
    includeInstalledSurge: z.boolean().default(false),
  })
  .strict();
const recall = z
  .object({
    operation: z.literal("verify"),
    receipt: file,
    choice: z.number().int().min(1).max(4),
  })
  .strict();
const bypass = recall.extend({ operation: z.literal("bypass") });
const keep = z
  .object({
    operation: z.literal("keep"),
    receipt: file,
    choice: z.number().int().min(1).max(4),
    output: file.regex(/\.rpp$/i),
    reason: z.string().max(500).default(""),
  })
  .strict();
const schema = z.discriminatedUnion("operation", [
  input,
  layerLead,
  catalogue,
  recall,
  bypass,
  keep,
  surgeRequest,
  indexRequest,
  enrich,
  captureMap,
  rebuild,
]);
export const studio = {
  name: "production_studio",
  toolset: "editing",
  modes: ["offline"],
  schema,
  description:
    "Compare a single lead against an expressive layer stack. Map reference passages and rebuild a region with unchanged MIDI across saved instrument patches. Search texture patches, audition matched editable layer and performance alternatives over a named region, inspect stereo and low-end measurements, keep a winner, or verify a reopened render. Choices are one-based.",
};
type Audio = { sampleRate: number; frames: number; channels: Float32Array[] };
const relative = (ws: Workspace, p: string) =>
  path.relative(ws.root, p).split(path.sep).join("/");
const getText = async (ws: Workspace, p: string) =>
  (await ws.read(p)).toString("utf8").replaceAll("\r", "");
async function library(ws: Workspace, p: string) {
  const entries = bank.parse(JSON.parse(await getText(ws, p)));
  if (new Set(entries.map((e) => e.id)).size !== entries.length)
    fail("Patch identifiers must be unique");
  return entries;
}
async function search(ws: Workspace, a: z.infer<typeof catalogue>) {
  const entries = await library(ws, a.library),
    terms = a.query.toLowerCase().split(/\W+/).filter(Boolean);
  const score = (s: string) =>
    terms.filter((t) => s.toLowerCase().includes(t)).length;
  const preferences = new Map<string, string[]>();
  for (const project of a.preferences) {
    const text = await getText(ws, project),
      meta = text.match(/^    \|Texture selection ([A-Za-z0-9+/=]+)$/m);
    if (!meta) continue;
    const pref = z
      .object({ patches: z.array(label), reason: z.string() })
      .parse(JSON.parse(Buffer.from(meta[1]!, "base64").toString("utf8")));
    for (const id of pref.patches)
      preferences.set(id, [...(preferences.get(id) ?? []), pref.reason]);
  }
  const curated = entries
    .filter(
      (e) =>
        a.pitch === undefined ||
        !e.register ||
        (e.register[0] <= a.pitch && a.pitch <= e.register[1]),
    )
    .map((e) => ({
      ...e,
      listeningNotes: preferences.get(e.id) ?? [],
      score: score(
        [
          e.id,
          e.engine,
          ...e.tags,
          ...e.controls,
          ...(preferences.get(e.id) ?? []),
        ].join(" "),
      ),
    }))
    .filter((e) => !terms.length || e.score)
    .sort((a, b) => b.score - a.score);
  const installed: string[] = [];
  if (a.includeInstalledSurge) {
    for (const root of surgeRoots())
      for (const group of ["patches_factory", "patches_3rdparty"]) {
        const names = await readdir(path.join(root, group), {
          recursive: true,
        }).catch(() => [] as string[]);
        installed.push(
          ...names
            .filter((n) => n.endsWith(".fxp") && (!terms.length || score(n)))
            .map((n) => path.join(group, n)),
        );
      }
  }
  return {
    curated,
    installedMatches: installed.length,
    installedPaths: installed.slice(0, 100),
  };
}
export function excerpt(a: Audio, s: { start: number; end: number }): Audio {
  const from = Math.round(s.start * a.sampleRate),
    to = Math.round(s.end * a.sampleRate);
  if (to > a.frames + 1 || from >= to)
    fail("Render does not cover the complete region");
  return {
    ...a,
    frames: Math.min(to, a.frames) - from,
    channels: a.channels.map((c) => c.subarray(from, to)),
  };
}
export function diagnostics(a: Audio) {
  let total = 0,
    side = 0,
    mono = 0,
    bass = 0,
    lo = 0,
    cross = 0,
    ll = 0,
    rr = 0;
  const alpha = 1 - Math.exp((-2 * Math.PI * 180) / a.sampleRate);
  for (let i = 0; i < a.frames; i++) {
    const l = a.channels[0]![i]!,
      r = (a.channels[1] ?? a.channels[0])![i]!,
      m = (l + r) * 0.5;
    lo += alpha * (m - lo);
    bass += lo * lo;
    total += (l * l + r * r) / 2;
    side += ((l - r) / 2) ** 2;
    mono += m * m;
    cross += l * r;
    ll += l * l;
    rr += r * r;
  }
  return {
    sideEnergyFraction: side / (total || 1),
    monoFoldDb: 10 * Math.log10(Math.max(1e-12, mono / (total || 1))),
    correlation: cross / Math.sqrt(ll * rr || 1),
    lowMidChannelRmsDb: 10 * Math.log10(Math.max(1e-12, bass / a.frames)),
  };
}
export async function profile() {
  const folder = await mkdtemp(path.join(os.tmpdir(), "studio-render-"));
  const cfg = path.join(folder, "render.ini");
  try {
    const vst =
      process.env.REAPER_MCP_VST_PATHS ??
      (process.platform === "win32"
        ? "%COMMONPROGRAMFILES%\\VST3;%LOCALAPPDATA%\\Programs\\Common\\VST3"
        : undefined);
    await writeFile(cfg, liveIni(process.platform, "dummy", vst));
    if (process.platform === "win32" && process.env.APPDATA)
      for (const file of [
        "reaper-vstplugins64.ini",
        "reaper-vstshells64.ini",
      ]) {
        await copyFile(
          path.join(process.env.APPDATA, "REAPER", file),
          path.join(folder, file),
        ).catch((e) => {
          if (e.code !== "ENOENT") throw e;
        });
      }
    return { folder, cfg };
  } catch (e) {
    await rm(folder, { recursive: true, force: true });
    throw e;
  }
}
export async function prepare(
  ws: Workspace,
  dir: string,
  base: string,
  p: string,
  templates: string[],
) {
  const deps: Record<string, string> = {};
  // Media remains shared with the original project. Snapshot all project-local JSFX and sample atlases.
  for (const m of [
    ...p.matchAll(
      /^([ \t]*FILE[ \t]+)(?:"([^"]+)"|'([^']+)'|([^\s]+))([^\n]*)$/gm,
    ),
  ]) {
    const value = m[2] ?? m[3] ?? m[4]!;
    const ref = path.isAbsolute(value)
      ? relative(ws, value)
      : path.join(path.dirname(base), value);
    const source = await ws.resolve(ref),
      media = relative(ws, source);
    if (!deps[media]) deps[media] = digest(await ws.read(media, 128_000_000));
    p = p.replace(
      m[0],
      () =>
        m[1] +
        '"' +
        path.relative(dir, source).split(path.sep).join("/") +
        '"' +
        m[5],
    );
  }
  const effects = path.join(dir, "Effects");
  await mkdir(effects);
  for (const folder of new Set(
    [base, ...templates].map((x) => path.join(path.dirname(x), "Effects")),
  )) {
    let src: string;
    try {
      src = await ws.resolve(folder);
    } catch {
      continue;
    }
    for (const entry of await readdir(src, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name),
        rel = path.relative(src, file),
        dst = path.join(effects, rel);
      const data = await ws.read(relative(ws, file), 128_000_000),
        key = relative(ws, dst),
        hash = digest(data);
      if (deps[key] && deps[key] !== hash)
        fail("Conflicting JSFX or atlas " + rel);
      if (!deps[key]) {
        await mkdir(path.dirname(dst), { recursive: true });
        await writeFile(dst, data);
        deps[key] = hash;
      }
    }
  }
  const effect = await readFile(
    new URL("../../bridge/StudioFinish", import.meta.url),
  );
  const effectPath = path.join(effects, "StudioFinish");
  if (
    deps[relative(ws, effectPath)] &&
    deps[relative(ws, effectPath)] !== digest(effect)
  )
    fail("StudioFinish name collision");
  await writeFile(effectPath, effect);
  deps[relative(ws, effectPath)] = digest(effect);
  return { project: p, deps };
}
function solo(
  project: string,
  originalCount: number,
  layerCount: number,
  detector?: string,
) {
  let result = project;
  const key = detector ? namedTrack(project, detector) : undefined;
  for (const t of tracks(project).slice(0, originalCount))
    result = result.replace(
      t,
      t === key
        ? t.replace(/^    MAINSEND .*$/m, "    MAINSEND 0 0")
        : muted(t),
    );
  if (tracks(result).length < originalCount + layerCount + 1)
    fail("Unexpected candidate routing");
  return result;
}
export function board(
  names: string[],
  bpm: number,
  seconds: number,
  titles?: string[],
) {
  return (
    [
      '<REAPER_PROJECT 0.1 "7" 1',
      "  TEMPO " + bpm + " 4 4",
      "  SELECTION 0 " + seconds,
      "  LOOP 1",
      ...names.map((file, i) =>
        [
          "  <TRACK",
          '    NAME "' +
            file +
            (titles ? " - " + titles[i % titles.length] : "") +
            '"',
          "    MUTESOLO 0 " + (i === 0 ? 1 : 0) + " 0",
          "    <ITEM",
          "      POSITION 0",
          "      LENGTH " + seconds,
          "      LOOP 0",
          "      <SOURCE WAVE",
          '        FILE "' + file + '.wav"',
          "      >",
          "    >",
          "  >",
        ].join("\n"),
      ),
      ">",
    ].join("\n") + "\n"
  );
}
const manifest = z.object({
  section: z.object({
    start: z.number().nonnegative(),
    end: z.number().positive(),
  }),
  deps: z.record(z.string(), z.string()),
  choices: z.array(
    z.object({
      name: label,
      project: file,
      hash: z.string(),
      mix: file,
      mixHash: z.string(),
      variant: variant,
    }),
  ),
});
async function compare(
  ws: Workspace,
  a: z.infer<typeof input>,
  dry: boolean,
  mapped?: Awaited<ReturnType<typeof applyMap>>,
  matchSolos = false,
) {
  const raw = mapped?.project ?? (await getText(ws, a.project)),
    s = section(raw, a.region),
    entries = await library(ws, a.library),
    fx = new Map<string, string>(),
    templates: string[] = [];
  const ids = new Set(a.variants.flatMap((v) => v.layers.map((l) => l.patch)));
  for (const id of ids) {
    const patch =
      entries.find((e) => e.id === id) ?? fail("Unknown patch " + id);
    const state =
      chunks(
        namedTrack(await getText(ws, patch.project), patch.track),
        "FXCHAIN",
        4,
      )[0] ?? fail("Missing FX chain for " + id);
    fx.set(id, state.replace(/^\s*FXID \{[^}]+\}\n/gm, ""));
    templates.push(patch.project);
  }
  if (a.rhythmGuide) {
    const guide = decodeWav(await ws.read(a.rhythmGuide.file, 128_000_000));
    const guideAudio = excerpt(guide, {
      start: Math.max(0, s.start - a.rhythmGuide.startSeconds),
      end: s.end - a.rhythmGuide.startSeconds,
    });
    const bpm = Number(raw.match(/^  TEMPO (\S+)/m)?.[1]);
    const beats = detectOnsets(guideAudio).onsets.map(
      (sec: number) =>
        ((sec + Math.max(s.start, a.rhythmGuide!.startSeconds)) * bpm) / 60,
    );
    for (const v of a.variants)
      if (v.performance)
        v.performance.avoidBeats = [...v.performance.avoidBeats, ...beats];
  }
  for (const v of a.variants) buildCandidate(raw, a.source, v, fx, 0, s);
  if (dry) return { section: s, variants: a.variants, patches: [...ids] };
  const exe =
    (await locateReaper()) ?? fail("Install REAPER to audition patches");
  const dir = await mkdtemp(
    path.join(path.dirname(await ws.resolve(a.project)), "Studio-"),
  );
  const prof = await profile();
  try {
    const prepared = await prepare(ws, dir, a.project, raw, templates),
      p = prepared.project;
    const render = async (name: string, project: string) => {
      await writeFile(path.join(dir, name + ".rpp"), project);
      await renderSavedCandidate(exe, dir, name, prof.cfg);
      return excerpt(
        decodeWav(await readFile(path.join(dir, name + ".wav"))),
        s,
      );
    };
    const bed = await render(
      "Backing",
      p.replace(namedTrack(p, a.source), muted(namedTrack(p, a.source))),
    );
    const bedBands = spectrum(bed).bandsDbfs;
    const choices = [],
      names: string[] = [],
      mixes = [],
      solos = [];
    for (const [i, v] of a.variants.entries()) {
      const id = String.fromCharCode(65 + i),
        base = buildCandidate(p, a.source, v, fx, 0, s);
      const dryLead = await render(
        id + " instrument",
        solo(base, tracks(p).length, v.layers.length, v.finish?.sidechainTrack),
      );
      const measurement = measureListeningAudio(dryLead),
        trim = Math.min(
          a.targetLeadLufs - measurement.lufs,
          -1.1 - measurement.peakDb,
        );
      const tuned = buildCandidate(p, a.source, v, fx, trim, s),
        audio = await render(id, tuned);
      const bands = spectrum(dryLead).bandsDbfs;
      const bandBalance = Object.fromEntries(
        Object.keys(bands).map((key) => [
          key,
          {
            backingDb: bedBands[key],
            leadDb: bands[key] + trim,
            leadMinusBackingDb: bands[key] + trim - bedBands[key],
          },
        ]),
      );
      const soloName = id + " solo";
      if (matchSolos)
        solos.push({ file: soloName, audio: dryLead, input: measurement });
      else
        await writeFile(
          path.join(dir, soloName + ".wav"),
          encodeWav({
            ...dryLead,
            channels: dryLead.channels.map((c) =>
              c.map((x) => x * 10 ** (trim / 20)),
            ),
          }),
        );
      mixes.push({ file: id, audio, input: measureListeningAudio(audio) });
      names.push(id + " mix");
      choices.push({
        name: v.name,
        project: relative(ws, path.join(dir, id + ".rpp")),
        hash: digest(Buffer.from(tuned)),
        mix: relative(ws, path.join(dir, id + ".wav")),
        mixHash: digest(await readFile(path.join(dir, id + ".wav"))),
        bandBalance,
        trim,
        leadLufs: measurement.lufs + trim,
        stereo: diagnostics(audio),
        layerStereo: diagnostics(dryLead),
        variant: v,
      });
    }
    if (mapped)
      await writeFile(path.join(dir, "Listening map.json"), mapped.receipt);
    const soloCopies = solos.length
      ? matchListeningCopies(solos, a.targetLeadLufs).copies
      : [];
    for (const [i, c] of soloCopies.entries())
      await writeFile(path.join(dir, solos[i]!.file + ".wav"), c.wav);
    const boardNames = [
      ...names,
      ...names.map((n) => n.replace(" mix", " solo")),
    ];
    const boardTitles = [...choices, ...choices].map((c) => c.name);
    if (mapped?.reference) {
      const { audio, start } = mapped.reference;
      const ref = excerpt(audio, { start, end: start + s.end - s.start });
      mixes.push({
        file: "Reference",
        audio: ref,
        input: measureListeningAudio(ref),
      });
      names.push("Reference");
      boardNames.push("Reference");
      boardTitles.push("Source excerpt");
    }
    const { copies } = matchListeningCopies(mixes, -18);
    for (const [i, c] of copies.entries())
      await writeFile(path.join(dir, names[i] + ".wav"), c.wav);
    const switchboard = path.join(dir, "Audition.rpp");
    const listeningBoard = board(
      boardNames,
      Number(p.match(/^  TEMPO (\S+)/m)?.[1]),
      s.end - s.start,
      boardTitles,
    );
    await writeFile(
      switchboard,
      mapped ? markSections(listeningBoard, mapped.spans, 0) : listeningBoard,
    );
    const receipt = relative(ws, path.join(dir, "studio.json"));
    await ws.writeNew(
      receipt,
      JSON.stringify(
        {
          ...(mapped
            ? {
                listeningMap: "Listening map.json",
                mapHash: digest(mapped.receipt),
              }
            : {}),
          section: s,
          source: a.project,
          region: a.region,
          deps: prepared.deps,
          choices,
          ...(soloCopies.length
            ? { soloLevels: soloCopies.map((c) => c.report.output) }
            : {}),
          levels: copies.map((c) => c.report.output),
        },
        null,
        2,
      ),
    );
    return { receipt, switchboard: relative(ws, switchboard), choices };
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  } finally {
    await rm(prof.folder, { recursive: true, force: true });
  }
}
export async function runStudio(
  ws: Workspace,
  a: z.infer<typeof schema>,
  dry: boolean,
) {
  if (a.operation === "map_reference") return recordMap(ws, a, dry);
  if (a.operation === "layer_lead") {
    const layers = [a.core, ...a.supports];
    if (new Set(layers.map((l) => l.role ?? l.patch)).size !== layers.length)
      fail("Give each layer a distinct role or patch name");
    return compare(
      ws,
      input.parse({
        operation: "audition",
        project: a.project,
        region: a.region,
        source: a.source,
        library: a.library,
        targetLeadLufs: a.targetLeadLufs,
        variants: [
          { name: "Single lead", layers: [a.core] },
          { name: "Layered lead", layers },
        ],
      }),
      dry,
      undefined,
      true,
    );
  }
  if (a.operation === "rebuild") {
    const mapped = await applyMap(ws, a, await getText(ws, a.project));
    const request = input.parse({
      operation: "audition",
      project: a.project,
      source: a.source,
      region: a.region,
      library: a.library,
      targetLeadLufs: a.targetLeadLufs,
      variants: a.patches.map((p) => ({ name: p, layers: [{ patch: p }] })),
    });
    return {
      ...(await compare(ws, request, dry, mapped)),
      referenceMap: a.map,
      sections: mapped.spans,
    };
  }
  if (a.operation === "load_surge_patch") return loadSurge(ws, a, dry);
  if (a.operation === "attach_previews") {
    const entries = await library(ws, a.library);
    for (const file of a.receipts) {
      const r = manifest.parse(JSON.parse(await getText(ws, file)));
      for (const [i, c] of r.choices.entries()) {
        if (c.variant.layers.length !== 1) continue;
        const e = entries.find((e) => e.id === c.variant.layers[0]!.patch);
        if (!e) continue;
        const preview = path
          .join(path.dirname(file), String.fromCharCode(65 + i) + " solo.wav")
          .split(path.sep)
          .join("/");
        const audio = decodeWav(await ws.read(preview, 128_000_000));
        measureListeningAudio(audio);
        e.preview = preview;
      }
    }
    if (!dry) await ws.writeNew(a.output, JSON.stringify(entries, null, 2));
    return {
      library: a.output,
      previewCount: entries.filter((e) => e.preview).length,
      entries,
      dryRun: dry,
    };
  }
  if (a.operation === "index") return indexProjects(ws, a, dry);
  if (a.operation === "search") return search(ws, a);
  if (a.operation === "audition") return compare(ws, a, dry);
  const receipt = manifest.parse(JSON.parse(await getText(ws, a.receipt))),
    c = receipt.choices[a.choice - 1] ?? fail("Unknown choice");
  const bytes = await ws.read(c.project),
    original = await ws.read(c.mix, 128_000_000);
  if (digest(bytes) !== c.hash || digest(original) !== c.mixHash)
    fail("Saved project or reference render changed");
  for (const [f, hash] of Object.entries(receipt.deps))
    if (digest(await ws.read(f, 128_000_000)) !== hash)
      fail("Changed media or effect: " + f);
  if (a.operation === "keep") {
    const dst = await ws.resolve(a.output, true),
      src = await ws.resolve(c.project);
    if (path.dirname(src) !== path.dirname(dst))
      fail("Keep the new project beside the audition candidates");
    if (!dry) {
      const preference = Buffer.from(
        JSON.stringify({
          patches: c.variant.layers.map((l) => l.patch),
          reason: a.reason,
        }),
      ).toString("base64");
      const note =
        "    |Texture selection " +
        preference +
        "\n    |Production Studio choice " +
        a.choice +
        " - " +
        c.name +
        "\n    |" +
        a.reason.replace(/[\r\n\x00-\x1f]/g, " ");
      const originalText = bytes.toString("utf8");
      const existing = chunks(originalText, "NOTES", 2)[0];
      if (existing) {
        await ws.writeNew(
          a.output,
          originalText.replace(
            existing,
            () => existing.slice(0, -3) + note + "\n  >",
          ),
        );
      } else
        await ws.writeNew(
          a.output,
          bytes
            .toString("utf8")
            .replace(
              /^(<REAPER_PROJECT [^\n]*\n)/,
              (header) => header + "  <NOTES 0 2\n" + note + "\n  >\n",
            ),
        );
    }
    return { project: a.output, choice: c.name, reason: a.reason, dryRun: dry };
  }
  if (dry)
    return {
      project: c.project,
      dependenciesVerified: true,
      operation: a.operation,
    };
  const exe = (await locateReaper()) ?? fail("Install REAPER to verify"),
    prof = await profile(),
    dir = path.dirname(await ws.resolve(c.project));
  const name = "Recall-" + path.basename(prof.folder);
  if (a.operation === "bypass") {
    try {
      const project = bytes.toString("utf8"),
        bus = namedTrack(project, "Instrument bus");
      if (!bus.includes('<JS "StudioFinish"'))
        fail("Choose a candidate with a finishing chain");
      let unprocessed = project.replace(
        bus,
        bus.replace("BYPASS 0 0 0", "BYPASS 1 0 0"),
      );
      for (const track of tracks(project))
        if (track.includes('<JS "StudioFinish"') && track !== bus)
          unprocessed = unprocessed.replace(track, muted(track));
      await writeFile(path.join(dir, name + ".rpp"), unprocessed, {
        flag: "wx",
      });
      await renderSavedCandidate(exe, dir, name, prof.cfg);
      const inputs = [
        {
          file: "Processed",
          audio: excerpt(decodeWav(original), receipt.section),
        },
        {
          file: "Bypassed",
          audio: excerpt(
            decodeWav(await readFile(path.join(dir, name + ".wav"))),
            receipt.section,
          ),
        },
      ];
      const { copies } = matchListeningCopies(
        inputs.map((i) => ({ ...i, input: measureListeningAudio(i.audio) })),
        -18,
      );
      const out = await mkdtemp(path.join(dir, "Finish-AB-"));
      for (const [i, copy] of copies.entries())
        await writeFile(path.join(out, inputs[i]!.file + ".wav"), copy.wav);
      const bpm = Number(project.match(/^  TEMPO (\S+)/m)?.[1]);
      await writeFile(
        path.join(out, "Bypass.rpp"),
        board(
          inputs.map((i) => i.file),
          bpm,
          receipt.section.end - receipt.section.start,
        ),
      );
      return {
        project: relative(ws, path.join(out, "Bypass.rpp")),
        outputs: copies.map((c) => c.report.output),
      };
    } finally {
      await rm(prof.folder, { recursive: true, force: true });
      await rm(path.join(dir, name + ".rpp"), { force: true });
      await rm(path.join(dir, name + ".wav"), { force: true });
    }
  }
  try {
    await writeFile(path.join(dir, name + ".rpp"), bytes, { flag: "wx" });
    await renderSavedCandidate(exe, dir, name, prof.cfg);
    const ref = excerpt(decodeWav(original), receipt.section),
      fresh = excerpt(
        decodeWav(await readFile(path.join(dir, name + ".wav"))),
        receipt.section,
      );
    if (
      ref.frames !== fresh.frames ||
      ref.sampleRate !== fresh.sampleRate ||
      ref.channels.length !== fresh.channels.length
    )
      fail("Reopened audio format changed");
    const before = measureListeningAudio(ref),
      after = measureListeningAudio(fresh);
    let error = 0,
      energy = 0;
    for (const [j, ch] of ref.channels.entries())
      for (let i = 0; i < ch.length; i++) {
        error += (ch[i]! - fresh.channels[j]![i]!) ** 2;
        energy += ch[i]! ** 2;
      }
    const waveformError = Math.sqrt(error / energy),
      deltaLu = Math.abs(before.lufs - after.lufs);
    const text = bytes.toString("utf8"),
      all = tracks(text),
      busIndex = all.indexOf(namedTrack(text, "Instrument bus")),
      count = c.variant.layers.length,
      first = busIndex - count;
    const isolated = solo(text, first, count, c.variant.finish?.sidechainTrack);
    const layerChecks = [];
    for (const [j, l] of c.variant.layers.entries()) {
      let one = isolated;
      for (let k = 0; k < count; k++)
        if (k !== j) one = one.replace(all[first + k]!, muted(all[first + k]!));
      const key = name + "-layer-" + j;
      try {
        await writeFile(path.join(dir, key + ".rpp"), one, { flag: "wx" });
        await renderSavedCandidate(exe, dir, key, prof.cfg);
        const layer = excerpt(
          decodeWav(await readFile(path.join(dir, key + ".wav"))),
          receipt.section,
        );
        layerChecks.push({ patch: l.patch, ...measureListeningAudio(layer) });
      } finally {
        await rm(path.join(dir, key + ".rpp"), { force: true });
        await rm(path.join(dir, key + ".wav"), { force: true });
      }
    }
    return {
      project: c.project,
      dependenciesVerified: true,
      layerChecks,
      waveformError,
      deltaLu,
      closeWaveform: waveformError <= 0.01,
      withinLevelTolerance: deltaLu <= 0.5,
      frames: ref.frames,
    };
  } finally {
    await Promise.all([
      rm(prof.folder, { recursive: true, force: true }),
      ...[".rpp", ".wav"].map((ext) =>
        rm(path.join(dir, name + ext), { force: true }),
      ),
    ]);
  }
}
