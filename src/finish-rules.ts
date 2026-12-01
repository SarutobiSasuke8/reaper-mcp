// Finish rules: note-level problems that a model which cannot listen tends to leave in a piece.
// They were written after reviewing an agent-made jazz loop that had good chords but a bass line that
// climbed above the piano, a return section copied from the opening, flat dynamics, one rhythm for
// the whole bass part, a fixed timing offset presented as feel, and a gap before the loop point.
// docs/finish-checks.md explains each rule and threshold. Bars count from zero, as in the vendored lint.
import type { LiveNote } from "./lint.js";

export const finishThresholds = {
  // A harmony note must overlap the bass note by this many beats to count as sounding with it.
  bassOverlapBeats: 0.25,
  // A bass leap larger than this many semitones between consecutive notes is flagged (an octave is fine).
  bassLeapSemitones: 12,
  // Shape checks need a piece at least this long.
  minBarsForShape: 16,
  // Mean velocity per section must vary by at least this much across the piece.
  flatVelocityRange: 6,
  // Copied sections: at least this many bars, each bar at least this similar, and the span on average this similar.
  repeatMinBars: 4,
  repeatBarSimilarity: 0.6,
  repeatMeanSimilarity: 0.85,
  // A part whose bar rhythms come from this few patterns, the commonest covering this share of bars, is unvaried.
  rhythmMaxPatterns: 3,
  rhythmCommonShare: 0.6,
  // A fixed timing offset: on-beat notes all late (or early) by at least offsetMinMs, spread under offsetMaxSpreadMs.
  offsetWindowBeats: 0.2,
  offsetMinMs: 15,
  offsetMaxSpreadMs: 8,
  offsetMinNotes: 16,
  // A loop whose last note ends more than this many beats before the loop point leaves a gap.
  loopGapBeats: 1,
};

export type FinishFinding = {
  severity: "error" | "warning" | "note";
  rule: string;
  message: string;
  bars: number[];
  tracks: string[];
  fix: string;
};
export type FinishTrack = { name: string; role: string; notes: LiveNote[] };
export type FinishOptions = {
  beatsPerBar: number;
  bars: number;
  bpm?: number;
  // The loop or render end, in beats. Needed for the loop gap rule.
  endBeat?: number;
  loop?: boolean;
  sectionBars?: number;
};

const t = finishThresholds;
const pitchNames = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"];
const name = (midi: number) => `${pitchNames[midi % 12]}${Math.floor(midi / 12) - 1}`;
const range = (bars: number[]) => {
  const s = [...new Set(bars)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < s.length; i++) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j]! + 1) j++;
    parts.push(i === j ? `${s[i]}` : `${s[i]}-${s[j]}`);
    i = j;
  }
  return parts.join(", ");
};
const where = (bars: number[]) => (bars.length === 1 ? `bar ${bars[0]}` : `bars ${range(bars)}`);
const finding = (severity: FinishFinding["severity"], rule: string, message: string, bars: number[], tracks: string[], fix: string): FinishFinding =>
  ({ severity, rule, message, bars: [...new Set(bars)].sort((a, b) => a - b), tracks: [...new Set(tracks)], fix });
const pitched = (tracks: FinishTrack[]) => tracks.filter((x) => x.role !== "drums" && x.role !== "fx" && x.notes.length);
const sorted = (notes: LiveNote[]) => [...notes].sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch);

// The bass should be the lowest voice. A bass note above the lowest note of a chord sounding with it inverts the texture.
export function checkBassAboveHarmony(tracks: FinishTrack[], o: FinishOptions): FinishFinding[] {
  const out: FinishFinding[] = [];
  const others = pitched(tracks).filter((x) => x.role !== "bass" && x.role !== "lead" && x.role !== "counter");
  for (const bass of tracks.filter((x) => x.role === "bass")) {
    const bars: number[] = [], examples: string[] = [], with_ = new Set<string>();
    for (const n of bass.notes) {
      let lowest: { pitch: number; track: string } | undefined;
      for (const other of others)
        for (const h of other.notes) {
          const overlap = Math.min(n.endBeat, h.endBeat) - Math.max(n.startBeat, h.startBeat);
          if (overlap >= t.bassOverlapBeats && (!lowest || h.pitch < lowest.pitch)) lowest = { pitch: h.pitch, track: other.name };
        }
      // A chord note an octave or more under the bass on the same pitch class doubles the root; it does not invert the chord.
      if (lowest && n.pitch > lowest.pitch && (n.pitch - lowest.pitch) % 12 !== 0) {
        const bar = Math.floor(n.startBeat / o.beatsPerBar);
        bars.push(bar);
        with_.add(lowest.track);
        if (examples.length < 3) examples.push(`${name(n.pitch)} over ${name(lowest.pitch)} in bar ${bar}`);
      }
    }
    if (bars.length)
      out.push(finding("warning", "bass.above-harmony",
        `Bass "${bass.name}" plays above the lowest chord note ${bars.length === 1 ? "once" : `${bars.length} times`} (${examples.join("; ")}), so the chord loses its root and the low end turns muddy.`,
        bars, [bass.name, ...with_], `Keep "${bass.name}" below the chords there: play the note an octave lower, or voice the chord above the bass note.`));
  }
  return out;
}

// Big leaps in a bass line, usually from moving single notes up or down an octave to "vary" the part.
export function checkBassLeaps(tracks: FinishTrack[], o: FinishOptions): FinishFinding[] {
  const out: FinishFinding[] = [];
  for (const bass of tracks.filter((x) => x.role === "bass")) {
    const notes = sorted(bass.notes), bars: number[] = [], examples: string[] = [];
    for (let i = 1; i < notes.length; i++) {
      const a = notes[i - 1]!, b = notes[i]!;
      if (b.startBeat - a.startBeat < 1e-6) continue; // a double stop, not a leap
      const leap = Math.abs(b.pitch - a.pitch);
      if (leap > t.bassLeapSemitones) {
        const bar = Math.floor(b.startBeat / o.beatsPerBar);
        bars.push(bar);
        if (examples.length < 3) examples.push(`${name(a.pitch)} to ${name(b.pitch)} (${leap} semitones) in bar ${bar}`);
      }
    }
    if (bars.length)
      out.push(finding("note", "bass.leap", `Bass "${bass.name}" leaps more than an octave ${bars.length === 1 ? "once" : `${bars.length} times`}: ${examples.join("; ")}.`,
        bars, [bass.name], "Move one of the two notes by an octave so the line steps, or add a passing note between them."));
  }
  return out;
}

const sectionsOf = (o: FinishOptions) => {
  const size = Math.max(1, o.sectionBars ?? 8);
  const list: [number, number][] = [];
  for (let start = 0; start < o.bars; start += size) list.push([start, Math.min(o.bars, start + size)]);
  return list;
};

// The same loudness from start to finish: no section is played harder or softer than another.
export function checkFlatVelocity(tracks: FinishTrack[], o: FinishOptions): FinishFinding[] {
  if (o.bars < t.minBarsForShape) return [];
  const notes = pitched(tracks).flatMap((x) => x.notes);
  const means = sectionsOf(o).map(([a, b]) => {
    const inside = notes.filter((n) => n.startBeat >= a * o.beatsPerBar && n.startBeat < b * o.beatsPerBar);
    return inside.length ? inside.reduce((s, n) => s + n.velocity, 0) / inside.length : null;
  }).filter((v): v is number => v !== null);
  if (means.length < 2) return [];
  const spread = Math.max(...means) - Math.min(...means);
  if (spread >= t.flatVelocityRange) return [];
  return [finding("note", "dynamics.flat-velocity",
    `Average velocity per ${o.sectionBars ?? 8}-bar section only moves by ${spread.toFixed(1)} across the piece (${means.map((m) => m.toFixed(0)).join(", ")}): no section is played harder or softer.`,
    [], pitched(tracks).map((x) => x.name),
    "Give the piece a dynamic shape: lift velocities (or expression) into the busiest section and drop them for a quieter return or ending. Ignore this if dynamics come from CC or volume automation.")];
}

// A section that copies an earlier one almost note for note. A returning theme is normal; an exact copy sounds pasted.
const barKeys = (tracks: FinishTrack[], bar: number, beatsPerBar: number) => {
  const keys = new Map<string, number>();
  for (const x of pitched(tracks))
    for (const n of x.notes) {
      const inBar = n.startBeat - bar * beatsPerBar;
      if (inBar < 0 || inBar >= beatsPerBar) continue;
      // Onsets compared to the beat, with a little slack for early notes, so humanised timing still matches.
      const key = `${x.name}|${n.pitch}|${Math.min(beatsPerBar - 1, Math.floor(inBar + 0.15))}`;
      keys.set(key, (keys.get(key) ?? 0) + 1);
    }
  return keys;
};
export function barSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  let both = 0, all = 0;
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    both += Math.min(a.get(k) ?? 0, b.get(k) ?? 0);
    all += Math.max(a.get(k) ?? 0, b.get(k) ?? 0);
  }
  return all ? both / all : 0;
}
export function checkCopiedSections(tracks: FinishTrack[], o: FinishOptions): FinishFinding[] {
  const bars = Array.from({ length: o.bars }, (_, b) => barKeys(tracks, b, o.beatsPerBar));
  const sim = (a: number, b: number) => (bars[a]!.size || bars[b]!.size ? barSimilarity(bars[a]!, bars[b]!) : 0);
  const spans: { from: number; to: number; length: number; mean: number }[] = [];
  const covered = new Set<number>();
  for (let to = 0; to < o.bars; to++) {
    if (covered.has(to)) continue;
    let best: (typeof spans)[number] | undefined;
    for (let from = 0; from + t.repeatMinBars <= to; from++) {
      let length = 0, total = 0;
      while (to + length < o.bars && from + length < to) {
        const s = sim(from + length, to + length);
        if (s < t.repeatBarSimilarity) break;
        total += s;
        length++;
      }
      // Trim trailing bars that drag the mean under the threshold.
      while (length >= t.repeatMinBars && total / length < t.repeatMeanSimilarity) {
        length--;
        total -= sim(from + length, to + length);
      }
      if (length >= t.repeatMinBars && (!best || length > best.length)) best = { from, to, length, mean: total / length };
    }
    if (best) {
      spans.push(best);
      for (let i = 0; i < best.length; i++) covered.add(best.to + i);
    }
  }
  return spans.map((s) => {
    const later = Array.from({ length: s.length }, (_, i) => s.to + i);
    return finding("note", "section.copied",
      `Bars ${s.to}-${s.to + s.length - 1} repeat bars ${s.from}-${s.from + s.length - 1} almost note for note (${Math.round(s.mean * 100)}% the same).`,
      later, pitched(tracks).map((x) => x.name),
      "A returning section works better with something new: vary the melody's last phrase, change a voicing or the bass rhythm, or add a fill into the next section.");
  });
}

// One rhythm for a whole part. An ostinato is a choice in some styles; flagged as a note so the choice is deliberate.
export function checkUnvariedRhythm(tracks: FinishTrack[], o: FinishOptions): FinishFinding[] {
  if (o.bars < t.minBarsForShape) return [];
  const out: FinishFinding[] = [];
  for (const x of pitched(tracks).filter((x) => x.role === "bass" || x.role === "lead" || x.role === "counter")) {
    const patterns = new Map<string, number>();
    let active = 0;
    for (let b = 0; b < o.bars; b++) {
      const onsets = x.notes.filter((n) => n.startBeat >= b * o.beatsPerBar && n.startBeat < (b + 1) * o.beatsPerBar)
        .map((n) => Math.round((n.startBeat - b * o.beatsPerBar) * 4) / 4);
      if (!onsets.length) continue;
      active++;
      const key = [...new Set(onsets)].join(",");
      patterns.set(key, (patterns.get(key) ?? 0) + 1);
    }
    if (active < t.minBarsForShape) continue;
    const common = Math.max(...patterns.values());
    if (patterns.size <= t.rhythmMaxPatterns && common / active >= t.rhythmCommonShare)
      out.push(finding("note", "rhythm.unvaried",
        `"${x.name}" plays one rhythm in ${common} of ${active} bars, with only ${patterns.size} rhythm${patterns.size === 1 ? "" : "s"} in the whole piece.`,
        [], [x.name],
        x.role === "bass"
          ? "Unless an ostinato is the point, change the bass rhythm between sections: walk it, add pushes and approach notes, or drop out for a bar."
          : "Vary the rhythm between phrases: answer a long note with a short run, or start a phrase off the beat."));
  }
  return out;
}

// Humanising by shifting every note by the same amount: the part is late, not loose.
export function checkFixedOffset(tracks: FinishTrack[], o: FinishOptions): FinishFinding[] {
  if (!o.bpm) return [];
  const msPerBeat = 60000 / o.bpm;
  const out: FinishFinding[] = [];
  for (const x of pitched(tracks)) {
    // One offset per chord: the first note of each onset group near a beat.
    const offsets: number[] = [];
    let last = -Infinity;
    for (const n of sorted(x.notes)) {
      if (n.startBeat - last < 0.05) continue;
      last = n.startBeat;
      const off = n.startBeat - Math.round(n.startBeat);
      if (Math.abs(off) <= t.offsetWindowBeats) offsets.push(off * msPerBeat);
    }
    if (offsets.length < t.offsetMinNotes) continue;
    const mean = offsets.reduce((s, v) => s + v, 0) / offsets.length;
    const spread = Math.sqrt(offsets.reduce((s, v) => s + (v - mean) ** 2, 0) / offsets.length);
    // Only late: a part shifted early by a fixed amount is usually compensating for a slow sample attack, which is correct.
    if (mean >= t.offsetMinMs && spread < t.offsetMaxSpreadMs)
      out.push(finding("note", "timing.fixed-offset",
        `"${x.name}" lands ${mean.toFixed(0)} ms late on almost every beat (spread ${spread.toFixed(0)} ms over ${offsets.length} notes): that is a delay, not a feel.`,
        [], [x.name],
        "Quantise the part, then humanise with a seeded random spread (live_apply_groove humanize), or push and pull it with the phrase instead of by a fixed amount."));
  }
  return out;
}

// Dead air before the loop point: the last note ends well before the loop restarts.
export function checkLoopGap(tracks: FinishTrack[], o: FinishOptions): FinishFinding[] {
  if (!o.loop || o.endBeat === undefined) return [];
  const all = pitched(tracks).flatMap((x) => x.notes).concat(tracks.filter((x) => x.role === "drums").flatMap((x) => x.notes));
  if (!all.length) return [];
  const lastEnd = Math.max(...all.map((n) => n.endBeat));
  const gap = o.endBeat - lastEnd;
  if (gap <= t.loopGapBeats) return [];
  const bar = Math.max(0, Math.floor((o.endBeat - 1e-6) / o.beatsPerBar));
  return [finding("warning", "loop.gap",
    `The last note ends ${gap.toFixed(2)} beats before the loop point${o.bpm ? ` (${((gap * 60) / o.bpm).toFixed(2)} s)` : ""}, so the loop stalls before it restarts.`,
    [bar], [], "Hold the last chord and bass note to the loop point, or add a pickup that leads back into the first bar.")];
}

export function finishFindings(tracks: FinishTrack[], o: FinishOptions): FinishFinding[] {
  return [
    ...checkLoopGap(tracks, o), ...checkBassAboveHarmony(tracks, o), ...checkBassLeaps(tracks, o), ...checkCopiedSections(tracks, o),
    ...checkUnvariedRhythm(tracks, o), ...checkFlatVelocity(tracks, o), ...checkFixedOffset(tracks, o),
  ];
}
