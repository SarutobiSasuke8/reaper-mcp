// @ts-ignore Vendored fixture encoder.
import { encodeWav } from "../../vendor/lmms-mcp/audio.mjs";
import type { LiveBridge } from "../src/live.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  arrange,
  contextMap,
  specSchema,
  validateSpec,
  type Take,
} from "../src/phrase-engine.js";
import {
  phraseCapability,
  runPhraseWorkbench,
} from "../src/phrase-workbench.js";
import { Workspace } from "../src/workspace.js";
import { songSchema } from "../src/song/model.js";
import { readRpp, writeRpp } from "../src/rpp/index.js";
import { digest } from "../src/render-job.js";

const note = (beat: number, pitch: number, duration = 0.3) => ({
  beat,
  pitch,
  duration,
  velocity: 95,
  channel: 0,
});
const spec = specSchema.parse({
  project: "Test",
  bpm: 140,
  bars: 8,
  tonic: 2,
  scale: "minor",
  hook: [note(0, 62), note(2, 65)],
  hookBeats: 4,
  landingPitch: 62,
  midi: {
    bass: Array.from({ length: 32 }, (_, i) => note(i + 0.25, 38, 0.3)),
    harmony: [note(0, 62), note(0, 65), note(0, 69)],
  },
});
test("context, independent lines, cadence and bounded editing", () => {
  validateSpec(spec);
  const map = contextMap(spec),
    a = arrange(spec, map, "A");
  assert.equal(map[0]!.chord, "Dm");
  assert.deepEqual(a.lead, arrange(spec, map, "A").lead);
  assert.equal(a.lead.at(-1)!.pitch, 62);
  assert.ok(a.counter.length && a.accompaniment.length && a.expression.length);
  const b = arrange(spec, map, "B");
  const merged = arrange(spec, map, "C", a, [8, 20], { rhythm: b, contour: a });
  assert.deepEqual(
    merged.lead.filter((n) => n.beat >= 8 && n.beat < 20).map((n) => n.beat),
    b.lead.filter((n) => n.beat >= 8 && n.beat < 20).map((n) => n.beat),
  );
  for (const lane of [
    "lead",
    "counter",
    "accompaniment",
    "expression",
  ] as const) {
    const outside = (n: { beat: number }) => n.beat < 8 || n.beat >= 20;
    assert.deepEqual(merged[lane].filter(outside), a[lane].filter(outside));
  }
  assert.deepEqual(merged.lead.slice(0, 2), spec.hook);
  const sparse = {
    ...spec,
    midi: { ...spec.midi!, bass: [note(4 + 0.75, 40)] },
  };
  assert.notDeepEqual(arrange(sparse, contextMap(sparse), "A").lead, a.lead);
});
test("REAPER MIDI preserves expression and bend events across serialization", () => {
  const expression = [
    { tick: 0, channel: 0, kind: "cc", data1: 1, data2: 85 },
    { tick: 288, channel: 0, kind: "bend", data1: 0, data2: 64 },
  ];
  const s = songSchema.parse({
    name: "test",
    tempo: 140,
    tracks: [
      {
        name: "lead",
        items: [
          {
            kind: "midi",
            name: "part",
            position: 0,
            length: 1,
            notes: [{ tick: 0, duration: 500, pitch: 62, velocity: 98 }],
            expression,
          },
        ],
      },
    ],
  });
  const item = readRpp(writeRpp(s)).tracks[0]!.items[0]!;
  assert.ok(item.kind === "midi");
  assert.deepEqual(item.expression, expression);
});
test("sessions, continuation and project-scoped blind selection", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "phrases-test-"));
  try {
    const ws = await Workspace.open(dir);
    const run = (args: unknown, dry = false) =>
      runPhraseWorkbench(ws, phraseCapability.schema.parse(args), dry);
    await run({ operation: "compose", spec }, true);
    assert.equal((await readdir(dir)).length, 0);
    const { session } = (await run({ operation: "compose", spec })) as {
      session: string;
    };
    const read = async (file: string) =>
      JSON.parse((await ws.read(file)).toString()) as { takes: Take[] };
    const before = (await read(session)).takes[0]!;
    const extended = (await run({
      operation: "continue",
      session,
      choice: "A",
      spec: { ...spec, bars: 9 },
    })) as { session: string };
    for (const take of (await read(extended.session)).takes)
      for (const lane of [
        "lead",
        "counter",
        "accompaniment",
        "expression",
      ] as const)
        assert.deepEqual(
          take[lane].filter((n) => n.beat < 32),
          before[lane],
        );
    await ws.writeNew("fixture", "unchanged");
    const hash = digest(await ws.read("fixture"));
    await ws.writeNew(
      "audition.json",
      JSON.stringify({
        session,
        entries: [
          {
            blind: 1,
            choice: "A",
            project: "fixture",
            listen: "fixture",
            mix: "fixture",
            sha256: hash,
            mixHash: hash,
            listenHash: hash,
          },
        ],
      }),
    );
    const { preference } = (await run({
      operation: "prefer",
      manifest: "audition.json",
      blind: 1,
    })) as { preference: string };
    await run({ operation: "compose", spec, preference });
    await assert.rejects(
      run({
        operation: "compose",
        spec: { ...spec, project: "Different" },
        preference,
      }),
      /another project/,
    );
    await assert.rejects(
      run({ operation: "prefer", manifest: "audition.json", blind: 2 }),
      /label absent/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("isolated note attack and absolute project alignment for live takes", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "phrase-inputs-"));
  try {
    const ws = await Workspace.open(dir),
      rate = 44100;
    const samples = Float32Array.from({ length: rate }, (_, i) =>
      i < rate * 0.15 ? 0 : 0.4 * Math.sin(i * 0.06),
    );
    await ws.writeNew(
      "probe.wav",
      encodeWav({ sampleRate: rate, channels: [samples] }),
    );
    const result = (await runPhraseWorkbench(
      ws,
      phraseCapability.schema.parse({
        operation: "measure_attack",
        noteOnSeconds: 0.1,
        file: "probe.wav",
      }),
      true,
    )) as { attackMs: number };
    assert.ok(Math.abs(result.attackMs - 50) < 3);
    const ref = {
      item: 0,
      trackGuid: "{00000000-0000-0000-0000-000000000001}",
      takeGuid: "{00000000-0000-0000-0000-000000000002}",
    };
    const bridge = {
      request: async (_verb: string, { path }: { path: string }) => ({
        project: "x",
        revision: 1,
        value: path.endsWith("/notes")
          ? [
              {
                muted: false,
                pitch: 65,
                velocity: 99,
                channel: 0,
                startBeat: 95.5,
                endBeat: 96.5,
              },
              {
                muted: true,
                pitch: 65,
                velocity: 99,
                channel: 0,
                startBeat: 96,
                endBeat: 97,
              },
            ]
          : {
              startBeat: 95,
              lengthBeats: 8,
              isMidi: true,
              looped: false,
              takeGuid: ref.takeGuid,
            },
      }),
    } as unknown as LiveBridge;
    const request = phraseCapability.schema.parse({
      operation: "compose",
      spec: { ...spec, hook: undefined },
      live: { startBeat: 96, hook: ref },
    });
    await assert.rejects(runPhraseWorkbench(ws, request, true), /live mode/);
    const { session } = (await runPhraseWorkbench(
      ws,
      request,
      false,
      bridge,
    )) as { session: string };
    const recorded = JSON.parse((await ws.read(session)).toString());
    assert.deepEqual(recorded.spec.hook, [
      { ...note(0, 65, 0.5), velocity: 99 },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cross-boundary notes and their bend resets survive a local rewrite", () => {
  const map = contextMap(spec),
    base = arrange(spec, map, "A");
  const crossing = note(7.75, 67, 0.6),
    reset = {
      beat: 8.1,
      kind: "bend" as const,
      number: 0,
      value: 8192,
      channel: 0,
    };
  base.lead = base.lead.filter(
    (n) => n.beat + n.duration <= 7.75 || n.beat >= 8.35,
  );
  base.lead.push(crossing);
  base.expression.push(reset);
  const edit = arrange(spec, map, "C", base, [8, 12]);
  assert.ok(edit.lead.includes(crossing));
  assert.ok(edit.expression.includes(reset));
  assert.ok(
    edit.lead.every(
      (n, i) =>
        !i ||
        n.beat >= edit.lead[i - 1]!.beat + edit.lead[i - 1]!.duration - 1e-8,
    ),
  );
});
