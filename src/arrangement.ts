import path from "node:path";
import { z } from "zod";
import { readRpp, writeRpp } from "./rpp/index.js";
import { songSchema, type Song } from "./song/model.js";
import { label, fail, chunks, tracks } from "./studio-project.js";
import { Workspace } from "./workspace.js";

const span = z
  .object({
    name: label,
    region: label,
    bars: z.number().int().min(1).max(256),
    startBar: z.number().int().nonnegative().default(0),
    parts: z.array(label).min(1).max(128),
    pickup: z
      .object({
        track: label,
        pitches: z.array(z.number().int().min(0).max(127)).min(1).max(8),
        velocity: z.number().int().min(1).max(127).default(88),
      })
      .optional(),
  })
  .strict();
const base = { project: z.string().regex(/\.rpp$/i) };
export const arrangement = {
  name: "arrange_sections",
  toolset: "editing",
  modes: ["offline"],
  description:
    "Map a constant-tempo MIDI/stem project, or build a new editable form by arranging source regions, selecting active instruments, looping bars and writing transition pickups. Swap sections between recipes by copying their entries.",
  schema: z.discriminatedUnion("operation", [
    z.object({ operation: z.literal("map"), ...base }).strict(),
    z
      .object({
        operation: z.literal("propose"),
        ...base,
        seconds: z.number().min(30).max(1200).default(120),
        quiet: label,
        groove: label,
        drop: label,
        roles: z.object({
          drums: label,
          bass: label,
          texture: label,
          motif: label,
          lead: label,
          answer: label,
        }),
      })
      .strict(),
    z
      .object({
        operation: z.literal("build"),
        ...base,
        output: z.string().regex(/\.rpp$/i),
        sections: z.array(span).min(1).max(128),
      })
      .strict(),
  ]),
};
type Span = z.infer<typeof span>;
const regions = (s: Song) =>
  s.markers.filter((m) => m.end !== undefined && m.end > m.position);
function overlaps(start: number, end: number, from: number, to: number) {
  return start < to - 1e-7 && end > from + 1e-7;
}
export function arrange(s: Song, sections: Span[]): Song {
  if (s.tempoMap.length) fail("Use a constant-tempo source");
  const bar = ((60 / s.tempo) * s.numerator * 4) / s.denominator,
    tickRate = (s.ppq * s.tempo) / 60;
  const out = structuredClone(s);
  out.markers = [];
  out.tracks.forEach((t) => {
    t.items = [];
    t.mute = false;
  });
  let cursor = 0,
    totalItems = 0;
  for (const sec of sections) {
    const found = regions(s).filter((m) => m.name === sec.region);
    if (found.length !== 1) fail("Expected one region " + sec.region);
    const reg = found[0]!,
      end = reg.end!,
      length = sec.bars * bar;
    if (cursor + length > 3600) fail("Arrangement exceeds one hour");
    const offset = reg.position + sec.startBar * bar;
    if (offset >= end - 1e-7) fail("Start bar lies beyond " + sec.region);
    for (const name of sec.parts)
      if (s.tracks.filter((t) => t.name === name).length !== 1)
        fail("Expected one part " + name);
    out.markers.push({
      id: out.markers.length + 1,
      name: sec.name,
      position: cursor,
      end: cursor + length,
    });
    let written = 0,
      from = offset;
    while (written < length - 1e-7) {
      const slice = Math.min(length - written, end - from);
      for (const [j, t] of s.tracks.entries()) {
        if (!sec.parts.includes(t.name)) continue;
        for (const item of t.items) {
          const left = Math.max(from, item.position),
            right = Math.min(from + slice, item.position + item.length);
          if (
            !overlaps(
              item.position,
              item.position + item.length,
              from,
              from + slice,
            )
          )
            continue;
          const clip = {
            ...item,
            position: cursor + written + left - from,
            length: right - left,
          };
          if (clip.kind === "audio" && item.kind === "audio")
            clip.offset = item.offset + left - item.position;
          if (clip.kind === "midi" && item.kind === "midi") {
            const a = Math.round((left - item.position) * tickRate),
              b = Math.round((right - item.position) * tickRate);
            clip.notes = item.notes
              .filter((n) => n.tick < b && n.tick + n.duration > a)
              .map((n) => ({
                ...n,
                tick: Math.max(a, n.tick) - a,
                duration:
                  Math.min(b, n.tick + n.duration) - Math.max(a, n.tick),
              }));
            if (item.expression) {
              const previous = new Map<
                string,
                (typeof item.expression)[number]
              >();
              for (const e of item.expression.filter((e) => e.tick < a))
                previous.set(
                  [e.kind, e.channel, e.kind === "cc" ? e.data1 : 0].join("/"),
                  e,
                );
              clip.expression = [
                ...[...previous.values()].map((e) => ({ ...e, tick: 0 })),
                ...item.expression
                  .filter((e) => e.tick >= a && e.tick < b)
                  .map((e) => ({ ...e, tick: e.tick - a })),
              ];
            }
          }
          if (++totalItems > 50000) fail("Arrangement item limit exceeded");
          out.tracks[j]!.items.push(clip);
        }
      }
      written += slice;
      from = reg.position;
    }
    if (sec.pickup) {
      const pick = sec.pickup,
        j = s.tracks.findIndex((t) => t.name === pick.track);
      if (j < 0 || !s.tracks[j]!.items.some((i) => i.kind === "midi"))
        fail("Pick an existing MIDI instrument for the pickup");
      const beat = 60 / s.tempo;
      out.tracks[j]!.items.push({
        kind: "midi",
        name: sec.name + " pickup",
        position: cursor + length - beat,
        length: beat,
        notes: pick.pitches.map((pitch, k) => ({
          pitch,
          velocity: Math.min(127, pick.velocity + k * 3),
          channel: 0,
          tick: Math.round((k * s.ppq) / pick.pitches.length),
          duration: Math.max(
            1,
            Math.round((0.68 * s.ppq) / pick.pitches.length),
          ),
        })),
      });
    }
    cursor += length;
  }
  out.render.start = 0;
  out.render.end = cursor;
  return songSchema.parse(out);
}
export async function runArrangement(
  ws: Workspace,
  a: z.infer<typeof arrangement.schema>,
  dry: boolean,
) {
  const raw = (await ws.read(a.project)).toString("utf8").replaceAll("\r", "");
  const originals = tracks(raw),
    states = originals.map((t) => ({
      fx: chunks(t, "FXCHAIN", 4)[0],
      env: chunks(t, "VOLENV2", 4)[0],
    }));
  let stripped = raw;
  for (const st of states) {
    for (const block of [st.fx, st.env])
      if (block) stripped = stripped.replace(block, "");
  }
  const s = readRpp(stripped);
  if (states.some((st) => st.fx?.includes("<PARMENV")))
    fail(
      "Render automated instrument tracks to stems before moving their sections",
    );
  if (a.operation === "propose") {
    if (s.tempoMap.length) fail("Use a constant-tempo source");
    const bar = ((60 / s.tempo) * s.numerator * 4) / s.denominator,
      bars = Math.round(a.seconds / bar);
    if (bars < 8) fail("Allow at least eight bars");
    const r = a.roles;
    const shapes = [
      [
        [a.quiet, [r.texture, r.motif]],
        [a.groove, [r.drums, r.motif]],
        [a.drop, [r.drums, r.bass, r.lead]],
        [a.quiet, [r.texture, r.motif]],
        [a.groove, [r.drums, r.bass, r.motif]],
        [a.drop, [r.drums, r.bass, r.texture, r.answer]],
        [a.quiet, [r.texture]],
      ],
      [
        [a.drop, [r.drums, r.bass]],
        [a.groove, [r.drums, r.bass, r.motif]],
        [a.drop, [r.drums, r.bass, r.answer]],
        [a.quiet, [r.motif]],
        [a.groove, [r.drums, r.texture]],
        [a.drop, [r.drums, r.bass, r.motif, r.lead]],
        [a.groove, [r.drums, r.motif]],
      ],
    ] as [string, string[]][][];
    const cuts = [0, 0.13, 0.29, 0.45, 0.58, 0.72, 0.95, 1].map((f) =>
      Math.round(f * bars),
    );
    const sectionNames = [
      "Opening",
      "Development",
      "First arrival",
      "Breakdown",
      "Build",
      "Return",
      "Outro",
    ];
    const recipes = shapes.map((shape) =>
      shape.map(([region, parts], i) =>
        span.parse({
          region,
          parts: [...new Set(parts)],
          name: sectionNames[i],
          bars: cuts[i + 1]! - cuts[i]!,
        }),
      ),
    );
    for (const recipe of recipes) arrange(s, recipe);
    return { bars, seconds: bars * bar, recipes };
  }
  if (a.operation === "map")
    return {
      tempo: s.tempo,
      tracks: s.tracks.map((t) => ({ name: t.name, mute: t.mute })),
      sections: regions(s).map((m) => {
        const parts = s.tracks
          .map((t) => ({
            track: t.name,
            items: t.items.filter((i) =>
              overlaps(i.position, i.position + i.length, m.position, m.end!),
            ),
            mute: t.mute,
          }))
          .filter((t) => t.items.length);
        const notes = parts
          .filter((p) => !p.mute)
          .flatMap((p) =>
            p.items.flatMap((i) =>
              i.kind === "midi"
                ? i.notes.filter((n) => {
                    const onset =
                      i.position + (n.tick * 60) / (s.tempo * s.ppq);
                    return onset >= m.position && onset < m.end!;
                  })
                : [],
            ),
          );
        return {
          name: m.name,
          start: m.position,
          end: m.end,
          parts: parts.map((p) => p.track),
          midiNotesPerSecond: notes.length / (m.end! - m.position),
          pitchClasses: [...new Set(notes.map((n) => n.pitch % 12))].sort(
            (a, b) => a - b,
          ),
        };
      }),
    };
  const source = await ws.resolve(a.project),
    output = await ws.resolve(a.output, true);
  if (path.dirname(source) !== path.dirname(output) || source === output)
    fail("Choose a new sibling project");
  const result = arrange(s, a.sections);
  result.name = path.basename(output, path.extname(output));
  let text = writeRpp(result);
  const outputTracks = tracks(text);
  for (const [i, state] of states.entries()) {
    const addition = [
      state.fx,
      state.env && moveEnvelope(state.env, s, a.sections),
    ]
      .filter(Boolean)
      .join("\n");
    if (addition) {
      const t = outputTracks[i]!;
      text = text.replace(t, () =>
        t.replace(/\n  >$/, () => "\n" + addition + "\n  >"),
      );
    }
  }
  if (!dry) await ws.writeNew(a.output, text);
  return {
    project: a.output,
    seconds: result.render.end,
    sections: result.markers,
    dryRun: dry,
  };
}

function moveEnvelope(env: string, s: Song, spans: Span[]) {
  const points = [
    ...env.matchAll(/^      PT ([\d.e+-]+) ([\d.e+-]+) ([01])$/gm),
  ].map((m) => ({ at: +m[1]!, v: +m[2]!, shape: +m[3]! }));
  if (
    !points.length ||
    points.length !== (env.match(/^      PT /gm) ?? []).length
  )
    return fail("Only linear and step volume-envelope segments can be moved");
  function value(at: number) {
    const next = points.findIndex((p) => p.at > at);
    const a = next < 0 ? points.at(-1)! : points[Math.max(0, next - 1)]!;
    const b = points[next];
    return {
      v:
        !b || a.shape === 1 || a.at >= at
          ? a.v
          : a.v + ((b.v - a.v) * (at - a.at)) / (b.at - a.at),
      shape: a.shape,
    };
  }
  const bar = ((60 / s.tempo) * s.numerator * 4) / s.denominator,
    rows: string[] = [];
  let out = 0;
  for (const span of spans) {
    const reg = regions(s).find((m) => m.name === span.region)!;
    let left = span.bars * bar,
      at = reg.position + span.startBar * bar;
    while (left > 1e-7) {
      const length = Math.min(left, reg.end! - at),
        start = value(at);
      rows.push("      PT " + out + " " + start.v + " " + start.shape);
      for (const p of points.filter(
        (p) => p.at > at + 1e-9 && p.at < at + length - 1e-9,
      ))
        rows.push("      PT " + (out + p.at - at) + " " + p.v + " " + p.shape);
      rows.push(
        "      PT " +
          (out + length - 1e-8) +
          " " +
          value(at + length - 1e-8).v +
          " 1",
      );
      out += length;
      left -= length;
      at = reg.position;
    }
  }
  return env
    .replace(/^      PT [^\n]*\n/gm, "")
    .replace(/    >$/, () => rows.join("\n") + "\n    >");
}
