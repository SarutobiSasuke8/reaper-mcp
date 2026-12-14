---
name: dance-arrangement
description: Review dance-track drop placement, bar energy and sidechain pump timing from a REAPER audio analysis report.
---

# Dance arrangement pass

Ask for the intended tempo, style and passage. With rendering authorised, use `reaper_render` with `target: mix`, then pass the returned workspace-relative WAV to `reaper_analyze`. An existing WAV needs no render. Inspect `structuredContent.result`. No project edits are implied.

Walk `arrangement.bars` and `arrangement.drops` against the intended section boundaries. A drop is a measured bar-energy rise, not proof of musical impact. If there are at least 16 bars and no drop, explain that no bar rises 6 dB over the previous four; consider a build and clear drop if appropriate. If at least 8 bars have `rangeDb < 3`, the arrangement may feel flat. Null arrangement or a short passage cannot justify those conclusions.

Check `pump.beats`, `pumping`, `depthDb`, `profileDb` and `dipSlice`. At least 8 beats with pumping and a dip outside slices 0, 1 and the final slice supports the existing advice: the sidechain dip lands mid-beat; check the sidechain trigger is on the kick. Compare the estimated tempo with the intended BPM before interpreting the profile. Do not call an unmeasurable pump absent, or prescribe a pumping effect when the style does not call for one.

Low-end mono analysis is pending: the current analyser does not expose `monoLowEnd` or an equivalent frequency-specific measure. Broadband stereo/mono-fold checks cannot substitute for it. Report this limitation instead of inventing a low-end score.

Return timestamp/bar observations and up to 3 listening-led suggestions. For edits, discover and describe existing capabilities first, obtain authorisation, preview and preserve rollback evidence. Do not invent a session-template/mastering-chain preset.
