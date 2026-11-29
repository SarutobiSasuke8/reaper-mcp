import { writeRpp } from "./rpp/index.js";
import { songSchema } from "./song/model.js";
import path from "node:path";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import { Workspace } from "./workspace.js";
import { decodeWav } from "./audio.js";
import { measureListeningAudio, matchListeningCopies } from "./audition.js";
import { digest } from "./render-job.js";
import { locateReaper } from "./render.js";
import { renderSavedCandidate } from "./phrase-audition.js";
import {
  appendTracks,
  bank,
  chunks,
  fail,
  label,
  namedTrack,
  section,
  tracks,
} from "./studio-project.js";
import {
  board,
  diagnostics,
  excerpt,
  prepare,
  profile,
} from "./production-studio.js";
// @ts-ignore Vendored DSP.
import * as dsp from "../../vendor/lmms-mcp/audio.mjs";

const file = z.string().min(1).max(4096);
const diagnose = z
  .object({
    operation: z.literal("diagnose"),
    project: file,
    region: label,
    lead: label,
    pad: label,
    alternativeProject: file,
    alternativeTrack: label,
    roomJsfx: label,
    roomLevel: z.number().min(0).max(1),
    cutHz: z.number().min(100).max(1500).default(370),
    cutDb: z.number().min(0).max(12).default(4),
  })
  .strict();
const pin = z
  .object({
    operation: z.literal("pin_print"),
    project: file,
    approvedWav: file,
    expectedSha256: z.string().regex(/^[0-9a-f]{64}$/i),
    startSeconds: z.number().nonnegative().default(0),
  })
  .strict();
const verify = z
  .object({ operation: z.literal("verify_print"), receipt: file })
  .strict();
const patchPreview = z
  .object({
    operation: z.literal("preview_patch"),
    project: file,
    track: label,
    pitches: z.array(z.number().int().min(0).max(127)).min(1).max(16),
    bpm: z.number().min(40).max(240).default(100),
    gate: z.number().min(0.1).max(1).default(0.8),
  })
  .strict();
const palette = z
  .object({
    operation: z.literal("profile_palette"),
    library: file,
    output: file,
    role: z.string().default(""),
  })
  .strict();
export const lab = {
  name: "mix_lab",
  toolset: "editing",
  modes: ["offline"],
  schema: z.discriminatedUnion("operation", [
    diagnose,
    pin,
    verify,
    palette,
    patchPreview,
  ]),
  description:
    "Compare instrument body, lead-keyed pad masking and room level against a common baseline. Profile auditioned textures from measured audio. Pin an exact audio print beside its editable project and verify both fingerprints.",
};
const rel = (ws: Workspace, f: string) =>
  path.relative(ws.root, f).split(path.sep).join("/");
const text = async (ws: Workspace, f: string) =>
  (await ws.read(f)).toString("utf8").replaceAll("\r", "");
const receiptSchema = z.object({
  project: file,
  print: file,
  projectHash: file,
  printHash: file,
  seconds: z.number(),
  deps: z.record(z.string(), z.string()).optional(),
});
function chainInsert(t: string, js: string) {
  const old = chunks(t, "FXCHAIN", 4)[0];
  return old
    ? t.replace(old, () => old.slice(0, -5) + js + "\n    >")
    : t.replace(/\n  >$/, () => "\n    <FXCHAIN\n" + js + "\n    >\n  >");
}
export function treatments(
  p: string,
  a: z.infer<typeof diagnose>,
  template: string,
) {
  const lead = namedTrack(p, a.lead),
    pad = namedTrack(p, a.pad);
  if (lead === pad) fail("Choose separate lead and masking tracks");
  const vst = chunks(lead, "VST", 6)[0],
    replacement = chunks(namedTrack(template, a.alternativeTrack), "VST", 6)[0];
  if (!vst || !replacement)
    return fail("Choose tracks with a saved VST instrument");
  if (
    !/VST[3]?i:/.test(vst.split("\n")[0]!) ||
    !/VST[3]?i:/.test(replacement.split("\n")[0]!)
  )
    fail("The first VST on each instrument track must be a synth");
  const room = chunks(lead, "JS", 6).filter((s) =>
    s.split("\n")[0]!.includes('"' + a.roomJsfx + '"'),
  );
  if (room.length !== 1) fail("Expected one named JS room on the lead");
  const lines = room[0]!.split("\n");
  if (!/^\s*[\d.+-]/.test(lines[1] ?? ""))
    fail("Room must expose wet amount as its first saved slider");
  lines[1] = lines[1]!.replace(
    /^(\s*)\S+/,
    (_, space: string) => space + a.roomLevel,
  );
  if (/^\s*AUXRECV /m.test(pad))
    fail("Masking test needs a pad with unused detector channels");
  let keyed = pad.replace(/^    NCHAN \d+$/m, "    NCHAN 4");
  if (!/^    NCHAN /m.test(keyed))
    keyed = keyed.replace(/^  <TRACK[^\n]*/, (m) => m + "\n    NCHAN 4");
  keyed = keyed.replace(
    /\n  >$/,
    () =>
      "\n    AUXRECV " +
      tracks(p).indexOf(lead) +
      " 0 1 0 0 0 0 0 2 -1:U 0 -1\n  >",
  );
  keyed = chainInsert(
    keyed,
    [
      "      BYPASS 0 0 0",
      '      <JS "MaskingDip" ""',
      "        " + a.cutHz + " " + a.cutDb + " -42",
      "      >",
      "      WAK 0 0",
    ].join("\n"),
  );
  return [
    p,
    p.replace(lead, () => lead.replace(vst, () => replacement)),
    p.replace(pad, () => keyed),
    p.replace(lead, () => lead.replace(room[0]!, () => lines.join("\n"))),
  ];
}
export async function runLab(
  ws: Workspace,
  a: z.infer<typeof lab.schema>,
  dry: boolean,
) {
  if (a.operation === "preview_patch") {
    const state =
      chunks(namedTrack(await text(ws, a.project), a.track), "FXCHAIN", 4)[0] ??
      fail("Missing saved instrument");
    const seconds = ((a.pitches.length + 2) * 60) / a.bpm;
    const song = songSchema.parse({
      tempo: a.bpm,
      render: { end: seconds },
      tracks: [
        {
          name: a.track,
          items: [
            {
              kind: "midi",
              position: 0,
              length: seconds,
              notes: a.pitches.map((pitch, i) => ({
                pitch,
                tick: i * 960,
                duration: Math.round(960 * a.gate),
                velocity: 92,
              })),
            },
          ],
        },
      ],
    });
    if (dry) return { seconds, pitches: a.pitches };
    const exe =
        (await locateReaper()) ??
        fail("Install REAPER to audition instruments"),
      prof = await profile();
    const dir = await mkdtemp(
      path.join(path.dirname(await ws.resolve(a.project)), "Texture-"),
    );
    try {
      const model = writeRpp(song),
        track = tracks(model)[0]!,
        copy = model.replace(track, () =>
          track.replace(/\n  >$/, () => "\n" + state + "\n  >"),
        );
      const prepared = await prepare(ws, dir, a.project, copy, []);
      await writeFile(path.join(dir, "Preview.rpp"), prepared.project);
      await renderSavedCandidate(exe, dir, "Preview", prof.cfg);
      const wav = await readFile(path.join(dir, "Preview.wav")),
        levels = measureListeningAudio(decodeWav(wav));
      return {
        preview: rel(ws, path.join(dir, "Preview.wav")),
        project: rel(ws, path.join(dir, "Preview.rpp")),
        levels,
        hash: digest(wav),
        seconds,
      };
    } catch (e) {
      await rm(dir, { recursive: true, force: true });
      throw e;
    } finally {
      await rm(prof.folder, { recursive: true, force: true });
    }
  }
  if (a.operation === "profile_palette") {
    const entries = bank.parse(JSON.parse(await text(ws, a.library))),
      profiles = [];
    for (const e of entries) {
      if (
        a.role &&
        ![e.engine, ...e.tags, e.id]
          .join(" ")
          .toLowerCase()
          .includes(a.role.toLowerCase())
      )
        continue;
      if (!e.preview) {
        profiles.push({ ...e, measured: false });
        continue;
      }
      const data = await ws.read(e.preview, 128_000_000),
        audio = decodeWav(data);
      const spec = dsp.spectrum(audio),
        levels = measureListeningAudio(audio),
        onsets = dsp.detectOnsets(audio).onsets;
      profiles.push({
        ...e,
        measured: true,
        previewHash: digest(data),
        seconds: audio.frames / audio.sampleRate,
        levels,
        centroidHz: spec.centroidHz,
        bandsDbfs: spec.bandsDbfs,
        onsetsPerSecond: (onsets.length * audio.sampleRate) / audio.frames,
        ...diagnostics(audio),
      });
    }
    if (!dry) await ws.writeNew(a.output, JSON.stringify(profiles, null, 2));
    return { output: a.output, profiles };
  }
  if (a.operation === "verify_print") {
    const r = receiptSchema.parse(JSON.parse(await text(ws, a.receipt)));
    const changedDependencies: string[] = [];
    for (const [file, hash] of Object.entries(r.deps ?? {})) {
      if (digest(await ws.read(file, 256_000_000)) !== hash)
        changedDependencies.push(file);
    }
    return {
      changedDependencies,
      dependenciesRecorded: r.deps !== undefined,
      exactAudio: digest(await ws.read(r.print, 256_000_000)) === r.printHash,
      unchangedProject: digest(await ws.read(r.project)) === r.projectHash,
      seconds: r.seconds,
    };
  }
  const p = await text(ws, a.project),
    parent = path.dirname(await ws.resolve(a.project));
  if (a.operation === "pin_print") {
    const wav = await ws.read(a.approvedWav, 256_000_000),
      hash = digest(wav);
    if (hash !== a.expectedSha256.toLowerCase())
      fail("The approved audio fingerprint changed");
    const audio = decodeWav(wav),
      seconds = audio.frames / audio.sampleRate;
    if (dry) return { seconds, printHash: hash };
    const dir = await mkdtemp(path.join(parent, "Recall-"));
    try {
      const prepared = await prepare(ws, dir, a.project, p, []);
      const t = [
        "  <TRACK",
        '    NAME "Approved print - unmute and exclusive solo to compare"',
        "    MUTESOLO 1 0 0",
        "    MAINSEND 1 0",
        "    <ITEM",
        "      POSITION " + a.startSeconds,
        "      LENGTH " + seconds,
        "      LOOP 0",
        "      <SOURCE WAVE",
        '        FILE "Approved.wav"',
        "      >",
        "    >",
        "  >",
      ].join("\n");
      const project = rel(ws, path.join(dir, "Editable and print.rpp")),
        print = rel(ws, path.join(dir, "Approved.wav")),
        receipt = rel(ws, path.join(dir, "recall.json")),
        bytes = Buffer.from(appendTracks(prepared.project, [t]));
      await ws.writeNew(print, wav);
      await ws.writeNew(project, bytes);
      await ws.writeNew(
        receipt,
        JSON.stringify(
          {
            project,
            print,
            projectHash: digest(bytes),
            printHash: hash,
            seconds,
            startSeconds: a.startSeconds,
            deps: prepared.deps,
          },
          null,
          2,
        ),
      );
      return { project, print, receipt, seconds };
    } catch (e) {
      await rm(dir, { recursive: true, force: true });
      throw e;
    }
  }
  const template = await text(ws, a.alternativeProject),
    span = section(p, a.region);
  treatments(p, a, template);
  if (dry)
    return {
      span,
      tests: [
        "original",
        "instrument state",
        "lead-keyed pad EQ",
        "room wet level",
      ],
    };
  const exe =
      (await locateReaper()) ?? fail("Install REAPER for mix diagnosis"),
    prof = await profile(),
    dir = await mkdtemp(path.join(parent, "Diagnosis-"));
  try {
    const ready = await prepare(ws, dir, a.project, p, [a.alternativeProject]);
    const asset = await readFile(
      new URL("../../bridge/MaskingDip", import.meta.url),
    );
    await writeFile(path.join(dir, "Effects", "MaskingDip"), asset, {
      flag: "wx",
    });
    const variants = treatments(ready.project, a, template),
      names = ["Original", "Instrument body", "Pad clearance", "Room depth"],
      inputs = [];
    for (const [i, v] of variants.entries()) {
      const name = names[i]!;
      await writeFile(path.join(dir, name + ".rpp"), v);
      await renderSavedCandidate(exe, dir, name, prof.cfg);
      const audio = excerpt(
        decodeWav(await readFile(path.join(dir, name + ".wav"))),
        span,
      );
      inputs.push({ file: name, audio, input: measureListeningAudio(audio) });
    }
    const { copies } = matchListeningCopies(inputs, -18),
      listen = names.map((n) => n + " matched");
    for (const [i, c] of copies.entries())
      await writeFile(path.join(dir, listen[i] + ".wav"), c.wav);
    const project = rel(ws, path.join(dir, "Diagnosis.rpp"));
    await ws.writeNew(
      project,
      board(
        listen,
        Number(p.match(/^  TEMPO (\S+)/m)?.[1]),
        span.end - span.start,
      ),
    );
    const report = {
      project,
      region: a.region,
      settings: a,
      levels: copies.map((c) => c.report),
      diagnostics: inputs.map((i) => ({
        name: i.file,
        ...diagnostics(i.audio),
        bandsDbfs: dsp.spectrum(i.audio).bandsDbfs,
      })),
    };
    await writeFile(
      path.join(dir, "diagnosis.json"),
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
