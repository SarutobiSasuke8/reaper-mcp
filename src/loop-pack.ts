// export_loop_pack: cut one rendered WAV into named, seamless loop files and one-shots.
// A render of several phrases laid along the timeline is not a sample pack: the phrases need exact bar lengths,
// their reverb and release tails carried over the loop point, a level ceiling, and tempo and key in the file so
// another DAW places them without guessing. This reads one workspace WAV and writes the pack; it needs no REAPER
// session. docs/loop-packs.md has the layout the source render should follow.
import { mkdir } from "node:fs/promises";
import { z } from "zod";
import { ToolError } from "./errors.js";
import type { Workspace } from "./workspace.js";
// @ts-ignore Vendored JavaScript deliberately remains byte-identical to its source.
import { decodeWav, foldTail, fade, limit, loudness, samplePeak, loopJoinClicks, db } from "../../vendor/lmms-mcp/audio.mjs";

type Audio = { sampleRate: number; frames: number; channels: Float32Array[] };

export const loopPackThresholds = {
  // Below this peak (dBFS) a slice counts as silent.
  silenceDbfs: -60,
  // RMS over the last 50 ms of the slice plus its tail. Louder than this and the tail was cut short.
  tailCutDbfs: -50,
  // RMS over the 10 ms before a loop starts. Louder than this and an earlier phrase is still ringing into it.
  bleedDbfs: -45,
  // More limiting than this changes the sound of the loop; lower the source level instead.
  heavyLimitDb: -3,
};
const MAX_WAV_BYTES = 400_000_000;
const label = z.string().min(1).max(60).regex(/^[A-Za-z0-9][A-Za-z0-9 ._#-]*$/, "Use letters, digits, spaces, dot, underscore, hash and hyphen");
const folder = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*(\/[A-Za-z0-9][A-Za-z0-9 ._-]*)*$/, "Use a workspace-relative folder with forward slashes");

export const loopPackCapability = {
  name: "export_loop_pack",
  toolset: "editing",
  modes: ["offline", "live"],
  description:
    "Cut one rendered workspace WAV into a sample pack: seamless loops and one-shots as 24-bit WAV files, with a manifest (pack.json). Lay the phrases along the timeline with empty bars after each one, render once (mix or one stem), then name each phrase here by its first bar and length in bars. For a loop, the audio in tailBars after its end (reverb, delay, release) is folded back onto its start, so the file repeats without a gap or a cut tail. A one-shot keeps its tail and fades out. Each file is limited to ceilingDb with a gain curve that is continuous over the loop point, and carries its tempo, bar count and loop points (acid and smpl chunks) so a DAW can place it at tempo. Bars count from 1; firstBarBeat is the quarter-note beat in the render where bar 1 starts. The result lists each file with its length, peak, loudness and warnings: silent, cut tail, earlier audio bleeding into the start, a click at the loop point, heavy limiting. Fix the warnings in the source project and export again. Reads and writes files only; needs no REAPER session. Existing files are never overwritten.",
  schema: z
    .object({
      render: z.string().min(1).max(4096).regex(/\.wav$/i),
      outDir: folder,
      bpm: z.number().min(20).max(400),
      beatsPerBar: z.number().int().min(1).max(16).default(4),
      firstBarBeat: z.number().min(0).max(100000).default(0),
      renderStartSeconds: z.number().min(0).max(86400).default(0),
      prefix: label.optional(),
      key: label.optional(),
      ceilingDb: z.number().min(-24).max(0).default(-1),
      normalise: z.boolean().default(false),
      loops: z
        .array(
          z
            .object({
              name: label,
              startBar: z.number().int().min(1).max(100000),
              bars: z.number().int().min(1).max(64),
              tailBars: z.number().min(0).max(16).default(1),
              kind: z.enum(["loop", "oneshot"]).default("loop"),
              key: label.optional(),
              gainDb: z.number().min(-24).max(24).default(0),
            })
            .strict(),
        )
        .min(1)
        .max(128),
    })
    .strict(),
};
type Args = z.infer<typeof loopPackCapability.schema>;

const pitchClass: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
// "Am", "F#m", "Bb" -> MIDI note of the tonic in the octave above middle C; anything else has no root.
export function rootNote(key: string | undefined): number | null {
  const m = key?.match(/^([A-G])([#b]?)(?:m|min|maj| minor| major)?$/);
  if (!m) return null;
  return 60 + ((pitchClass[m[1]!]! + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0) + 12) % 12);
}

// 24-bit PCM with an acid chunk (tempo, beats, loop or one-shot, root note) and, for loops, a smpl loop over the whole file.
export function encodeLoopWav(audio: Audio, meta: { bpm: number; beats: number; beatsPerBar: number; loop: boolean; root: number | null }): Buffer {
  const count = audio.channels.length, frames = audio.frames, dataBytes = frames * count * 3;
  const acid = Buffer.alloc(8 + 24);
  acid.write("acid", 0, "ascii");
  acid.writeUInt32LE(24, 4);
  acid.writeUInt32LE((meta.loop ? 0 : 1) | (meta.root === null ? 0 : 2), 8);
  acid.writeUInt16LE(meta.root ?? 60, 12);
  acid.writeUInt16LE(0x8000, 14);
  acid.writeFloatLE(0, 16);
  acid.writeUInt32LE(meta.beats, 20);
  acid.writeUInt16LE(4, 24);
  acid.writeUInt16LE(meta.beatsPerBar, 26);
  acid.writeFloatLE(meta.bpm, 28);
  let smpl = Buffer.alloc(0);
  if (meta.loop) {
    smpl = Buffer.alloc(8 + 36 + 24);
    smpl.write("smpl", 0, "ascii");
    smpl.writeUInt32LE(60, 4);
    smpl.writeUInt32LE(Math.round(1e9 / audio.sampleRate), 16); // sample period in nanoseconds
    smpl.writeUInt32LE(meta.root ?? 60, 20); // MIDI unity note
    smpl.writeUInt32LE(1, 36); // one loop
    smpl.writeUInt32LE(0, 52); // loop start frame
    smpl.writeUInt32LE(frames - 1, 56); // loop end frame, inclusive
  }
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "ascii");
  head.writeUInt32LE(36 + dataBytes + (dataBytes % 2) + acid.length + smpl.length, 4);
  head.write("WAVEfmt ", 8, "ascii");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(count, 22);
  head.writeUInt32LE(audio.sampleRate, 24);
  head.writeUInt32LE(audio.sampleRate * count * 3, 28);
  head.writeUInt16LE(count * 3, 32);
  head.writeUInt16LE(24, 34);
  head.write("data", 36, "ascii");
  head.writeUInt32LE(dataBytes, 40);
  const data = Buffer.alloc(dataBytes + (dataBytes % 2));
  for (let frame = 0, offset = 0; frame < frames; frame++)
    for (let ch = 0; ch < count; ch++, offset += 3)
      data.writeIntLE(Math.max(-8388608, Math.min(8388607, Math.round(audio.channels[ch]![frame]! * 8388608))), offset, 3);
  return Buffer.concat([head, data, acid, smpl]);
}

const rmsDb = (audio: Audio, start: number, end: number): number | null => {
  start = Math.max(0, start);
  end = Math.min(audio.frames, end);
  if (end <= start) return null;
  let sum = 0;
  for (const ch of audio.channels) for (let i = start; i < end; i++) sum += ch[i]! * ch[i]!;
  const mean = sum / ((end - start) * audio.channels.length);
  return mean > 0 ? Number((10 * Math.log10(mean)).toFixed(2)) : null;
};
const louder = (value: number | null, threshold: number) => value !== null && value > threshold;

export type LoopFile = {
  name: string; file: string; kind: "loop" | "oneshot"; bars: number; beats: number; key: string | null;
  frames: number; seconds: number; peakDbfs: number | null; lufs: number | null; limitedDb: number; gainDb: number; warnings: string[];
};

// Cut one phrase out of the render. Exported for tests; `source` is not modified.
export function cutLoop(source: Audio, a: Pick<Args, "bpm" | "beatsPerBar" | "firstBarBeat" | "renderStartSeconds" | "ceilingDb" | "normalise">, loop: Args["loops"][number]) {
  const framesPerBeat = (source.sampleRate * 60) / a.bpm;
  const beats = loop.bars * a.beatsPerBar;
  const start = Math.round((a.firstBarBeat + (loop.startBar - 1) * a.beatsPerBar) * framesPerBeat - a.renderStartSeconds * source.sampleRate);
  const length = Math.round(beats * framesPerBeat);
  const tail = Math.round(loop.tailBars * a.beatsPerBar * framesPerBeat);
  if (start < 0) throw new ToolError("invalid_input", `${loop.name}: starts before the render does`);
  if (start + length > source.frames) throw new ToolError("invalid_input", `${loop.name}: ends ${((start + length - source.frames) / source.sampleRate).toFixed(2)} s after the render does`);
  const end = Math.min(source.frames, start + length + tail);
  const warnings: string[] = [];
  if (end < start + length + tail) warnings.push("The render ends before this tail does; render further past the last phrase.");
  let audio: Audio = { sampleRate: source.sampleRate, frames: end - start, channels: source.channels.map((ch) => ch.slice(start, end)) };
  const edge = Math.round(source.sampleRate * 0.05);
  if (louder(rmsDb(source, start - Math.round(source.sampleRate * 0.01), start), loopPackThresholds.bleedDbfs))
    warnings.push("Earlier audio is still sounding when this phrase starts; leave more empty bars before it.");
  if (tail > 0 && louder(rmsDb(audio, audio.frames - edge, audio.frames), loopPackThresholds.tailCutDbfs))
    warnings.push("The tail is still sounding at the end of tailBars; raise tailBars or leave more empty bars after the phrase.");
  if (tail === 0 && louder(rmsDb(source, start + length, start + length + edge), loopPackThresholds.tailCutDbfs) && loop.kind === "loop")
    warnings.push("Sound continues after the last bar and tailBars is 0, so it is cut at the loop point; set tailBars.");
  if (loop.kind === "loop") audio = foldTail(audio, length) as Audio;
  else fade(audio, 0, Math.min(audio.frames, Math.round(source.sampleRate * 0.01)));
  const before = samplePeak(audio) as number;
  if (!before || 20 * Math.log10(before) < loopPackThresholds.silenceDbfs) warnings.push("Silent: no sound in these bars of the render.");
  let gainDb = loop.gainDb;
  if (a.normalise && before > 0) gainDb += a.ceilingDb - 20 * Math.log10(before);
  if (gainDb !== 0) { const g = 10 ** (gainDb / 20); for (const ch of audio.channels) for (let i = 0; i < ch.length; i++) ch[i] = ch[i]! * g; }
  const limited = limit(audio, a.ceilingDb, { wrap: loop.kind === "loop" }) as { maxReductionDb: number };
  if (limited.maxReductionDb < loopPackThresholds.heavyLimitDb)
    warnings.push(`Limited by ${Math.abs(limited.maxReductionDb).toFixed(1)} dB to stay under the ceiling; lower the track or gainDb.`);
  if (loop.kind === "loop" && audio.frames > 2) {
    let jump = 0, step = 0;
    for (const ch of audio.channels) {
      const n = ch.length;
      jump = Math.max(jump, Math.abs(ch[0]! - ch[n - 1]!));
      step = Math.max(step, Math.abs(ch[1]! - ch[0]!), Math.abs(ch[n - 1]! - ch[n - 2]!));
    }
    if (loopJoinClicks({ boundaryJumpDbfs: db(jump), boundaryStepDbfs: db(step) })) warnings.push("The loop point clicks: the last and first samples do not meet.");
  }
  const peak = samplePeak(audio) as number;
  const measured = audio.frames >= source.sampleRate * 0.5 ? (loudness(audio) as { integratedLufs: number | null }) : null;
  return {
    audio, beats, warnings, gainDb: Number(gainDb.toFixed(2)), limitedDb: limited.maxReductionDb,
    peakDbfs: db(peak) as number | null, lufs: measured?.integratedLufs ?? null,
  };
}

const slug = (text: string) => text.trim().replace(/[ .]+/g, "-").replace(/#/g, "sharp");

export async function exportLoopPack(workspace: Workspace, a: Args, dryRun = false) {
  const names = a.loops.map((l) => l.name.toLowerCase());
  if (new Set(names).size !== names.length) throw new ToolError("invalid_input", "Loop names must be unique");
  let source: Audio;
  try {
    source = decodeWav(await workspace.read(a.render, MAX_WAV_BYTES)) as Audio;
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError("invalid_input", "render is not a readable PCM WAV file");
  }
  const tempo = Number.isInteger(a.bpm) ? String(a.bpm) : a.bpm.toFixed(2).replace(/0+$/, "");
  const files: LoopFile[] = [];
  const written: { path: string; data: Buffer }[] = [];
  for (const loop of a.loops) {
    const key = loop.key ?? a.key ?? null;
    const cut = cutLoop(source, a, loop);
    const file = [a.prefix && slug(a.prefix), slug(loop.name), tempo + "bpm", key && slug(key)].filter(Boolean).join("_") + ".wav";
    files.push({
      name: loop.name, file, kind: loop.kind, bars: loop.bars, beats: cut.beats, key,
      frames: cut.audio.frames, seconds: Number((cut.audio.frames / source.sampleRate).toFixed(4)),
      peakDbfs: cut.peakDbfs, lufs: cut.lufs, limitedDb: cut.limitedDb, gainDb: cut.gainDb, warnings: cut.warnings,
    });
    written.push({ path: `${a.outDir}/${file}`, data: encodeLoopWav(cut.audio, { bpm: a.bpm, beats: cut.beats, beatsPerBar: a.beatsPerBar, loop: loop.kind === "loop", root: rootNote(key ?? undefined) }) });
  }
  const manifest = {
    format: "reaper-mcp-loop-pack/1", source: a.render, bpm: a.bpm, beatsPerBar: a.beatsPerBar, key: a.key ?? null,
    sampleRate: source.sampleRate, channels: source.channels.length, bitDepth: 24, ceilingDb: a.ceilingDb, files,
  };
  const warnings = files.reduce((n, f) => n + f.warnings.length, 0);
  if (!dryRun) {
    const dir = await workspace.resolve(a.outDir, true);
    await mkdir(dir).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw new ToolError("invalid_path", "outDir cannot be created; its parent folder must exist"); });
    // The manifest goes first: if this pack was exported before, nothing is written.
    await workspace.writeNew(`${a.outDir}/pack.json`, JSON.stringify(manifest, null, 2) + "\n");
    for (const w of written) await workspace.writeNew(w.path, w.data);
  }
  return { ...manifest, outDir: a.outDir, manifest: `${a.outDir}/pack.json`, written: dryRun ? 0 : written.length, warnings, pass: warnings === 0 };
}
