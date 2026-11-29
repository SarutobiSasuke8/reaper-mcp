import { z } from "zod";
import { ToolError } from "./errors.js";
import { grooveSchema } from "./groove-phrasing.js";
// @ts-ignore Source-attributed vendored chord parser.
import { parseChord } from "../../vendor/lmms-mcp/music.mjs";

const midi = z.number().int().min(0).max(127);
export const phraseNote = z
  .object({
    beat: z.number().min(0).max(128),
    duration: z.number().positive().max(128),
    pitch: midi,
    velocity: midi.min(1).default(96),
    channel: midi.max(15).default(0),
  })
  .strict();
export type Note = z.infer<typeof phraseNote>;
export const profiles = z.enum(["pluck", "mono", "strings"]);
export const choices = z.enum(["A", "B", "C"]);
export type Choice = z.infer<typeof choices>;
export const specSchema = z
  .object({
    project: z.string().min(1).max(200),
    bpm: z.number().min(40).max(300),
    bars: z.number().int().min(2).max(32),
    tonic: midi.max(11),
    scale: z.enum(["minor", "phrygian", "major", "dorian"]),
    low: midi.default(55),
    high: midi.default(84),
    hook: z.array(phraseNote).min(1).max(128),
    hookBeats: z.number().positive().max(64),
    chords: z.array(z.string().min(1).max(16)).min(1).max(32).optional(),
    midi: z
      .object({
        kick: z.array(phraseNote).max(2048).default([]),
        bass: z.array(phraseNote).max(2048).default([]),
        harmony: z.array(phraseNote).max(2048).default([]),
        other: z.array(phraseNote).max(2048).default([]),
      })
      .strict()
      .optional(),
    groove: grooveSchema.optional(),
    backing: z.string().min(1).optional(),
    seed: z.number().int().min(0).max(2147483647).default(1),
    profile: profiles.default("mono"),
    voices: z
      .object({
        A: profiles.optional(),
        B: profiles.optional(),
        C: profiles.optional(),
      })
      .strict()
      .optional(),
    attackMs: z.number().min(0).max(250).default(0),
    finalRest: z.number().min(0).max(4).default(0.5),
    landingPitch: midi.optional(),
  })
  .strict();
export type Spec = z.infer<typeof specSchema>;
export type Span = {
  beat: number;
  end: number;
  pitch?: number;
  confidence?: number;
  onsetStrength?: number;
};
export type Groove = { kick: Span[]; bass: Span[] };
export type Expression = {
  beat: number;
  channel: number;
  kind: "cc" | "bend";
  number: number;
  value: number;
};
export type Take = {
  id: Choice;
  profile: z.infer<typeof profiles>;
  lead: Note[];
  counter: Note[];
  accompaniment: Note[];
  expression: Expression[];
};
export type Borrow = Partial<
  Record<"rhythm" | "contour" | "space" | "tone", Take>
>;
export const end = (n: Note) => n.beat + n.duration;
const sorted = (a: Note, b: Note) => a.beat - b.beat;
const scales = {
  minor: [0, 2, 3, 5, 7, 8, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  major: [0, 2, 4, 5, 7, 9, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
};
const fail = (s: string): never => {
  throw new ToolError("phrase_constraints", s);
};
export function validateSpec(s: Spec) {
  if (s.low > s.high || s.hookBeats >= 4 * s.bars - s.finalRest)
    fail("Leave room for an answer after the locked hook");
  const hook = [...s.hook].sort(sorted);
  if (
    hook.some(
      (n, i) =>
        end(n) > (hook[i + 1]?.beat ?? s.hookBeats) + 1e-8 ||
        n.pitch < s.low ||
        n.pitch > s.high,
    )
  )
    fail("Locked hook must be monophonic, within range and inside hookBeats");
  if (s.chords && s.chords.length !== s.bars) fail("Supply one chord per bar");
  if (
    s.landingPitch !== undefined &&
    (s.landingPitch < s.low || s.landingPitch > s.high)
  )
    fail("Landing pitch is outside the allowed range");
  if (s.groove && s.groove.bpm !== s.bpm)
    fail("Stem analysis and phrase BPM must agree");
  for (const lane of Object.values(s.midi ?? {}))
    if (lane.some((n) => end(n) > s.bars * 4 + 1e-8))
      fail("Context MIDI extends beyond the passage");
}
export function contextMap(s: Spec, g?: Groove) {
  const midiSpan = (n: Note) => ({
    beat: n.beat,
    end: end(n),
    pitch: n.pitch,
    confidence: 1,
  });
  const kick = s.midi?.kick.length
    ? s.midi.kick.map(midiSpan)
    : (g?.kick ?? []);
  const bass = s.midi?.bass.length
    ? s.midi.bass.map(midiSpan)
    : (g?.bass ?? []);
  const notes = [...(s.midi?.other ?? []), ...(s.midi?.harmony ?? [])];
  return Array.from({ length: s.bars * 4 }, (_, beat) => {
    const touches = (n: Span) => n.beat < beat + 1 && n.end > beat;
    const b = bass.filter(touches),
      k = kick.filter(touches);
    const occupied = notes
      .filter((n) => n.beat < beat + 1 && end(n) > beat)
      .map((n) => n.pitch);
    const symbol = s.chords?.[Math.floor(beat / 4)];
    const evidence = (s.midi?.harmony ?? [])
      .filter((n) => n.beat < beat + 1 && end(n) > beat)
      .map((n) => n.pitch % 12);
    let harmony: number[], confidence: string;
    let chordName = symbol;
    if (symbol) {
      const chord = parseChord(symbol);
      harmony = chord.intervals.map((i: number) => (i + chord.root) % 12);
      confidence = "supplied";
    } else if (evidence.length) {
      harmony = [...new Set(evidence)];
      confidence = "observed MIDI pitch classes";
      if (harmony.length === 3) {
        const names = [
          "C",
          "Db",
          "D",
          "Eb",
          "E",
          "F",
          "F#",
          "G",
          "Ab",
          "A",
          "Bb",
          "B",
        ];
        for (const root of harmony)
          for (const third of [3, 4]) {
            if (
              harmony.includes((root + third) % 12) &&
              harmony.includes((root + 7) % 12)
            ) {
              chordName = names[root] + (third === 3 ? "m" : "");
              confidence = "complete MIDI triad";
            }
          }
      }
    } else {
      harmony = [
        ...new Set(
          b.flatMap((n) => (n.pitch === undefined ? [] : [n.pitch % 12])),
        ),
      ];
      confidence = harmony.length ? "bass only" : "unknown";
    }
    const gaps: { start: number; end: number }[] = [];
    let cursor = beat;
    for (const n of [...b, ...k].sort((a, b) => a.beat - b.beat)) {
      if (n.beat > cursor) gaps.push({ start: cursor, end: n.beat });
      cursor = Math.max(cursor, Math.min(n.end, beat + 1));
    }
    if (cursor < beat + 1) gaps.push({ start: cursor, end: beat + 1 });
    return {
      beat,
      kickSource: s.midi?.kick.length ? "midi" : g ? "stem" : "unknown",
      bassSource: s.midi?.bass.length ? "midi" : g ? "stem" : "unknown",
      kick: k,
      bass: b,
      occupied,
      chord: chordName,
      harmony,
      confidence,
      gaps,
    };
  });
}
export type MapData = ReturnType<typeof contextMap>;
const clip = (x: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, x));
function noise(seed: number, a: number, b: number) {
  let x =
    Math.imul(seed + 1, 1597334677) ^
    Math.imul(a + 19, 3812015801) ^
    Math.imul(b + 317, 2654435761);
  x = Math.imul(x ^ (x >>> 16), 2246822507);
  return ((x ^ (x >>> 13)) >>> 0) / 4294967296;
}
type Slot = { beat: number; duration: number };
function rhythm(
  s: Spec,
  map: MapData,
  style: Choice,
  start: number,
  stop: number,
  borrow: Borrow,
) {
  if (borrow.rhythm)
    return borrow.rhythm.lead
      .filter((n) => n.beat >= start && n.beat < stop)
      .map((n) => ({
        beat: n.beat,
        duration: Math.min(n.duration, stop - n.beat),
      }));
  const slots: Slot[] = [];
  for (let i = Math.floor(start); i < stop; i++) {
    const ctx = map[i]!,
      onsets = [
        ...new Set(ctx.bass.map((n) => n.beat).filter((b) => b >= i)),
      ].sort((a, b) => a - b);
    let beats: number[];
    if (style === "A")
      beats = onsets.length
        ? [
            onsets[0]!,
            ...(i % 2 === 1 && onsets.length > 1 ? [onsets.at(-1)!] : []),
          ]
        : [i + (ctx.kick.length ? 0.5 : 0)];
    else if (style === "B")
      beats =
        i % 4 === 3 ? [i, i + 0.5, i + 0.75] : [i, ...(i % 2 ? [i + 0.5] : [])];
    else
      beats =
        i % 2 === 0
          ? [ctx.gaps.find((g) => g.end - g.start >= 0.2)?.start ?? i]
          : [];
    for (const b of beats)
      if (b >= start && b < stop) slots.push({ beat: b, duration: 0 });
  }
  if (!slots.length && stop - start >= 0.125)
    slots.push({ beat: start, duration: 0 });
  return slots.map((n, i) => ({
    ...n,
    duration: Math.min(
      style === "C" ? 1.45 : 0.6,
      ((slots[i + 1]?.beat ?? stop) - n.beat) * 0.84,
    ),
  }));
}

// Keep several viable pitch paths until the cadence and the following locked note are known.
function search(
  s: Spec,
  map: MapData,
  slots: Slot[],
  style: Choice,
  previous: number,
  next: number | undefined,
  land: boolean,
  borrow: Borrow,
) {
  const scale = scales[s.scale];
  const pool = Array.from(
    { length: s.high - s.low + 1 },
    (_, i) => s.low + i,
  ).filter((p) => scale.includes((p - s.tonic + 120) % 12));
  if (!pool.length) fail("Register contains no scale notes");
  type Path = { pitch: number; cost: number; parent?: Path };
  let beam: Path[] = [{ pitch: previous, cost: 0 }];
  const hook = s.hook,
    center = hook.reduce((n, x) => n + x.pitch, 0) / hook.length;
  const contour =
    slots.length && borrow.contour
      ? borrow.contour.lead.filter(
          (x) => x.beat >= slots[0]!.beat && x.beat <= slots.at(-1)!.beat,
        )
      : undefined;
  for (const [i, n] of slots.entries()) {
    const last = i === slots.length - 1,
      ctx = map[Math.floor(n.beat)]!;
    const target = contour?.length
      ? contour[
          Math.round((i * (contour.length - 1)) / Math.max(1, slots.length - 1))
        ]!.pitch
      : hook[i % hook.length]!.pitch +
        (style === "B"
          ? 9 * Math.sin((Math.PI * (i + 1)) / (slots.length + 1))
          : style === "C"
            ? 4
            : -2);
    const candidates =
      last && land && s.landingPitch !== undefined
        ? [s.landingPitch]
        : contour?.length
          ? [clip(target, s.low, s.high)]
          : pool;
    const paths: Path[] = [];
    for (const p of candidates) {
      let best: Path | undefined;
      for (const path of beam) {
        const step = p - path.pitch;
        const chordCost =
          ctx.harmony.length && !ctx.harmony.includes(p % 12)
            ? n.beat % 1 === 0
              ? 2.8
              : 1
            : 0;
        const cost =
          path.cost +
          Math.abs(p - target) * 0.48 +
          Math.abs(step) * 0.17 +
          Math.max(0, Math.abs(step) - 7) * 1.4 +
          (p === path.pitch ? 1.6 : 0) +
          (ctx.occupied.includes(p) ? 2 : 0) +
          chordCost +
          Math.abs(p - center) * 0.05 +
          (last && next !== undefined ? Math.abs(next - p) * 0.65 : 0) +
          noise(s.seed, Math.round(n.beat * 960), p + path.pitch) * 2;
        if (!best || cost < best.cost) best = { pitch: p, cost, parent: path };
      }
      paths.push(best!);
    }
    beam = paths.sort((a, b) => a.cost - b.cost).slice(0, 8);
  }
  const pitches: number[] = [];
  let tail: Path | undefined = beam[0];
  while (tail?.parent) {
    pitches.push(tail.pitch);
    tail = tail.parent;
  }
  return pitches.reverse();
}

export function arrange(
  s: Spec,
  map: MapData,
  id: Choice,
  base?: Take,
  range: [number, number] = [0, s.bars * 4],
  borrow: Borrow = {},
): Take {
  const [left, right] = range;
  const profile =
    borrow.tone?.profile ?? base?.profile ?? s.voices?.[id] ?? s.profile;
  const outside = (n: Note) => n.beat < left || end(n) > right + 1e-8;
  if (
    base &&
    base.lead.some(
      (n) =>
        (outside(n) || n.beat < s.hookBeats) &&
        (n.pitch < s.low || n.pitch > s.high),
    )
  )
    fail("Locked pitches conflict with register");
  const keep = base
    ? base.lead.filter((n) => outside(n) || n.beat < s.hookBeats)
    : s.hook;
  const leftEdge = Math.max(
    left,
    s.hookBeats,
    ...keep.filter((n) => n.beat < left).map(end),
  );
  const rightEdge = Math.min(
    right,
    ...keep.filter((n) => n.beat >= leftEdge).map((n) => n.beat),
    s.bars * 4 - s.finalRest,
  );
  const preceding = [...keep]
    .filter((n) => n.beat < leftEdge)
    .sort(sorted)
    .at(-1);
  const following = [...keep]
    .filter((n) => n.beat >= rightEdge)
    .sort(sorted)[0];
  let slots = rhythm(s, map, id, leftEdge, rightEdge, borrow);
  if (borrow.space && !borrow.rhythm) {
    const donor = borrow.space.lead.filter(
      (n) => n.beat >= leftEdge && n.beat < rightEdge,
    );
    slots = slots.flatMap((n) => {
      const d = donor.find((d) => n.beat >= d.beat && n.beat < end(d));
      return d
        ? [{ ...n, duration: Math.min(n.duration, end(d) - n.beat) }]
        : [];
    });
  }
  if (!slots.length && !base)
    fail("No space to compose within the requested locks and rests");
  if (
    borrow.rhythm &&
    borrow.space &&
    borrow.rhythm !== borrow.space &&
    slots.some(
      (n) =>
        !borrow.space!.lead.some(
          (d) => n.beat >= d.beat && n.beat + n.duration <= end(d) + 1e-8,
        ),
    )
  )
    fail("Pinned rhythm conflicts with requested rests");
  const pitches = search(
    s,
    map,
    slots,
    id,
    preceding?.pitch ?? s.tonic,
    following?.pitch,
    right === s.bars * 4 && !following,
    borrow,
  );
  const played: Note[] = [];
  const expression: Expression[] = base
    ? base.expression.filter(
        (e) =>
          e.beat < left ||
          e.beat >= right ||
          keep.some((n) => e.beat >= n.beat && e.beat < end(n)),
      )
    : [];
  for (const [i, n] of slots.entries()) {
    const prior = played.at(-1) ?? preceding;
    const beat = Math.max(
      leftEdge,
      prior ? end(prior) : 0,
      n.beat -
        (borrow.rhythm || borrow.space ? 0 : (s.attackMs * s.bpm) / 60000),
    );
    const limit = Math.min(rightEdge, slots[i + 1]?.beat ?? rightEdge);
    const duration = Math.min(
      limit - beat,
      borrow.space ? n.duration : Infinity,
      n.duration *
        (borrow.rhythm
          ? 1
          : profile === "pluck"
            ? 0.72
            : profile === "strings"
              ? 1.12
              : 1),
    );
    if (duration <= 0) fail("Attack compensation leaves no playable duration");
    const channel = s.hook[0]!.channel;
    played.push({
      beat,
      duration,
      pitch: pitches[i]!,
      channel,
      velocity: clip(
        Math.round(
          (profile === "strings" ? 74 : 88) +
            (n.beat % 1 === 0 ? 13 : 0) +
            7 * Math.sin(i * 0.8),
        ),
        1,
        127,
      ),
    });
    expression.push({
      beat,
      channel,
      kind: "cc",
      number: 1,
      value: Math.round(
        15 + 38 * Math.sin((Math.PI * (i + 1)) / (slots.length + 1)),
      ),
    });
    if (
      profile === "mono" &&
      prior &&
      Math.abs(prior.pitch - pitches[i]!) >= 4
    ) {
      expression.push(
        {
          beat,
          channel,
          kind: "bend",
          number: 0,
          value: 8192 + Math.sign(prior.pitch - pitches[i]!) * 1500,
        },
        {
          beat: beat + duration * 0.3,
          channel,
          kind: "bend",
          number: 0,
          value: 8192,
        },
      );
    }
  }
  const lead = [...keep, ...played].sort(sorted);
  const counter: Note[] = base ? base.counter.filter(outside) : [],
    accompaniment: Note[] = base ? base.accompaniment.filter(outside) : [];
  for (let beat = left; beat < right; beat += 0.5) {
    const ctx = map[Math.floor(beat)]!,
      busy = lead.some((n) => n.beat < beat + 0.48 && end(n) > beat);
    const role = busy ? accompaniment : counter;
    if ((busy && beat % 2 !== 0) || (!busy && beat % 1 !== 0.5)) continue;
    const harmony = ctx.harmony.length
      ? ctx.harmony
      : [s.tonic, (s.tonic + 7) % 12];
    const pc = harmony[(Math.floor(beat) + (busy ? 0 : 1)) % harmony.length]!;
    let pitch = (busy ? 48 : 60) + pc;
    if (
      ctx.occupied.includes(pitch) ||
      lead.some(
        (n) => n.beat < beat + 0.5 && end(n) > beat && n.pitch === pitch,
      )
    )
      pitch -= 12;
    if (!role.some((n) => n.beat < beat + 0.48 && end(n) > beat))
      role.push({
        beat,
        duration: busy ? 0.28 : 0.46,
        pitch,
        velocity: busy ? 61 : 76,
        channel: 0,
      });
  }
  return {
    id,
    profile,
    lead,
    counter: counter.sort(sorted),
    accompaniment: accompaniment.sort(sorted),
    expression: expression.sort((a, b) => a.beat - b.beat),
  };
}
