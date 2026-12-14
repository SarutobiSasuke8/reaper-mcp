# Loop packs

`export_loop_pack` cuts one rendered WAV into a sample pack: seamless loops and one-shots, each a 24-bit WAV with its tempo, bar count and loop points in the file, plus a manifest. It reads and writes workspace files only, so it needs no REAPER session.

It exists because a render of several phrases is not a pack. Cutting a loop at its last bar line cuts its reverb and release tail, and the loop then repeats with a hole at the join. Rendering each phrase on its own costs one REAPER launch per loop.

## Lay the session out for it

1. Put every phrase on the timeline with empty bars after it. Leave at least as many empty bars as the longest tail: one bar is enough for drums, two for reverb on horns, piano or voices.
2. Phrases on different tracks can share a position when they should be in the same file (a full drum groove, a horn section). Phrases that should be separate files must not overlap in time, tails included.
3. Start the first phrase one bar or more after the start of the project so keyswitches and the first attack are not clipped. Pass that offset as `firstBarBeat` (in quarter notes).
4. Render once with `reaper_render` (`target: "mix"`, or one stem). For a long session render one section per category and pass the section's start as `renderStartSeconds`.
5. Call `export_loop_pack` with the render and the list of phrases.

```json
{"capability": "export_loop_pack", "args": {
  "render": "live-render-abc123/mix.wav", "outDir": "packs/latin-house", "bpm": 124, "firstBarBeat": 4,
  "prefix": "LH", "normalise": true,
  "loops": [
    {"name": "Conga Tumbao A", "startBar": 1, "bars": 2},
    {"name": "Horn Riff A", "startBar": 4, "bars": 2, "tailBars": 2, "key": "Am"},
    {"name": "Horn Hit", "startBar": 8, "bars": 1, "tailBars": 2, "kind": "oneshot", "key": "Am"}
  ]}}
```

Bars count from 1. `outDir` is created if its parent folder exists. Existing files are never overwritten: export to a new folder. `dryRun` measures and reports without writing.

## What each file gets

- **Exact length.** A loop is `bars` long to the nearest sample at `bpm`.
- **Its tail.** The audio in `tailBars` after the last bar is added back onto the start of the loop, so the file repeats as it would sound in a running track. A one-shot (`kind: "oneshot"`) keeps the tail after it and fades over the last 10 ms.
- **A ceiling.** Each file is limited to `ceilingDb` (default -1 dBFS). For a loop the gain curve continues over the loop point. `normalise` first raises or lowers the file so its peak meets the ceiling; `gainDb` trims one phrase.
- **Tempo and key in the file.** An `acid` chunk carries the tempo, the beat count, loop or one-shot, and the root note when `key` starts with a note name (`Am`, `F#m`, `Bb`). Loops also carry a `smpl` loop over the whole file. The file name is `prefix_name_124bpm_key.wav`.

## Warnings

The result lists every file with its length, peak, loudness and warnings, and `pass` is false while any warning stands. Fix them in the session and export again.

| Warning | Cause | Fix |
|---|---|---|
| Silent | No sound in those bars | Check `startBar`, `firstBarBeat` and `renderStartSeconds` |
| Earlier audio is still sounding when this phrase starts | The phrase before it rings into this one | Leave more empty bars before it |
| The tail is still sounding at the end of tailBars | The tail is longer than `tailBars` | Raise `tailBars`, and leave that many empty bars |
| Sound continues after the last bar and tailBars is 0 | A loop with its tail cut | Set `tailBars` |
| The render ends before this tail does | The render stopped too early | Render further past the last phrase |
| The loop point clicks | The last and first samples do not meet | Usually a phrase that starts mid-note; move the start to a bar line |
| Limited by N dB | More than 3 dB of limiting | Lower the track or `gainDb` |

Thresholds are in `loopPackThresholds` in `src/loop-pack.ts`.

## Limits

- One tempo and one time signature per export. For a session with tempo changes, export each tempo's section separately.
- Up to 128 phrases per call, each 1 to 64 bars. The source WAV can be up to 400 MB; it is read into memory, so render long sessions in sections.
- The output is the sample rate and channel count of the source.
- The checks measure level and continuity. They do not judge whether a loop grooves: listen to the pack.
