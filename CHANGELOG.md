# Changelog

## Windows 1.1.0 (16 December 2026)

- Reuse verified, unchanged offline WAV mixes. Raise the default render budget to 300 seconds and extend live instrument and FX insertion timeouts.
- Add `live_add_sidechain` for a detector send and ReaComp with native readback. Support master FX, scaled envelopes and stereo gain rides on four-channel tracks.
- Allow multi-word discovery and a subject-free project overview. Read recent live write outcomes at `/operations` after a disconnect. See [mixing and recovery](README.md#mixing-and-recovery).

## Windows 1.0.0 candidate

- Bundle mix-check, reference-match, safe-live-fx and dance-arrangement workflow skills with list/get discovery and SHA-256 resource manifests on SDK v1. The 14 tools and package version are unchanged. Session templates and frequency-specific low-end mono analysis are not provided.

See the [support contract](docs/v1-contract.md) for stable and experimental capabilities.

Composition and analysis work merged for 1.0 on 14 December 2026:

- `perform_lead_pass` adds a harmony-aware performance pass for a lead line, with a native audition.
- New `refine_melody_bar` renders three endings for one bar of a monophonic, constant-tempo lead with the bars around it in context. Keep one as a native MIDI take or export it beside the source.
- New `musical_direction` plans musical roles across cues and benchmarks blind listening feedback. Learned preferences are compared against frozen role defaults.
- `production_studio` maps reference recordings, auditions rebuilds that share the same MIDI, and adds `layer_lead`, which renders one core synth patch with and without named support layers at matched loudness.
- WAV analysis vendors the LMMS MCP measurement code: low-end mono safety, per-band stereo width, mix dynamics, clipping, true peak and DC offset, render-edge checks and mid-render dropouts. See [THIRD_PARTY.md](THIRD_PARTY.md).

Loop packs, added while building a Latin house sample pack on 7 December 2026 (see [loop packs](docs/loop-packs.md)):

- New `export_loop_pack` cuts one rendered WAV into seamless loops and one-shots with a manifest, with no REAPER session. Each loop is exact to the sample, has the tail after its last bar folded back onto its start, is limited under a ceiling with a gain curve that continues over the loop point, and carries its tempo, beat count, root note and loop points (`acid` and `smpl` chunks). It warns about silent slices, cut tails, audio from an earlier phrase bleeding into a start, a click at the loop point and heavy limiting.
- The instrument catalogue takes 512 entries and 1 MB (was 128 and 100 KB). A catalogue over the limit now says how many entries it has and what the limit is; every insert used to fail with a bare schema error.
- Writing a workspace file whose parent folder is missing now reports "Parent folder not found in the workspace". It used to return the operating system error with the absolute path.

Finish checks, after reviewing an agent-made jazz loop on 1 December 2026 (see [finish checks](docs/finish-checks.md)):

- New `check_finished_piece` reads a saved project and its rendered WAV from the workspace, with no REAPER session. It reports silence at the loop seam, a melody buried under the bass band, a dull top end, sections that are all equally loud, and projects with no effects. It also runs the arrangement lint on the saved notes, including projects with third-party plugins.
- `live_lint_arrangement` adds finish rules: a bass above the chords, bass leaps over an octave, sections copied almost note for note, one rhythm for a whole part, flat velocities between sections, a fixed late timing offset, and (with the new `loopEndBeat`) dead air before the loop point. `sectionBars` sets the section length.

Fixes found while building two orchestral pieces through the server on 30 November 2026:

- New and open no longer leave every earlier project loaded. Each opened a new tab and kept the previous project and its plugins in memory; a long session reached 47 tabs and sample players ran out of memory. The tab that was left is now closed when REAPER reports it unmodified. A tab with unsaved changes is kept, and the result says so (`previousProject`, `previousProjectReason`). `/project` and both results report `openProjects`. The starting tempo of a new project no longer creates an undo point, so an untouched new project counts as unmodified.
- A render is no longer reported as failed when REAPER exits with an error after writing a complete WAV, which happens with Kontakt loaded. The file counts as complete when its RIFF header has been finalised.
- A request file that cannot be opened at first (another process holding it for a moment) is retried on later ticks. It was answered as "Request is empty or exceeds 1 MB". The three cases now have separate messages, and the unreadable and empty cases say that nothing was changed.
- An invalid-input error names the rule that was broken, for example "Give exactly one of fxGuid or fxName". Values are not echoed. `reaper_describe` returns a capability's description, where such rules are stated.
- `reaper_describe` no longer repeats the list of live paths for every capability; describe `/project` to get it. The list now includes `/project/master/fx`.
- `live_lint_arrangement` counts bars in the time signature at the start of the project instead of assuming 4/4, and ignores keyswitch notes, which were being judged as melody. The result reports `meter` and `keyswitchNotesIgnored`.
- Documentation: clip and edit limits are 2048 events and 1 MB, not 128 events and 16 KB.

- Package acceptance includes upgrading a saved alpha.6 workspace. Health and discovery expose bridge compatibility, capability maturity and named acceptance checks.
- Experimental saved-project auditions retain editable candidates, matched listening copies and a selection receipt. The approved passage can be checked against a fresh full render.
- Experimental render jobs support status, cancellation and retry. Instrument probes measure a test note before and after restarting REAPER.

- Bridge protocol 3. Requests are one JSON object with named arguments in place of positional hex lines. The request limit rises from 16 KB to 1 MB and MIDI clips and edits from 128 to 2048 events per call.
- The Lua bridge is a registry with one handler per capability, so a new live capability is one `define` block.
- Tracks can be addressed by GUID in braces wherever an index is accepted, in object paths (`/tracks/{GUID}/fx`) and in capability arguments.
- New `live_batch` capability: 1 to 64 edit steps in one native undo step. A failed step undoes the earlier steps.
- A REAPER session still running the protocol 2 bridge is reported as `bridge_upgrade_required`. Managed startup does not launch a second instance beside it. Restart that REAPER session after upgrading the package.
- Add `scripts/batch-check.mjs`, a native acceptance check for the new protocol.
- Transport: `live_transport` plays, stops, pauses, seeks and sets the loop range. `/project/transport` reports state and position. Recording is not controlled.
- Markers and regions: `live_add_marker`, `live_edit_marker`, `live_delete_marker`, read from `/markers`.
- Tempo map: `live_set_tempo` and `live_delete_tempo_marker`, read from `/project/tempo_map`.
- Items: `/tracks/{index}/items` lists audio and MIDI items. `live_insert_audio`, `live_edit_item`, `live_split_item` and `live_delete_item` import, move, trim, fade, split and delete them.
- Tracks: `live_delete_track`, and `solo` joins the settable track fields.
- Add `scripts/arrange-check.mjs`, a native acceptance check for these capabilities.
- Composition: `live_compose_piece` writes a complete piece into the live project as one undo step, from a style or a persona, with tracks, catalogue instruments, MIDI clips, starting levels, a tempo marker and a region per section.
- `live_write_part` writes one melody, accompaniment, bass or drum part over a chord progression onto an existing track.
- `/styles`, `/personas` and `/personas/{id}` read the built-in composition library in either mode: 8 styles and 18 film and DJ personas.
- Vendor the LMMS MCP composer, melody, motif, solo, blueprint, arranger-lint and persona modules byte-for-byte, with their style and persona data.
- Add `scripts/compose-check.mjs`, a native check that composes, reads back, renders and measures a piece.
- Auto-mix: `live_auto_mix` renders a stem per track, sets each track's level from a target for its role, moves the whole mix to a loudness target under a true-peak ceiling and confirms the result on a fresh render. One undo step.
- Live renders are split into a snapshot stage and a render stage, so stems render side by side. `REAPER_MCP_PARALLEL_RENDERS` sets how many at once (1 to 4, default 2).
- Vendor the LMMS MCP balance planner byte-for-byte.
- Add `scripts/automix-check.mjs`, a native check that composes, auto-mixes and verifies the loudness.
- DJ: `dj_analyze_tracks` reports tempo to 0.01 BPM, first beat and bar line, key with its Camelot code, loudness, energy per bar and drops for workspace WAV tracks. Works offline; results are cached.
- DJ: `live_build_dj_set` builds a beatmatched set on two decks as one undo step: harmonic, tempo or given order, one set tempo with pitch kept, bar-aligned crossfades, incoming drops landed on the transition end, loudness-matched items, a region per track and a marker per transition.
- `live_insert_audio` takes `playRate`, `preservePitch`, `offsetSeconds`, `lengthSeconds`, `fadeInSeconds`, `fadeOutSeconds` and `gainDb`. Item views report `playRate` and `preservePitch`.
- Add `scripts/dj-check.mjs`, a native check that builds and renders a set and measures beat alignment through each transition.
- DJ: transitions are a bass swap by default. Each deck gets REAPER's bundled ReaEQ, and the low end moves from the outgoing track to the incoming one over one bar at the middle of each transition. `transition: "crossfade"` leaves the EQ out.
- FX: `live_add_fx` adds any installed effect to a track, `live_remove_fx` removes one, and `live_write_fx_automation` writes automation points for a parameter, creating the envelope when there is none.
- An FX can be confirmed by `fxName` in place of `fxGuid`, and a parameter chosen by `parameterName` in place of its index. This lets one batch add an FX and then set or automate it.
- Lint: `live_lint_arrangement` reads every unmuted MIDI track and reports harsh clashes, competing melodies, parts masking the lead, notes outside the key, over-busy or empty bars and a lead with no recurring idea, each with a fix. It changes nothing.
- Groove: `live_apply_groove` swings and humanises an existing MIDI clip as one undo step, at REAPER's full timing resolution.
- `/tracks/{index}/notes` reads every MIDI note on a track across its items.
- Add `scripts/feel-check.mjs`, a native check for the lint and the groove.
- Vendor sidechain pump analysis and mid-beat trigger advice from LMMS source `0dff284533eb23af408bc1b596d348d6410640bb` (#85).
- Vendor tempo-grid bar-energy curves, peak bar, range and drop detection from green LMMS PR #83, with the same targeted arrangement advice.

## 0.1.0-alpha.6

- Add the official MCP Registry manifest and npm package identity.
- Update the Windows installation guide for the npm package and matching GitHub prerelease.
- Add LMMS-derived dynamic range, loudness range, stereo, and tempo measurements.

- Vendor reference-track comparison from green LMMS PR #81; `reaper_analyze` accepts an optional workspace-relative `referencePath` WAV.

- Vendor onset density and swing analysis from LMMS MCP, with requested-swing regression coverage.

- Vendor key and Camelot analysis from LMMS MCP, with requested-key compatibility regression coverage.

## 0.1.0-alpha.5

- Published the Windows package on npm on 16 November 2026 and mirrored it to GitHub Releases.
- Added guarded edits to existing MIDI notes, named keyswitch replacement, controller ramp replacement and beat-range renders.

## 0.1.0-alpha.4 - GitHub alpha published 2026-11-16

- Added explicit system-output versus dummy-audio configuration for new managed profiles; startup requests hidden windows by default.
- Included native MIDI/instrument insertion, CC ramps and named keyswitch articulation workflows from alpha.2/alpha.3.
- Read MCP handshake/health versions from package metadata.
- Added installed-package acceptance using bundled ReaSynth, plus a native system-output probe and Windows Node 20/22 CI.
- Updated installation, scope and recovery documentation. GitHub prerelease published; npm publication pending authentication.

## Earlier candidates

### 0.1.0-alpha.1 Windows release candidate

- Native Lua bridge for live project/track/FX inspection and guarded name/gain/pan/mute edits, dry-run and one-step undo.
- Protocol 2 uses unique atomic request files and a heartbeat; timed-out requests no longer poison a shared slot. Expired edits are rejected and mutations are never replayed automatically.
- Project/session/revision guards reject stale writes across project changes, process restarts and concurrent clients.
- Managed startup reuses a live instance and relaunches after process closure without killing unsaved sessions. Stable Codex installation and registration verified.
- Fixed isolated Windows dummy-device settings; installed-package mix/stem/region acceptance passed.
- Windows-only package with prepack build, prepublish checks and native acceptance scripts. Linux and advanced live editing remain outside this alpha.

### Earlier offline checkpoint

- Initial offline checkpoint using house MCP template patterns and the LMMS SDK stack.
- Backend-neutral validated song model, bounded object paths, MIDI/WAV import and conservative RPP subset parser/writer.
- Fourteen-tool stdio surface with opt-in writes, capability discovery and source-attributed audio measurements.
- Draft render wrapper and explicit failed Windows startup evidence. Live mode, ReaPlugs, complete music ports and release packaging remain pending.

## 0.1.0-alpha.2

Native live track, instrument and MIDI creation through progressive capabilities. Adds catalogue/plugin/note discovery, native project save/open and isolated mix rendering. Longer bounded loading requests and post-load heartbeat refresh fix cold-plugin workflow interruptions. See docs/live-music.md and docs/instrument-roadmap.md.
