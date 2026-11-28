import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function checkFxAudition({ root, catalogue, call }) {
  const run = (capability, args, dryRun = false, mode = 'offline') =>
    call('reaper_run', { capability, args, dryRun, mode });
  const source = 'original.rpp';
  const candidate = 'slow-attack.rpp';
  const section = { startSeconds: 1, endSeconds: 7 };
  const plugins = await call('reaper_get', { path: '/plugins' });
  const synth = plugins.find(plugin => plugin.name.includes('ReaSynth'));
  assert.ok(synth, 'Bundled ReaSynth is required');
  await writeFile(catalogue, JSON.stringify([{ id: 'synth', name: 'ReaSynth', plugin: synth.name }]));
  await call('reaper_enable_toolset', { name: 'editing' });
  await call('reaper_project', { operation: 'new', song: { tempo: 120 } });
  await run('live_add_track', { name: 'Synth phrase' }, false, 'live');
  await run('live_insert_instrument', { track: 0, instrument: 'synth' }, false, 'live');
  const pitches = [57, 60, 64, 67, 69, 67, 64, 60, 62, 65, 69, 72, 71, 67, 64, 62];
  await run('live_insert_midi', {
    track: 0, name: 'Four-bar phrase', startBeat: 0, lengthBeats: 16,
    notes: pitches.map((pitch, beat) => ({ pitch, beat, duration: beat % 4 === 3 ? .48 : .85, velocity: beat % 4 === 0 ? 94 : 78 })),
  }, false, 'live');
  await call('reaper_project', { operation: 'save', file: source });
  const original = await readFile(path.join(root, source));
  const track = await call('reaper_get', { path: '/tracks/0' });
  const [fx] = await call('reaper_get', { path: '/tracks/0/fx' });
  const controls = await call('reaper_list', { path: '/tracks/0/fx/0/parameters' });
  const attack = controls.items.find(parameter => parameter.name.toLowerCase() === 'attack');
  assert.ok(attack, 'ReaSynth attack must be discoverable');
  const change = { track: track.guid, fx: 0, fxGuid: fx.guid, parameter: attack.index, normalized: .5 };
  const args = { source, candidate, section, change };
  const before = (await readdir(root)).sort();
  await assert.rejects(run('audition_fx_parameter', { ...args, change: { ...change, fxGuid: track.guid } }, true), /identity/);
  const started = Date.now();
  const plan = await run('audition_fx_parameter', args, true);
  const previewMs = Date.now() - started;
  assert.equal(plan.fxName, fx.name);
  assert.equal(plan.trackName, track.name);
  assert.deepEqual(plan.before, attack);
  assert.equal(plan.requested, change.normalized);
  assert.deepEqual((await readdir(root)).sort(), before);
  await assert.rejects(run('audition_fx_parameter', { ...args, sourceSha256: '0'.repeat(64) }), /source_revision/);
  const pending = await run('audition_fx_parameter', { ...args, sourceSha256: plan.sourceSha256, waitMs: 0 });
  const result = await run('audition_fx_parameter', { resume: pending.workflow, waitMs: 220000 });
  assert.equal(result.phase, 'ready', JSON.stringify(result));
  const firstListenMs = Date.now() - started;
  assert.deepEqual(result.change.before, attack);
  assert.ok(Math.abs(result.change.after.normalized - change.normalized) < 1e-5);
  assert.ok(result.deltaLu <= .5 && result.versions.every(v => v.output.peakDb <= -1));
  assert.deepEqual(await readFile(path.join(root, source)), original);
  const checks = {};
  for (const [index, choice] of ['A', 'B'].entries()) {
    const selection = await run('select_audition_render', { manifest: result.manifest, choice });
    assert.equal(selection.project.file, choice === 'A' ? source : candidate);
    const request = { receipt: selection.receipt, reopen: true };
    assert.deepEqual((await run('verify_audition_render', request, true)).project, selection.project);
    const verified = await run('verify_audition_render', request);
    const compare = rendered => run('verify_audition_render', { receipt: selection.receipt, rendered });
    const rejected = await compare(result.versions[1 - index].source);
    assert.equal(verified.passed, true, JSON.stringify(verified));
    assert.equal(rejected.passed, false, 'The other setting should fail the passage comparison');
    checks[choice] = { selection, verified, rejected };
  }
  const report = { source, candidate, section, plugin: fx.name, previewMs, firstListenMs, audition: result, checks };
  await writeFile(path.join(root, 'fx-audition-check.json'), JSON.stringify(report, null, 2));
  console.log('FX audition PASS', root, JSON.stringify(report));
}
