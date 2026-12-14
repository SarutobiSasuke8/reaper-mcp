import { z } from "zod";
import { decodeWav } from "./audio.js";
import { digest } from "./render-job.js";
import { fail, label, section } from "./studio-project.js";
import type { Workspace } from "./workspace.js";

const file = z.string().min(1).max(4096);
const map = z
  .object({
    title: label,
    tempo: z.number().min(20).max(400),
    beatsPerBar: z
      .number()
      .int()
      .min(1)
      .max(16)
      .default(4)
      .describe("Quarter notes per bar"),
    bars: z.number().int().min(1).max(256),
    sections: z
      .array(
        z
          .object({
            bar: z.number().int().positive(),
            name: label,
            theme: label,
            drums: label,
            bass: label,
          })
          .strict(),
      )
      .min(1)
      .max(256),
    reference: z
      .object({
        wav: file,
        credit: label.optional(),
        url: z.url().optional(),
        startSeconds: z.number().nonnegative().default(0),
      })
      .strict()
      .optional(),
  })
  .strict();
export const captureMap = z
  .object({
    operation: z.literal("map_reference"),
    map,
    output: file.regex(/\.json$/i),
  })
  .strict();
export const rebuild = z
  .object({
    operation: z.literal("rebuild"),
    map: file,
    project: file,
    library: file,
    region: label,
    source: label,
    patches: z.array(label).min(2).max(4),
    targetLeadLufs: z.number().min(-45).max(-12).default(-24),
  })
  .strict();
export function sections(m: z.infer<typeof map>) {
  const step = (m.beatsPerBar * 60) / m.tempo;
  if (m.sections[0]?.bar !== 1) fail("The first section must start at bar one");
  return m.sections.map((s, i) => {
    const next = m.sections[i + 1]?.bar ?? m.bars + 1;
    if (next <= s.bar || next > m.bars + 1)
      fail("Section bars must ascend within the map");
    return { ...s, start: (s.bar - 1) * step, end: (next - 1) * step };
  });
}
export async function recordMap(
  ws: Workspace,
  a: z.infer<typeof captureMap>,
  dry: boolean,
) {
  const spans = sections(a.map),
    ref = a.map.reference;
  const bytes = ref ? await ws.read(ref.wav, 128_000_000) : undefined;
  const audio = bytes ? decodeWav(bytes) : undefined;
  const measurements =
    audio && ref
      ? spans.map((s) => {
          const start = Math.round(
            (ref.startSeconds + s.start) * audio.sampleRate,
          );
          const end = Math.round((ref.startSeconds + s.end) * audio.sampleRate);
          if (end > audio.frames || end <= start)
            fail("Reference WAV does not cover the map");
          let energy = 0,
            peak = 0;
          for (const ch of audio.channels)
            for (let i = start; i < end; i++) {
              const v = ch[i]!;
              energy += v * v;
              peak = Math.max(peak, Math.abs(v));
            }
          return {
            bar: s.bar,
            rms: Math.sqrt(energy / ((end - start) * audio.channels.length)),
            peak,
          };
        })
      : undefined;
  const result = {
    version: 1,
    map: a.map,
    referenceHash: bytes ? digest(bytes) : undefined,
    measurements,
  };
  if (!dry) await ws.writeNew(a.output, JSON.stringify(result, null, 2));
  return result;
}
export async function applyMap(
  ws: Workspace,
  a: z.infer<typeof rebuild>,
  raw: string,
) {
  const receipt = await ws.read(a.map);
  const saved = z
    .object({
      version: z.literal(1),
      map,
      referenceHash: z.string().optional(),
    })
    .parse(JSON.parse(receipt.toString()));
  const ref = saved.map.reference;
  const bytes = ref ? await ws.read(ref.wav, 128_000_000) : undefined;
  if (bytes && digest(bytes) !== saved.referenceHash)
    fail("Reference audio changed. Capture a new map.");
  const spans = sections(saved.map),
    s = section(raw, a.region);
  const t = raw.match(/^  TEMPO ([\d.]+) (\d+) (\d+)/m);
  if (
    !t ||
    raw.includes("<TEMPOENVEX") ||
    Math.abs(+t[1]! - saved.map.tempo) > 1e-6 ||
    (+t[2]! * 4) / Number(t[3]) !== saved.map.beatsPerBar ||
    Math.abs(s.end - s.start - spans.at(-1)!.end) > 1e-5
  )
    fail("Map must match the region duration, tempo and meter");
  if (new Set(a.patches).size !== a.patches.length)
    fail("Choose distinct saved patches");
  return {
    receipt,
    reference:
      bytes && ref
        ? { audio: decodeWav(bytes), start: ref.startSeconds }
        : undefined,
    project: markSections(raw, spans, s.start),
    spans,
  };
}
export function markSections(
  raw: string,
  spans: ReturnType<typeof sections>,
  offset: number,
) {
  const max = Math.max(
    0,
    ...Array.from(raw.matchAll(/^  MARKER (\d+)/gm), (m) => +m[1]!),
  );
  const markers = spans.map(
    (part, i) =>
      "  MARKER " +
      (max + i + 1) +
      " " +
      (offset + part.start) +
      ' "Bar ' +
      part.bar +
      " - " +
      part.name +
      '" 0',
  );
  return raw.replace(
    /^(<REAPER_PROJECT [^\n]*\n)/,
    (line) => line + markers.join("\n") + "\n",
  );
}
