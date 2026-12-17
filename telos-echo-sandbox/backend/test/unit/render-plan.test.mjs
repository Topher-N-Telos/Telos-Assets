import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planRender, maxStages, RenderPlanError, HARD_MAX_STAGES } from '../../src/render-plan.mjs';
import { ImagePathError } from '../../src/image-paths.mjs';
import { allEntries, statusOf, OPENAI_DEFAULT_MODEL_ID, RUNWARE_DEFAULT_MODEL_ID } from '../../src/render-registry.mjs';

const OPENAI = `openai/${OPENAI_DEFAULT_MODEL_ID}`, RUNWARE = `runware/${RUNWARE_DEFAULT_MODEL_ID}`;
const ENV = { OPENAI_API_KEY: 'o', RUNWARE_API_KEY: 'r' };
const err = (fn) => { try { fn(); } catch (e) { return e instanceof RenderPlanError || e instanceof ImagePathError ? e.code : `OTHER:${e.message}`; } return null; };

test('default: one stage, the active OpenAI model, nothing optional, policy flags set', () => {
  const p = planRender(ENV, { pathway: 'sfw', role: 'scene' });
  assert.equal(p.provider, 'openai');
  assert.deepEqual(p.stages.map((s) => [s.index, s.role, s.modelId, s.optional]), [[0, 'scene', OPENAI, false]]);
  assert.deepEqual(p.policy, { noFallback: true, refusalTerminal: true, intermediatesDelivered: false, autoRetry: false, promptRewrite: false, singleProvider: true });
  assert.ok(Object.isFrozen(p) && Object.isFrozen(p.stages));
  assert.equal(p.estimate.usdLow, 0.0374); assert.equal(p.estimate.usdHigh, 0.192);
  assert.match(p.estimate.basis, /not measured/);
});

test('optional second stage only with its named trigger; no trigger, wrong trigger, or a non-optional role is rejected', () => {
  const ok = planRender(ENV, { pathway: 'sfw', role: 'scene', optionalStages: [{ role: 'regional_edit', trigger: 'defect', usesMask: true }] });
  assert.equal(ok.stages.length, 2);
  assert.deepEqual(ok.stages.map((s) => s.optional), [false, true]);
  assert.equal(ok.stages[1].trigger, 'defect');
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'scene', optionalStages: [{ role: 'regional_edit' }] })), 'PLAN_STAGE_TRIGGER_REQUIRED');
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'scene', optionalStages: [{ role: 'regional_edit', trigger: 'resolution' }] })), 'PLAN_STAGE_TRIGGER_REQUIRED');
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'scene', optionalStages: [{ role: 'style', trigger: 'defect' }] })), 'PLAN_ROLE_NOT_OPTIONAL');
});

test('stage cap: hard maximum 2; RENDER_MAX_STAGES can lower it but never raise it', () => {
  assert.equal(HARD_MAX_STAGES, 2);
  const three = { pathway: 'sfw', role: 'scene', optionalStages: [{ role: 'regional_edit', trigger: 'defect' }, { role: 'asset_isolation', trigger: 'isolation' }] };
  assert.equal(err(() => planRender(ENV, three)), 'PLAN_TOO_MANY_STAGES');
  assert.equal(err(() => planRender({ ...ENV, RENDER_MAX_STAGES: '9' }, three)), 'PLAN_TOO_MANY_STAGES');
  assert.equal(maxStages({ RENDER_MAX_STAGES: '9' }), 2); assert.equal(maxStages({ RENDER_MAX_STAGES: '1' }), 1);
  assert.equal(maxStages({ RENDER_MAX_STAGES: 'x' }), 2); assert.equal(maxStages({ RENDER_MAX_STAGES: '0' }), 2);
  assert.equal(err(() => planRender({ ...ENV, RENDER_MAX_STAGES: '1' }, { pathway: 'sfw', role: 'scene', optionalStages: [{ role: 'regional_edit', trigger: 'defect' }] })), 'PLAN_TOO_MANY_STAGES');
});

test('every stage passes the SAME pathway gates the renderer uses: Runware needs screening on sfw and both adult locks on lowmod', () => {
  const rw = { ...ENV, SFW_IMAGE_PROVIDER: 'runware' };
  assert.equal(err(() => planRender(rw, { pathway: 'sfw', role: 'scene' }, { screeningActive: false })), 'IMAGE_PATH_RUNWARE_SFW_SCREENING_REQUIRED');
  assert.equal(err(() => planRender({ ...rw, RUNWARE_API_KEY: '' }, { pathway: 'sfw', role: 'scene' }, { screeningActive: true })), 'IMAGE_PATH_RUNWARE_KEY_MISSING');
  const p = planRender(rw, { pathway: 'sfw', role: 'scene' }, { screeningActive: true });
  assert.deepEqual([p.provider, p.stages[0].modelId], ['runware', RUNWARE]);
  const low = { ...ENV, LOWMOD_IMAGE_PROVIDER: 'runware' };
  assert.equal(err(() => planRender(low, { pathway: 'lowmod', role: 'scene' }, { adultAuthorized: true })), 'IMAGE_PATH_RUNWARE_ADULT_NOT_AUTHORIZED');
  assert.equal(err(() => planRender({ ...low, RUNWARE_ADULT_PATH_AUTHORIZED: 'true' }, { pathway: 'lowmod', role: 'scene' }, {})), 'IMAGE_PATH_USER_ADULT_NOT_AUTHORIZED');
  assert.equal(planRender({ ...low, RUNWARE_ADULT_PATH_AUTHORIZED: 'true' }, { pathway: 'lowmod', role: 'scene' }, { adultAuthorized: true }).provider, 'runware');
  assert.equal(err(() => planRender({ OPENAI_API_KEY: '' }, { pathway: 'sfw', role: 'scene' })), 'OPENAI_KEY_MISSING');
});

test('one job, one provider: a plan never mixes providers and cannot fall back to another', () => {
  const rw = { ...ENV, SFW_IMAGE_PROVIDER: 'runware' };
  assert.equal(err(() => planRender(rw, { pathway: 'sfw', role: 'scene', modelId: OPENAI }, { screeningActive: true })), 'PLAN_PROVIDER_MISMATCH');
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'scene', modelId: RUNWARE })), 'PLAN_PROVIDER_MISMATCH');
  // Runware has no active regional-edit model, so there is no silent substitution to OpenAI
  assert.equal(err(() => planRender(rw, { pathway: 'sfw', role: 'regional_edit', usesMask: true }, { screeningActive: true })), 'PLAN_NO_ACTIVE_MODEL_FOR_ROLE');
  assert.equal(err(() => planRender(rw, { pathway: 'sfw', role: 'scene', usesMask: true }, { screeningActive: true })), 'PLAN_MASK_UNSUPPORTED');
  assert.equal(err(() => planRender(ENV, { pathway: 'nope', role: 'scene' })), 'IMAGE_PATH_UNKNOWN');
});

test('regional edit with a mask plans on OpenAI (verified mask convention) and only there', () => {
  const p = planRender(ENV, { pathway: 'sfw', role: 'regional_edit', usesMask: true });
  assert.deepEqual([p.stages[0].modelId, p.stages[0].usesMask], [OPENAI, true]);
});

test('explicit models: excluded (flagged or by identifier), unknown, research, Gemini, not-qualified-for-role are all rejected with distinct codes', () => {
  const flux = allEntries().find((e) => statusOf(e) === 'excluded');
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'scene', modelId: flux.id })), 'PLAN_MODEL_EXCLUDED');
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'scene', modelId: 'runware/vendor:flux-lite@1' })), 'PLAN_MODEL_EXCLUDED');
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'scene', modelId: 'runware/vendor:unknown@1' })), 'PLAN_MODEL_UNKNOWN');
  for (const id of ['runware/alibaba:qwen-image-edit@2511', 'runware/bytedance:seedream@5.5', 'runware/rundiffusion:200@100', 'google/gemini-nano-banana-pro', 'runware/google:gemini-nano-banana@3'])
    assert.equal(err(() => planRender({ ...ENV, SFW_IMAGE_PROVIDER: 'runware' }, { pathway: 'sfw', role: 'scene', modelId: id }, { screeningActive: true })) === 'PLAN_MODEL_NOT_ACTIVE'
      || err(() => planRender(ENV, { pathway: 'sfw', role: 'scene', modelId: id })) === 'PLAN_MODEL_NOT_ACTIVE', true, id);
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'lora_inference', modelId: OPENAI })), 'PLAN_MODEL_ROLE_NOT_QUALIFIED');
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'bogus' })), 'PLAN_UNKNOWN_ROLE');
});

test('planner is pure: no network, no adapters, no storage, no billing', () => {
  const code = readFileSync(new URL('../../src/render-plan.mjs', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /fetch\(|runware-image-api|openai-image-api|\.sql|durable|recordUsage|wallet|setTimeout/i);
  assert.deepEqual([...code.matchAll(/from '([^']+)'/g)].map((m) => m[1]).sort(), ['./image-paths.mjs', './render-registry.mjs']);
});
