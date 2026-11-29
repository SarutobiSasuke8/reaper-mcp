import { z } from "zod";
import { ToolError } from "./errors.js";

export const label = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^"\x00-\x1f]+$/);
const controlLane = z
  .object({
    parameter: z.number().int().min(0).max(65535),
    points: z
      .array(
        z.object({
          seconds: z.number().nonnegative(),
          value: z.number().min(0).max(1),
        }),
      )
      .min(1)
      .max(256),
  })
  .strict();
const db = z.number().min(-60).max(12);
export const layer = z
  .object({
    patch: label,
    role: label.optional(),
    expression: z
      .array(
        z
          .object({
            beat: z.number().nonnegative(),
            gainDb: z.number().min(-90).max(6),
          })
          .strict(),
      )
      .min(2)
      .max(512)
      .optional(),
    gainDb: db.default(0),
    pan: z.number().min(-1).max(1).default(0),
    controls: z.array(controlLane).max(16).default([]),
    octave: z.number().int().min(-2).max(2).default(0),
  })
  .strict();
export const performance = z
  .object({
    attackMs: z.number().min(0).max(300).default(0),
    gate: z.number().min(0.1).max(1.5).default(1),
    velocity: z.number().min(0.25).max(1.5).default(1),
    preserveNotes: z.number().int().nonnegative().default(0),
    expression: z.number().int().min(1).max(127).optional(),
    bend: z.number().int().min(-8192).max(8191).optional(),
    avoidBeats: z.array(z.number().nonnegative()).max(512).default([]),
    clearanceBeats: z.number().min(0).max(0.25).default(0.1),
  })
  .strict();
export const finish = z
  .object({
    warmth: z.number().min(0).max(1).default(0),
    room: z.number().min(0).max(0.75).default(0),
    delay: z.number().min(0).max(0.65).default(0),
    duck: z.number().min(0).max(1).default(0),
    sidechainTrack: label.optional(),
    automation: z
      .array(z.object({ seconds: z.number().nonnegative(), gainDb: db }))
      .max(100)
      .default([]),
  })
  .strict();
export const variant = z
  .object({
    name: label,
    layers: z.array(layer).min(1).max(4),
    performance: performance.optional(),
    finish: finish.optional(),
  })
  .strict();
export const patch = z
  .object({
    id: label,
    engine: label,
    tags: z.array(label).max(40),
    project: z.string(),
    track: label,
    register: z
      .tuple([
        z.number().int().min(0).max(127),
        z.number().int().min(0).max(127),
      ])
      .optional(),
    controls: z.array(label).default([]),
    preview: z.string().optional(),
  })
  .strict();
export const bank = z.array(patch).min(1).max(4096);
export const fail = (msg: string): never => {
  throw new ToolError("studio_input", msg);
};
export const gain = (db: number) => 10 ** (db / 20);
export function chunks(text: string, key: string, indent: number): string[] {
  const lines = text.replaceAll("\r", "").split("\n"),
    result: string[] = [];
  const start = " ".repeat(indent) + "<" + key;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line !== start && !line.startsWith(start + " ")) continue;
    const begin = i;
    let depth = 1;
    while (depth && ++i < lines.length) {
      const s = lines[i]!.trim();
      if (s.startsWith("<")) depth++;
      else if (s === ">") depth--;
    }
    if (depth) fail("Incomplete " + key + " block");
    result.push(lines.slice(begin, i + 1).join("\n"));
  }
  return result;
}
export const tracks = (p: string) => chunks(p, "TRACK", 2);
export function namedTrack(p: string, name: string) {
  const found = tracks(p).filter((t) =>
    t
      .match(/^    NAME (?:"([^"]*)"|([^\n]+))/m)
      ?.slice(1)
      .includes(name),
  );
  return found.length === 1
    ? found[0]!
    : fail("Expected one track named " + name);
}
export function section(p: string, name: string) {
  const markers = [
    ...p.matchAll(/^  MARKER (\d+) ([\d.e+-]+) "([^"]*)" 1\b/gm),
  ];
  const starts = markers.filter((m) => m[3] === name);
  if (starts.length !== 1) fail("Expected a unique region named " + name);
  const start = starts[0]!,
    end = markers.find(
      (m) => m[1] === start[1] && !m[3] && +m[2]! > +start[2]!,
    );
  if (!end) throw new Error("Missing region end");
  return { start: +start[2]!, end: +end[2]! };
}
const hex = (v: number) => v.toString(16).padStart(2, "0");
type Performance = z.infer<typeof performance>;
export function shapeItem(
  item: string,
  bpm: number,
  octave: number,
  perf?: Performance,
  passage?: { start: number; end: number },
) {
  if (!perf && !octave) return item;
  const src = chunks(item, "SOURCE", 6)[0];
  if (!src?.startsWith("      <SOURCE MIDI"))
    return fail("A performance needs inline MIDI");
  const ppq = Number(src.match(/HASDATA 1 (\d+) QN/)?.[1]);
  if (
    !ppq ||
    /(?:^|\n)\s*(?:<X|<x|e |E [^\n]* [^\n]* [^\n]* [^\n]* [^\n]*)/.test(src)
  )
    fail("Unsupported MIDI event format");
  if (
    !/^\s*SOFFS 0(?:\.0+)?$/m.test(item) ||
    !/^      PLAYRATE 1 /m.test(item) ||
    !/^      LOOP 0$/m.test(item)
  )
    fail(
      "Performance editing requires an unlooped, untrimmed MIDI take at normal rate",
    );
  const rows = [
    ...src.matchAll(/^        E (\d+) ([\da-f]+) ([\da-f]+) ([\da-f]+)$/gim),
  ];
  if (!rows.length) fail("MIDI take has no standard events");
  let tick = 0,
    count = 0;
  const pending = new Map<
    string,
    { start: number; played: number; locked: boolean }
  >();
  const events: {
    tick: number;
    status: number;
    a: number;
    b: number;
    order: number;
  }[] = [];
  const pos =
    (Number(item.match(/^      POSITION (\S+)/m)?.[1] ?? 0) * bpm) / 60;
  const emit = (t: number, status: number, a: number, b: number) =>
    events.push({ tick: t, status, a, b, order: events.length });
  for (const m of rows) {
    tick += Number(m[1]);
    const status = parseInt(m[2]!, 16),
      type = status >> 4,
      channel = status & 15;
    let a = parseInt(m[3]!, 16),
      b = parseInt(m[4]!, 16),
      played = tick;
    if (type === 9 || type === 8) {
      const key = channel + "-" + a;
      a += 12 * octave;
      if (a < 0 || a > 127) fail("Layer exceeds MIDI pitch range");
      if (type === 9 && b) {
        if (pending.has(key)) fail("Overlapping equal pitches are ambiguous");
        const onsetSeconds = ((pos + tick / ppq) * 60) / bpm;
        const outside =
          passage &&
          (onsetSeconds < passage.start - 1e-7 ||
            onsetSeconds >= passage.end - 1e-7);
        const locked = Boolean(outside) || count++ < (perf?.preserveNotes ?? 0);
        if (perf && !locked) {
          played = Math.max(
            0,
            tick - Math.round((perf.attackMs * bpm * ppq) / 60000),
          );
          for (const beat of perf.avoidBeats) {
            const distance = pos + played / ppq - beat;
            if (distance >= 0 && distance < perf.clearanceBeats)
              played = Math.round((beat - pos + perf.clearanceBeats) * ppq);
          }
          b = Math.max(1, Math.min(127, Math.round(b * perf.velocity)));
          if (perf.expression !== undefined)
            emit(played, 176 + channel, 11, perf.expression);
          if (perf.bend !== undefined) {
            const value = 8192 + perf.bend;
            emit(played, 224 + channel, value & 127, value >> 7);
          }
        }
        pending.set(key, { start: tick, played, locked });
      } else {
        const n = pending.get(key);
        if (!n) return fail("Unpaired MIDI note-off");
        played = n.locked
          ? tick
          : n.played +
            Math.max(1, Math.round((tick - n.start) * (perf?.gate ?? 1)));
        if (perf?.bend !== undefined && !n.locked)
          emit(played, 224 + channel, 0, 64);
        pending.delete(key);
      }
    }
    emit(played, status, a, b);
  }
  if (pending.size) fail("Unpaired MIDI note-on");
  const limit = Math.round(
    ((Number(item.match(/^      LENGTH (\S+)/m)?.[1]) * bpm) / 60) * ppq,
  );
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  let previous = 0;
  const edited = events
    .map((e) => {
      const at = Math.min(e.tick, limit),
        delta = at - previous;
      previous = at;
      return (
        "        E " + delta + " " + [e.status, e.a, e.b].map(hex).join(" ")
      );
    })
    .join("\n");
  const first = rows[0]!,
    last = rows.at(-1)!;
  const original = src.slice(first.index, last.index! + last[0].length);
  if (original.split("\n").length !== rows.length)
    fail("Interleaved MIDI metadata requires native editing");
  return item.replace(src, () => src.replace(original, () => edited));
}
export function appendTracks(p: string, add: string[]) {
  return p.trimEnd().slice(0, -1) + add.join("\n") + "\n>\n";
}
export function muted(t: string) {
  return t.replace(/^    MUTESOLO .*$/m, "    MUTESOLO 1 0 0");
}
export function buildCandidate(
  p: string,
  source: string,
  v: z.infer<typeof variant>,
  fx: Map<string, string>,
  trim = 0,
  passage?: { start: number; end: number },
) {
  const target = namedTrack(p, source),
    items = chunks(target, "ITEM", 4);
  if (!items.length || items.some((i) => !i.includes("<SOURCE MIDI")))
    fail("Choose a MIDI instrument track");
  const bpm = Number(p.match(/^  TEMPO (\S+)/m)?.[1]);
  if (!bpm || (v.performance && p.includes("<TEMPOENVEX")))
    fail("Performance editing needs a constant tempo");
  const list = tracks(p),
    start = list.length,
    level = Number(target.match(/^    VOLPAN (\S+)/m)?.[1] ?? 1);
  const newTracks = v.layers.map((l) => {
    const expression: string[] = [];
    if (l.expression) {
      if (!passage || p.includes("<TEMPOENVEX"))
        return fail("Layer expression requires a constant-tempo region");
      const length = ((passage.end - passage.start) * bpm) / 60;
      const points = l.expression;
      if (
        points[0]!.beat !== 0 ||
        points.some(
          (pt, i) =>
            pt.beat > length + 1e-7 ||
            (i > 0 && pt.beat <= points[i - 1]!.beat),
        )
      )
        fail(
          "Layer expression must start at beat zero and ascend within the region",
        );
      expression.push(
        "    <VOLENV2",
        "      ACT 1 -1",
        "      VIS 1 1 1",
        "      VOLTYPE 0",
        ...points.map(
          (pt) =>
            "      PT " +
            (passage.start + (pt.beat * 60) / bpm) +
            " " +
            gain(pt.gainDb) +
            " 0",
        ),
        "    >",
      );
    }
    let state = fx.get(l.patch) ?? fail("Unknown texture " + l.patch);
    for (const lane of l.controls) {
      if (!state.includes("<VST "))
        fail("Normalized parameter lanes require a VST instrument");
      const point = state.indexOf("      WAK ");
      if (point < 0 || state.includes("<PARMENV " + lane.parameter + " "))
        fail("Missing or occupied parameter lane");
      if (
        lane.points.some(
          (pt, i) => i > 0 && pt.seconds <= lane.points[i - 1]!.seconds,
        )
      )
        fail("Envelope points must ascend");
      const envelope = [
        "      <PARMENV " + lane.parameter + " 0 1 0",
        "        ACT 1 -1",
        "        VIS 1 1 1",
        ...lane.points.map(
          (pt) => "        PT " + pt.seconds + " " + pt.value + " 0",
        ),
        "      >",
        "",
      ].join("\n");
      state = state.slice(0, point) + envelope + state.slice(point);
    }
    return [
      "  <TRACK",
      '    NAME "' + (l.role ?? l.patch) + '"',
      "    VOLPAN " + gain(l.gainDb) * level + " " + l.pan + " -1 -1 1",
      "    MUTESOLO 0 0 0",
      "    MAINSEND 0 0",
      ...expression,
      state,
      ...items.map((i) =>
        shapeItem(i, bpm, l.octave, v.performance, passage).replace(
          /^\s*(?:GUID|IGUID|POOLEDEVTS|FXID) \{[^}]+\}\n/gm,
          "",
        ),
      ),
      "  >",
    ].join("\n");
  });
  const f = v.finish,
    receives = newTracks.map(
      (_, i) => "    AUXRECV " + (start + i) + " 0 1 0 0 0 0 0 0 -1:U 0 -1",
    );
  if (f?.sidechainTrack) {
    const side = list.indexOf(namedTrack(p, f.sidechainTrack));
    if (list[side] === target) fail("Choose a separate detector track");
    receives.push("    AUXRECV " + side + " 0 1 0 0 0 0 0 2 -1:U 0 -1");
  }
  if (f?.duck && !f.sidechainTrack) fail("Ducking needs a detector track");
  const returns: string[] = [];
  const bus = [
    "  <TRACK",
    '    NAME "Instrument bus"',
    "    NCHAN 4",
    "    VOLPAN " + gain(trim) + " 0 -1 -1 1",
    "    MUTESOLO 0 0 0",
    "    MAINSEND 1 0",
    ...receives,
  ];
  if (f) {
    bus.push(
      "    <FXCHAIN",
      "      BYPASS 0 0 0",
      '      <JS "StudioFinish" ""',
      "        " + [f.warmth, 0, 0, f.duck, 60 / bpm, 0].join(" "),
      "      >",
      "      WAK 0 0",
      "    >",
    );
    for (const [i, amount] of [f.room, f.delay].entries()) {
      if (!amount) continue;
      returns.push(
        [
          "  <TRACK",
          '    NAME "' + (i === 0 ? "Room return" : "Tempo delay return") + '"',
          "    VOLPAN " + amount + " 0 -1 -1 1",
          "    MUTESOLO 0 0 0",
          "    MAINSEND 1 0",
          "    AUXRECV " +
            (start + newTracks.length) +
            " 0 1 0 0 0 0 0 0 -1:U 0 -1",
          "    <FXCHAIN",
          "      BYPASS 0 0 0",
          '      <JS "StudioFinish" ""',
          "        " +
            [0, i === 0 ? 0.75 : 0, i === 1 ? 0.65 : 0, 0, 60 / bpm, 1].join(
              " ",
            ),
          "      >",
          "      WAK 0 0",
          "    >",
          "  >",
        ].join("\n"),
      );
    }
    if (
      f.automation.some(
        (pt, i) => i > 0 && pt.seconds <= f.automation[i - 1]!.seconds,
      )
    )
      fail("Bus envelope points must ascend");
    if (f.automation.length)
      bus.push(
        "    <VOLENV2",
        "      ACT 1 -1",
        "      VIS 1 1 1",
        "      VOLTYPE 0",
        ...f.automation.map(
          (pt) => "      PT " + pt.seconds + " " + gain(pt.gainDb) + " 0",
        ),
        "    >",
      );
  }
  bus.push("  >");
  return appendTracks(
    p.replace(target, () => muted(target)),
    [...newTracks, bus.join("\n"), ...returns],
  );
}
