import { readPhraseTake, takeSource } from "./lead-variations.js";
import type { LiveBridge } from "./live.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { Workspace } from "./workspace.js";
import { ToolError } from "./errors.js";
import { digest } from "./render-job.js";
import { decodeWav } from "./audio.js";
import {
  arrange,
  choices,
  contextMap,
  phraseNote,
  specSchema,
  validateSpec,
  type Borrow,
  type Take,
} from "./phrase-engine.js";
import { measureGroove } from "./groove-phrasing.js";
import {
  auditionPhrases,
  exportOptions,
  reference,
  verifyPhrase,
} from "./phrase-audition.js";

const file = z.string().min(1).max(4096);
const bar = z.number().int().min(1).max(32);
const borrowSchema = z
  .object({
    rhythm: choices.optional(),
    contour: choices.optional(),
    space: choices.optional(),
    tone: choices.optional(),
  })
  .strict();
const probe = z
  .object({ file, noteOnSeconds: z.number().nonnegative() })
  .strict();
const liveSources = z
  .object({
    startBeat: z.number().nonnegative(),
    hook: takeSource.optional(),
    kick: takeSource.optional(),
    bass: takeSource.optional(),
    harmony: takeSource.optional(),
    other: takeSource.optional(),
  })
  .strict();
const compose = z
  .object({
    operation: z.literal("compose"),
    spec: specSchema.extend({ hook: specSchema.shape.hook.optional() }),
    live: liveSources.optional(),
    preference: file.optional(),
    attackProbe: probe.optional(),
  })
  .strict();
const edit = {
  session: file,
  choice: choices,
  borrow: borrowSchema.optional(),
  seed: specSchema.shape.seed.optional(),
};
const rewrite = z
  .object({
    operation: z.literal("rewrite"),
    ...edit,
    firstBar: bar,
    lastBar: bar,
  })
  .strict();
const extend = z
  .object({
    operation: z.literal("continue"),
    session: file,
    choice: choices,
    spec: specSchema,
  })
  .strict();
const audition = z
  .object({
    operation: z.literal("audition"),
    session: file,
    options: exportOptions.default({ baseline: false, companions: false }),
  })
  .strict();
const prefer = z
  .object({
    operation: z.literal("prefer"),
    manifest: file,
    blind: z.number().int().min(1).max(4),
    reason: z.string().max(500).optional(),
    borrow: borrowSchema.optional(),
  })
  .strict();
const inspect = z
  .object({
    operation: z.literal("inspect"),
    session: file,
    choice: choices.optional(),
  })
  .strict();
const schema = z.discriminatedUnion("operation", [
  compose,
  rewrite,
  extend,
  audition,
  prefer,
  prefer
    .pick({ manifest: true, blind: true })
    .extend({ operation: z.literal("verify") }),
  inspect,
  probe.extend({ operation: z.literal("measure_attack") }),
]);
export const phraseCapability = {
  name: "phrase_workbench",
  toolset: "editing",
  modes: ["offline", "live"],
  schema,
  description:
    "Compose three editable MIDI arrangements over a beat-level context map. Rewrite inclusive bars, continue a selected arrangement, borrow rhythm or pitches, measure patch attack, render a blind REAPER audition and save a project-scoped preference. Uses 4/4, quarter-note beats and workspace-relative files.",
};
const expression = z.object({
  beat: z.number().nonnegative(),
  channel: z.number().int().min(0).max(15),
  kind: z.enum(["cc", "bend"]),
  number: z.number().int().min(0).max(127),
  value: z.number().int().min(0).max(16383),
});
const take = z.object({
  id: choices,
  profile: specSchema.shape.profile,
  lead: z.array(phraseNote),
  counter: z.array(phraseNote),
  accompaniment: z.array(phraseNote),
  expression: z.array(expression),
});
const span = z.object({
  beat: z.number(),
  end: z.number(),
  pitch: z.number().optional(),
  confidence: z.number().optional(),
  onsetStrength: z.number().min(0).max(1).optional(),
});
const sessionSchema = z.object({
  version: z.literal(1),
  spec: specSchema,
  groove: z.object({ kick: z.array(span), bass: z.array(span) }).optional(),
  takes: z.array(take).length(3),
});
async function read(ws: Workspace, path: string) {
  return JSON.parse((await ws.read(path)).toString("utf8"));
}
async function session(ws: Workspace, path: string) {
  const s = sessionSchema.parse(await read(ws, path));
  validateSpec(s.spec);
  return s;
}
const error = (msg: string): never => {
  throw new ToolError("phrase_constraints", msg);
};
function donors(takes: Take[], ids: z.infer<typeof borrowSchema> = {}): Borrow {
  return Object.fromEntries(
    Object.entries(ids).map(([key, id]) => [
      key,
      takes.find((t) => t.id === id) ?? error("Missing donor take"),
    ]),
  );
}
async function attack(ws: Workspace, p: z.infer<typeof probe>) {
  const audio = decodeWav(await ws.read(p.file, 64_000_000)),
    rate = audio.sampleRate,
    first = Math.round(p.noteOnSeconds * rate);
  const size = Math.max(1, Math.round(rate * 0.002)),
    levels: number[] = [];
  for (
    let i = first;
    i + size <= Math.min(audio.frames, first + rate * 0.5);
    i += size
  ) {
    let power = 0;
    for (const ch of audio.channels)
      for (let j = i; j < i + size; j++) power += ch[j] ** 2;
    levels.push(Math.sqrt(power / (size * audio.channels.length)));
  }
  const peak = Math.max(...levels);
  const index = levels.findIndex(
    (x, i) => x >= peak * 0.12 && levels[i + 1]! >= peak * 0.12,
  );
  if (index < 0 || peak < 0.0001)
    error("No sustained attack in the half second after note-on");
  return {
    attackMs: (index * size * 1000) / rate,
    resolutionMs: (size * 1000) / rate,
    thresholdDbBelowPeak: 18.42,
  };
}
const prefSchema = z.object({
  project: z.string(),
  session: file,
  borrow: borrowSchema,
  choice: z.enum(["A", "B", "C", "D"]),
});
export async function runPhraseWorkbench(
  ws: Workspace,
  a: z.infer<typeof schema>,
  dryRun: boolean,
  bridge?: LiveBridge,
) {
  if (a.operation === "measure_attack") return attack(ws, a);
  if (a.operation === "inspect") {
    const s = await session(ws, a.session);
    return {
      context: contextMap(s.spec, s.groove),
      takes: a.choice ? s.takes.filter((t) => t.id === a.choice) : s.takes,
    };
  }
  if (a.operation === "audition") {
    const s = await session(ws, a.session);
    return dryRun
      ? { project: s.spec.project, count: a.options.baseline ? 4 : 3 }
      : auditionPhrases(ws, s.spec, s.takes, a.session, a.options);
  }
  if (a.operation === "prefer" || a.operation === "verify") {
    const manifest = z
      .object({
        session: file,
        assets: z.array(z.object({ path: file, hash: z.string() })).optional(),
        entries: z.array(
          z.object({
            blind: z.number(),
            choice: z.enum(["A", "B", "C", "D"]),
            project: file,
            mix: file,
            listen: file,
            sha256: z.string(),
            mixHash: z.string(),
            listenHash: z.string(),
          }),
        ),
      })
      .parse(await read(ws, a.manifest));
    const e =
      manifest.entries.find((e) => e.blind === a.blind) ??
      error("Blind label absent");
    const s = await session(ws, manifest.session);
    for (const [path, hash] of [
      [e.project, e.sha256],
      [e.mix, e.mixHash],
      [e.listen, e.listenHash],
    ] as const)
      if (digest(await ws.read(path, 64_000_000)) !== hash)
        error("Audition changed since rendering");
    for (const asset of manifest.assets ?? [])
      if (digest(await ws.read(asset.path, 64_000_000)) !== asset.hash)
        error("Audition asset changed since rendering");
    if (a.operation === "verify")
      return dryRun
        ? { fingerprintsVerified: true }
        : verifyPhrase(ws, e, s.spec);
    const id = e.choice;
    const borrow = a.borrow ?? (id === "D" ? {} : { contour: id, tone: id });
    const data = {
      project: s.spec.project,
      session: manifest.session,
      borrow,
      choice: id,
      reason: a.reason,
      selection: e,
    };
    const preference = "phrase-preference-" + randomUUID() + ".json";
    if (!dryRun) await ws.writeNew(preference, JSON.stringify(data));
    return { selection: e, preference: dryRun ? undefined : preference };
  }
  const old =
    a.operation === "compose" ? undefined : await session(ws, a.session);
  const input = { ...(a.operation === "rewrite" ? old!.spec : a.spec) };
  if (a.operation === "compose" && a.live) {
    const midi = { kick: [], bass: [], harmony: [], other: [], ...input.midi };
    let identity: string | undefined;
    for (const lane of ["hook", "kick", "bass", "harmony", "other"] as const) {
      const ref = a.live[lane];
      if (!ref) continue;
      if (lane === "hook" ? input.hook !== undefined : midi[lane].length > 0)
        error("Supply each lane once");
      const source = await readPhraseTake(ref, bridge);
      const stamp = JSON.stringify([source.project, source.revision]);
      if (identity && identity !== stamp)
        error("Project changed between source reads");
      identity = stamp;
      const length = lane === "hook" ? input.hookBeats : input.bars * 4;
      const notes = source.motif.flatMap((n) => {
        const start = source.startBeat + n.beat - a.live!.startBeat,
          stop = Math.min(length, start + n.duration);
        return stop > Math.max(0, start)
          ? [
              {
                ...n,
                beat: Math.max(0, start),
                duration: stop - Math.max(0, start),
              },
            ]
          : [];
      });
      if (lane === "hook") input.hook = notes;
      else midi[lane] = notes;
    }
    input.midi = midi;
  }
  const spec = specSchema.parse(input);
  let borrow: Borrow = {},
    range: [number, number] = [0, spec.bars * 4],
    base: Take | undefined;
  if (a.operation === "compose") {
    if (a.attackProbe)
      spec.attackMs = (await attack(ws, a.attackProbe)).attackMs;
    if (spec.attackMs > 250) error("Measured attack exceeds supported 250 ms");
    if (a.preference) {
      const pref = prefSchema.parse(await read(ws, a.preference));
      if (pref.project !== spec.project)
        error("Preference belongs to another project");
      const original = await session(ws, pref.session);
      if (original.spec.project !== pref.project)
        error("Preference source project changed");
      borrow = donors(original.takes, pref.borrow);
      if (pref.choice === "D" && !Object.keys(borrow).length) {
        const baseline = reference(original.spec, original.takes[0]!);
        borrow = { contour: baseline, tone: baseline };
      }
    }
  } else {
    base =
      old!.takes.find((t) => t.id === a.choice) ?? error("Missing base take");
    if (a.operation === "rewrite") {
      if (a.firstBar > a.lastBar || a.lastBar > spec.bars)
        error("Rewrite outside passage");
      range = [(a.firstBar - 1) * 4, a.lastBar * 4];
      borrow = donors(old!.takes, a.borrow);
      if (a.seed !== undefined) spec.seed = a.seed;
    } else {
      if (
        spec.bars <= old!.spec.bars ||
        ["project", "bpm", "hook", "hookBeats"].some(
          (k) =>
            JSON.stringify(Reflect.get(spec, k)) !==
            JSON.stringify(Reflect.get(old!.spec, k)),
        )
      )
        error(
          "Continue needs a longer passage with identical project, tempo and hook",
        );
      range = [old!.spec.bars * 4, spec.bars * 4];
    }
  }
  validateSpec(spec);
  const groove =
    a.operation === "rewrite"
      ? old!.groove
      : spec.groove
        ? await measureGroove(ws, spec.groove, spec.bars * 4)
        : undefined;
  const map = contextMap(spec, groove),
    takes = choices.options.map((id) =>
      arrange(spec, map, id, base, range, borrow),
    );
  const sessionPath = "phrase-session-" + randomUUID() + ".json";
  if (!dryRun)
    await ws.writeNew(
      sessionPath,
      JSON.stringify({ version: 1, spec, groove, takes }),
    );
  return {
    session: dryRun ? undefined : sessionPath,
    choices: takes.map((t) => ({
      id: t.id,
      leadNotes: t.lead.length,
      counterNotes: t.counter.length,
      accompanimentNotes: t.accompaniment.length,
    })),
    bars: spec.bars,
  };
}
