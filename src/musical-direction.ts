import { z } from "zod";
import { createHash, randomInt } from "node:crypto";
import path from "node:path";
import { copyFile, readdir } from "node:fs/promises";
import { performancePass, runPerformance } from "./performance-pass.js";
import { controls, role, roleControls, trait } from "./musical-role.js";
import { Workspace } from "./workspace.js";
import { board } from "./production-studio.js";
import { ToolError } from "./errors.js";

const label = z.string().trim().min(1).max(256),
  file = z.string().min(1),
  split = z.enum(["development", "holdout"]);
const identity = z.object({ cue: label, family: label, role, split });
const comparison = z.enum(["role", "feedback"]).default("role");
const brief = identity.extend({
  comparison,
  intent: label,
  spec: performancePass.schema,
});
const rating = z.number().int().min(1).max(5);
const score = z
  .object({
    decision: z.enum(["keep", "edit", "reject"]),
    editMinutes: z.number().nonnegative().optional(),
    ratings: z
      .object({
        roleFit: rating,
        harmony: rating,
        phrasing: rating,
        mixClarity: rating,
      })
      .strict()
      .optional(),
  })
  .strict();
const vote = z.object({
  A: score,
  B: score,
  preferred: z.enum(["A", "B", "tie", "neither"]),
  reason: label,
  advice: z.array(trait).max(6).default([]),
});
const request = z.discriminatedUnion("operation", [
  brief
    .extend({
      operation: z.literal("plan"),
      output: file,
      feedback: z.array(file).max(100).optional(),
    })
    .strict(),
  z.object({ operation: z.literal("audition"), plan: file }).strict(),
  vote.extend({ operation: z.literal("feedback"), trial: file }).strict(),
  z
    .object({
      operation: z.literal("benchmark"),
      trials: z.array(file).min(1).max(200),
    })
    .strict(),
]);
export const musicalDirection = {
  name: "musical_direction",
  toolset: "editing",
  modes: ["offline"],
  schema: request,
  description:
    "Plan a passage role, audition baseline and directed editable takes blind, review harmony, phrasing and stereo mix, record explicit listening feedback and benchmark independent cue families.",
};
const goals = {
  hook: "Repeat a recognisable contour and leave room after each statement.",
  counterline:
    "Enter around the foreground and release before its next statement.",
  arp: "Make the subdivision and chord changes audible through recurring accents.",
  "sustained lead":
    "Connect longer arrivals and leave breathing space at the cadence.",
};
const storedPlan = brief.extend({
  version: z.literal(1),
  gesture: label,
  projectHash: label,
  controls: roleControls,
  evidence: z.array(
    z.object({
      family: label,
      reason: label,
      advice: z.array(trait),
      hash: label,
    }),
  ),
});
const trialSchema = identity.extend({
  comparison,
  version: z.literal(1),
  A: z.enum(["Baseline", "Directed"]),
  planHash: label,
  id: file.optional(),
  policy: z.literal("musical-direction-v1").default("musical-direction-v1"),
});
const feedbackSchema = identity.merge(vote).extend({ trialHash: label });
const json = (x: unknown) => JSON.stringify(x, null, 2),
  hash = (v: Buffer) => createHash("sha256").update(v).digest("hex");
const parsed = (v: Buffer): unknown => JSON.parse(v.toString());
const key = (v: string) => v.trim().toLowerCase();
const adjacent = (f: string, n: string) =>
  path.posix.join(path.posix.dirname(f.replaceAll("\\", "/")), n);
const other = (v: "Baseline" | "Directed") =>
  v === "Baseline" ? "Directed" : "Baseline";
export async function runDirection(
  ws: Workspace,
  a: z.infer<typeof request>,
  dry: boolean,
) {
  if (a.operation === "plan") {
    const evidence: z.infer<typeof storedPlan>["evidence"] = [];
    const seen = new Set<string>();
    const files =
      a.feedback ??
      (await readdir(ws.root))
        .filter((f) => /^direction-feedback-[a-f0-9]{64}\.json$/.test(f))
        .sort();
    for (const f of files) {
      const raw = await ws.read(f),
        v = feedbackSchema.parse(parsed(raw));
      if (
        v.split !== "development" ||
        key(v.family) === key(a.family) ||
        v.role !== a.role ||
        seen.has(v.trialHash)
      )
        continue;
      seen.add(v.trialHash);
      evidence.push({
        family: v.family,
        reason: v.reason,
        advice: [...new Set(v.advice)],
        hash: hash(raw),
      });
    }
    const advice = evidence.flatMap((e) => e.advice);
    const count = (t: (typeof advice)[number]) =>
      advice.filter((x) => x === t).length;
    const tallied = trait.options.filter((t) => count(t) > 0);
    for (const [p, q] of [
      ["more space", "more movement"],
      ["longer notes", "shorter notes"],
    ] as const) {
      for (const t of [p, q])
        if (count(t) <= count(t === p ? q : p) && tallied.includes(t))
          tallied.splice(tallied.indexOf(t), 1);
    }
    const plan = storedPlan.parse({
      ...a,
      version: 1,
      gesture: goals[a.role],
      projectHash: hash(await ws.read(a.spec.project)),
      controls: controls(a.role, tallied),
      evidence,
    });
    if (
      a.comparison === "feedback" &&
      json(plan.controls) === json(controls(a.role, []))
    )
      throw new Error(
        "A feedback comparison needs transferable advice that changes the role controls",
      );
    if (!dry) await ws.writeNew(a.output, json(plan));
    return { plan, output: a.output, preview: dry };
  }
  if (a.operation === "audition") {
    const raw = await ws.read(a.plan),
      p = storedPlan.parse(parsed(raw));
    if (hash(await ws.read(p.spec.project)) !== p.projectHash)
      throw new Error("Source project changed since planning");
    const r = await runPerformance(
      ws,
      p.spec,
      dry,
      p.controls,
      p.comparison === "feedback" ? controls(p.role, []) : undefined,
    );
    if (!("folder" in r)) return r;
    const names = ["Listen A", "Listen B"],
      A = randomInt(2) === 0 ? "Baseline" : "Directed";
    for (const [i, t] of [A, other(A)].entries()) {
      const src = await ws.resolve(r.folder + "/" + t + " drop.wav");
      await copyFile(
        src,
        await ws.resolve(r.folder + "/" + names[i] + ".wav", true),
      );
    }
    const trial = r.folder + "/trial.json",
      compare = r.folder + "/Blind.rpp";
    await ws.writeNew(compare, board(names, r.bpm, r.span.end - r.span.start));
    await ws.writeNew(
      trial,
      json(
        trialSchema.parse({
          ...p,
          version: 1,
          A,
          id: r.folder,
          planHash: hash(raw),
        }),
      ),
    );
    return {
      trial,
      compare,
      intent: p.intent,
      gesture: p.gesture,
      clips: names.map((n) => r.folder + "/" + n + ".wav"),
    };
  }
  if (a.operation === "feedback") {
    const raw = await ws.read(a.trial),
      t = trialSchema.parse(parsed(raw));
    const feedback = feedbackSchema.parse({ ...t, ...a, trialHash: hash(raw) }),
      output = "direction-feedback-" + hash(raw) + ".json";
    if (!dry) await ws.writeNew(output, json(feedback));
    const chosen =
      a.preferred === "A" ? t.A : a.preferred === "B" ? other(t.A) : undefined;
    return {
      output,
      preview: dry,
      editableProject: chosen ? adjacent(a.trial, chosen + ".rpp") : null,
      preferredVersion:
        a.preferred === "A"
          ? t.A
          : a.preferred === "B"
            ? other(t.A)
            : a.preferred,
    };
  }
  type Row = z.infer<typeof identity> & {
    baseline: z.infer<typeof score> | null;
    directed: z.infer<typeof score> | null;
    preference: string | null;
    [key: string]: unknown;
  };
  const rows: Row[] = [],
    families = new Set<string>();
  let method: string | undefined;
  for (const f of a.trials) {
    const raw = await ws.read(f),
      t = trialSchema.parse(parsed(raw)),
      family = key(t.family);
    if (method && method !== t.comparison)
      throw new Error("Benchmark one comparison method at a time");
    method = t.comparison;
    if (families.has(family))
      throw new Error("Use one trial per independent cue family");
    families.add(family);
    const report = JSON.parse(
      (await ws.read(adjacent(f, "performance.json"))).toString(),
    );
    let v: z.infer<typeof feedbackSchema> | undefined;
    try {
      v = feedbackSchema.parse(
        parsed(await ws.read("direction-feedback-" + hash(raw) + ".json")),
      );
    } catch (e) {
      if (!(e instanceof ToolError && e.code === "not_found")) throw e;
    }
    if (v && v.trialHash !== hash(raw))
      throw new Error("Feedback belongs to a different trial");
    const flags: Record<string, string[]> = {};
    for (const name of ["Baseline", "Directed"]) {
      const ck = report.checks[name],
        mx = report.mix[name],
        phrase = report.musicalReview[name];
      if (!ck || !mx || !phrase)
        throw new Error("Incomplete review for " + name);
      flags[name] = [
        ...(!ck.openingPreserved ? ["opening changed"] : []),
        ...(ck.overlaps ? ["MIDI overlaps"] : []),
        ...(ck.pitchesOutsideScale ? ["outside supplied scale"] : []),
        ...(ck.belowAttack ? ["gate shorter than patch attack"] : []),
        ...(mx.peakDb >= 0 ? ["peak reaches full scale"] : []),
        ...(mx.monoFoldDb < -3 ? ["check mono fold-down"] : []),
        ...(phrase.tensions.some(
          (n: { resolvesByStep: boolean }) => !n.resolvesByStep,
        )
          ? ["audition sustained tension"]
          : []),
      ];
    }
    const baseline = t.A === "Baseline" ? "A" : "B",
      directed = baseline === "A" ? "B" : "A";
    rows.push({
      ...identity.parse(t),
      trial: f,
      flags,
      checks: report.checks,
      phrase: report.musicalReview,
      mix: report.mix,
      matchedLevels: report.levels,
      baseline: v?.[baseline] ?? null,
      directed: v?.[directed] ?? null,
      preference: v
        ? v.preferred === baseline
          ? "baseline"
          : v.preferred === directed
            ? "directed"
            : v.preferred
        : null,
      reason: v?.reason ?? null,
    });
  }
  const summarize = (s: z.infer<typeof split>) => {
    const group = rows.filter((r) => r.split === s),
      rated = group.filter((r) => r.preference !== null);
    const keeps = (k: "baseline" | "directed") =>
      rated.length
        ? rated.filter((r) => r[k]?.decision === "keep").length / rated.length
        : null;
    return {
      families: group.length,
      rated: rated.length,
      baselineKeepRate: keeps("baseline"),
      directedKeepRate: keeps("directed"),
      directedWins: rated.filter((r) => r.preference === "directed").length,
      ties: rated.filter((r) => r.preference === "tie").length,
      neither: rated.filter((r) => r.preference === "neither").length,
    };
  };
  return {
    comparison: method,
    development: summarize("development"),
    holdout: summarize("holdout"),
    rows,
  };
}
