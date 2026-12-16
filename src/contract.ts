import { refinement } from "./bar-refinement.js";
import {musicalDirection} from "./musical-direction.js";
import { performancePass } from "./performance-pass.js";
import { lab } from "./mix-lab.js";
import { arrangement } from "./arrangement.js";
import { studio } from "./production-studio.js";
import { stemMixCapability } from "./stem-mix.js";
import { melodicEdit } from "./melodic-edit.js";
import { fathomCapability } from "./fathom.js";
import { phraseCapability } from "./phrase-workbench.js";
import { variations } from "./lead-variations.js";
import { fxAuditionCapability, revisionCapability } from "./revision.js";
import { probeCapability } from "./instrument-probe.js";
import { startJobCapability, controlJobCapability } from "./render-job.js";
import { passageCapability } from "./passage.js";
import { candidateCapability } from "./candidate.js";
import { capabilities } from "./editing.js";
import { musicCapabilities } from "./music.js";
import { auditionCapability, verifyAuditionCapability, selectAuditionCapability } from "./audition.js";
import { autoMixCapability } from "./automix.js";
import { djAnalyzeCapability, djBuildCapability } from "./dj.js";
import { lintCapability } from "./lint.js";
import { grooveCapability } from "./groove.js";
import { finishCheckCapability } from "./finish-check.js";
import { loopPackCapability } from "./loop-pack.js";

const groups: [string, "stable" | "experimental", string[]][] = [
  ["test/bar-refinement.test.ts","experimental",["refine_melody_bar"]],
  ["test/musical-direction.test.ts","experimental",["musical_direction"]],
  ["test/performance-pass.test.ts","experimental",["perform_lead_pass"]],
  ["test/arrangement.test.ts","experimental",["arrange_sections","mix_lab"]],
  ["test/production-studio.test.ts","experimental",["production_studio"]],
  ["test/stem-mix.test.ts","experimental",["assemble_stem_mix"]],
  ["test/melodic-edit.test.ts","experimental",["edit_melodic_phrase"]],
  ["scripts/fathom-check.mjs", "experimental", ["fathom_arp_studio"]],
  ["test/phrase-workbench.test.ts", "experimental", ["phrase_workbench"]],
  ["test/lead-variations.test.ts", "experimental", ["generate_lead_variations"]],
  ["scripts/batch-check.mjs", "experimental", ["live_revert_batch"]],
  ["scripts/windows-release-check.mjs", "experimental", ["start_render_job","control_render_job","probe_instrument","audition_gain_ride"]],
  ["test/editing.test.ts", "stable", ["add_track","add_item","add_fx","delete_track","delete_item","duplicate_item","move_item","add_notes","transpose_notes","quantize_notes","add_send","add_marker","batch_edit"]],
  ["scripts/windows-release-check.mjs", "stable", ["live_add_track", "live_insert_instrument", "live_insert_performance"]],
  ["scripts/editing-check.mjs", "stable", ["live_edit_performance", "live_set_fx_parameter", "live_revert_fx_edit"]],
  ["scripts/editing-check.mjs --fx-audition", "experimental", ["audition_fx_parameter"]],
  ["scripts/editing-check.mjs --routing", "stable", ["live_add_sidechain", "live_edit_fx_envelope_point", "live_add_send", "audition_ab"]],
  ["scripts/batch-check.mjs", "stable", ["live_batch", "live_insert_midi"]],
  ["scripts/windows-release-check.mjs", "experimental", ["fork_saved_project", "verify_audition_render", "live_add_gain_ride"]],
  ["test/audition.test.ts", "experimental", ["select_audition_render"]],
  ["scripts/arrange-check.mjs", "experimental", ["live_transport", "live_add_marker", "live_edit_marker", "live_delete_marker", "live_set_tempo", "live_delete_tempo_marker", "live_insert_audio", "live_edit_item", "live_split_item", "live_delete_item", "live_delete_track"]],
  ["scripts/compose-check.mjs", "experimental", ["live_compose_piece", "live_write_part"]],
  ["scripts/automix-check.mjs", "experimental", ["live_auto_mix"]],
  ["scripts/dj-check.mjs", "experimental", ["dj_analyze_tracks", "live_build_dj_set", "live_add_fx", "live_remove_fx", "live_write_fx_automation"]],
  ["scripts/passage-check.mjs", "experimental", ["inspect_audition_passage"]],
  ["scripts/feel-check.mjs", "experimental", ["live_lint_arrangement", "live_apply_groove"]],
  ["test/finish-check.test.ts", "experimental", ["check_finished_piece"]],
  ["test/loop-pack.test.ts", "experimental", ["export_loop_pack"]],
];
const status = new Map(groups.flatMap(([acceptance, maturity, names]) =>
  names.map(name => [name, { acceptance, maturity }] as const)));

export const capabilityCatalogue = [
  refinement, musicalDirection, performancePass, lab, arrangement, studio, stemMixCapability, melodicEdit, fathomCapability, phraseCapability, variations, startJobCapability, controlJobCapability, probeCapability, revisionCapability, fxAuditionCapability,
  ...capabilities.map(c => ({ ...c, modes: ["offline"] })),
  ...musicCapabilities, candidateCapability, auditionCapability, verifyAuditionCapability, selectAuditionCapability, autoMixCapability,
  djAnalyzeCapability, djBuildCapability, lintCapability, grooveCapability, passageCapability, finishCheckCapability, loopPackCapability,
].map(capability => {
  const contract = status.get(capability.name);
  if (!contract) throw new Error("Missing release classification for " + capability.name);
  return { ...capability, ...contract };
});
