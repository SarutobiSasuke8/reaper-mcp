import test from "node:test";
import assert from "node:assert/strict";
import { arrange, arrangement } from "../src/arrangement.js";
import { songSchema } from "../src/song/model.js";
import { lab, treatments } from "../src/mix-lab.js";

test("splicing a section trims wave offsets, clips MIDI, and carries controller state", () => {
  const s = songSchema.parse({
    tempo: 120,
    markers: [{ id: 1, name: "Lift", position: 2, end: 4 }],
    tracks: [
      {
        name: "Drums",
        items: [
          {
            kind: "audio",
            file: "beat.wav",
            position: 0,
            length: 4,
            offset: 0.5,
          },
        ],
      },
      {
        name: "Lead",
        items: [
          {
            kind: "midi",
            position: 0,
            length: 4,
            notes: [{ tick: 3600, duration: 600, pitch: 62, velocity: 90 }],
            expression: [
              { tick: 100, kind: "cc", channel: 0, data1: 11, data2: 96 },
            ],
          },
        ],
      },
    ],
  });
  const a = arrangement.schema.parse({
    operation: "build",
    project: "source.rpp",
    output: "out.rpp",
    sections: [
      { name: "Return", region: "Lift", parts: ["Drums", "Lead"], bars: 2 },
    ],
  });
  if (a.operation !== "build") throw Error();
  const out = arrange(s, a.sections);
  assert.equal(out.render.end, 4);
  const drums = out.tracks[0]!.items;
  assert.equal(drums.length, 2);
  assert.ok(drums.every((i) => i.kind === "audio" && i.offset === 2.5));
  const midi = out.tracks[1]!.items[1];
  assert.ok(midi?.kind === "midi");
  assert.equal(midi.position, 2);
  assert.equal(midi.notes[0]!.duration, 360);
  assert.equal(midi.expression![0]!.tick, 0);
  assert.equal(s.tracks[0]!.items.length, 1);
});

test("diagnosis changes one signal path per candidate", () => {
  const vst = '      <VST "VST3i: Test"\\n        raw\\n      >'.replaceAll(
    "\\n",
    "\n",
  );
  const room = '      <JS "Room" ""\n        0.4\n      >';
  const lead =
    '  <TRACK\n    NAME "Brass"\n    <FXCHAIN\n' +
    vst +
    "\n" +
    room +
    "\n    >\n  >";
  const pad = '  <TRACK\n    NAME "Pads"\n    MAINSEND 1 0\n  >';
  const p = '<REAPER_PROJECT 0.1 "7" 1\n' + lead + "\n" + pad + "\n>\n";
  const args = lab.schema.parse({
    operation: "diagnose",
    project: "a.rpp",
    region: "Lift",
    lead: "Brass",
    pad: "Pads",
    alternativeProject: "b.rpp",
    alternativeTrack: "Brass",
    roomJsfx: "Room",
    roomLevel: 0.13,
  });
  if (args.operation !== "diagnose") throw Error();
  const [baseline, body, mask, space] = treatments(
    p,
    args,
    p.replace("raw", "preset"),
  );
  assert.equal(baseline, p);
  assert.equal(body, p.replace("raw", "preset"));
  assert.equal(space, p.replace("0.4", "0.13"));
  assert.ok(mask!.includes(lead));
  assert.match(mask!, /AUXRECV 0 0 1 0 0 0 0 0 2/);
});
