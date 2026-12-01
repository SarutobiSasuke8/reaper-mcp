// check_finished_piece: the checks an agent should pass before calling a piece finished.
// A model cannot hear its render, so "it rendered" is not evidence that it works. This reads a saved project
// (notes, roles, effects) and the rendered WAV (seam, balance, section levels) and reports what a listener
// would notice first. It reads files only; it needs no REAPER session. docs/finish-checks.md has the thresholds.
import { z } from "zod";
import { ToolError } from "./errors.js";
import type { Workspace } from "./workspace.js";
import { parseTree, type RppNode } from "./rpp/index.js";
import { lintTracks, type LintTrack, type LiveNote } from "./lint.js";
import type { FinishFinding } from "./finish-rules.js";
// @ts-ignore Vendored JavaScript deliberately remains byte-identical to its source.
import { decodeWav, spectrum, loopJoinClicks, db } from "../../vendor/lmms-mcp/audio.mjs";

export const audioThresholds = {
  // Below this peak level (dBFS) a frame counts as silence.
  silenceDbfs: -60,
  // Silence at the two ends of a loop adds up at the seam; more than this is audible dead air.
  seamSilenceSeconds: 0.25,
  // Bass band (60-150 Hz) over the mid band (500-2000 Hz), where melodies sit.
  bassOverMidWarningDb: 10,
  bassOverMidErrorDb: 15,
  // Mid band over the upper mids (2-6 kHz): a dull, closed-in mix.
  midOverHighMidDb: 22,
  // Sections whose levels all sit within this range have no dynamic shape.
  flatSectionRangeDb: 1.5,
  minBarsForShape: 16,
};
const roleNames = ["lead", "counter", "harmony", "pad", "texture", "bass", "drums", "fx"] as const;
const MAX_RPP_BYTES = 20_000_000;
const MAX_WAV_BYTES = 200_000_000;

export const finishCheckCapability = {
  name: "check_finished_piece",
  toolset: "editing",
  modes: ["offline", "live"],
  description:
    "Check a piece before calling it finished, from files: a saved project (.rpp) in the workspace, its rendered WAV, or both. A model cannot hear its render, so run this after every render and fix the errors and warnings before reporting the piece as done. From the project it runs the arrangement lint and the finish rules (a bass above the chords, bass leaps over an octave, sections copied almost note for note, a part with one rhythm throughout, flat velocities between sections, a fixed timing offset, dead air before the loop point) and notes when no track has an effect. From the WAV it measures silence at the loop seam and clicks there (with loop), how far the bass band sits over the mid band where melodies live, a dull top end, and whether every section is equally loud. Tempo and bars come from the project, or pass bpm and beatsPerBar for a WAV alone. Roles are guessed from track names and notes; pass roles as {\"<track index>\": role} to correct them. Bars count from zero. pass is false when there is an error, or a warning with strict. Changes nothing.",
  schema: z
    .object({
      project: z.string().min(1).max(4096).regex(/\.rpp$/i).optional(),
      render: z.string().min(1).max(4096).regex(/\.wav$/i).optional(),
      loop: z.boolean().default(false),
      bpm: z.number().min(20).max(400).optional(),
      beatsPerBar: z.number().int().min(1).max(16).optional(),
      sectionBars: z.number().int().min(2).max(64).default(8),
      key: z.string().min(1).max(40).regex(/^[^\r\n\x00]+$/).optional(),
      roles: z.record(z.string().regex(/^(0|[1-9][0-9]{0,2})$/), z.enum(roleNames)).default({}),
      strict: z.boolean().default(false),
    })
    .strict(),
};
type Args = z.infer<typeof finishCheckCapability.schema>;

// ---------- saved project ----------
const rows = (n: RppNode, tag: string) => n.children.filter((c): c is string[] => Array.isArray(c) && c[0] === tag);
const leaf = (n: RppNode, tag: string) => rows(n, tag)[0];
const blocks = (n: RppNode, tag: string) => n.children.filter((c): c is RppNode => !Array.isArray(c) && c.tag === tag);
const num = (value: string | undefined, fallback: number) => (value !== undefined && Number.isFinite(Number(value)) ? Number(value) : fallback);
const pluginTags = new Set(["VST", "JS", "CLAP", "AU", "DX", "LV2", "VIDEO_EFFECT"]);
// An instrument plugin is named with an "i" type, for example "VST3i: sfizz" or "CLAPi: Surge XT".
const isInstrument = (p: RppNode) => /^(VST3?i|CLAPi|AUi|LV2i|DXi)\s*:/i.test(p.args[0] ?? "");
const plugins = (chain: RppNode | undefined) => (chain ? chain.children.filter((c): c is RppNode => !Array.isArray(c) && pluginTags.has(c.tag)) : []);

export type SavedTrack = LintTrack & { muted: boolean; instruments: string[]; effects: string[] };
export type SavedProject = {
  bpm: number;
  meter: { numerator: number; denominator: number };
  tempoChanges: boolean;
  endSeconds: number;
  masterEffects: string[];
  tracks: SavedTrack[];
};
// Reads notes, mutes and plugins from any saved project, including ones with third-party plugins the
// full RPP importer refuses. One tempo is assumed; tempoChanges says when the project has more.
export function readSavedMidi(text: string): SavedProject {
  const root = parseTree(text);
  const tempo = leaf(root, "TEMPO");
  const bpm = num(tempo?.[1], 120);
  const meter = { numerator: num(tempo?.[2], 4), denominator: num(tempo?.[3], 4) };
  const envelope = blocks(root, "TEMPOENVEX")[0];
  const tempoChanges = envelope ? rows(envelope, "PT").length > 1 : false;
  const beatsPerSecond = bpm / 60;
  let lastItemEnd = 0;
  const tracks: SavedTrack[] = blocks(root, "TRACK").map((track, index) => {
    const chain = blocks(track, "FXCHAIN")[0];
    const all = plugins(chain);
    const notes: LiveNote[] = [];
    for (const item of blocks(track, "ITEM")) {
      const position = num(leaf(item, "POSITION")?.[1], 0), length = num(leaf(item, "LENGTH")?.[1], 0);
      lastItemEnd = Math.max(lastItemEnd, position + length);
      if (leaf(item, "MUTE")?.[1] === "1") continue;
      const startBeat = position * beatsPerSecond, endBeat = (position + length) * beatsPerSecond;
      for (const source of blocks(item, "SOURCE").filter((s) => s.args[0] === "MIDI")) {
        const ppq = num(leaf(source, "HASDATA")?.[2], 960);
        let tick = 0;
        const open = new Map<number, { tick: number; velocity: number }[]>();
        for (const c of source.children) {
          if (!Array.isArray(c)) { tick += num(c.args[0], 0); continue; } // a sysex <X block still advances time
          if (!["E", "e", "X", "x"].includes(c[0]!)) continue;
          tick += num(c[1], 0);
          if (c[0] !== "E" && c[0] !== "e") continue;
          const status = parseInt(c[2] ?? "0", 16), pitch = parseInt(c[3] ?? "0", 16), velocity = parseInt(c[4] ?? "0", 16);
          const kind = status & 0xf0, key = ((status & 0x0f) << 8) | pitch;
          if (kind === 0x90 && velocity > 0) (open.get(key) ?? open.set(key, []).get(key)!).push({ tick, velocity });
          else if (kind === 0x80 || kind === 0x90) {
            const on = open.get(key)?.shift();
            if (!on) continue;
            const a = startBeat + on.tick / ppq, b = Math.min(endBeat, startBeat + tick / ppq);
            if (a < endBeat && b > a) notes.push({ startBeat: a, endBeat: b, pitch, velocity: on.velocity });
          }
        }
      }
    }
    notes.sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch);
    return {
      index, name: leaf(track, "NAME")?.[1] ?? `Track ${index + 1}`, notes,
      muted: leaf(track, "MUTESOLO")?.[1] === "1",
      instruments: all.filter(isInstrument).map((p) => p.args[0] ?? p.tag),
      effects: all.filter((p) => !isInstrument(p)).map((p) => p.args[0] ?? p.tag),
    };
  });
  // RENDER_RANGE bounds 0 is a custom time range; anything else renders to the end of the last item.
  const range = leaf(root, "RENDER_RANGE");
  const endSeconds = range?.[1] === "0" && num(range[3], 0) > num(range[2], 0) ? num(range[3], 0) : lastItemEnd;
  const masterEffects = plugins(blocks(root, "MASTERFXLIST")[0]).map((p) => p.args[0] ?? p.tag);
  return { bpm, meter, tempoChanges, endSeconds, masterEffects, tracks };
}

// ---------- rendered audio ----------
type Audio = { sampleRate: number; frames: number; channels: Float32Array[] };
export type AudioOptions = { loop: boolean; bpm?: number; beatsPerBar?: number; sectionBars: number };
const finding = (severity: FinishFinding["severity"], rule: string, message: string, fix: string, bars: number[] = []): FinishFinding =>
  ({ severity, rule, message, bars, tracks: [], fix });
const round = (x: number, places = 2) => Number(x.toFixed(places));

export function checkAudio(audio: Audio, o: AudioOptions) {
  const a = audioThresholds;
  const { sampleRate, frames, channels } = audio;
  const floor = 10 ** (a.silenceDbfs / 20);
  const loud = (i: number) => channels.some((ch) => Math.abs(ch[i]!) > floor);
  let first = 0, last = frames - 1;
  while (first < frames && !loud(first)) first++;
  while (last > first && !loud(last)) last--;
  const leadingSilenceSeconds = round(first / sampleRate, 3);
  const trailingSilenceSeconds = round((frames - 1 - last) / sampleRate, 3);
  const findings: FinishFinding[] = [];
  if (first >= frames) {
    findings.push(finding("error", "render.silent", "The render is silent.", "Check that the tracks have instruments, are not muted and are inside the render range."));
    return { findings, measurements: { durationSeconds: round(frames / sampleRate, 3), silent: true } };
  }
  if (o.loop) {
    const seam = leadingSilenceSeconds + trailingSilenceSeconds;
    if (seam > a.seamSilenceSeconds)
      findings.push(finding("error", "loop.silent-seam",
        `The loop has ${seam.toFixed(2)} s of silence at the seam (${trailingSilenceSeconds.toFixed(2)} s at the end, ${leadingSilenceSeconds.toFixed(2)} s at the start)${o.bpm ? `, about ${((seam * o.bpm) / 60).toFixed(1)} beats` : ""}: it stalls every time it repeats.`,
        "Hold the last chord and bass note up to the loop point, or start the next pass on the downbeat; render with the tail folded back onto the start if a reverb tail is cut."));
    let jump = 0, step = 0;
    const near = Math.min(frames - 1, Math.max(8, Math.round(sampleRate * 0.001)));
    for (const ch of channels) {
      jump = Math.max(jump, Math.abs(ch[0]! - ch[frames - 1]!));
      for (let i = 1; i <= near; i++) step = Math.max(step, Math.abs(ch[i]! - ch[i - 1]!), Math.abs(ch[frames - i]! - ch[frames - i - 1]!));
    }
    if (loopJoinClicks({ boundaryJumpDbfs: db(jump), boundaryStepDbfs: db(step) }))
      findings.push(finding("warning", "loop.click", "The first and last samples differ by more than the audio moves at either end: expect a click at the loop point.", "Add a short fade at both ends, or cut the loop at a zero crossing."));
  }
  const bands = spectrum(audio).bandsDbfs as Record<string, number | null>;
  const bassOverMid = bands.bass != null && bands.mid != null ? round(bands.bass - bands.mid) : null;
  const midOverHighMid = bands.mid != null && bands.highMid != null ? round(bands.mid - bands.highMid) : null;
  if (bassOverMid !== null && bassOverMid > a.bassOverMidWarningDb)
    findings.push(finding(bassOverMid > a.bassOverMidErrorDb ? "error" : "warning", "mix.bass-over-mid",
      `The bass band (60-150 Hz) is ${bassOverMid.toFixed(1)} dB louder than the mid band (500-2000 Hz) where melodies sit, so the melody is buried under the low end.`,
      "Lower the bass, cut its low mids, or raise the melody instrument; then render and measure again. Aim for the bass band within 10 dB of the mid band."));
  if (midOverHighMid !== null && midOverHighMid > a.midOverHighMidDb)
    findings.push(finding("note", "mix.dull",
      `The upper mids (2-6 kHz) sit ${midOverHighMid.toFixed(1)} dB under the mid band: the mix sounds dull and closed in.`,
      "Brighten the lead instrument with a gentle high shelf or a brighter sample set, or add a short room reverb."));
  let sectionLevelsDbfs: (number | null)[] | null = null;
  if (o.bpm && o.beatsPerBar) {
    const barFrames = (o.beatsPerBar * 60 * sampleRate) / o.bpm;
    const sectionFrames = barFrames * o.sectionBars;
    const bars = Math.round(frames / barFrames);
    sectionLevelsDbfs = [];
    for (let start = 0; start + sectionFrames / 2 <= frames; start += sectionFrames) {
      const s = Math.round(start), e = Math.min(frames, Math.round(start + sectionFrames));
      let sum = 0;
      for (const ch of channels) for (let i = s; i < e; i++) sum += ch[i]! * ch[i]!;
      const ms = sum / ((e - s) * channels.length);
      sectionLevelsDbfs.push(ms > 0 ? round(10 * Math.log10(ms)) : null);
    }
    const levels = sectionLevelsDbfs.filter((v): v is number => v !== null);
    if (bars >= a.minBarsForShape && levels.length >= 2) {
      const spread = Math.max(...levels) - Math.min(...levels);
      if (spread < a.flatSectionRangeDb)
        findings.push(finding("warning", "dynamics.flat-sections",
          `Every ${o.sectionBars}-bar section is within ${spread.toFixed(1)} dB of the others (${levels.map((v) => v.toFixed(1)).join(", ")} dBFS): the piece has no dynamic shape.`,
          "Make one section clearly bigger (more parts, higher velocities, a fuller voicing) and another quieter (thin the texture or drop a part), aiming for at least 3 dB between them."));
    }
  }
  return {
    findings,
    measurements: {
      durationSeconds: round(frames / sampleRate, 3),
      leadingSilenceSeconds, trailingSilenceSeconds,
      bandsDbfs: bands, bassOverMidDb: bassOverMid, midOverHighMidDb: midOverHighMid,
      sectionLevelsDbfs,
    },
  };
}

// ---------- the capability ----------
const order = { error: 0, warning: 1, note: 2 } as const;
export async function checkFinishedPiece(workspace: Workspace, a: Args) {
  if (!a.project && !a.render) throw new ToolError("invalid_input", "Pass project (a saved .rpp), render (a WAV) or both");
  const skipped: string[] = [];
  const findings: FinishFinding[] = [];
  let project: Record<string, unknown> | null = null;
  let bpm = a.bpm, beatsPerBar = a.beatsPerBar;
  if (a.project) {
    const saved = readSavedMidi((await workspace.read(a.project, MAX_RPP_BYTES)).toString("utf8"));
    for (const key of Object.keys(a.roles)) if (!saved.tracks[Number(key)]) throw new ToolError("not_found", `roles names track ${key}, which the project does not have`);
    bpm ??= saved.bpm;
    beatsPerBar ??= Math.max(1, Math.round((saved.meter.numerator * 4) / saved.meter.denominator));
    if (saved.tempoChanges) skipped.push("The project changes tempo; notes are placed with the starting tempo only.");
    const playing = saved.tracks.filter((x) => !x.muted && x.notes.length);
    if (playing.length) {
      const lint = lintTracks(playing.map((x) => ({ index: x.index, name: x.name, declared: a.roles[String(x.index)], notes: x.notes })), {
        key: a.key, strict: a.strict, meter: saved.meter, bpm, loop: a.loop, endBeat: (saved.endSeconds * saved.bpm) / 60, sectionBars: a.sectionBars,
      });
      findings.push(...lint.findings.map((f) => ({ ...f, tracks: f.tracks.map((x) => x.name) }) as FinishFinding));
      project = { file: a.project, bpm: saved.bpm, meter: saved.meter, bars: lint.bars, key: lint.key, roles: lint.roles, score: lint.score, endSeconds: saved.endSeconds };
    } else skipped.push("The project has no unmuted MIDI notes, so no note checks ran.");
    const effects = saved.tracks.filter((x) => !x.muted).flatMap((x) => x.effects).concat(saved.masterEffects);
    if (saved.tracks.some((x) => x.instruments.length) && !effects.length)
      findings.push({ severity: "note", rule: "mix.no-effects", bars: [], tracks: [],
        message: "No track or master has an effect plugin (reverb, EQ or compression). Unless the instruments carry their own room sound, as some orchestral libraries do, they will sound dry and like separate recordings.",
        fix: "Send every instrument to one shared room reverb, and EQ instruments that share a register so they do not fight." });
    project = { ...(project ?? { file: a.project }), effects: saved.tracks.map((x) => ({ index: x.index, name: x.name, instruments: x.instruments, effects: x.effects })), masterEffects: saved.masterEffects };
  }
  let audio: Record<string, unknown> | null = null;
  if (a.render) {
    const decoded = decodeWav(await workspace.read(a.render, MAX_WAV_BYTES)) as Audio;
    if (!bpm) skipped.push("No tempo is known (pass bpm or project), so section levels were not checked.");
    const result = checkAudio(decoded, { loop: a.loop, bpm, beatsPerBar: beatsPerBar ?? 4, sectionBars: a.sectionBars });
    findings.push(...result.findings);
    audio = { file: a.render, ...result.measurements };
  }
  findings.sort((x, y) => order[x.severity] - order[y.severity]);
  const counts = { error: 0, warning: 0, note: 0 };
  for (const f of findings) counts[f.severity]++;
  return {
    pass: counts.error === 0 && (!a.strict || counts.warning === 0),
    strict: a.strict, counts, findings, project, audio, skipped,
    next: counts.error || counts.warning
      ? "Fix the errors and warnings, render again and rerun this check before calling the piece finished. Then ask a person to listen: these checks cannot judge feel."
      : "No blocking problems were measured. Ask a person to listen before calling it finished: these checks cannot judge feel.",
  };
}
