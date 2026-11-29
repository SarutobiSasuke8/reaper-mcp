import { z } from "zod";
import { phraseNote, end, type Note } from "./phrase-engine.js";
import { ToolError } from "./errors.js";
// @ts-ignore Vendored chord parser.
import { parseChord } from "../../vendor/lmms-mcp/music.mjs";

const bounds = {
  from: z.number().min(0).max(128),
  to: z.number().positive().max(128),
};
const passage = { notes: z.array(phraseNote).max(2048), ...bounds };
const answers = z
  .object({
    operation: z.literal("answers"),
    ...passage,
    theme: z.array(phraseNote).min(2).max(16),
    tonic: z.number().int().min(0).max(11),
    scale: z.enum(["major", "minor", "dorian", "phrygian"]),
    chords: z.array(z.string().min(1).max(24)).min(1).max(32),
    low: z.number().int().min(0).max(127),
    high: z.number().int().min(0).max(127),
    breath: z.number().min(0).max(4).default(0.5),
    landing: z.enum(["root", "third", "fifth"]).default("root"),
  })
  .strict();
const timing = z
  .object({
    operation: z.literal("timing"),
    ...passage,
    bpm: z.number().min(20).max(400),
    attackMs: z.number().min(0).max(500),
    bloomMs: z.number().min(0).max(500).default(0),
    strength: z.number().min(0).max(1).default(1),
    gate: z.number().positive().max(1).default(0.78),
  })
  .strict();
const schema = z.discriminatedUnion("operation", [answers, timing]);
export const melodicEdit = {
  name: "edit_melodic_phrase",
  schema,
  toolset: "editing",
  modes: ["offline", "live"],
  description:
    "Return three editable MIDI alternatives for one selected span. Develop a theme against bar chords, or compare original timing, attack compensation and shorter gates. Quarter-note beats; from inclusive, to exclusive. Pure preview.",
};
const fail = (s: string): never => {
  throw new ToolError("phrase_constraints", s);
};
function ordered(notes: Note[]) {
  const result = [...notes].sort((a, b) => a.beat - b.beat);
  if (result.some((n, i) => end(n) > (result[i + 1]?.beat ?? 128) + 1e-8))
    fail("Use a monophonic phrase within 128 beats");
  return result;
}
export function editMelody(a: z.infer<typeof schema>) {
  const notes = ordered(a.notes);
  if (
    a.from >= a.to ||
    notes.some((n) =>
      [a.from, a.to].some((b) => n.beat < b && end(n) > b + 1e-8),
    )
  )
    fail("Choose boundaries between notes");
  const inside = notes.filter((n) => n.beat >= a.from && n.beat < a.to),
    outside = notes.filter((n) => !inside.includes(n));
  const take = (name: string, changed: Note[]) => ({
    name,
    notes: ordered([...outside, ...changed]),
  });
  if (a.operation === "timing") {
    if (!inside.length) fail("Select at least one note");
    const advance = (((a.attackMs - a.bloomMs) * a.bpm) / 60000) * a.strength;
    let last = a.from;
    const moved = inside.map((n, i) => {
      const beat = Math.max(last, Math.min(a.to - 1 / 960, n.beat - advance));
      const limit = Math.min(
        a.to,
        inside[i + 1] ? Math.max(beat, inside[i + 1]!.beat - advance) : a.to,
      );
      const duration = Math.min(n.duration, limit - beat);
      if (duration < 1 / 960) fail("Timing shift leaves insufficient room");
      last = beat + duration;
      return { ...n, beat, duration };
    });
    return {
      takes: [
        take("Original", inside),
        take("Attack adjusted", moved),
        take(
          "Shorter gates",
          inside.map((n) => ({ ...n, duration: n.duration * a.gate })),
        ),
      ],
      offsetsMs: moved.map(
        (n, i) => ((n.beat - inside[i]!.beat) * 60000) / a.bpm,
      ),
    };
  }
  const theme = ordered(a.theme),
    first = theme[0]!,
    span = end(theme.at(-1)!) - first.beat;
  if (
    a.to > a.chords.length * 4 ||
    a.low > a.high ||
    a.to - a.from - a.breath < 1
  )
    fail("Supply enough bar chords, register and time for the answer");
  const pcs = {
    major: [0, 2, 4, 5, 7, 9, 11],
    minor: [0, 2, 3, 5, 7, 8, 10],
    dorian: [0, 2, 3, 5, 7, 9, 10],
    phrygian: [0, 1, 3, 5, 7, 8, 10],
  }[a.scale];
  const pool = Array.from(
    { length: a.high - a.low + 1 },
    (_, i) => a.low + i,
  ).filter((p) => pcs.includes((p - a.tonic + 120) % 12));
  if (!pool.length) fail("Register has no scale tones");
  return {
    takes: ["Mirror", "Rise and settle", "Distant echo"].map((name, v) => {
      const source =
        v === 2
          ? theme.filter(
              (_, i) => i === 0 || i % 2 === 1 || i === theme.length - 1,
            )
          : theme;
      const room = a.to - a.from - a.breath;
      const start = a.from + (v === 2 ? room * 0.125 : 0);
      const width = a.to - a.breath - start;
      let previous = first.pitch;
      const line = source.map((n, i) => {
        const fraction = (n.beat - first.beat) / span;
        const beat = start + width * fraction;
        const chord = parseChord(a.chords[Math.floor(beat / 4)]);
        const tones = chord.intervals.map((x: number) => (chord.root + x) % 12);
        const final = i === source.length - 1;
        const degree = chord.intervals.find((n: number) =>
          ({ root: [0], third: [3, 4], fifth: [6, 7, 8] })[a.landing].includes(
            n,
          ),
        );
        if (final && degree === undefined)
          fail("Landing degree absent from chord");
        const candidates = final
          ? pool.filter((p) => p % 12 === (chord.root + degree) % 12)
          : pool;
        if (!candidates.length)
          fail("Landing tone unavailable in requested scale and register");
        const target =
          v === 0
            ? first.pitch - (n.pitch - first.pitch)
            : v === 1
              ? n.pitch + 7 * Math.sin(Math.PI * fraction)
              : n.pitch - 5;
        const cost = (p: number) =>
          Math.abs(target - p) +
          Math.abs(previous - p) * 0.25 +
          (tones.includes(p % 12) ? 0 : 1.7);
        const pitch = [...candidates].sort((x, y) => cost(x) - cost(y))[0]!;
        previous = pitch;
        return {
          ...n,
          beat,
          pitch,
          duration: Math.min(
            a.to - a.breath - beat,
            final
              ? a.to - a.breath - beat
              : (n.duration / span) * width * (v === 1 ? 0.82 : 1),
          ),
        };
      });
      return take(name, line);
    }),
  };
}
