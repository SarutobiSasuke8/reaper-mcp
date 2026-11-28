import MidiPackage from "@tonejs/midi";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { readFile, writeFile, mkdtemp, mkdir, rm } from "node:fs/promises";
import { z } from "zod";
import { Workspace } from "./workspace.js";
import { ToolError } from "./errors.js";
import { songSchema } from "./song/model.js";
import { writeRpp } from "./rpp/index.js";
import { decodeWav } from "./audio.js";
import { measureListeningAudio, matchListeningCopies } from "./audition.js";
import { locateReaper } from "./render.js";
import { renderSavedCandidate } from "./phrase-audition.js";
import { verifyMix } from "./render-worker.js";
import { liveIni } from "./profile.js";

const pitch = z.number().int().min(0).max(127);
const note = z
  .object({
    beat: z.number().nonnegative(),
    pitch,
    duration: z.number().positive(),
    velocity: pitch.min(1).default(96),
  })
  .strict();
const bars = z.number().int().min(1).max(32);
const bpm = z.number().min(40).max(300);
const seed = z.number().int().min(0).max(2147483647).default(1);
const lane = (item: z.ZodNumber) =>
  z.union([item, z.array(item).min(1).max(64)]);
const pattern = z
  .object({
    mode: z
      .enum(["up", "down", "up-down", "random", "chord", "as-played"])
      .optional(),
    rate: z.number().min(1).max(8).optional(),
    gate: z.number().min(0.05).max(1).optional(),
    octaves: z.number().int().min(1).max(4).optional(),
    swing: z.number().min(0).max(1).optional(),
    steps: z.number().int().min(1).max(64).optional(),
    probability: lane(z.number().min(0).max(1)).optional(),
    ratchets: lane(z.number().int().min(1).max(8)).optional(),
    accents: lane(z.number().int().min(0).max(1)).optional(),
    seed,
  })
  .strict();
const design = z
  .object({
    operation: z.literal("design"),
    bars,
    chords: z.array(z.array(pitch).min(1).max(8)).min(1).max(32),
    pattern: pattern.optional(),
  })
  .strict();
const label = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[^\r\n\0]+$/);
const layer = z
  .object({
    preset: label,
    gainDb: z.number().min(-48).max(6).default(-9),
    pan: z.number().min(-1).max(1).default(0),
    cents: z.number().min(-50).max(50).default(0),
    controls: z
      .object({
        cutoff: z.number().min(30).max(18000).optional(),
        drive: z.number().min(0.1).max(5).optional(),
        attack: z.number().min(0.001).max(2).optional(),
        release: z.number().min(0.005).max(3).optional(),
        spread: z.number().min(0).max(50).optional(),
      })
      .strict()
      .default({}),
  })
  .strict();
const variant = z
  .object({ name: label, layers: z.array(layer).min(1).max(4) })
  .strict();
const bank = z.string().min(1).optional();
const schema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("list"), bank }).strict(),
  design,
  z
    .object({
      operation: z.literal("audition"),
      bpm,
      bars,
      notes: z.array(note).min(1).max(8192),
      variants: z.array(variant).min(2).max(4),
      seed,
      bank,
      backing: z.string().min(1).optional(),
    })
    .strict(),
]);
export const fathomCapability = {
  name: "fathom_arp_studio",
  toolset: "editing",
  modes: ["offline", "live"],
  schema,
  description:
    "Design seeded arp MIDI with ratchets, swing and per-step accents, list Fathom Atelier voices, or audition 2–4 patches and layered versions on one editable MIDI part over the same backing. Bank and backing paths are workspace-relative.",
};

type Studio = {
  studioVersion: number;
  exportBank(layers: unknown[], bank?: unknown): unknown;
  presets(bank?: unknown): Map<string, { model: string }>;
  voice(
    name: string,
    controls: unknown,
    bank?: unknown,
  ): { loudness: { release: number } };
  designArp(input: unknown): z.infer<typeof note>[];
  sampleInstrument(
    patch: unknown,
    seed: number,
  ): Promise<{
    bytes: Uint8Array;
    rate: number;
    zoneFrames: number;
    roots: number[];
  }>;
};
async function studio(): Promise<Studio> {
  const root = process.env.REAPER_MCP_FATHOM_ROOT;
  if (!root || !path.isAbsolute(root))
    throw new ToolError(
      "atelier_unavailable",
      "Set REAPER_MCP_FATHOM_ROOT to the absolute Fathom Atelier checkout containing studio/index.mjs",
    );
  const api = await import(
    pathToFileURL(path.join(root, "studio/index.mjs")).href
  ).catch(() => {
    throw new ToolError(
      "atelier_unavailable",
      "Unable to load the configured Fathom Atelier studio",
    );
  });
  if (api.studioVersion !== 1)
    throw new ToolError("atelier_version", "Expected Fathom Studio API v1");
  return api;
}
export async function runFathom(
  ws: Workspace,
  a: z.infer<typeof schema>,
  dry: boolean,
) {
  const api = await studio();
  if (a.operation === "design")
    return {
      bars: a.bars,
      notes: api.designArp(a),
      units: "quarter-note beats",
    };
  const bank = a.bank
    ? JSON.parse((await ws.read(a.bank, 2_000_000)).toString())
    : undefined;
  if (a.operation === "list")
    return {
      presets: [...api.presets(bank)].map(([name, p]) => ({
        name,
        model: p.model,
      })),
    };
  const beats = a.bars * 4,
    duration = (beats * 60) / a.bpm;
  if (
    a.notes.some(
      (n) =>
        n.beat + n.duration > beats + 1e-8 ||
        Math.round((n.beat + n.duration) * 960) <= Math.round(n.beat * 960),
    )
  )
    throw new ToolError(
      "invalid_notes",
      "Keep notes inside the passage and at least one MIDI tick long",
    );
  const variants = a.variants.map((v) => ({
    ...v,
    layers: v.layers.map((l) => ({
      ...l,
      patch: api.voice(l.preset, l.controls, bank),
    })),
  }));
  const backing = a.backing ? await ws.read(a.backing, 64_000_000) : undefined;
  if (backing) {
    const audio = decodeWav(backing);
    if (audio.frames + 1 < duration * audio.sampleRate)
      throw new ToolError(
        "short_backing",
        "Backing must cover the passage from beat zero",
      );
  }
  if (dry)
    return {
      notes: a.notes.length,
      variants: variants.map((v) => v.name),
      duration,
    };
  const exe = await locateReaper();
  if (!exe)
    throw new ToolError(
      "reaper_not_found",
      "Install REAPER to audition an Atelier session",
    );
  const folder = await mkdtemp(path.join(ws.root, "fathom-arp-")),
    rel = path.basename(folder);
  try {
    const effects = path.join(folder, "Effects"),
      profile = path.join(folder, "profile");
    await mkdir(effects);
    await mkdir(profile);
    const cfg = path.join(profile, "render.ini");
    await writeFile(cfg, liveIni(process.platform, "dummy"));
    if (backing) await writeFile(path.join(folder, "Backing.wav"), backing);
    const template = await readFile(
      fileURLToPath(
        new URL("../../bridge/fathom-player.jsfx", import.meta.url),
      ),
      "utf8",
    );
    const cache = new Map<string, string>();
    const midi = a.notes.map((n) => ({
      tick: Math.round(n.beat * 960),
      duration:
        Math.round((n.beat + n.duration) * 960) - Math.round(n.beat * 960),
      pitch: n.pitch,
      velocity: n.velocity,
    }));
    const exportMidi = new MidiPackage.Midi();
    exportMidi.header.fromJSON({ ...exportMidi.header.toJSON(), ppq: 960 });
    exportMidi.header.setTempo(a.bpm);
    const part = exportMidi.addTrack();
    part.name = "Atelier arp";
    for (const n of midi)
      part.addNote({
        midi: n.pitch,
        ticks: n.tick,
        durationTicks: n.duration,
        velocity: n.velocity / 127,
      });
    await writeFile(path.join(folder, "Arp.mid"), exportMidi.toArray());
    const listening = [],
      projects = [];
    const sharedMidi = {
      name: "Arp MIDI",
      mainSend: false,
      sends: [] as { to: number }[],
      items: [
        {
          kind: "midi",
          name: "Edit arp notes",
          position: 0,
          length: duration,
          notes: midi,
        },
      ],
    };
    const switchTracks: unknown[] = [sharedMidi];
    const backingTrack = {
      name: "Backing",
      items: [
        { kind: "audio", file: "Backing.wav", position: 0, length: duration },
      ],
    };
    let backingAudio;
    if (backing) {
      const project = songSchema.parse({
        name: "Reference",
        tempo: a.bpm,
        tracks: [backingTrack],
        render: { start: 0, end: duration, sampleRate: 44100, channels: 2 },
      });
      await writeFile(path.join(folder, "Reference.rpp"), writeRpp(project));
      await renderSavedCandidate(exe, folder, "Reference", cfg);
      backingAudio = decodeWav(
        await readFile(path.join(folder, "Reference.wav")),
      );
      await rm(path.join(folder, "Reference.wav"));
      await rm(path.join(folder, "Reference.rpp"));
    }
    for (const [index, v] of variants.entries()) {
      const tracks: unknown[] = [
        {
          name: "Arp MIDI",
          mainSend: false,
          sends: v.layers.map((_, i) => ({ to: i + 1 })),
          items: [
            {
              kind: "midi",
              name: "Edit arp notes",
              position: 0,
              length: duration,
              notes: midi,
            },
          ],
        },
      ];
      const bus = switchTracks.length;
      switchTracks.push({
        name: v.name + " bus",
        mute: index !== variants.length - 1,
      });
      for (const l of v.layers) {
        const key = JSON.stringify(l.patch);
        let fx = cache.get(key);
        if (!fx) {
          fx = "Atelier-" + (cache.size + 1);
          cache.set(key, fx);
          const atlas = await api.sampleInstrument(l.patch, a.seed);
          if (
            atlas.rate !== 32000 ||
            atlas.zoneFrames !== 48000 ||
            atlas.roots.length !== 21 ||
            atlas.roots.some((n, i) => n !== 36 + i * 3)
          )
            throw new ToolError(
              "atelier_version",
              "Unsupported sample atlas layout",
            );
          await writeFile(path.join(effects, fx + ".wav"), atlas.bytes);
          await writeFile(
            path.join(effects, fx),
            template
              .replace("ATLAS_FILE", fx + ".wav")
              .replace(
                "RELEASE_SECONDS",
                String(Math.max(0.005, Math.min(3, l.patch.loudness.release))),
              ),
          );
        }
        const instrument = {
          name: l.preset,
          volume_db: l.gainDb,
          pan: l.pan,
          fx: [{ kind: "JS", name: fx, params: [l.cents, 20000, 0] }],
        };
        tracks.push(instrument);
        sharedMidi.sends.push({ to: switchTracks.length });
        switchTracks.push({
          ...instrument,
          mainSend: false,
          sends: [{ to: bus }],
        });
      }
      if (backing) tracks.push(backingTrack);
      const name = "Take-" + (index + 1);
      const song = songSchema.parse({
        name,
        tempo: a.bpm,
        tracks,
        render: { start: 0, end: duration, sampleRate: 44100, channels: 2 },
      });
      await writeFile(path.join(folder, name + ".rpp"), writeRpp(song));
      await renderSavedCandidate(exe, folder, name, cfg);
      const mix = path.join(folder, name + ".wav");
      await verifyMix(mix, duration);
      const audio = decodeWav(await readFile(mix));
      let power = 0;
      for (const [ch, samples] of (
        audio.channels as Float32Array[]
      ).entries()) {
        for (let i = 0; i < samples.length; i++)
          power += (samples[i]! - (backingAudio?.channels[ch][i] ?? 0)) ** 2;
      }
      const arpRmsDb =
        10 * Math.log10(power / (audio.frames * audio.channels.length));
      if (!(arpRmsDb > -90))
        throw new ToolError(
          "silent_instrument",
          "Reopened project produced no measurable arp: " + v.name,
        );
      listening.push({
        file: name,
        audio,
        input: measureListeningAudio(audio),
      });
      projects.push({
        name: v.name,
        arpRmsDb,
        project: rel + "/" + name + ".rpp",
        mix: rel + "/" + name + ".wav",
        listen: rel + "/Listen-" + (index + 1) + ".wav",
      });
    }
    if (backing) switchTracks.push(backingTrack);
    const switchboard = rel + "/Atelier rack.rpp";
    await ws.writeNew(
      switchboard,
      writeRpp(
        songSchema.parse({
          name: "Atelier rack",
          tempo: a.bpm,
          tracks: switchTracks,
          render: { start: 0, end: duration, sampleRate: 44100, channels: 2 },
        }),
      ),
    );
    const { target, copies } = matchListeningCopies(listening, -18);
    for (const [i, c] of copies.entries())
      await writeFile(path.join(folder, "Listen-" + (i + 1) + ".wav"), c.wav);
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    const patchBank = rel + "/Fathom bank.json";
    const patches = variants.flatMap((v, i) =>
      v.layers.map((l, j) => ({
        ...l,
        name: (i + 1 + "." + (j + 1) + " " + l.preset).slice(0, 28),
      })),
    );
    await ws.writeNew(
      patchBank,
      JSON.stringify(api.exportBank(patches, bank), null, 2),
    );
    const recipe = rel + "/recipe.json";
    await ws.writeNew(
      recipe,
      JSON.stringify(
        {
          version: 1,
          bpm: a.bpm,
          bars: a.bars,
          notes: a.notes,
          seed: a.seed,
          variants,
          projects,
          targetLufs: target,
        },
        null,
        2,
      ),
    );
    return {
      recipe,
      patchBank,
      switchboard,
      midi: rel + "/Arp.mid",
      projects,
      targetLufs: target,
      loudness: copies.map((c) => c.report.output.lufs),
    };
  } catch (e) {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
    throw e;
  }
}
