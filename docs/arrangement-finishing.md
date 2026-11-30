# Arrangement and finishing

Enable the editing toolset, then call `reaper_run` in offline mode. Set `dryRun` to preview writes.

## Arrange a cue

`arrange_sections` operates on constant-tempo projects with named regions, editable inline MIDI, and/or aligned audio items. Use a workspace-relative source project. Write beside it so relative media and project-local instruments keep resolving.

- `map` returns each region, source tracks, MIDI pitch classes and note density. Audio items are identified by overlap. A continuous stem can contain silence within a region.
- `propose` takes a target duration, named quiet/groove/drop regions and track roles (drums, bass, texture, motif, lead, answer). It returns a delayed-entry form and a rhythm-first form rounded to whole bars.
- `build` takes named sections with their source region, bar count and active tracks. Optional `startBar` selects a later source bar. Optional `pickup` writes a short MIDI fill at the end of the section. Source material wraps at the end of the region. Combine section entries from different recipes to keep a preferred breakdown and return.

Example build arguments:

```json
{
  "operation":"build",
  "project":"Signal/Signal Glass.rpp",
  "output":"Signal/Short return.rpp",
  "sections":[
    {"name":"Held breath","region":"Breakdown","bars":4,"parts":["Atmosphere","Signal motif"],"pickup":{"track":"Signal motif","pitches":[62,65,69]}},
    {"name":"Return","region":"Drop","bars":8,"parts":["Machine drums","Rolling bass","Glass orchestra","Lead B - In the Gaps"]}
  ]
}
```

Instrument chains stay in the editable project. Audio slices retain source offsets, MIDI is trimmed to the new section, and supported linear/step track-volume automation follows the moved material. Flatten tempo changes or render automated synth parameters to stems first. The underlying RPP reader rejects features it cannot preserve.

## Diagnose a mix

`mix_lab` with `operation: "diagnose"` renders four versions of a named region. Supply the lead and pad track names, an alternative saved VST instrument project and track, and a JS room whose first slider is its wet level. The original plays first. The three treatments substitute the lead instrument, key a band cut on the pad from the lead, or change the room level. Each treatment has its own full editable RPP. Compare the matched excerpts with exclusive solo in Diagnosis.rpp. With free-running instruments, repeated passes can differ slightly even at identical settings.

## Palette and recall

`preview_patch` plays a user-specified pitch sequence on a saved instrument track in private REAPER and measures the render. Use low drum-map notes for a rack kit and a sustained gate for a pad. Add the preview path to the texture catalogue. `profile_palette` measures pitch-sequence previews or in-context solo renders, reports frequency-band levels, spectral centroid, onset density and stereo behaviour, and supports role filtering. Measurements describe the recorded performance and register.

`pin_print` takes an editable project, the approved WAV, its expected SHA-256, and optional timeline start in seconds. It creates a sibling recall folder with a byte-identical listening print, an editable project with a muted print track, and a fingerprint receipt. Unmute and exclusive-solo the print to hear the saved performance. `verify_print` checks the receipt against the print, project and recorded dependencies. Use `production_studio.verify` separately to compare a newly synthesized performance with its reference.

