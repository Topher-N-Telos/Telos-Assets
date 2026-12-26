import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { INVENTORY } from '../../src/render-inventory.mjs';
import {
  ROLES, ACTIVATIONS, RUNWARE_DEFAULT_MODEL_ID, OPENAI_DEFAULT_MODEL_ID, allEntries, getEntry, statusOf, baseStatus, isActive,
  isExcludedFamily, isExcludedId, candidatesFor, activeModelFor, registrySummary, roleCode, envAllows
} from '../../src/render-registry.mjs';
import { RUNWARE_DEFAULT_MODEL } from '../../../src/runware-image-api.mjs';

const src = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('inventory: 418 unique v0.6 rows, plus two hand-authored entries (OpenAI direct baseline, Gemini Nano Banana Pro candidate)', () => {
  assert.equal(INVENTORY.length, 418);
  assert.equal(new Set(INVENTORY.map((e) => e.air)).size, 418);
  const s = registrySummary();
  assert.equal(s.total, 420);
  assert.equal(s.inventory.rows, 418);
  assert.match(s.inventory.sha256, /^[0-9a-f]{64}$/);
  assert.equal(Object.values(s.counts).reduce((a, b) => a + b, 0), 420);
});

const JUGGERNAUT = 'runware/rundiffusion:200@100';
test('active set: the two existing baseline models plus the ONE specialist under live qualification (regional_edit only, planned-only, env-gated), nothing else', () => {
  assert.deepEqual(registrySummary().activeIds.sort(), [`openai/${OPENAI_DEFAULT_MODEL_ID}`, `runware/${RUNWARE_DEFAULT_MODEL_ID}`, JUGGERNAUT].sort());
  assert.deepEqual(ACTIVATIONS[JUGGERNAUT].qualifiedFor, ['regional_edit']);
  assert.equal(ACTIVATIONS[JUGGERNAUT].plannedOnly, true);
  assert.equal(ACTIVATIONS[JUGGERNAUT].envAllowlist, 'RENDER_STAGING_MODELS');
  assert.deepEqual(Object.keys(ACTIVATIONS).sort(), registrySummary().activeIds.sort());
  assert.ok(Object.isFrozen(ACTIVATIONS));
  for (const e of allEntries()) if (e.source !== 'baseline' && e.id !== JUGGERNAUT) assert.notEqual(statusOf(e), 'active', e.id);
});

test('baseline ids equal the constants the existing adapters and config actually use', () => {
  assert.equal(RUNWARE_DEFAULT_MODEL_ID, RUNWARE_DEFAULT_MODEL);
  assert.match(src('../../src/common.mjs'), new RegExp(`env\\.IMAGE_MODEL \\|\\| '${OPENAI_DEFAULT_MODEL_ID}'`));
  assert.match(src('../../../src/openai-image-api.mjs'), new RegExp(`DEFAULT_MODEL = '${OPENAI_DEFAULT_MODEL_ID}'`));
});

test('FLUX exclusion: every flagged row, and every identifier containing flux or bfl:, is excluded and never selectable', () => {
  const flagged = allEntries().filter((e) => e.inventoryExcluded);
  assert.equal(flagged.length, 41);
  const byName = allEntries().filter((e) => /flux/i.test(`${e.id} ${e.modelRef} ${e.name}`) || /^bfl:/i.test(e.modelRef));
  assert.ok(byName.length >= 41);
  for (const e of [...flagged, ...byName]) {
    assert.equal(baseStatus(e), 'excluded', e.id);
    assert.equal(statusOf(e), 'excluded', e.id);
    assert.equal(isActive(e.id), false);
  }
  for (const role of ROLES) for (const opts of [{}, { includeNotLive: true }, { activeOnly: true }]) {
    for (const c of candidatesFor(role, opts)) assert.notEqual(c.status, 'excluded');
    assert.equal(candidatesFor(role, opts).some((c) => /flux/i.test(`${c.entry.id} ${c.entry.name}`)), false);
  }
  // derivatives from other providers (name carries flux) are covered, and so is an id that was never inventoried
  assert.ok(allEntries().some((e) => !/^bfl:/i.test(e.modelRef) && e.inventoryExcluded));
  assert.equal(isExcludedFamily({ id: 'runware/someone:flux-turbo@9' }), true);
  assert.equal(isExcludedId('runware/someone:flux-turbo@9'), true);
  assert.equal(isExcludedId('runware/someone:other@9'), false);
  for (const e of flagged) assert.match(e.roles, /^X+$/);
});

test('held: Exactly Illustrative Training is never selectable; models not live are not selectable by default', () => {
  const t = allEntries().find((e) => /exactly:illustrative@training/.test(e.id));
  assert.equal(statusOf(t), 'held');
  for (const role of ROLES) assert.equal(candidatesFor(role, { includeNotLive: true }).some((c) => c.entry.id === t.id), false);
  const dead = allEntries().filter((e) => statusOf(e) === 'not_live');
  assert.equal(dead.length, 10);
  for (const role of ROLES) for (const c of candidatesFor(role)) assert.equal(dead.includes(c.entry), false);
});

test('Gemini stays a research candidate: no activation, no request profile, so it cannot run', () => {
  const g = [getEntry('google/gemini-nano-banana-pro'), getEntry('runware/google:gemini-nano-banana@3')];
  for (const e of g) { assert.ok(e); assert.equal(statusOf(e), 'research'); assert.equal(e.profile, null); }
  assert.equal(g[0].provider, 'google');
});

test('no inventory model has a request profile; activation needs one, so inventory alone can never activate a model', () => {
  for (const e of allEntries()) if (!['baseline', 'qualification'].includes(e.source)) assert.equal(e.profile, null, e.id);
  for (const e of allEntries()) assert.equal(!!ACTIVATIONS[e.id], ['baseline', 'qualification'].includes(e.source));
  assert.deepEqual(allEntries().filter((e) => e.source === 'qualification').map((e) => e.id), [JUGGERNAUT]);
});

test('activation is not influenced by environment, requests or inventory flags (no env access in the registry)', () => {
  const code = src('../../src/render-registry.mjs').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /process\.env|fetch\(|Request/);
  // the only environment read is the explicit allowlist check, over a parameter passed in, and it can only NARROW where an activation runs
  assert.equal([...code.matchAll(/\benv\b/g)].length <= 8, true);
  assert.equal(envAllows({}, getEntry(JUGGERNAUT)), false);
  assert.equal(envAllows({ RENDER_STAGING_MODELS: JUGGERNAUT }, getEntry(JUGGERNAUT)), true);
  assert.equal(envAllows({ RENDER_STAGING_MODELS: JUGGERNAUT }, getEntry('runware/alibaba:qwen-image-edit@2511')), false);   // the list cannot activate anything else
});

test('role selection: regional edit is a specialist role, ranked by evidence then published cost, excluded models absent', () => {
  const all = candidatesFor('regional_edit', { requireMask: true });
  assert.ok(all.length > 5);
  const strength = { D: 3, C: 2, S: 1, U: 0 };
  for (let i = 1; i < all.length; i++) assert.ok(strength[all[i - 1].code] >= strength[all[i].code]);
  assert.ok(all.every((c) => c.entry.caps.mask.supported !== false));
  const act = candidatesFor('regional_edit', { activeOnly: true });
  assert.deepEqual(act.map((c) => c.entry.id).sort(), [`openai/${OPENAI_DEFAULT_MODEL_ID}`, JUGGERNAUT].sort());
  assert.equal(activeModelFor('runware', 'regional_edit'), null);     // not allowed here: no RENDER_STAGING_MODELS
  assert.equal(activeModelFor('runware', 'regional_edit', { RENDER_STAGING_MODELS: JUGGERNAUT }).id, JUGGERNAUT);
  assert.equal(activeModelFor('openai', 'lora_inference'), null);     // no LoRA route exists
  assert.equal(activeModelFor('runware', 'scene').id, `runware/${RUNWARE_DEFAULT_MODEL_ID}`);
  assert.throws(() => candidatesFor('nonsense'), /UNKNOWN_ROLE/);
});

test('role codes match the register for sampled models (v0.6 role matrix)', () => {
  const q = getEntry('runware/alibaba:qwen-image-edit@2511');
  assert.equal(roleCode(q, 'identity'), 'D'); assert.equal(roleCode(q, 'multi_character'), 'D'); assert.equal(roleCode(q, 'regional_edit'), 'D');
  assert.equal(q.caps.mask.supported, false);   // instruction edit only, no native mask
  const j = getEntry('runware/rundiffusion:200@100');
  assert.equal(roleCode(j, 'regional_edit'), 'D'); assert.equal(roleCode(j, 'lora_inference'), 'D');
  assert.deepEqual({ ...j.caps.mask }, { supported: true, convention: 'white-edit', verified: true });   // documented semantics (white = edit) implemented and mock-tested; the live run is the qualification
});

test('baseline capabilities describe the code that exists: OpenAI direct has a verified mask, Runware baseline has none', () => {
  const o = getEntry(`openai/${OPENAI_DEFAULT_MODEL_ID}`), r = getEntry(`runware/${RUNWARE_DEFAULT_MODEL_ID}`);
  assert.deepEqual([o.caps.mask.supported, o.caps.mask.verified, o.caps.mask.convention], [true, true, 'transparent-repaints']);
  assert.equal(r.caps.mask.supported, false);
  assert.equal(roleCode(r, 'regional_edit'), '-');
  assert.equal(roleCode(r, 'lora_inference'), '-');
});
