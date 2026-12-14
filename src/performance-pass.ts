import { type Controls, reviewPhrase } from "./musical-role.js";
import path from "node:path";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import { Workspace } from "./workspace.js";
import { chunks, fail, label, namedTrack, section } from "./studio-project.js";
import {
  board,
  diagnostics,
  excerpt,
  prepare,
  profile,
} from "./production-studio.js";
import { readRpp, writeRpp } from "./rpp/index.js";
import { songSchema, type Song } from "./song/model.js";
import { decodeWav } from "./audio.js";
import { matchListeningCopies, measureListeningAudio } from "./audition.js";
import { measureGroove } from "./groove-phrasing.js";
import { locateReaper } from "./render.js";
import { renderSavedCandidate } from "./phrase-audition.js";

const pc = z.number().int().min(0).max(11);
const harmony = z
  .object({
    beats: z.number().min(2).max(32),
    root: pc,
    tones: z.array(pc).min(1).max(7),
  })
  .strict();
const schema = z
  .object({
    project: z.string().regex(/\.rpp$/i),
    track: label,
    region: label,
    preserveNotes: z.number().int().min(1).max(16).default(3),
    scale: z.array(pc).min(3).max(12),
    harmony: z.array(harmony).min(1).max(32),
    groove: z
      .object({
        kickFile: z.string(),
        bassFile: z.string(),
        startSeconds: z.number().nonnegative(),
      })
      .strict()
      .optional(),
  })
  .strict();
export const performancePass = {
  name: "perform_lead_pass",
  toolset: "editing",
  modes: ["offline"],
  schema,
  description:
    "Preserve the opening notes of a region-sized monophonic MIDI item. Develop connected and rhythmic responses against an explicit chord map. Measure the saved synth attack and release, optionally read kick/bass stems, render both over the original backing, and report timing and pitch checks.",
};
type Note = Extract<
  Song["tracks"][number]["items"][number],
  { kind: "midi" }
>["notes"][number];
type Spec = z.infer<typeof schema>;
type Groove = Awaited<ReturnType<typeof measureGroove>>;
type Envelope = { attackMs: number; releaseMs: number };
const defaultPpq = 960;
const at = (note: Note) => note.tick + note.duration;

export function envelope(
  audio: { channels: Float32Array[]; sampleRate: number },
  noteOff: number,
): Envelope {
  const step = Math.max(1, Math.round(audio.sampleRate * 0.005)),
    windows: number[] = [];
  for (let i = 0; i < audio.channels[0]!.length; i += step) {
    let power = 0;
    const n = Math.min(step, audio.channels[0]!.length - i);
    for (const ch of audio.channels)
      for (let j = i; j < i + n; j++) power += ch[j]! ** 2;
    windows.push(Math.sqrt(power / (n * audio.channels.length)));
  }
  const off = Math.round((noteOff * audio.sampleRate) / step),
    peak = Math.max(...windows.slice(0, off));
  if (peak < 1e-5) fail("The instrument probe was silent");
  const attack = windows.findIndex((x) => x >= peak * 0.7);
  const tail = windows.findIndex((x, i) => i >= off && x < peak * 0.126);
  return {
    attackMs: Math.round((attack * step * 1000) / audio.sampleRate),
    releaseMs: Math.round(
      (((tail < 0 ? windows.length : tail) - off) * step * 1000) /
        audio.sampleRate,
    ),
  };
}

function nearest(pitches: number[], aim: number, last: number) {
  return (
    [...pitches].sort(
      (a, b) =>
        Math.abs(a - aim) +
        0.35 * Math.abs(a - last) -
        (Math.abs(b - aim) + 0.35 * Math.abs(b - last)),
    )[0] ?? fail("No available pitch in register")
  );
}
export function perform(
  spec: Pick<Spec, "harmony" | "scale" | "preserveNotes">,
  source: Note[],
  bpm: number,
  shape: Envelope,
  style: "Connected" | "Rhythmic",
  groove?: Groove,
  ppq = defaultPpq,
  direction?: Controls,
) {
  const head = source.slice(0, spec.preserveNotes).map((n) => ({ ...n }));
  if (
    head.length !== spec.preserveNotes ||
    new Set(source.map((n) => n.channel)).size !== 1 ||
    source.some((n, i) => i > 0 && n.tick < at(source[i - 1]!))
  )
    fail(
      "Expected a monophonic phrase with enough opening notes on one channel",
    );
  const notes = [...head],
    center = Math.round(
      head.reduce((sum, n) => sum + n.pitch, 0) / head.length,
    ),
    low = Math.max(0, center - 5),
    high = Math.min(127, center + 10);
  const available = Array.from(
    { length: high - low + 1 },
    (_, i) => low + i,
  ).filter((p) => spec.scale.includes(p % 12));
  const connected = style === "Connected",
    beatMs = 60000 / bpm,
    lockedEnd = at(head.at(-1)!) / ppq;
  let start = 0;
  for (const [phrase, h] of spec.harmony.entries()) {
    if (
      !h.tones.includes(h.root) ||
      h.tones.some((p) => !spec.scale.includes(p))
    )
      fail("Chord roots and tones must agree with the scale map");
    const chord = available.filter((p) => h.tones.includes(p % 12)),
      root = available.filter((p) => p % 12 === h.root);
    // A held arrival and short turn contrast with displaced attacks and a longer final accent.
    // Positions are fractions of an eight-beat cell, scaled to the supplied harmony span.
    const positions = connected
      ? phrase % 2
        ? [0, 1.5, 2.5, 4, 5.5, 6.5]
        : [0, 2, 3.5, 4.5, 6]
      : phrase % 2
        ? [0.5, 1.25, 2.5, 3, 4.5, 5.25, 6.5]
        : [0.5, 1.5, 2.25, 3.5, 4.5, 5.5, 6.75];
    const contour = connected
      ? phrase % 2
        ? [4, 6, 8, 5, 2, 0]
        : [0, 4, 6, 3, 0]
      : phrase % 2
        ? [2, 5, 7, 5, 3, 1, 0]
        : [0, 3, 5, 4, 7, 3, 0];
    const slots = positions
      .map((p, i) => ({ beat: start + (p * h.beats) / 8, i }))
      .filter(
        (s) =>
          s.beat >= lockedEnd - 1e-8 &&
          (!direction ||
            (s.beat >= start + direction.entry &&
              s.beat < start + h.beats - direction.rest &&
              (s.i % direction.stride === 0 || s.i === positions.length - 1))),
      );
    for (const [j, slot] of slots.entries()) {
      const final = j === slots.length - 1,
        anchor = j === 0 || final || slot.i === 3;
      const previous = notes.at(-1)!,
        aim =
          center +
          contour[slot.i]! * (direction?.range ?? 1) +
          (phrase === 1 ? 2 : 0);
      const stable = available.filter(
        (p) => ![1, 6, 11].includes((p - h.root + 12) % 12),
      );
      let pool = final ? root : anchor ? chord : connected ? stable : available;
      if (!final && pool.length > 1)
        pool = pool.filter((p) => p !== previous.pitch);
      const pitch = nearest(pool, aim, previous.pitch);
      let beat = slot.beat;
      if (!connected && groove) {
        const cost = (pos: number) =>
          groove.kick.filter((k) => Math.abs(k.beat - pos) < 0.1).length * 3 +
          groove.bass.filter((b) => Math.abs(b.beat - pos) < 0.065).length;
        if (!anchor && cost(beat + 0.25) < cost(beat)) beat += 0.25;
      }
      // Compensate only the unlocked attacks; leave the motif and its release intact.
      const onset = Math.max(
        at(previous),
        Math.round(
          (beat - Math.min(shape.attackMs / beatMs, connected ? 0.1 : 0.05)) *
            ppq,
        ),
      );
      const next = slots[j + 1]?.beat ?? start + h.beats;
      const space =
        Math.round(
          Math.min(next, start + h.beats - (direction?.rest ?? 0)) * ppq,
        ) - onset;
      if (space <= 2) continue;
      const durationBeats = connected
        ? (next - beat) * (final ? 0.78 : 0.95)
        : final
          ? 0.72
          : slot.i % 3 === 0
            ? 0.46
            : 0.31;
      const floor = Math.min(
        0.7,
        (shape.attackMs + (connected ? 105 : 70)) / beatMs,
      );
      const gate = Math.min(
        space - 1,
        Math.round(
          ppq *
            Math.max(
              floor,
              durationBeats * (direction?.gate ?? 1) -
                Math.min(0.12, (shape.releaseMs / beatMs) * 0.16),
            ),
        ),
      );
      notes.push({
        tick: onset,
        duration: Math.max(1, gate),
        pitch,
        channel: previous.channel,
        velocity: Math.min(
          117,
          Math.max(
            60,
            head[0]!.velocity +
              (anchor ? (direction?.accent ?? 0) : 0) -
              (final ? 12 : anchor ? 8 : 29) +
              (phrase % 2) * 3,
          ),
        ),
      });
    }
    start += h.beats;
  }
  if (notes.length === head.length)
    fail("Leave space after the protected notes");
  return notes;
}
function sourceChunk(notes: Note[], length: number, bpm: number, ppq: number) {
  const song = songSchema.parse({
    tempo: bpm,
    ppq,
    render: { end: length },
    tracks: [
      { name: "MIDI", items: [{ kind: "midi", position: 0, length, notes }] },
    ],
  });
  return chunks(writeRpp(song), "SOURCE", 6)[0]!;
}
export async function runPerformance(
  ws: Workspace,
  a: Spec,
  dry: boolean,
  direction?: Controls,
  baselineControls?: Controls,
) {
  const raw = (await ws.read(a.project)).toString("utf8").replaceAll("\r", ""),
    span = section(raw, a.region),
    length = span.end - span.start;
  const bpm = Number(raw.match(/^  TEMPO (\S+)/m)?.[1]);
  if (!bpm || raw.includes("<TEMPOENVEX"))
    fail("Use constant tempo for this pass");
  const select = (p: string) => {
    const track = namedTrack(p, a.track),
      items = chunks(track, "ITEM", 4);
    const selected = items.filter(
      (i) =>
        Math.abs(Number(i.match(/^      POSITION (\S+)/m)?.[1]) - span.start) <
          1e-6 &&
        Math.abs(Number(i.match(/^      LENGTH (\S+)/m)?.[1]) - length) < 1e-6,
    );
    if (selected.length !== 1)
      fail("Choose a region with one matching full-length MIDI item");
    const item = selected[0]!,
      midi = chunks(item, "SOURCE", 6)[0];
    if (
      !midi?.includes("<SOURCE MIDI") ||
      !/^      SOFFS 0$/m.test(item) ||
      !/^      PLAYRATE 1 /m.test(item) ||
      !/^      LOOP 0$/m.test(item)
    )
      return fail("Use an unlooped inline MIDI item at normal rate");
    const fx =
      chunks(track, "FXCHAIN", 4)[0] ?? fail("No saved instrument on the lead");
    return { track, item, midi, fx };
  };
  const base = select(raw),
    ppq = Number(base.midi.match(/HASDATA 1 (\d+) QN/)?.[1]);
  if (!Number.isInteger(ppq) || ppq < 24 || ppq > 96000)
    fail("Unsupported MIDI resolution");
  if (!/^    MUTESOLO 0 /m.test(base.track))
    fail("Unmute the lead before auditioning");
  const parsed = readRpp(
    '<REAPER_PROJECT 0.1 "7" 1\n  TEMPO ' +
      bpm +
      " 4 4\n  <EXTSTATE\n    REAPER_MCP ppq " +
      ppq +
      "\n  >\n  <TRACK\n" +
      base.item +
      "\n  >\n>\n",
  ).tracks[0]!.items[0]!;
  if (parsed.kind !== "midi") return fail("Expected MIDI");
  if (parsed.expression?.some((e) => e.kind !== "cc" || e.data1 !== 123))
    fail("This pass requires a note-only take");
  const source = [...parsed.notes].sort((a, b) => a.tick - b.tick);
  if (
    Math.abs(a.harmony.reduce((n, h) => n + h.beats, 0) - (length * bpm) / 60) >
    0.001
  )
    fail("Harmonic spans must cover the complete passage");
  const groove = a.groove
    ? await measureGroove(ws, { ...a.groove, bpm }, (length * bpm) / 60)
    : undefined;
  const plan = (shape: Envelope) =>
    direction
      ? Object.fromEntries([
          [
            "Baseline",
            perform(
              a,
              source,
              bpm,
              shape,
              direction.style,
              groove,
              ppq,
              baselineControls,
            ),
          ],
          [
            "Directed",
            perform(
              a,
              source,
              bpm,
              shape,
              direction.style,
              groove,
              ppq,
              direction,
            ),
          ],
        ])
      : Object.fromEntries(
          (["Connected", "Rhythmic"] as const).map((style) => [
            style,
            perform(a, source, bpm, shape, style, groove, ppq),
          ]),
        );
  if (dry)
    return {
      preview: true,
      span,
      source,
      estimatedTakes: plan({ attackMs: 0, releaseMs: 0 }),
    };
  const exe =
      (await locateReaper()) ?? fail("REAPER is required for native audition"),
    prof = await profile(),
    dir = await mkdtemp(
      path.join(path.dirname(await ws.resolve(a.project)), "Performance-"),
    );
  try {
    const ready = await prepare(ws, dir, a.project, raw, []),
      target = select(ready.project);
    const probe = writeRpp(
      songSchema.parse({
        tempo: 120,
        render: { end: 2 },
        tracks: [
          {
            name: "Instrument probe",
            items: [
              {
                kind: "midi",
                position: 0,
                length: 2,
                notes: [{ ...source[0], tick: 0, duration: 960 }],
              },
            ],
          },
        ],
      }),
    );
    const probeTrack = chunks(probe, "TRACK", 2)[0]!;
    await writeFile(
      path.join(dir, "Probe.rpp"),
      probe.replace(probeTrack, () =>
        probeTrack.replace(/\n  >$/, () => "\n" + target.fx + "\n  >"),
      ),
    );
    await renderSavedCandidate(exe, dir, "Probe", prof.cfg);
    const shape = envelope(
        decodeWav(await readFile(path.join(dir, "Probe.wav"))),
        0.5,
      ),
      takes = plan(shape),
      inputs = [];
    for (const [style, notes] of Object.entries(takes)) {
      const midi = sourceChunk(notes, length, bpm, ppq);
      const track = target.track.replace(target.item, () =>
        target.item.replace(target.midi, () => midi),
      );
      await writeFile(
        path.join(dir, style + ".rpp"),
        ready.project.replace(target.track, () => track),
      );
      await renderSavedCandidate(exe, dir, style, prof.cfg);
      const audio = excerpt(
        decodeWav(await readFile(path.join(dir, style + ".wav"))),
        span,
      );
      inputs.push({ file: style, audio, input: measureListeningAudio(audio) });
    }
    const { copies } = matchListeningCopies(inputs, -18),
      names = inputs.map((i) => i.file + " drop");
    for (const [i, c] of copies.entries())
      await writeFile(path.join(dir, names[i] + ".wav"), c.wav);
    await writeFile(path.join(dir, "Compare.rpp"), board(names, bpm, length));
    const folder = path.relative(ws.root, dir).split(path.sep).join("/");
    const checks = Object.fromEntries(
      Object.entries(takes).map(([name, notes]) => [
        name,
        assess(notes, source, a, bpm, ppq, shape),
      ]),
    );
    const report = {
      folder,
      ppq,
      checks,
      sourceProject: a.project,
      span,
      bpm,
      locked: source.slice(0, a.preserveNotes),
      harmony: a.harmony,
      probe: shape,
      sourceNoteCount: source.length,
      takes,
      musicalReview: Object.fromEntries(
        Object.entries(takes).map(([key, notes]) => [
          key,
          reviewPhrase(notes, ppq, a.harmony, a.preserveNotes),
        ]),
      ),
      mix: Object.fromEntries(
        inputs.map((i) => [i.file, { ...diagnostics(i.audio), ...i.input }]),
      ),
      levels: copies.map((c) => c.report.output),
    };
    await writeFile(
      path.join(dir, "performance.json"),
      JSON.stringify(report, null, 2),
    );
    return report;
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  } finally {
    await rm(prof.folder, { recursive: true, force: true });
  }
}

export function assess(
  notes: Note[],
  source: Note[],
  spec: Pick<Spec, "harmony" | "scale" | "preserveNotes">,
  bpm: number,
  ppq: number,
  shape: Envelope,
) {
  const locked = spec.preserveNotes;
  const openingPreserved = notes.slice(0, locked).every((n, i) => {
    const o = source[i];
    return (
      o &&
      n.tick === o.tick &&
      n.duration === o.duration &&
      n.pitch === o.pitch &&
      n.velocity === o.velocity &&
      n.channel === o.channel
    );
  });
  const response = notes.slice(locked);
  const pitchesOutsideScale = response.filter(
    (n) => !spec.scale.includes(n.pitch % 12),
  ).length;
  const overlaps = notes.filter(
    (n, i) => i > 0 && at(notes[i - 1]!) > n.tick,
  ).length;
  const durations = response.map((n) => (n.duration * 60000) / bpm / ppq);
  const belowAttack = durations.filter((ms) => ms < shape.attackMs).length;
  let repeatedRun = 0,
    longestRepeatedRun = 0,
    last = -1;
  for (const n of response) {
    repeatedRun = n.pitch === last ? repeatedRun + 1 : 1;
    last = n.pitch;
    longestRepeatedRun = Math.max(longestRepeatedRun, repeatedRun);
  }
  if (!openingPreserved || pitchesOutsideScale || overlaps || belowAttack)
    fail(
      "Performance failed motif, pitch, overlap or attack-length verification",
    );
  return {
    openingPreserved,
    pitchesOutsideScale,
    overlaps,
    belowAttack,
    longestRepeatedRun,
    shortestResponseMs: Math.round(Math.min(...durations)),
    notes: notes.length,
  };
}
