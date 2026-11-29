import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  mkdir,
  copyFile,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { randomInt } from "node:crypto";
import { z } from "zod";
import { Workspace } from "./workspace.js";
import { writeRpp } from "./rpp/index.js";
import { songSchema } from "./song/model.js";
import { locateReaper, runProcess } from "./render.js";
import { liveIni } from "./profile.js";
import { nativeObservation } from "./native-observation.js";
import { verifyMix } from "./render-worker.js";
import { ToolError } from "./errors.js";
import { decodeWav } from "./audio.js";
import { matchListeningCopies, measureListeningAudio } from "./audition.js";
import { digest } from "./render-job.js";
import { generateVariations } from "./lead-variations.js";
import { type Spec, type Take, type Note } from "./phrase-engine.js";

const label = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\r\n\0]+$/);
export const exportOptions = z
  .object({
    companions: z.boolean().default(false),
    baseline: z.boolean().default(false),
    instrument: z
      .object({ plugin: label, preset: label.optional() })
      .strict()
      .optional(),
  })
  .strict();
const asset = (name: string) =>
  fileURLToPath(new URL("../../bridge/" + name, import.meta.url));
export function reference(spec: Spec, take: Take): Take {
  const repetitions = Math.ceil((spec.bars * 4) / spec.hookBeats);
  if (repetitions > 16 || spec.hook.length < 2 || spec.hook.length > 64)
    throw new ToolError(
      "invalid_input",
      "Baseline needs 2 to 64 hook notes and at most 16 repeats",
    );
  const [old] = generateVariations({
    motif: spec.hook,
    phraseBeats: spec.hookBeats,
    phrases: repetitions,
    preserveNotes: 1,
    timing: "develop",
    tonic: spec.tonic,
    scale: spec.scale,
  });
  const stop = spec.bars * 4 - spec.finalRest;
  const notes = old!.notes
    .filter((n) => n.beat >= spec.hookBeats && n.beat < stop)
    .map((n) => ({ ...n, duration: Math.min(n.duration, stop - n.beat) }));
  return { ...take, lead: [...spec.hook, ...notes], expression: [] };
}
export async function renderSavedCandidate(
  exe: string,
  folder: string,
  name: string,
  cfg: string,
) {
  const project = path.join(folder, name + ".rpp");
  // Reopen the saved candidate for each render. Keep exported RPPs portable.
  const renderProject = path.join(folder, "render-" + name + ".rpp");
  const rpp = await readFile(project, "utf8");
  const output =
    '  RENDER_FILE "' +
    folder.replaceAll("\\", "/") +
    '"\n  RENDER_PATTERN "' +
    name +
    '"';
  // REAPER can omit empty render fields when saving an installed patch.
  const routed = rpp
    .replace(/^[ \t]*(?:RENDER_FILE|RENDER_PATTERN) [^\r\n]*(?:\r?\n|$)/gm, "")
    .replace(
      /^(<REAPER_PROJECT [^\r\n]*\r?\n)/,
      (_line, header: string) => header + output + "\n",
    );
  if (!routed.includes(output))
    throw new ToolError(
      "invalid_project",
      "Expected a saved workbench project",
    );
  await writeFile(renderProject, routed);
  await runProcess(
    exe,
    [
      "-newinst",
      "-nosplash",
      "-cfgfile",
      cfg,
      "-renderproject",
      renderProject,
      "-close:nosave:exit",
    ],
    240000,
  );
  await rm(renderProject);
}

export async function verifyPhrase(
  ws: Workspace,
  entry: { choice: string; project: string; mix: string },
  spec: Spec,
) {
  const exe = await locateReaper();
  if (!exe)
    throw new ToolError(
      "reaper_not_found",
      "Install REAPER for a fresh render",
    );
  const dir = path.posix.dirname(entry.project);
  if (
    !/^phrase-audition-[a-zA-Z0-9]+$/.test(dir) ||
    entry.project !== dir + "/" + entry.choice + ".rpp" ||
    entry.mix !== dir + "/" + entry.choice + ".wav"
  )
    throw new ToolError(
      "invalid_path",
      "Expected a workbench candidate and mix",
    );
  const scratch = await mkdtemp(path.join(ws.root, "phrase-verify-"));
  try {
    const name = entry.choice;
    await writeFile(
      path.join(scratch, name + ".rpp"),
      await ws.read(entry.project),
    );
    await mkdir(path.join(scratch, "Effects"));
    await writeFile(
      path.join(scratch, "Effects", "PhraseInstrument"),
      await ws.read(dir + "/Effects/PhraseInstrument"),
    );
    if (spec.backing)
      await writeFile(
        path.join(scratch, "backing.wav"),
        await ws.read(dir + "/backing.wav", 64_000_000),
      );
    const profile = path.join(scratch, "profile");
    await mkdir(profile);
    const cfg = path.join(profile, "phrase.ini");
    await writeFile(cfg, liveIni(process.platform, "dummy"));
    await renderSavedCandidate(exe, scratch, name, cfg);
    const duration = (spec.bars * 4 * 60) / spec.bpm;
    async function pcm(file: string) {
      const meta = await verifyMix(file, duration);
      return (await readFile(file)).subarray(
        meta.dataOffset,
        meta.dataOffset + meta.frames * 6,
      );
    }
    const fresh = await pcm(path.join(scratch, name + ".wav")),
      original = await pcm(await ws.resolve(entry.mix));
    return {
      identical: fresh.equals(original),
      frames: fresh.length / 6,
      freshPcmSha256: digest(fresh),
      originalPcmSha256: digest(original),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}
export async function auditionPhrases(
  ws: Workspace,
  spec: Spec,
  takes: Take[],
  session: string,
  opts: z.infer<typeof exportOptions>,
) {
  const exe = await locateReaper();
  if (!exe)
    throw new ToolError(
      "reaper_not_found",
      "Install REAPER to audition these MIDI parts",
    );
  const folder = await mkdtemp(path.join(ws.root, "phrase-audition-")),
    rel = path.basename(folder);
  try {
    const effects = path.join(folder, "Effects"),
      profile = path.join(folder, "profile");
    await mkdir(effects);
    await mkdir(profile);
    await copyFile(
      asset("phrase-instrument.jsfx"),
      path.join(effects, "PhraseInstrument"),
    );
    const duration = (spec.bars * 4 * 60) / spec.bpm;
    if (spec.backing) {
      const wav = await ws.read(spec.backing, 64_000_000);
      const audio = decodeWav(wav);
      if (audio.frames + 1 < duration * audio.sampleRate)
        throw new ToolError(
          "short_backing",
          "The backing WAV must cover the passage from beat zero",
        );
      await writeFile(path.join(folder, "backing.wav"), wav);
    }
    const versions = opts.baseline
      ? [...takes, reference(spec, takes[0]!)]
      : takes;
    for (const [i, take] of versions.entries()) {
      const name = String.fromCharCode(65 + i);
      function track(
        role: string,
        notes: Note[],
        voice: number,
        volume_db: number,
        pan: number,
        mute = false,
      ) {
        const isLead = role === "Lead";
        return {
          name: role,
          volume_db,
          pan,
          mute,
          fx:
            isLead && opts.instrument
              ? []
              : [{ kind: "JS", name: "PhraseInstrument", params: [voice] }],
          items: [
            {
              kind: "midi",
              name: role,
              position: 0,
              length: duration,
              notes: notes.map((n) => ({
                tick: Math.round(n.beat * 960),
                duration: Math.max(
                  1,
                  Math.round((n.beat + n.duration) * 960) -
                    Math.round(n.beat * 960),
                ),
                pitch: n.pitch,
                velocity: n.velocity,
                channel: n.channel,
              })),
              expression: isLead
                ? take.expression.map((e) => ({
                    tick: Math.round(e.beat * 960),
                    channel: e.channel,
                    kind: e.kind,
                    data1: e.kind === "bend" ? e.value & 127 : e.number,
                    data2: e.kind === "bend" ? e.value >> 7 : e.value,
                  }))
                : undefined,
            },
          ],
        };
      }
      const tracks: unknown[] = [
        track(
          "Lead",
          take.lead,
          ["pluck", "mono", "strings"].indexOf(take.profile),
          -8,
          0,
        ),
        track("Counterline", take.counter, 2, -18, 0.3, !opts.companions),
        track(
          "Accompaniment",
          take.accompaniment,
          0,
          -19,
          -0.3,
          !opts.companions,
        ),
      ];
      if (spec.backing)
        tracks.push({
          name: "Backing",
          items: [
            {
              kind: "audio",
              file: "backing.wav",
              position: 0,
              length: duration,
            },
          ],
        });
      const song = songSchema.parse({
        name,
        tempo: spec.bpm,
        tracks,
        render: { start: 0, end: duration, sampleRate: 44100, channels: 2 },
      });
      await writeFile(path.join(folder, name + ".rpp"), writeRpp(song));
    }
    await writeFile(
      path.join(profile, "phrase.ini"),
      liveIni(process.platform, "dummy"),
    );
    for (const [i] of versions.entries()) {
      const name = String.fromCharCode(65 + i);
      const project = path.join(folder, name + ".rpp");
      const cfg = path.join(profile, "phrase.ini");
      if (opts.instrument) {
        await writeFile(
          path.join(profile, "options.txt"),
          [project, opts.instrument.plugin, opts.instrument.preset ?? ""].join(
            "\n",
          ) + "\n",
        );
        const receipt = path.join(profile, "receipt.txt");
        await rm(receipt, { force: true });
        const observed = await nativeObservation(
          exe,
          [
            "-newinst",
            "-nosplash",
            "-cfgfile",
            cfg,
            project,
            asset("phrase-render.lua"),
          ],
          receipt,
          Date.now() + 240000,
        );
        if (observed !== "ok")
          throw new ToolError("instrument_unavailable", observed);
      }
      await renderSavedCandidate(exe, folder, name, cfg);
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    const inputs = [];
    for (let i = 0; i < versions.length; i++) {
      const file = String.fromCharCode(65 + i) + ".wav";
      await verifyMix(path.join(folder, file), duration);
      const audio = decodeWav(await readFile(path.join(folder, file)));
      inputs.push({ file, audio, input: measureListeningAudio(audio) });
    }
    const { target, copies } = matchListeningCopies(inputs, -18);
    const order = versions.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [order[i], order[j]] = [order[j]!, order[i]!];
    }
    const entries = [];
    for (const [i, index] of order.entries()) {
      const blind = i + 1,
        name = String.fromCharCode(65 + index),
        file = "Listen-" + blind + ".wav",
        copy = copies[index]!;
      await writeFile(path.join(folder, file), copy.wav);
      const project = rel + "/" + name + ".rpp";
      entries.push({
        blind,
        choice: name,
        listen: rel + "/" + file,
        mix: rel + "/" + name + ".wav",
        project,
        sha256: digest(await ws.read(project)),
        mixHash: digest(await ws.read(rel + "/" + name + ".wav", 64_000_000)),
        listenHash: digest(copy.wav),
        lufs: copy.report.output.lufs,
      });
    }
    const manifest = rel + "/audition.json";
    const assets = [];
    for (const file of [
      "Effects/PhraseInstrument",
      ...(spec.backing ? ["backing.wav"] : []),
    ]) {
      const path = rel + "/" + file;
      assets.push({ path, hash: digest(await ws.read(path, 64_000_000)) });
    }
    await ws.writeNew(
      manifest,
      JSON.stringify({ session, entries, assets }, null, 2),
    );
    return {
      manifest,
      targetLufs: target,
      listening: entries.map(({ blind, listen, lufs }) => ({
        blind,
        listen,
        lufs,
      })),
    };
  } catch (error) {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
}
