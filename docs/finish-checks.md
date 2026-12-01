# Finish checks

An agent cannot hear its own render. If nothing measures the result, "the WAV rendered" ends up counting as "the piece works". The finish checks measure what a listener would notice first, so an agent has a definition of done that comes from the music and the audio.

They were written after reviewing a 32-bar jazz loop an agent made for a café scene. The chords were good. Everything else was not, and none of it was in the agent's own notes:

- 1.6 seconds of silence before the loop restarted
- the bass band 18 dB over the mid band, which buried the melody
- a bass note above the piano's lowest note, from moving roots up an octave
- the last section copied from the first
- the same level in every section
- one bass rhythm for all 32 bars
- every bass note 35 ms late, presented as feel
- no effects on any track

## Where they run

- **`check_finished_piece`** reads files, so it needs no REAPER session. Pass a saved project (`project`, a workspace `.rpp`), its render (`render`, a workspace `.wav`), or both. Pass `loop: true` for loops. Tempo and bars come from the project. For a WAV on its own, pass `bpm` and `beatsPerBar`. It reads projects that use third-party plugins, which the full RPP importer refuses.
- **`live_lint_arrangement`** runs the note rules on the live session, next to the arrangement rules it already had. Pass `loopEndBeat` to check the loop gap.

Bars count from zero in both, as in the rest of the lint. `pass` is false when there is an error, or a warning with `strict`.

```json
{"capability": "check_finished_piece", "args": {"project": "pieces/window-seat.rpp", "render": "pieces/window-seat.wav", "loop": true}}
{"capability": "check_finished_piece", "args": {"render": "pieces/window-seat.wav", "bpm": 78, "beatsPerBar": 4, "loop": true}}
```

Fix every error and warning, render again and rerun the check. Then a person still has to listen: these checks cannot judge feel.

## Note rules

Thresholds are in `finishThresholds` in `src/finish-rules.ts`.

| Rule | Severity | Fires when |
| --- | --- | --- |
| `loop.gap` | warning | With a loop, the last note ends more than 1 beat before the loop point. |
| `bass.above-harmony` | warning | A bass note sits above the lowest note of a chord sounding with it for at least a quarter beat. A chord note on the same pitch class an octave or more below the bass is a doubled root and does not count. |
| `bass.leap` | note | Two consecutive bass notes are more than 12 semitones apart. |
| `section.copied` | note | Four or more bars repeat earlier bars almost note for note: each bar at least 60% the same, and the span 85% the same on average. Notes are compared by track, pitch and beat, so humanised timing still matches. |
| `rhythm.unvaried` | note | In a piece of 16 bars or more, a bass, lead or counter part uses three rhythms or fewer, and the commonest covers 60% of its bars. An ostinato can be the point, so this is a note. |
| `dynamics.flat-velocity` | note | In 16 bars or more, the average velocity of each section (8 bars by default, `sectionBars`) varies by under 6. Dynamics from CC or automation are not seen, so this is a note. |
| `timing.fixed-offset` | note | At least 16 on-beat onsets in a part are on average 15 ms or more late, with a spread under 8 ms. Parts shifted early are left alone: that usually compensates for a slow sample attack. |

## Project and audio rules

Thresholds are in `audioThresholds` in `src/finish-check.ts`.

| Rule | Severity | Fires when |
| --- | --- | --- |
| `render.silent` | error | Nothing in the render rises above -60 dBFS. |
| `loop.silent-seam` | error | With a loop, the silence at the end plus the silence at the start is over 0.25 s. Silence is below -60 dBFS peak. |
| `loop.click` | warning | With a loop, the first and last samples jump by more than the audio moves at either end (the vendored `loopJoinClicks` rule). |
| `mix.bass-over-mid` | warning over 10 dB, error over 15 dB | The bass band (60-150 Hz) is louder than the mid band (500-2000 Hz), where melodies sit. |
| `mix.dull` | note | The upper mids (2-6 kHz) sit more than 22 dB under the mid band. |
| `dynamics.flat-sections` | warning | In 16 bars or more, every section's RMS level is within 1.5 dB of the others. Needs a tempo. |
| `mix.no-effects` | note | The project has instruments but no effect plugin on any track or on the master. |

## Calibration

The thresholds were set against 30 renders made through this server, measured on 1 December 2026.

- **Bass over mid.** The jazz loop measured 18.4 dB (its first version 12.2 dB). Nearly every other piece had the mid band level with or louder than the bass band (-5 to +3 dB). One small-band piece measured 13 dB.
- **Section levels.** The jazz loop and an earlier trio version of another café piece both measured 0.3 to 0.6 dB between sections. The trio's next version, rearranged to build and fall back, measured 6.8 dB. Most other pieces ranged from 4.5 to 10.5 dB.
- **Dull top.** The jazz loop measured 25.7 dB and the solo piano pieces 28 to 30 dB, all on the same grand piano sample set, which earlier sessions had already found dull. Most pieces measured 11 to 16 dB.

Every rule fired on the jazz loop. On the other pieces they found real problems, such as the flat trio version, and few false alarms. The one known false alarm: when the vendored lint guesses that a drum track is a bass, the bass rules run on it too. Pass `roles` to correct the guess.

## Not covered

- Clashes inside one track's chords, for example a fourth over a major third in a dominant voicing. The vendored clash rule compares tracks with each other, not notes within a track.
- Groove and feel. Fixed offsets are caught; whether a groove feels good is not.
- Tempo changes in a saved project. Notes are placed using the starting tempo, and the result says so.
