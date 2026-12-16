# reaper-mcp

## Mixing and recovery

Load the matching server and Lua bridge together. An existing REAPER process keeps the script it started with. Save your work before restarting a managed session.

- Call `reaper_describe` without a subject for the project schema, tool names, capabilities and live paths. Search accepts several terms in any order. For example, `render stems` includes the direct tool `reaper_render`. Call results marked `kind: tool` directly. An empty query still lists only capabilities for `reaper_run`.
- For offline WAV-only mixes without FX, the server remembers up to 16 renders in memory. An identical request returns the original path and `reused: true` after checking the song, executable, source and output hashes. Treat the file as shared. Pass `fresh: true` for a new file. Live projects, MIDI, FX, stems and regions always render afresh. The default render budget is 300 seconds per batch. For long live mixes, use `start_render_job` and check `/render_jobs/{id}` after reconnecting.
- For sidechain compression stop playback, read `/tracks`, enable editing and preview `live_add_sidechain`. Supply `source`, `sourceGuid`, `destination` and `destinationGuid` from that read. Apply the same arguments with dry run off. This adds a post-fader send to 3/4 and appends ReaComp in one undo step. The default normalized settings are `{"compressor":{"threshold":0.1,"ratio":1}}`, a strong duck. The response includes detector and control readbacks. Verify gain reduction against a bypass stem for your material. Use `live_add_send` alone for routing without the compressor.
- To limit the master, use `live_add_fx` with `{"track":"master","plugin":"VST: ReaLimit (Cockos)"}` using the exact installed name from `/plugins`. Inspect `/project/master/fx` and `/project/master/fx/0/parameters` (substitute the actual slot). Use the same master selector and the FX GUID to set, automate or remove the effect. Check the rendered peak with `reaper_analyze`.
- Both FX automation operations map normalized 0–1 input into native ranges and envelope scaling. Point readback stays in envelope units. Gain rides affect channels 1/2 on two- and four-channel tracks, leaving detector channels alone.
- After an interrupted edit, use `reaper_get` on `/operations/{operationId}` with the ID from the timeout or response. If the connection dropped before you got the ID, inspect `/operations` for the latest 128 bridge outcomes, newest first. This also works offline with the same bridge directory. A completed entry records the action and revision. An error, missing entry or unknown result does not establish whether the project changed. Always read live state before deciding whether to retry. The bridge never replays a mutation automatically.

Native acceptance uses disposable projects. Set `REAPER_MCP_RUN_RELEASE_CHECK=true` and run `node scripts/editing-check.mjs --routing` and `node scripts/editing-check.mjs --recovery` after building.

## A mix check with a bundled skill

An agent asked to check a rendered mix can load `skill://reaper-mcp/mix-check/SKILL.md`, verify its manifest, then use the existing `reaper_analyze` tool. Run this repeatable example after `npm ci && npm run build`:

```powershell
node scripts/skills-demo.mjs
```

The scripted agent loads the mix-check entry with `skills/get`, reads its instructions with `resources/read`, verifies SHA-256 and byte size, and analyses a 4-second synthetic WAV with opposite channel polarity. It reports mono cancellation and follows the guide's advice to inspect widening and polarity before editing. This example exercises real stdio requests and the analyser, without REAPER or a model call. It uses an existing WAV; for a project mix the guide first calls `reaper_render` with `target: mix` and analyses the returned WAV path. Rendering requires installed REAPER and the write gate.

The packaged guides also cover reference matching, safe live FX edits and a dance arrangement pass. Session setup is omitted because there is no session-template/mastering-chain preset. Frequency-specific low-end mono analysis remains pending; broadband stereo checks are not a substitute.

The adapter implements the [Skills extension](https://modelcontextprotocol.io/extensions/skills/overview.md) methods on SDK 1.32.2 without migrating the server or adding tools. `server/discover` declares resources and `io.modelcontextprotocol/skills`; list/get/read include cache metadata and complete byte manifests. The small catalogue fits a single page, with no continuation cursor. Legacy `initialize` advertises resources and an experimental extension hint. Discovery reports only SDK v1's supported protocol revisions, not full support for the newer stateless MCP transport. Clients must support these extension methods on the negotiated legacy connection; automatic loading in Claude has not been verified. Reading a resource alone does not activate a skill or authorise writes.

An agent-first MCP server for [REAPER](https://www.reaper.fm/), built by Alexei Udall.

Find published Windows builds on [npm](https://www.npmjs.com/package/@sarutobi-sasuke/reaper-mcp) and matching archives in [GitHub releases](https://github.com/SarutobiSasuke8/reaper-mcp/releases). For pre-publication acceptance, install the tested archive from the [Windows guide](docs/install-windows.md#candidate-acceptance-from-an-mcp-client).

Compose native MIDI tracks, insert configured instruments, shape CC dynamics and keyswitch articulations, save projects and render audio through 14 MCP tools. Offline workflows also support a conservative RPP subset, MIDI/WAV import, mix/stem/region rendering and audio measurements.

For the Windows 1.0.0 package, see the [v1 capability classifications and release tests](docs/v1-contract.md).

Windows 10/11 with a separately installed REAPER is the supported target. Native acceptance is tested on REAPER 7.86. [Install and configure](docs/install-windows.md), [supported operations and limits](docs/windows-alpha.md), [release evidence](docs/release-alpha-4.md).

```sh
npm ci
npm run check
```

See [Windows setup](docs/install-windows.md), [architecture](docs/architecture.md), [tool contract](docs/PROJECT_BRIEF.md), [headless evidence](docs/headless.md), and [port manifest](docs/porting.md).

RPP conversion currently supports audio items, MIDI notes, step tempo changes, explicit sends, JSFX references and markers/regions. Unknown structures fail explicitly; existing complex DAW projects are not safe to round-trip through this subset converter. The offline converter does not support arbitrary VST state, controllers, take lanes or automation. Use native live operations to preserve existing plugin state and insert CC/articulation performances.

## Quick start

On Windows, install REAPER separately and use Node.js 20 or 22. The server starts in read-only mode.

```powershell
$workspace = "$env:LOCALAPPDATA/ReaperMCP/workspace"
New-Item -ItemType Directory -Force $workspace
codex mcp add reaper --env "REAPER_MCP_WORKSPACE=$workspace" -- npx -y @sarutobi-sasuke/reaper-mcp@latest
```

For another stdio client, use `npx` with arguments `-y @sarutobi-sasuke/reaper-mcp@latest` and set `REAPER_MCP_WORKSPACE` to an existing absolute folder. See the [Windows setup guide](docs/install-windows.md) for write access, bridge setup and audio modes.

## Purpose

- A compact surface of 14 MCP tools, with capability discovery and guarded execution.
- Two modes:
  - **Offline:** write `.RPP` projects from a backend-neutral song model and render headlessly with `reaper -renderproject`.
  - **Live today:** Lua bridge inspection of projects, tracks and FX, plus guarded track name/gain/pan/mute edits. Native track/instrument insertion, MIDI clips, CC/dynamics ramps, named keyswitch articulations, guarded existing-note/keyswitch edits, scoped CC ramp replacement and save/reopen/section renders are also available. See [performance editing](docs/performance-control.md). The development branch adds guarded [live FX parameter editing](docs/windows-alpha.md#adjust-a-live-plugin). It also adds [loudness-matched A/B listening projects, sidechain sends, native stems and scoped FX automation](docs/windows-alpha.md#audition-two-versions-at-matched-loudness). Several edits can run as one undo step with `live_batch`, and tracks can be addressed by GUID; see [batches](docs/windows-alpha.md#several-edits-as-one-undo-step). Transport, markers and regions, the tempo map and audio items are covered in [arranging a live session](docs/windows-alpha.md#arrange-a-live-session).
- Builds on MIT-licensed audio-analysis and composition code from [lmms-mcp](https://github.com/SarutobiSasuke8/lmms-mcp). `live_compose_piece` writes a whole piece from a style or persona into the live project, and `live_write_part` writes single parts; see [composing](docs/windows-alpha.md#compose-in-a-live-session). `live_auto_mix` then balances the tracks and sets the loudness by measuring stems, and confirms the result on a fresh render; see [auto-mix](docs/windows-alpha.md#auto-mix-a-live-session). `live_build_dj_set` analyses WAV tracks and builds a beatmatched, harmonically ordered set on two decks; see [DJ sets](docs/windows-alpha.md#build-a-dj-set). `live_lint_arrangement` checks the notes for clashes and gives fixes, and `live_apply_groove` adds swing and humanise; see [notes](docs/windows-alpha.md#check-and-loosen-the-notes). `check_finished_piece` checks a saved project and its render before a piece is called finished; see [finish checks](docs/finish-checks.md). `export_loop_pack` cuts one render into seamless, tempo-tagged loops and one-shots; see [loop packs](docs/loop-packs.md). Vocal workflows remain roadmap work.

## Arrangement and finishing

Arrange two forms from a named passage, audition targeted mix fixes, measure synth previews, and keep an exact print beside a live instrument. [Arrangement and finishing guide](docs/arrangement-finishing.md)

## Lead performance pass

Enable editing and call `perform_lead_pass` through `reaper_run` in offline mode. Select a named region and a lead track containing one matching unlooped, note-only MIDI item. Supply the scale pitch classes (C = 0), and ordered harmony spans with duration in quarter-note beats, root and allowed chord tones. Harmony must cover the passage. Set `preserveNotes` for the opening motif. Optionally provide aligned kick/bass WAVs and the start time on their **source** timeline.

Dry run previews the parts without opening REAPER. A full run measures a half-second note through the saved instrument chain, estimates its attack and release, preserves the protected notes, and renders connected and rhythmic alternatives in private REAPER sessions. Full editable projects keep the original backing. Compare.rpp switches between matched drop excerpts. The performance report includes exact MIDI notes and timings, measured levels, and motif, scale, overlap and articulation checks. A probe measures one pitch and velocity. The supplied chord map and listening decision remain musical inputs.

## Refine one melody bar

Enable editing and call `refine_melody_bar` through `reaper_run` in offline mode. Provide the saved project, lead track, named region, scale pitch classes, and three distinct in-scale landing pitches per bar in `targets`. The region must match one unlooped monophonic MIDI item in a constant-tempo project. Set `preserveNotes` to protect the opening.

Use `map` to see the original and proposed pitches by bar. Use `workbench` to create an editable project with the original active on every bar. Select a lead item and press T to cycle takes, then save your choices in REAPER. Use `audition` with a one-based `bar` for matched full-mix excerpts with neighbouring bars. To export one choice programmatically, use `keep` with the same musical inputs, a choice of A, B or C, the returned hash as `sourceHash`, and a new sibling project filename as `output`.

## Production Studio

Search installed synth textures, audition editable alternatives over a named region, shape timing against the drums, compare bus processing, and recall the chosen sound. [Production Studio walkthrough](docs/production-studio.md)

## Mixing an existing cue from stems

Enable the editing toolset and call `reaper_run` in offline mode with the `assemble_stem_mix` capability. Supply a saved project containing the live instruments and a new sibling project filename. Each mono or stereo WAV becomes a separate REAPER track with its own item and fader. Use the same export start for aligned stems, or set `positionSeconds` per stem. If the base already plays a combined backing, mute it in the base copy before adding its stems.

```json
{
  "mode": "offline",
  "capability": "assemble_stem_mix",
  "dryRun": true,
  "args": {
    "project": "Instruments.rpp",
    "output": "Stem Mix.rpp",
    "stems": [
      {"file": "Pads.wav", "name": "Pads", "gainDb": -2, "pan": 0},
      {"file": "Pulse.wav", "name": "Pulse", "gainDb": -3, "pan": 0.1}
    ]
  }
}
```

Set `dryRun` to `false` to save. Render the original and the new project over identical bounds and pass both WAVs to `audition_ab` for a loudness-matched decision.

## REAPER licensing

REAPER is commercial software from Cockos. This repository never contains or redistributes REAPER binaries. You need your own REAPER installation and licence (or evaluation).

## Licence

MIT. See [LICENSE](LICENSE).

Live composition: [MIDI and instrument workflow](docs/live-music.md). Optional additions: [instrument and workflow expansion plan](docs/instrument-roadmap.md).

Performance control and local quartet templates: [usage](docs/performance-control.md). BBC palette and solo-string limitations: [instrument reference](docs/bbc-discover.md).

`reaper_analyze` accepts an optional workspace-relative `referencePath` WAV, validated with the same path and size rules as `file`. When supplied, `referenceMatch` reports RMS level-match gain and band, slope and width deltas. Missing or undecodable references return a tool error.

### Musical direction and cross-cue listening tests

Enable editing and call `musical_direction` with offline `reaper_run`. The four operations share a workspace.

1. **plan** takes a cue name, independent song family, development/holdout split, role (hook, counterline, arp or sustained lead), intent, the same passage spec as `perform_lead_pass`, and a new JSON output path. The plan freezes the RPP hash, phrase controls and feedback used. Intent records the listening brief. Role and explicit correction tags control MIDI generation.
2. **audition** takes the plan path. It measures the saved instrument, preserves the opening notes and renders the existing generator and the directed performance over the same backing. Open the returned Blind.rpp and switch exclusive solo between Listen A and Listen B. The folder also contains the two editable MIDI projects. Leave the named projects and trial receipt closed until voting.
3. **feedback** takes the trial path, A and B decisions (keep/edit/reject, optionally editMinutes and 1–5 ratings for roleFit, harmony, phrasing and mixClarity), preferred (A/B/tie/neither), reason, and optional advice for future takes of this role. Give edits in your own words and explicitly choose any transferable tags: more space, more movement, longer notes, shorter notes, smoother leaps, stronger accents. Each blind trial accepts one verdict. Future plans automatically consult development feedback in the workspace for that role, excluding the same song family. Supply an explicit feedback file list to freeze a training set, or an empty list to disable transfer.
4. **benchmark** takes the trial paths, one per independent song family. It returns first-pass keep rates for both methods, preferences, edit time when provided, raw pitch and timing checks, stereo mix measurements, review flags and matched-copy levels. Unrated trials stay unscored. Harmony checks use the supplied chord map. Whole-mix peak, loudness and stereo checks cannot establish that the foreground part is audible.

For an evaluation round, freeze the generator revision, feedback list and briefs before rendering. Keep alternate arrangements of a composition in one family. Balance roles, tempi, instruments and backing density across unrelated cues in each split. Rate each take in context for its intended role, groove, phrase shape and audibility before revealing the version. Report paired keep rates and edit minutes by role, plus ties, rejections and the number rated. To isolate the contribution of listening feedback, set `comparison` to `feedback` to audition the role defaults against the same role with learned controls on fresh families with same-role training examples. Reserve fresh holdouts after acting on results.
