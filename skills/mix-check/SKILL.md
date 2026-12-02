---
name: mix-check
description: Render and interpret a REAPER mix when asked to check loudness, dynamics, stereo phase, timing or tonal balance.
---

# Mix check

Ask which project and passage to check. Read `reaper_health` and the current project with `reaper_get`; use explicit offline/live mode and workspace-relative filenames. Rendering needs installed REAPER and the write gate. Reading a skill does not authorise edits.

1. With rendering authorised, call `reaper_render` with `target: mix` and the chosen mode. Use the returned WAV path, never an assumed filename. Call `reaper_analyze` with that `file`. For an existing WAV, analyse it directly. The report is under `structuredContent.result`; this tool does not call `advise()`.
2. Explain `integratedLufs` and peak estimates against the user's target, `lraLu` (variation over time) and `dynamicRange` (crest/dynamics). Null means unmeasurable, not zero. Avoid prescribing one loudness target for every genre. Confirm by listening before suggesting compression or limiting.
3. Inspect `stereo`: substantial mono level loss (`monoCancels` or `monoFoldDropDb > 6`) suggests checking widening and polarity. `minWindowCorrelation < -0.3` means at least one passage has opposing left and right phase; check timing and polarity there.
4. Report `tempo.bpm`, key and Camelot, rhythm onset count/density and swing as estimates. Compare with the intended tempo/key/groove only when supplied. Silence or ambiguity can make these null or unreliable.
5. Walk `arrangement.bars`, `rangeDb` and `drops`. For a dance track with at least 16 bars and no detected drop: no bar rises 6 dB over the previous four; consider a build and clear drop. Under 3 dB bar-to-bar range across at least 8 bars may feel flat. A quiet or short passage is not a failed arrangement.
6. Inspect `pump.beats`, `pumping`, `dipSlice` and `profileDb`. With at least 8 measured beats and pumping, a dip outside slices 0, 1 and the final slice suggests: the sidechain dip lands mid-beat; check the sidechain trigger is on the kick. Do not infer pumping from a null depth.

Return the measured values, up to 3 prioritised listening checks and suggested reversible fixes. Do not apply them automatically. Analysis does not prove artistic quality or a release-ready master.
