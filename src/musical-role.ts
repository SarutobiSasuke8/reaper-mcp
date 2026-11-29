import { z } from "zod";
import { fail } from "./studio-project.js";

export const role = z.enum(["hook", "counterline", "arp", "sustained lead"]);
export const trait = z.enum([
  "more space",
  "more movement",
  "longer notes",
  "shorter notes",
  "smoother leaps",
  "stronger accents",
]);
export const roleControls = z.object({
  style: z.enum(["Connected", "Rhythmic"]),
  stride: z.number().int().min(1).max(3),
  gate: z.number().min(0.55).max(1.3),
  range: z.number().min(0.4).max(1.4),
  accent: z.number().int().min(-15).max(12),
  entry: z.number().min(0).max(1),
  rest: z.number().min(0).max(1.5),
});
export type Controls = z.infer<typeof roleControls>;
export function controls(
  r: z.infer<typeof role>,
  advice: z.infer<typeof trait>[],
) {
  const defaults: Record<typeof r, Controls> = {
    hook: {
      style: "Connected",
      stride: 1,
      gate: 1,
      range: 0.75,
      accent: 4,
      entry: 0,
      rest: 0.5,
    },
    counterline: {
      style: "Connected",
      stride: 2,
      gate: 0.9,
      range: 0.7,
      accent: -9,
      entry: 0.75,
      rest: 1,
    },
    arp: {
      style: "Rhythmic",
      stride: 1,
      gate: 0.8,
      range: 1.2,
      accent: 5,
      entry: 0.25,
      rest: 0.25,
    },
    "sustained lead": {
      style: "Connected",
      stride: 2,
      gate: 1.2,
      range: 0.85,
      accent: -2,
      entry: 0.25,
      rest: 0.5,
    },
  };
  const c = { ...defaults[r] };
  for (const t of advice) {
    if (t === "more space") c.stride = Math.min(3, c.stride + 1);
    if (t === "more movement") {
      c.stride = Math.max(1, c.stride - 1);
      c.entry = Math.max(0, c.entry - 0.25);
      c.rest = Math.max(0, c.rest - 0.25);
      c.range = Math.min(1.4, c.range + 0.15);
    }
    if (t === "longer notes") c.gate = Math.min(1.3, c.gate + 0.18);
    if (t === "shorter notes") c.gate = Math.max(0.55, c.gate - 0.18);
    if (t === "smoother leaps") c.range = Math.max(0.4, c.range - 0.25);
    if (t === "stronger accents") c.accent = Math.min(12, c.accent + 4);
  }
  return c;
}
type Note = { tick: number; duration: number; pitch: number; velocity: number };
export function reviewPhrase(
  notes: Note[],
  ppq: number,
  harmony: { beats: number; tones: number[]; root: number }[],
  locked: number,
) {
  let time = 0;
  const spans = harmony.map((h) => {
    const start = time;
    time += h.beats;
    return { ...h, start, end: time };
  });
  const changes = spans.slice(1).map((s) => s.start),
    responses = notes.slice(locked),
    tensions = [],
    landings = [];
  if (!responses.length) fail("Empty musical response");
  for (const [i, n] of notes.entries()) {
    const beat = n.tick / ppq,
      end = (n.tick + n.duration) / ppq;
    for (const h of spans) {
      if (beat >= h.end || end <= h.start) continue;
      const dissonant =
        !h.tones.includes(n.pitch % 12) &&
        [1, 6, 11].includes((n.pitch - h.root + 120) % 12);
      if (dissonant && Math.min(end, h.end) - Math.max(beat, h.start) >= 0.5) {
        const next = notes[i + 1];
        tensions.push({
          beat: Math.max(beat, h.start),
          locked: i < locked,
          resolvesByStep:
            !!next &&
            Math.abs(next.pitch - n.pitch) <= 2 &&
            h.tones.includes(next.pitch % 12),
        });
      }
    }
  }
  for (const h of spans) {
    const last = responses
      .filter((n) => n.tick / ppq >= h.start && n.tick / ppq < h.end)
      .at(-1);
    if (last)
      landings.push({
        beat: last.tick / ppq,
        chordTone: h.tones.includes(last.pitch % 12),
      });
  }
  const responseStart =
    (notes[locked - 1]!.tick + notes[locked - 1]!.duration) / ppq;
  return {
    landings,
    tensions,
    chordChanges: changes.length,
    notes: responses.length,
    responseRestFraction:
      1 -
      responses.reduce((s, n) => s + n.duration / ppq, 0) /
        (time - responseStart),
    largestLeap: Math.max(
      0,
      ...responses.map((n, i) =>
        Math.abs(n.pitch - notes[locked + i - 1]!.pitch),
      ),
    ),
  };
}
