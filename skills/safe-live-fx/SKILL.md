---
name: safe-live-fx
description: Audition a reversible live REAPER FX change with guarded edits, A/B comparison and rollback.
---

# Safe live FX editing

Confirm the intended track, FX, parameter, passage and change with the user. Check `reaper_health` in live mode. Writes require `REAPER_MCP_ALLOW_WRITES`; loading this skill never enables it. Call `reaper_enable_toolset` with `name: editing` only when editing is authorised.

Use `reaper_find_capability` and `reaper_describe` to load the current schemas for `live_set_fx_parameter`, `live_revert_fx_edit`, `audition_ab` and `live_batch`. These are capabilities invoked through `reaper_run`, not separate tools. Read the track/FX/parameter object paths described by `reaper_describe`. Retain GUIDs, parameter identity, original values and the project revision. Do not guess an FX chain index or parameter units.

Preview the chosen capability with `reaper_run` and `dryRun: true`. Apply the identical arguments with any required preview token. For related edits use `live_batch` as one undo step; a failed batch rolls its earlier steps back. Do not nest a batch or put rollback/transport inside it.

Keep the returned undo token. Listen to the same passage before and after; `audition_ab` can make matched listening copies using its described schema. Report any render/bridge failure without claiming a completed A/B. `audition_fx_parameter` is experimental: describe its maturity and requirements before using it, rather than presenting it as the stable edit path.

Ask keep/revert after the comparison. Use `live_revert_fx_edit` with its undo token only while that edit is still the current guarded revision; use the described batch rollback capability for a batch. If another edit has invalidated the token, stop and report the mismatch instead of issuing blind undo or replaying guessed values. Read back the result. Do not save over an existing project, export or publish without separate authorisation.
