import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { cutLoop, encodeLoopWav, exportLoopPack, loopPackCapability, rootNote } from "../src/loop-pack.js";
import { capabilityCatalogue } from "../src/contract.js";
import { instruments, MAX_CATALOGUE_ENTRIES } from "../src/music.js";
import { Workspace } from "../src/workspace.js";
// @ts-ignore Source-attributed vendored JS.
import { decodeWav, encodeWav } from "../../vendor/lmms-mcp/audio.mjs";

const sampleRate = 44100, bpm = 120, bar = 2 * sampleRate; // one 4/4 bar at 120 BPM is 2 s
// A render of `bars` bars: each entry of `phrases` is [first bar from 1, bars of tone, bars of decaying tail].
function render(bars: number, phrases: [number, number, number][], hz = 220) {
  const ch = new Float32Array(bars * bar);
  for (const [first, length, tail] of phrases) {
    const start = (first - 1) * bar;
    for (let i = 0; i < (length + tail) * bar && start + i < ch.length; i++) {
      const attack = Math.min(1, i / 2000);
      const level = i < length * bar ? 0.5 : 0.5 * Math.exp((-6 * (i - length * bar)) / bar);
      ch[start + i] = ch[start + i]! + attack * level * Math.sin((2 * Math.PI * hz * i) / sampleRate);
    }
  }
  return { sampleRate, frames: ch.length, channels: [ch, ch.slice()] };
}
const base = { bpm, beatsPerBar: 4, firstBarBeat: 0, renderStartSeconds: 0, ceilingDb: -1, normalise: false };
const loop = (o: Record<string, unknown>) => loopPackCapability.schema.shape.loops.element.parse({ name: "phrase", startBar: 1, bars: 2, ...o });

test("a loop is exactly its bars long and carries its tail over the loop point", () => {
  const source = render(8, [[1, 2, 1]]);
  const cut = cutLoop(source, base, loop({ tailBars: 2 }));
  assert.equal(cut.audio.frames, 2 * bar);
  assert.equal(cut.beats, 8);
  assert.deepEqual(cut.warnings, []);
  // The first sample of the tail (bar 3) now sounds at the start of the loop, under the attack.
  const expected = source.channels[0]![100]! + source.channels[0]![2 * bar + 100]!;
  assert.ok(Math.abs(cut.audio.channels[0]![100]! - expected) < 1e-6);
  // The source is not modified.
  assert.equal(source.frames, 8 * bar);
});

test("warnings name a cut tail, bleed from an earlier phrase, silence and heavy limiting", () => {
  const source = render(12, [[1, 2, 2], [3, 2, 1], [9, 1, 0]]);
  const warns = (o: Record<string, unknown>, a = base) => cutLoop(source, a, loop(o)).warnings.join(" | ");
  assert.match(warns({ tailBars: 0 }), /tailBars is 0/);
  assert.match(warns({ tailBars: 0.25 }), /still sounding at the end of tailBars/);
  // Phrase two starts while phrase one's two-bar tail is still ringing.
  assert.match(warns({ startBar: 3, tailBars: 2 }), /Earlier audio is still sounding/);
  assert.match(warns({ startBar: 7, bars: 1 }), /Silent/);
  assert.match(warns({ startBar: 9, bars: 1, gainDb: 12, tailBars: 1 }), /Limited by/);
  assert.equal(warns({ startBar: 9, bars: 1, tailBars: 1 }), "");
  assert.throws(() => cutLoop(source, base, loop({ startBar: 12, bars: 2 })), /after the render does/);
  assert.throws(() => cutLoop(source, { ...base, renderStartSeconds: 4 }, loop({ startBar: 1 })), /before the render does/);
});

test("a tone that stops dead at the last sample is reported as a click; a one-shot keeps its tail and fades", () => {
  const ch = new Float32Array(4 * bar);
  for (let i = 0; i < bar; i++) ch[i] = 0.5 * Math.sin((2 * Math.PI * 100.3 * i) / sampleRate + 1.2);
  const source = { sampleRate, frames: ch.length, channels: [ch] };
  assert.match(cutLoop(source, base, loop({ bars: 1, tailBars: 0 })).warnings.join(" "), /loop point clicks/);
  const shot = cutLoop(render(8, [[1, 1, 1]]), base, loop({ bars: 1, tailBars: 2, kind: "oneshot" }));
  assert.equal(shot.audio.frames, 3 * bar);
  assert.equal(shot.audio.channels[0]![shot.audio.frames - 1], 0);
});

test("normalise raises a quiet loop to the ceiling and the peak never passes it", () => {
  const source = render(4, [[1, 1, 1]]);
  for (const ch of source.channels) for (let i = 0; i < ch.length; i++) ch[i] = ch[i]! * 0.1;
  const cut = cutLoop(source, { ...base, normalise: true, ceilingDb: -3 }, loop({ bars: 1 }));
  assert.ok(Math.abs(cut.peakDbfs! - -3) < 0.05, String(cut.peakDbfs));
  assert.ok(cut.gainDb > 15);
});

test("key labels give a root note; other labels do not", () => {
  assert.equal(rootNote("Am"), 69);
  assert.equal(rootNote("C"), 60);
  assert.equal(rootNote("F#m"), 66);
  assert.equal(rootNote("Bb"), 70);
  assert.equal(rootNote("A minor"), 69);
  assert.equal(rootNote("Drums"), null);
  assert.equal(rootNote(undefined), null);
});

test("files carry 24-bit audio, tempo and loop points that other tools can read", () => {
  const audio = { sampleRate, frames: 3, channels: [Float32Array.from([0, 0.5, -0.5]), Float32Array.from([0.25, 0, -1])] };
  const wav = encodeLoopWav(audio, { bpm: 124, beats: 16, beatsPerBar: 4, loop: true, root: 69 });
  assert.equal(wav.readUInt32LE(4) + 8, wav.length);
  const decoded = decodeWav(wav);
  assert.equal(decoded.frames, 3);
  assert.ok(Math.abs(decoded.channels[1][0] - 0.25) < 1e-6);
  const at = (id: string) => wav.indexOf(Buffer.from(id, "ascii"), 44 + 3 * 2 * 3);
  const acid = at("acid"), smpl = at("smpl");
  assert.ok(acid > 0 && smpl > acid);
  assert.equal(wav.readUInt32LE(acid + 8), 2); // a loop with a root note
  assert.equal(wav.readUInt16LE(acid + 12), 69);
  assert.equal(wav.readUInt32LE(acid + 20), 16);
  assert.equal(wav.readFloatLE(acid + 28), 124);
  assert.equal(wav.readUInt32LE(smpl + 36), 1);
  assert.equal(wav.readUInt32LE(smpl + 56), 2);
  const shot = encodeLoopWav(audio, { bpm: 124, beats: 4, beatsPerBar: 4, loop: false, root: null });
  assert.equal(shot.readUInt32LE(shot.indexOf(Buffer.from("acid", "ascii"), 60) + 8), 1);
  assert.equal(shot.indexOf(Buffer.from("smpl", "ascii"), 60), -1);
});

test("export_loop_pack writes the files and a manifest, and never overwrites a pack", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "loop-pack-"));
  try {
    const workspace = await Workspace.open(root);
    // One beat of lead-in, then a two-bar horn phrase at bar 1 and a one-bar hit at bar 5.
    const lead = sampleRate / 2;
    const body = render(8, [[1, 2, 1], [5, 1, 1]]);
    const shifted = { sampleRate, channels: body.channels.map((ch) => { const out = new Float32Array(ch.length + lead); out.set(ch, lead); return out; }) };
    await writeFile(path.join(root, "mix.wav"), encodeWav(shifted));
    const args = loopPackCapability.schema.parse({
      render: "mix.wav", outDir: "pack", bpm, firstBarBeat: 1, prefix: "Latin House", key: "Am",
      loops: [{ name: "Horn Riff 01", startBar: 1, bars: 2 }, { name: "Horn Stab", startBar: 5, bars: 1, kind: "oneshot", key: "A" }, { name: "Gap", startBar: 7, bars: 1 }],
    });
    const dry = await exportLoopPack(workspace, args, true);
    assert.equal(dry.written, 0);
    await assert.rejects(readdir(path.join(root, "pack")));
    const result = await exportLoopPack(workspace, args);
    assert.deepEqual(result.files.map((f) => f.file), ["Latin-House_Horn-Riff-01_120bpm_Am.wav", "Latin-House_Horn-Stab_120bpm_A.wav", "Latin-House_Gap_120bpm_Am.wav"]);
    assert.equal(result.written, 3);
    assert.equal(result.pass, false);
    assert.deepEqual(result.files.map((f) => f.warnings.length), [0, 0, 1]);
    assert.equal(result.files[0]!.seconds, 4);
    assert.equal(result.files[1]!.seconds, 4); // one bar and its one-bar tail
    assert.ok(result.files[0]!.lufs! < -3 && result.files[0]!.lufs! > -20);
    const written = (await readdir(path.join(root, "pack"))).sort();
    assert.equal(written.length, 4);
    const manifest = JSON.parse(await readFile(path.join(root, "pack", "pack.json"), "utf8"));
    assert.equal(manifest.format, "reaper-mcp-loop-pack/1");
    assert.equal(manifest.files[0].beats, 8);
    assert.equal(decodeWav(await readFile(path.join(root, "pack", result.files[0]!.file))).frames, 2 * bar);
    await assert.rejects(exportLoopPack(workspace, args), /Output exists/);
    await assert.rejects(exportLoopPack(workspace, { ...args, outDir: "missing/pack" }), /parent folder must exist|not found/i);
    await assert.rejects(exportLoopPack(workspace, { ...args, loops: [args.loops[0]!, { ...args.loops[1]!, name: "horn riff 01" }] }), /unique/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  assert.throws(() => loopPackCapability.schema.parse({ render: "mix.wav", outDir: "../out", bpm, loops: [{ name: "a", startBar: 1, bars: 1 }] }));
  assert.throws(() => loopPackCapability.schema.parse({ render: "mix.wav", outDir: "out", bpm, loops: [{ name: "a/b", startBar: 1, bars: 1 }] }));
  const entry = capabilityCatalogue.find((c) => c.name === "export_loop_pack")!;
  assert.deepEqual([entry.maturity, entry.acceptance], ["experimental", "test/loop-pack.test.ts"]);
});

test("a catalogue over the entry limit says so", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "catalogue-"));
  const before = process.env.REAPER_MCP_INSTRUMENTS;
  try {
    const file = path.join(root, "catalogue.json");
    const entries = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `i${i}`, name: `Instrument ${i}`, plugin: "VST3i: sfizz (SFZTools)" }));
    process.env.REAPER_MCP_INSTRUMENTS = file;
    await writeFile(file, JSON.stringify(entries(200)));
    assert.equal((await instruments()).length, 200);
    await writeFile(file, JSON.stringify(entries(MAX_CATALOGUE_ENTRIES + 1)));
    await assert.rejects(instruments(), /has 513 entries; the limit is 512/);
  } finally {
    if (before === undefined) delete process.env.REAPER_MCP_INSTRUMENTS; else process.env.REAPER_MCP_INSTRUMENTS = before;
    await rm(root, { recursive: true, force: true });
  }
});
