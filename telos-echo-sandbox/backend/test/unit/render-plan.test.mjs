import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planRender, executionLimits, RenderPlanError, DEFAULT_MAX_STAGES, STAGE_TRIGGER_FOR_ROLE } from '../../src/render-plan.mjs';
import { ImagePathError, stageProvidersFor, resolveImagePath, resolveProviderGates } from '../../src/image-paths.mjs';
import { allEntries, statusOf, OPENAI_DEFAULT_MODEL_ID, RUNWARE_DEFAULT_MODEL_ID } from '../../src/render-registry.mjs';

const OPENAI = `openai/${OPENAI_DEFAULT_MODEL_ID}`, RUNWARE = `runware/${RUNWARE_DEFAULT_MODEL_ID}`;
const ENV = { OPENAI_API_KEY: 'o', RUNWARE_API_KEY: 'r' };
const MULTI = { ...ENV, SFW_IMAGE_PROVIDER: 'runware', SFW_STAGE_PROVIDERS: 'openai' };   // owner opted in to planned multi-provider jobs on sfw
const err = (fn) => { try { fn(); } catch (e) { return e instanceof RenderPlanError || e instanceof ImagePathError ? e.code : `OTHER:${e.message}`; } return null; };

test('single pass is the default: one stage, the active OpenAI model, nothing extra, policy flags set', () => {
  const p = planRender(ENV, { pathway: 'sfw', role: 'scene' });
  assert.deepEqual(p.providers, ['openai']); assert.equal(p.multiProvider, false);
  assert.deepEqual(p.stages.map((s) => [s.index, s.role, s.modelId, s.extra]), [[0, 'scene', OPENAI, false]]);
  assert.deepEqual(p.stages[0].authorization, { pathway: 'sfw', provider: 'openai', gatesPassed: true });
  assert.deepEqual([p.stages[0].onRefusal, p.stages[0].onFailure], ['terminate_job', 'terminate_job']);
  assert.deepEqual(p.policy, { plannedMultiProvider: false, runtimeSubstitution: false, fallback: false, refusalTerminal: true, failureTerminal: true,
    intermediatesDelivered: false, autoRetry: false, promptRewrite: false, stageCostBookedOnce: true });
  assert.ok(Object.isFrozen(p) && Object.isFrozen(p.stages) && Object.isFrozen(p.limits));
  assert.equal(p.estimate.usdLow, 0.0374); assert.equal(p.estimate.usdHigh, 0.192);
  assert.match(p.estimate.basis, /not measured/);
  // with generous limits configured, the default is still one stage
  assert.equal(planRender({ ...ENV, RENDER_MAX_STAGES: '50' }, { pathway: 'sfw', role: 'scene' }).stages.length, 1);
});

test('extra stages exist only with the trigger that justifies each one; none is mandatory', () => {
  const ok = planRender(ENV, { pathway: 'sfw', role: 'scene', extraStages: [{ role: 'regional_edit', trigger: 'defect', usesMask: true }] });
  assert.deepEqual(ok.stages.map((s) => [s.extra, s.trigger]), [[false, null], [true, 'defect']]);
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'scene', extraStages: [{ role: 'regional_edit' }] })), 'PLAN_STAGE_TRIGGER_REQUIRED');
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'scene', extraStages: [{ role: 'regional_edit', trigger: 'resolution' }] })), 'PLAN_STAGE_TRIGGER_REQUIRED');
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'scene', extraStages: [{ role: 'multi_character', trigger: 'defect' }] })), 'PLAN_ROLE_NOT_AN_EXTRA_STAGE');
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'scene', extraStages: [{ role: 'lora_inference', trigger: 'defect' }] })), 'PLAN_ROLE_NOT_AN_EXTRA_STAGE');
  assert.deepEqual(Object.keys(STAGE_TRIGGER_FOR_ROLE).sort(), ['asset_isolation', 'enhancement', 'identity', 'pose_control', 'regional_edit', 'style']);
});

test('no fixed stage ceiling: the limit is configuration (default, lower, higher), and only a valid positive integer counts', () => {
  assert.equal(DEFAULT_MAX_STAGES, 4);
  assert.equal(executionLimits({}).maxStages, 4);
  assert.equal(executionLimits({ RENDER_MAX_STAGES: '1' }).maxStages, 1);
  assert.equal(executionLimits({ RENDER_MAX_STAGES: '7' }).maxStages, 7);
  for (const bad of ['0', '-2', 'x', '2.5', '']) assert.equal(executionLimits({ RENDER_MAX_STAGES: bad }).maxStages, 4, bad);
  const three = [{ role: 'regional_edit', trigger: 'defect' }, { role: 'asset_isolation', trigger: 'isolation' }];
  assert.equal(planRender(ENV, { pathway: 'sfw', role: 'scene', extraStages: three }).stages.length, 3);     // above the old ceiling of 2
  const five = [...three, { role: 'style', trigger: 'style_conversion' }, { role: 'regional_edit', trigger: 'defect' }];
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'scene', extraStages: five })), 'PLAN_TOO_MANY_STAGES');
  assert.equal(planRender({ ...ENV, RENDER_MAX_STAGES: '9' }, { pathway: 'sfw', role: 'scene', extraStages: five }).stages.length, 5);
  assert.equal(err(() => planRender({ ...ENV, RENDER_MAX_STAGES: '1' }, { pathway: 'sfw', role: 'scene', extraStages: [{ role: 'regional_edit', trigger: 'defect' }] })), 'PLAN_TOO_MANY_STAGES');
});

test('cost and time limits are configuration; they fail closed when the published estimate is above the limit or unknown', () => {
  const one = { pathway: 'sfw', role: 'scene' };
  assert.deepEqual([executionLimits({}).maxUsd, executionLimits({}).maxSeconds], [null, null]);
  assert.equal(planRender({ ...ENV, RENDER_MAX_USD_PER_JOB: '0.25' }, one).limits.maxUsd, 0.25);
  assert.equal(err(() => planRender({ ...ENV, RENDER_MAX_USD_PER_JOB: '0.1' }, one)), 'PLAN_COST_LIMIT_EXCEEDED');          // published high is 0.192
  assert.equal(err(() => planRender({ ...ENV, RENDER_MAX_SECONDS_PER_JOB: '60' }, one)), 'PLAN_TIME_LIMIT_EXCEEDED');         // published high is 111.1 s
  assert.equal(planRender({ ...ENV, RENDER_MAX_SECONDS_PER_JOB: '120' }, one).estimate.secHigh, 111.1);
  const two = { ...one, extraStages: [{ role: 'regional_edit', trigger: 'defect' }] };
  assert.equal(err(() => planRender({ ...ENV, RENDER_MAX_USD_PER_JOB: '0.3' }, two)), 'PLAN_COST_LIMIT_EXCEEDED');           // two stages add
  assert.equal(planRender({ ...ENV, RENDER_MAX_USD_PER_JOB: '0.4' }, two).estimate.usdHigh, 0.384);
  for (const bad of ['0', '-1', 'x']) assert.equal(executionLimits({ RENDER_MAX_USD_PER_JOB: bad }).maxUsd, null, bad);
});

test('planned multi-provider orchestration: stages may span providers when the owner authorizes them for the pathway', () => {
  assert.deepEqual(stageProvidersFor(MULTI, 'sfw'), ['runware', 'openai']);
  assert.deepEqual(stageProvidersFor({ ...ENV, SFW_IMAGE_PROVIDER: 'runware', SFW_STAGE_PROVIDERS: 'runware,openai' }, 'sfw'), ['runware', 'openai']);
  const p = planRender(MULTI, { pathway: 'sfw', role: 'scene', extraStages: [{ role: 'regional_edit', trigger: 'defect', usesMask: true }] }, { screeningActive: true });
  assert.deepEqual(p.stages.map((s) => [s.role, s.provider, s.modelId]), [['scene', 'runware', RUNWARE], ['regional_edit', 'openai', OPENAI]]);
  assert.deepEqual([p.multiProvider, p.providers, p.policy.plannedMultiProvider, p.policy.fallback, p.policy.runtimeSubstitution], [true, ['runware', 'openai'], true, false, false]);
  assert.ok(p.estimate.usdHigh > 0.19);
  // explicit provider or model per stage
  const q = planRender(MULTI, { pathway: 'sfw', role: 'scene', provider: 'openai', extraStages: [{ role: 'style', trigger: 'style_conversion', modelId: RUNWARE }] }, { screeningActive: true });
  assert.deepEqual(q.stages.map((s) => s.provider), ['openai', 'runware']);
});

test('multi-provider is opt-in: by default a pathway authorizes only its own provider, and the stage list cannot be invalid', () => {
  assert.deepEqual(stageProvidersFor(ENV, 'sfw'), ['openai']);
  const runwareOnly = { ...ENV, SFW_IMAGE_PROVIDER: 'runware' };
  assert.equal(err(() => planRender(runwareOnly, { pathway: 'sfw', role: 'scene', extraStages: [{ role: 'regional_edit', trigger: 'defect', usesMask: true }] }, { screeningActive: true })), 'PLAN_NO_ACTIVE_MODEL_FOR_ROLE');
  assert.equal(err(() => planRender(runwareOnly, { pathway: 'sfw', role: 'regional_edit', modelId: OPENAI, usesMask: true }, { screeningActive: true })), 'PLAN_PROVIDER_NOT_AUTHORIZED_FOR_PATHWAY');
  assert.equal(err(() => planRender(runwareOnly, { pathway: 'sfw', role: 'scene', provider: 'openai' }, { screeningActive: true })), 'PLAN_PROVIDER_NOT_AUTHORIZED_FOR_PATHWAY');
  assert.equal(err(() => planRender({ ...ENV, SFW_STAGE_PROVIDERS: 'openai,google' }, { pathway: 'sfw', role: 'scene' })), 'IMAGE_PATH_STAGE_PROVIDERS_INVALID');
  assert.equal(err(() => planRender({ ...ENV, SFW_STAGE_PROVIDERS: ' , ' }, { pathway: 'sfw', role: 'scene' })), 'IMAGE_PATH_STAGE_PROVIDERS_INVALID');
  assert.equal(err(() => planRender(MULTI, { pathway: 'sfw', role: 'scene', provider: 'runware', modelId: OPENAI }, { screeningActive: true })), 'PLAN_PROVIDER_MISMATCH');
});

test('each stage is authorized independently on its own provider: one stage passing never authorizes another', () => {
  const job = { pathway: 'sfw', role: 'scene', extraStages: [{ role: 'regional_edit', trigger: 'defect', usesMask: true }] };
  assert.equal(err(() => planRender(MULTI, job, { screeningActive: false })), 'IMAGE_PATH_RUNWARE_SFW_SCREENING_REQUIRED');    // stage 0 (Runware) blocked although the OpenAI stage would pass
  assert.equal(err(() => planRender({ ...MULTI, RUNWARE_API_KEY: '' }, job, { screeningActive: true })), 'IMAGE_PATH_RUNWARE_KEY_MISSING');
  assert.equal(err(() => planRender({ ...MULTI, OPENAI_API_KEY: '' }, job, { screeningActive: true })), 'OPENAI_KEY_MISSING');     // stage 1 (OpenAI) blocked although Runware passes
  assert.ok(planRender(MULTI, job, { screeningActive: true }));
  // adult pathway: Runware stage needs both adult locks; an OpenAI stage on the same job does not borrow them
  const low = { ...ENV, LOWMOD_IMAGE_PROVIDER: 'openai', LOWMOD_STAGE_PROVIDERS: 'runware' };
  const lj = { pathway: 'lowmod', role: 'scene', extraStages: [{ role: 'style', trigger: 'style_conversion', provider: 'runware' }] };
  assert.equal(err(() => planRender(low, lj, { adultAuthorized: true })), 'IMAGE_PATH_RUNWARE_ADULT_NOT_AUTHORIZED');
  assert.equal(err(() => planRender({ ...low, RUNWARE_ADULT_PATH_AUTHORIZED: 'true' }, lj, {})), 'IMAGE_PATH_USER_ADULT_NOT_AUTHORIZED');
  assert.deepEqual(planRender({ ...low, RUNWARE_ADULT_PATH_AUTHORIZED: 'true' }, lj, { adultAuthorized: true }).providers, ['openai', 'runware']);
  // a Runware stage with a mask is refused by the gate even if a model claimed support
  assert.equal(err(() => resolveProviderGates({ RUNWARE_API_KEY: 'r' }, { provider: 'runware', pathway: 'sfw', hasMask: true, screeningActive: true })), 'IMAGE_PATH_RUNWARE_MASK_UNSUPPORTED');
});

test('resolveImagePath is unchanged: same results as resolveProviderGates with the configured provider', () => {
  assert.deepEqual(resolveImagePath(ENV, { pathway: 'sfw' }), { pathway: 'sfw', provider: 'openai' });
  assert.deepEqual(resolveImagePath({ ...ENV, SFW_IMAGE_PROVIDER: 'runware' }, { pathway: 'sfw', screeningActive: true }), { pathway: 'sfw', provider: 'runware' });
  assert.equal(err(() => resolveImagePath({ ...ENV, SFW_IMAGE_PROVIDER: 'runware' }, { pathway: 'sfw', screeningActive: false })), 'IMAGE_PATH_RUNWARE_SFW_SCREENING_REQUIRED');
  assert.equal(err(() => resolveProviderGates(ENV, { provider: 'google', pathway: 'sfw' })), 'IMAGE_PATH_PROVIDER_INVALID');
  assert.equal(err(() => planRender(ENV, { pathway: 'nope', role: 'scene' })), 'IMAGE_PATH_UNKNOWN');
});

test('not fallback: the plan carries no alternates, and the planner has no failure-time input', () => {
  const p = planRender(MULTI, { pathway: 'sfw', role: 'scene', extraStages: [{ role: 'regional_edit', trigger: 'defect', usesMask: true }] }, { screeningActive: true });
  for (const s of p.stages) assert.deepEqual(Object.keys(s).filter((k) => /alt|fallback|retry|substitut/i.test(k)), []);
  assert.deepEqual(Object.keys(p.policy).filter((k) => /fallback|runtimeSubstitution|autoRetry|promptRewrite/.test(k)).map((k) => p.policy[k]), [false, false, false, false]);
  const code = readFileSync(new URL('../../src/render-plan.mjs', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /catch\s*\(|\.catch\(|\bretry\(|handleRefusal|onError/i);   // no handling of provider outcomes happens in the planner
});

test('regional edit with a mask plans only on a model with a verified mask convention (OpenAI today)', () => {
  const p = planRender(ENV, { pathway: 'sfw', role: 'regional_edit', usesMask: true });
  assert.deepEqual([p.stages[0].modelId, p.stages[0].usesMask], [OPENAI, true]);
  assert.equal(err(() => planRender({ ...ENV, SFW_IMAGE_PROVIDER: 'runware' }, { pathway: 'sfw', role: 'scene', usesMask: true }, { screeningActive: true })), 'PLAN_MASK_UNSUPPORTED');
});

test('inactive models stay inactive: excluded (flagged or by identifier), unknown, research, Gemini and wrong-role models are rejected with distinct codes', () => {
  const flux = allEntries().find((e) => statusOf(e) === 'excluded');
  assert.equal(err(() => planRender(MULTI, { pathway: 'sfw', role: 'scene', modelId: flux.id }, { screeningActive: true })), 'PLAN_MODEL_EXCLUDED');
  assert.equal(err(() => planRender(MULTI, { pathway: 'sfw', role: 'scene', modelId: 'runware/vendor:flux-lite@1' }, { screeningActive: true })), 'PLAN_MODEL_EXCLUDED');
  assert.equal(err(() => planRender(MULTI, { pathway: 'sfw', role: 'scene', modelId: 'runware/vendor:unknown@1' }, { screeningActive: true })), 'PLAN_MODEL_UNKNOWN');
  for (const id of ['runware/alibaba:qwen-image-edit@2511', 'runware/bytedance:seedream@5.5', 'google/gemini-nano-banana-pro', 'runware/google:gemini-nano-banana@3', 'runware/exactly:illustrative@training'])
    assert.equal(err(() => planRender(MULTI, { pathway: 'sfw', role: 'scene', modelId: id }, { screeningActive: true })), 'PLAN_MODEL_NOT_ACTIVE', id);
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'lora_inference', modelId: OPENAI })), 'PLAN_MODEL_ROLE_NOT_QUALIFIED');
  // the qualified specialist: only for regional_edit, only where the staging allowlist names it
  const JUG = 'runware/rundiffusion:200@100', JENV = { ...MULTI, RENDER_STAGING_MODELS: JUG };
  assert.equal(err(() => planRender(JENV, { pathway: 'sfw', role: 'scene', modelId: JUG }, { screeningActive: true })), 'PLAN_MODEL_ROLE_NOT_QUALIFIED');
  assert.equal(err(() => planRender(MULTI, { pathway: 'sfw', role: 'regional_edit', modelId: JUG, usesMask: true }, { screeningActive: true })), 'PLAN_MODEL_NOT_ALLOWED_IN_THIS_ENVIRONMENT');
  assert.equal(err(() => planRender(JENV, { pathway: 'sfw', role: 'regional_edit', modelId: JUG, usesMask: true })), 'IMAGE_PATH_RUNWARE_SFW_SCREENING_REQUIRED');   // no screener, no Runware on SFW
  const jp = planRender({ ...JENV, RENDER_MAX_USD_PER_JOB: '0.04' }, { pathway: 'sfw', role: 'regional_edit', modelId: JUG, usesMask: true }, { screeningActive: true });
  assert.deepEqual([jp.stages[0].modelId, jp.stages[0].maskConvention, jp.estimate.usdHigh], [JUG, 'white-edit', 0.0225]);
  assert.equal(err(() => planRender({ ...JENV, RENDER_MAX_USD_PER_JOB: '0.02' }, { pathway: 'sfw', role: 'regional_edit', modelId: JUG, usesMask: true }, { screeningActive: true })), 'PLAN_COST_LIMIT_EXCEEDED');
  assert.equal(err(() => planRender(ENV, { pathway: 'sfw', role: 'bogus' })), 'PLAN_UNKNOWN_ROLE');
  // a stage list can never reach an unqualified model by capability search either
  for (const role of Object.keys(STAGE_TRIGGER_FOR_ROLE)) {
    let p; try { p = planRender(MULTI, { pathway: 'sfw', role: 'scene', extraStages: [{ role, trigger: STAGE_TRIGGER_FOR_ROLE[role] }] }, { screeningActive: true }); } catch (e) { continue; }
    for (const s of p.stages) assert.ok([OPENAI, RUNWARE].includes(s.modelId), `${role} -> ${s.modelId}`);
  }
});

test('planner is pure: no network, no adapters, no storage, no billing', () => {
  const code = readFileSync(new URL('../../src/render-plan.mjs', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /fetch\(|runware-image-api|openai-image-api|\.sql|durable|recordUsage|wallet|setTimeout/i);
  assert.deepEqual([...code.matchAll(/from '([^']+)'/g)].map((m) => m[1]).sort(), ['./image-paths.mjs', './render-registry.mjs']);
});
