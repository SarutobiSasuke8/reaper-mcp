# Production Studio

Enable the editing toolset and use `reaper_run` with `mode: "offline"` and `capability: "production_studio"`. The operations below accept workspace-relative paths. A native REAPER installation and the instruments used in the project are required for rendering. The listening switchboards play ordinary WAV files.

## Find sounds

1. Use `index` with `projects` and a new JSON `output` to extract named Surge XT, Reason Rack and Fathom Atelier instrument tracks from saved RPPs. A catalogue entry refers to the track and its saved FX chain. Edit its `tags`, optional MIDI `register` range and `controls` to describe the sound. Inspect the actual rack when naming a Reason device.
2. Use `search` with `library`, `query` and an optional MIDI `pitch`. Set `includeInstalledSurge` to list matching factory and third-party FXP files in standard install directories. Results include the total and up to 100 matching paths.
3. Use `load_surge_patch` with a returned `patch` path, a known-good Surge XT VST3 `template` RPP, its instrument `track`, the new track `name` and a new RPP `output`. Include this saved track in your next index. The loader checks the preset signature, VST3 identity and supported native state layout.
4. Use `attach_previews` with a library, successful audition `receipts` and a new JSON `output`. It attaches a measured solo excerpt from each single-layer choice to the corresponding entry. These previews use the performed register and articulation of that cue.

## Compare a named passage

Set `dryRun: true` to validate the region, MIDI material, candidate layers and plug-in states. Set it to false to generate the projects and renders. Example arguments:

```json
{
  "operation": "audition",
  "project": "Production Studio/Rain/Rain Observatory.rpp",
  "source": "Surge XT - rain brass",
  "region": "Lift",
  "library": "Production Studio/Verified textures.json",
  "targetLeadLufs": -25,
  "variants": [
    {"name":"Ribbon brass","layers":[{"patch":"Ribbon brass"}]},
    {"name":"Europa reflections","layers":[{"patch":"Europa reflections"}]},
    {
      "name":"Brass and glass",
      "layers":[{"patch":"Ribbon brass"},{"patch":"Europa reflections","gainDb":-10,"pan":0.22,"octave":1}],
      "finish":{"warmth":0.12,"room":0.22,"delay":0.12}
    }
  ]
}
```

The audition folder contains the full editable A/B/C projects, full renders, passage listening WAVs, isolated instrument WAVs, a backing render and a receipt. Open `Audition.rpp`, loop, then exclusive-solo one track at a time. The first group contains the mixes and the second group contains solo instruments. Use REAPER's master mono switch to check fold-down. Layer faders, pan, MIDI, plug-in states, buses, sends and automation are editable in each lettered project.

The workflow measures isolated instruments to set their bus trims, then loudness-matches listening copies of the entire passage. A peak ceiling can lower the listening target. The receipt reports the gains, actual listening levels, stereo correlation, mono fold-down, and lead/backing levels by frequency band. Band overlap is a clue to inspect by ear.

## Shape performances and finish the mix

- Omit `performance` to compare identical MIDI. Set `attackMs`, `gate`, `velocity`, `expression` (CC11), `bend` (signed pitch wheel) and `preserveNotes` to shape a variation in the region. These transformations support constant-tempo, unlooped inline MIDI at normal rate with zero source offset. The original track remains muted in the candidate.
- Use `rhythmGuide: {"file":"Drums.wav","startSeconds":0}` to measure onsets in an aligned stem. Performances can shift a note out of a detected attack by setting `clearanceBeats`. Explicit project-relative `avoidBeats` are also supported.
- Each layer accepts octave, balance and optional normalized VST parameter lanes. Use `controls: [{"parameter":319,"points":[{"seconds":0,"value":0.53},{"seconds":26.67,"value":0.59}]}]` for a known first-instrument parameter. Parameter indices are specific to the plug-in. Times are project seconds.
- The instrument group supports parallel saturation, a shared room return and a tempo-delay return. Enable `duck` and name a separate `sidechainTrack` to feed its audio to detector channels 3/4. Set bus gain rides with `automation: [{"seconds":0,"gainDb":-1},{"seconds":12,"gainDb":0}]`.
- Use `bypass` with a receipt and one-based choice to hear the selected bus processing and a bypass render at matched loudness. The bypass retains the notes, patch selection and volume automation.

## Recall and keep

Use `verify` with the receipt and choice number. It checks hashes of the candidate, reference render, media and project-local effects, reopens the project, compares the rendered passage, and renders each selected layer on its own. Silence fails measurement. The response distinguishes waveform error from integrated loudness drift. Free-running synths can change waveform on repeated playback. The approved reference WAV is retained.

Use `keep` with the receipt, choice number, a new sibling RPP `output` and a short listening `reason`. The reason and selected texture identities are saved in project notes. Supply kept project paths in the optional `preferences` array on future searches to include those notes in matching.

Keep the audition folder beside the source project. Candidate RPPs share the original media through relative paths and carry local JSFX/atlases in their own Effects directory. New layer outputs feed the new instrument bus and returns. Existing folder routing, other sends on the replaced lead and external hardware processing need individual review. Native plug-in installations and external sampler content remain machine dependencies.

## Reference and rebuild

Use the editing capability `production_studio` in offline mode. Start with `map_reference` and a new JSON output path. Set the destination tempo, quarter-note beats per bar, bar count and ordered sections. Each section has a one-based starting bar, name, and listening notes for theme, drums and bass. An optional local reference WAV accepts a start offset in seconds, a credit and a source URL. The map records its SHA-256 digest and measures RMS and sample peak over elapsed-time windows corresponding to the destination sections. This works with orchestral recordings whose meter or tempo differs from the electronic rebuild. Section descriptions are supplied by the listener.

Pass the map path to `rebuild` with the saved project, named region, MIDI source track, patch library, and two to four distinct patch IDs. The region must match the destination tempo, meter and duration. The workflow places the section markers, preserves the source MIDI and backing, and renders each patch solo and in context. The listening board includes matched mixes and, when supplied, the matched reference excerpt. The result directory includes editable projects, a snapshot of the map, and a studio receipt for the existing keep and verify operations.

```json
{"operation":"rebuild","map":"Mars reference map.json","project":"Red Procession.rpp","region":"Procession","source":"Procession theme","library":"Production Studio/Curated sources.json","patches":["Ribbon brass","Europa reflections","Chrome Relay"]}
```

## Compare a single lead with an expressive stack

Call `production_studio` with `operation: "layer_lead"`, the source project, library, region, MIDI track as `source`, one `core` layer and one to three `supports`. The first version plays the core alone. The second uses the same core and adds the supports. Each layer can name a role, reuse a saved patch, change octave, pan and level, or ride the level with an editable REAPER track-volume envelope.

Expression points use quarter-note beats from the start of the selected region and gain in dB. Start at beat zero and put each subsequent point later in the same constant-tempo region. The normal track fader sets the balance. The envelope holds its first and last values outside its points. Separate tracks allow muting individual supports. The listening board matches the full mixes together and the isolated leads together. The receipt records both sets of levels.

```json
{"operation":"layer_lead","project":"Red Procession.rpp","source":"Procession theme","library":"Production Studio/Curated sources.json","region":"Procession","core":{"role":"Centre","patch":"Europa reflections"},"supports":[{"role":"Upper octave","patch":"Europa reflections","octave":1,"gainDb":-9,"pan":0.25,"expression":[{"beat":0,"gainDb":-18},{"beat":96,"gainDb":0}]}]}
```
