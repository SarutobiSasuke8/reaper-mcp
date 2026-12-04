import path from "node:path";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import { Workspace } from "./workspace.js";
import { chunks, fail, label, namedTrack, section } from "./studio-project.js";
import { board, excerpt, prepare, profile } from "./production-studio.js";
import { decodeWav } from "./audio.js";
import { matchListeningCopies, measureListeningAudio } from "./audition.js";
import { digest } from "./render-job.js";
import { locateReaper } from "./render.js";
import { renderSavedCandidate } from "./phrase-audition.js";

const pc = z.number().int().min(0).max(11);
const base = {
  project: z.string().regex(/\.rpp$/i),
  track: label,
  region: label,
  scale: z.array(pc).min(3).max(12),
  targets: z
    .array(z.tuple([pc, pc, pc]))
    .min(1)
    .max(64),
  preserveNotes: z.number().int().min(0).max(64).default(3),
};
const pick = { bar: z.number().int().positive().max(64) };
const ids = ["A", "B", "C"] as const;
const schema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("map"), ...base }).strict(),
  z.object({ operation: z.literal("workbench"), ...base }).strict(),
  z.object({ operation: z.literal("audition"), ...base, ...pick }).strict(),
  z
    .object({
      operation: z.literal("keep"),
      ...base,
      ...pick,
      choice: z.enum(ids),
      output: z.string().regex(/\.rpp$/i),
      sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
]);
export const refinement = {
  name: "refine_melody_bar",
  schema,
  toolset: "editing",
  modes: ["offline"],
  description:
    "Choose a bar of a monophonic MIDI lead, compare three pitch-only endings against the same rhythm and backing, keep independent selections as native REAPER takes, or export a single selected edit. Targets are three distinct destination pitch classes per bar.",
};
type Spec = z.infer<typeof schema>;
type Note = {
  on: number;
  off: number;
  pitch: number;
  vel: number;
  ch: number;
  startLine: number;
  endLine: number;
  offStatus: number;
  releaseVelocity: number;
};
type Candidate = { id: (typeof ids)[number]; pitches: number[] };
const hex = (n: number) => n.toString(16).padStart(2, "0");
const nameOf = (p: number) =>
  ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"][p % 12] +
  String(Math.floor(p / 12) - 1);

export function parseNotes(midi: string) {
  const notes: Note[] = [],
    lines = midi.split("\n");
  let tick = 0,
    active: Note | undefined;
  for (const [i, line] of lines.entries()) {
    if (/^      <SOURCE MIDI$|^        HASDATA 1 \d+ QN$|^      >$/.test(line))
      continue;
    const m = line.match(
      /^        E (\d+) ([\da-f]{2}) ([\da-f]{2}) ([\da-f]{2})$/i,
    );
    if (!m)
      return fail(
        "Use a note-only inline MIDI source without pooled data or controllers",
      );
    tick += +m[1]!;
    const st = parseInt(m[2]!, 16),
      kind = st >> 4,
      pitch = parseInt(m[3]!, 16),
      vel = parseInt(m[4]!, 16);
    if (kind === 11 && pitch === 123 && !active && i === lines.length - 2)
      continue;
    if (kind === 9 && vel > 0 && !active) {
      active = {
        on: tick,
        off: -1,
        pitch,
        vel,
        ch: st & 15,
        startLine: i,
        endLine: -1,
        offStatus: 0,
        releaseVelocity: 0,
      };
      continue;
    }
    if (
      (kind === 8 || (kind === 9 && vel === 0)) &&
      active &&
      active.pitch === pitch &&
      active.ch === (st & 15) &&
      tick > active.on
    ) {
      active.off = tick;
      active.offStatus = st;
      active.releaseVelocity = vel;
      active.endLine = i;
      notes.push(active);
      active = undefined;
      continue;
    }
    fail("Expected paired, non-overlapping notes and no expression events");
  }
  if (active) fail("Unclosed MIDI note");
  return notes;
}
function nearest(pc: number, aim: number) {
  const pitches = Array.from({ length: 11 }, (_, oct) => pc + oct * 12).filter(
    (p) => p <= 127,
  );
  return pitches.reduce((a, b) =>
    Math.abs(b - aim) < Math.abs(a - aim) ? b : a,
  );
}
export function resolveBar(
  notes: Note[],
  first: number,
  end: number,
  lock: number,
  targets: [number, number, number],
  scale: number[],
) {
  if (new Set(targets).size !== 3 || targets.some((t) => !scale.includes(t)))
    fail("Supply three distinct in-scale landing notes per bar");
  const local = notes.filter((n) => n.on >= first && n.on < end),
    original = local.map((n) => n.pitch);
  const eligible = local
    .map((n, i) => ({ n, i }))
    .filter(({ n }) => notes.indexOf(n) >= lock && n.off <= end);
  if (!eligible.length) return { local, original, choices: [] as Candidate[] };
  const last = eligible.at(-1)!,
    prev = eligible.at(-2),
    following = notes.find((n) => n.on >= end);
  const choices = ids.map((id, k) => {
    const pitches = [...original],
      anchor = last.n.pitch * 0.75 + (following?.pitch ?? last.n.pitch) * 0.25;
    let land = nearest(targets[k]!, anchor);
    // Keep most of the user's phrase. Change the approach only when there is a second free note.
    if (prev) {
      const step = k === 1 ? -1 : 1;
      const approaches = [1, 2, 3, 4]
        .map((d) => land + step * d)
        .filter((p) => p >= 0 && p <= 127 && scale.includes(p % 12));
      if (approaches.length) pitches[prev.i] = approaches[0]!;
    }
    pitches[last.i] = land;
    if (pitches.every((p, i) => p === original[i])) {
      if (prev) {
        pitches[prev.i] = land;
      }
      if (pitches.every((p, i) => p === original[i])) {
        land = land >= 72 ? land - 12 : land + 12;
        pitches[last.i] = land;
      }
    }
    return { id, pitches };
  });
  return { local, original, choices };
}
type Bar = ReturnType<typeof resolveBar> & {
  index: number;
  from: number;
  to: number;
};
function inspect(raw: string, a: Spec) {
  const tempo = raw.match(/^  TEMPO (\S+) (\d+) (\d+)/m);
  if (!tempo || raw.includes("<TEMPOENVEX"))
    return fail("Use a constant-tempo project");
  const bpm = +tempo[1]!,
    beats = (+tempo[2]! * 4) / +tempo[3]!,
    span = section(raw, a.region),
    track = namedTrack(raw, a.track);
  const selected = chunks(track, "ITEM", 4).filter(
    (t) =>
      Math.abs(+(t.match(/^      POSITION (\S+)/m)?.[1] ?? NaN) - span.start) <
        1e-6 &&
      Math.abs(
        +(t.match(/^      LENGTH (\S+)/m)?.[1] ?? NaN) -
          (span.end - span.start),
      ) < 1e-6,
  );
  if (selected.length !== 1)
    return fail("Choose a region matching one complete MIDI item");
  const item = selected[0]!,
    sources = chunks(item, "SOURCE", 6),
    midi = sources[0];
  if (
    sources.length !== 1 ||
    !midi?.startsWith("      <SOURCE MIDI") ||
    !/^      LOOP 0$/m.test(item) ||
    !/^      SOFFS 0$/m.test(item) ||
    !/^      PLAYRATE 1 /m.test(item)
  )
    return fail(
      "Expected one untrimmed, unlooped MIDI take at normal playrate",
    );
  const ppq = Number(midi.match(/HASDATA 1 (\d+) QN/)?.[1]),
    width = ppq * beats,
    count = a.targets.length;
  if (
    !Number.isSafeInteger(width) ||
    width < 1 ||
    Math.abs((count * beats * 60) / bpm - (span.end - span.start)) > 1e-5
  )
    fail("Supply one set of destinations per complete bar");
  const notes = parseNotes(midi);
  if (
    notes.some((n) => n.off > count * width) ||
    a.preserveNotes > notes.length
  )
    fail("Notes or protected opening extend beyond the passage");
  const bars: Bar[] = a.targets.map((t, i) => ({
    index: i + 1,
    from: i * width,
    to: (i + 1) * width,
    ...resolveBar(
      notes,
      i * width,
      (i + 1) * width,
      a.preserveNotes,
      t,
      a.scale,
    ),
  }));
  return { span, track, item, midi, ppq, bpm, beats, notes, bars, width };
}
type Passage = ReturnType<typeof inspect>;
function replaceItem(raw: string, p: Passage, item: string) {
  return raw.replace(p.track, () => p.track.replace(p.item, () => item));
}
function single(raw: string, p: Passage, b: Bar, c: Candidate) {
  const lines = p.midi.split("\n");
  for (const [i, n] of b.local.entries()) {
    for (const row of [n.startLine, n.endLine])
      lines[row] = lines[row]!.replace(
        / ([\da-f]{2}) ([\da-f]{2})$/i,
        (_, old, v) => " " + hex(c.pitches[i]!) + " " + v,
      );
  }
  return replaceItem(
    raw,
    p,
    p.item.replace(p.midi, () => lines.join("\n")),
  );
}
function source(
  ppq: number,
  from: number,
  to: number,
  notes: Note[],
  pitches: number[],
) {
  const events = notes
    .flatMap((n, i) => [
      { t: n.on, st: 144 + n.ch, p: pitches[i]!, v: n.vel },
      { t: n.off, st: n.offStatus, p: pitches[i]!, v: n.releaseVelocity },
    ])
    .sort((a, b) => a.t - b.t);
  let last = from;
  const rows = events.map((e) => {
    const delta = e.t - last;
    last = e.t;
    return "        E " + delta + " " + [e.st, e.p, e.v].map(hex).join(" ");
  });
  return [
    "      <SOURCE MIDI",
    "        HASDATA 1 " + ppq + " QN",
    ...rows,
    "        E " + (to - last) + " b0 7b 00",
    "      >",
  ].join("\n");
}
function workbench(raw: string, p: Passage) {
  // Move split points past held notes, keeping absolute event positions and tails intact.
  const cuts = p.bars.map((b) =>
    Math.max(b.from, ...p.notes.filter((n) => n.on < b.from).map((n) => n.off)),
  );
  cuts.push(p.bars.at(-1)!.to);
  const sec = 60 / p.bpm / p.ppq;
  const items = p.bars
    .map((b, i) => {
      const from = cuts[i]!,
        to = cuts[i + 1]!;
      if (to === from) return "";
      const choices = [{ id: "Original", pitches: b.original }, ...b.choices];
      const takeName = (c: (typeof choices)[number]) =>
        "Bar " +
        b.index +
        " - " +
        c.id +
        (c.id === "Original"
          ? ""
          : " - " +
            nameOf(
              c.pitches[b.local.filter((n) => n.off <= b.to).length - 1]!,
            ));
      const first = choices[0]!;
      const item = p.item
        .replace(
          /^      POSITION .*$/m,
          "      POSITION " + (p.span.start + from * sec),
        )
        .replace(/^      LENGTH .*$/m, "      LENGTH " + (to - from) * sec)
        .replace(
          /^      NAME .*$/m,
          () => '      NAME "' + takeName(first) + '"',
        )
        .replace(/^\s*(?:GUID|IGUID|SEL) [^\n]*\n/gm, "");
      const sources = [
        source(p.ppq, from, to, b.local, b.original),
        ...b.choices.map((c) =>
          [
            "      TAKE",
            '      NAME "' + takeName(c) + '"',
            "      TAKEVOLPAN 0 1 -1",
            "      SOFFS 0",
            "      PLAYRATE 1 1 0 -1 0 0.0025",
            source(p.ppq, from, to, b.local, c.pitches),
          ].join("\n"),
        ),
      ];
      return item.replace(p.midi, () => sources.join("\n"));
    })
    .filter(Boolean);
  let project = replaceItem(raw, p, items.join("\n"));
  const maxId = Math.max(
    0,
    ...[...project.matchAll(/^  MARKER (\d+)/gm)].map((m) => +m[1]!),
  );
  const markers = p.bars.map(
    (b, i) =>
      "  MARKER " +
      (maxId + i + 1) +
      " " +
      (p.span.start + b.from * sec) +
      ' "Return bar ' +
      b.index +
      '" 0',
  );
  project = project.replace(
    /^  (?:CURSOR|SELECTION|SELECTION2|LOOP) [^\n]*\n/gm,
    "",
  );
  return project.replace(
    /^(<REAPER_PROJECT [^\n]*\n)/,
    (h) =>
      h +
      [
        "  CURSOR " + p.span.start,
        "  LOOP 1",
        "  SELECTION " + p.span.start + " " + p.span.end,
        "  SELECTION2 " + p.span.start + " " + p.span.end,
        ...markers,
        "",
      ].join("\n"),
  );
}
export async function runRefinement(ws: Workspace, a: Spec, dry: boolean) {
  const buf = await ws.read(a.project),
    hash = digest(buf),
    raw = buf.toString("utf8").replaceAll("\r", ""),
    p = inspect(raw, a);
  const bars = p.bars.map((b) => ({
    bar: b.index,
    secondsIntoRegion: ((b.from / p.ppq) * 60) / p.bpm,
    original: b.original.map(nameOf),
    options: b.choices.map((c) => ({
      choice: c.id,
      pitches: c.pitches.map(nameOf),
    })),
  }));
  if (a.operation === "map") return { hash, bars };
  const parent = path.dirname(await ws.resolve(a.project));
  if (a.operation === "keep") {
    if (hash !== a.sourceHash)
      fail("Source changed; audition this revision again");
    const b = p.bars[a.bar - 1] ?? fail("Bar outside region"),
      c =
        b.choices.find((c) => c.id === a.choice) ??
        fail("No editable pitches in this bar");
    const dst = await ws.resolve(a.output, true);
    if (path.dirname(dst) !== parent)
      fail("Keep the project beside its source so media remains linked");
    if (!dry) await ws.writeNew(a.output, single(raw, p, b, c));
    return { project: a.output, bar: a.bar, choice: c.id, sourceHash: hash };
  }
  if (a.operation === "audition" && !p.bars[a.bar - 1]?.choices.length)
    fail("Choose a bar with unprotected notes");
  if (dry) return { hash, bars };
  const dir = await mkdtemp(path.join(parent, "Bar-refinement-")),
    relative = path.relative(ws.root, dir).split(path.sep).join("/");
  try {
    const ready = await prepare(ws, dir, a.project, raw, []),
      passage = inspect(ready.project, a);
    if (a.operation === "workbench") {
      await writeFile(
        path.join(dir, "Choose a bar.rpp"),
        workbench(ready.project, passage),
      );
      await writeFile(
        path.join(dir, "Bars.json"),
        JSON.stringify({ source: a.project, hash, bars }, null, 2),
      );
      return { project: relative + "/Choose a bar.rpp", hash, bars };
    }
    const b = passage.bars[a.bar - 1]!,
      barSec = (p.beats * 60) / p.bpm,
      range = {
        start: p.span.start + Math.max(0, b.index - 2) * barSec,
        end: Math.min(p.span.end, p.span.start + (b.index + 1) * barSec),
      };
    const exe =
        (await locateReaper()) ?? fail("Install REAPER to render a comparison"),
      prof = await profile();
    try {
      const inputs = [];
      for (const c of [
        { id: "Original", project: ready.project },
        ...b.choices.map((c) => ({
          id: c.id,
          project: single(ready.project, passage, b, c),
        })),
      ]) {
        await writeFile(path.join(dir, c.id + ".rpp"), c.project);
        await renderSavedCandidate(exe, dir, c.id, prof.cfg);
        const audio = excerpt(
          decodeWav(await readFile(path.join(dir, c.id + ".wav"))),
          range,
        );
        inputs.push({ file: c.id, audio, input: measureListeningAudio(audio) });
      }
      const { copies } = matchListeningCopies(inputs, -18),
        names = inputs.map((i) => i.file + " excerpt");
      for (const [i, c] of copies.entries())
        await writeFile(path.join(dir, names[i] + ".wav"), c.wav);
      await writeFile(
        path.join(dir, "Listen.rpp"),
        board(names, p.bpm, range.end - range.start),
      );
      const report = {
        project: relative + "/Listen.rpp",
        hash,
        bar: b.index,
        options: bars[b.index - 1],
        range,
        levels: copies.map((c) => c.report.output),
      };
      await writeFile(
        path.join(dir, "Comparison.json"),
        JSON.stringify(report, null, 2),
      );
      return report;
    } finally {
      await rm(prof.folder, { recursive: true, force: true });
    }
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
}
