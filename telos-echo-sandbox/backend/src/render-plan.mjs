/**
 * Render planner: turns a request into an ordered plan of one or more stages, each bound to an ACTIVE registry model and each
 * authorized on its own. Pure: no provider call, no storage, no billing. (An executor that runs the stages is a later step; it must
 * book each stage's cost exactly once and treat any stage refusal or failure as terminal for the whole job.)
 *
 * Policy encoded here (each point is pinned by test/unit/render-plan.test.mjs):
 *  - Single pass is the default. A job has one stage unless the caller adds stages, and every added stage must name the trigger that
 *    justifies it (a defect to correct, a resolution shortfall, an isolation need, a pose constraint, identity drift, a style
 *    conversion). A stage with no matching trigger is rejected, so multi-pass is never mandatory and never silent.
 *  - There is no fixed ceiling on stages. Execution limits are configuration: RENDER_MAX_STAGES (default DEFAULT_MAX_STAGES),
 *    RENDER_MAX_USD_PER_JOB and RENDER_MAX_SECONDS_PER_JOB (unset = no limit). A configured cost or time limit fails closed when a
 *    plan's published estimate is above it OR unknown.
 *  - Planned multi-provider orchestration is allowed and is NOT provider fallback. Providers are chosen at planning time, before the
 *    first call, from the pathway's authorized provider list (stageProvidersFor: unset means only the pathway's own provider; the
 *    owner opts in to more). Nothing in the plan or its policy substitutes one provider or model for another after a failure.
 *  - Each stage is authorized independently: the same gate function the renderer uses (resolveProviderGates) runs per stage on that
 *    stage's own provider and pathway. Passing the gates for one stage never authorizes another.
 *  - A stage model must be ACTIVE and qualified for that stage's role. Excluded (FLUX and derivatives), held, research, unknown and
 *    not-live models fail with distinct codes.
 *  - A refusal or failure at any stage is terminal for the job: later stages do not run, intermediates are never delivered, and
 *    nothing is retried, reworded, or sent to another provider.
 *  - Cost and latency estimates are the providers' PUBLISHED figures from the register, not measurements. Missing = unknown (null).
 */
import { resolveProviderGates, providerFor, stageProvidersFor } from './image-paths.mjs';
import { ROLES, activeModelFor, getEntry, statusOf, qualifiedFor, baseStatus, isExcludedFamily, envAllows } from './render-registry.mjs';

export const DEFAULT_MAX_STAGES = 4;
/** Roles that may be added as an extra stage, each with the trigger that justifies it. */
export const STAGE_TRIGGER_FOR_ROLE = Object.freeze({
  regional_edit: 'defect', enhancement: 'resolution', asset_isolation: 'isolation', pose_control: 'pose', identity: 'identity_drift', style: 'style_conversion'
});
export const STAGE_TRIGGERS = Object.freeze([...new Set(Object.values(STAGE_TRIGGER_FOR_ROLE))]);

export class RenderPlanError extends Error {
  constructor(code, detail = {}) { super(code); this.code = code; this.detail = detail; }
}

const positiveInt = (v) => { const n = Number.parseInt(v, 10); return Number.isInteger(n) && n >= 1 && String(n) === String(v).trim() ? n : null; };
const positiveNum = (v) => { if (v === undefined || v === null || v === '') return null; const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };

/** Execution limits from configuration. maxUsd / maxSeconds are null when unset (no limit). Invalid values fall back to the default. */
export function executionLimits(env) {
  return Object.freeze({
    maxStages: positiveInt(env?.RENDER_MAX_STAGES) ?? DEFAULT_MAX_STAGES,
    maxUsd: positiveNum(env?.RENDER_MAX_USD_PER_JOB),
    maxSeconds: positiveNum(env?.RENDER_MAX_SECONDS_PER_JOB)
  });
}

function resolveStageModel({ env, allowed, role, modelId, provider, usesMask, index }) {
  if (modelId) {
    const entry = getEntry(modelId);
    if (!entry) {
      if (isExcludedFamily({ id: modelId })) throw new RenderPlanError('PLAN_MODEL_EXCLUDED', { stage: index, modelId });
      throw new RenderPlanError('PLAN_MODEL_UNKNOWN', { stage: index, modelId });
    }
    if (baseStatus(entry) === 'excluded') throw new RenderPlanError('PLAN_MODEL_EXCLUDED', { stage: index, modelId });
    if (statusOf(entry) !== 'active') throw new RenderPlanError('PLAN_MODEL_NOT_ACTIVE', { stage: index, modelId, status: statusOf(entry) });
    if (provider && entry.provider !== provider) throw new RenderPlanError('PLAN_PROVIDER_MISMATCH', { stage: index, modelId, provider });
    if (!allowed.includes(entry.provider)) throw new RenderPlanError('PLAN_PROVIDER_NOT_AUTHORIZED_FOR_PATHWAY', { stage: index, provider: entry.provider });
    if (!qualifiedFor(entry, role)) throw new RenderPlanError('PLAN_MODEL_ROLE_NOT_QUALIFIED', { stage: index, modelId, role });
    if (!envAllows(env, entry)) throw new RenderPlanError('PLAN_MODEL_NOT_ALLOWED_IN_THIS_ENVIRONMENT', { stage: index, modelId });
    return entry;
  }
  if (provider && !allowed.includes(provider)) throw new RenderPlanError('PLAN_PROVIDER_NOT_AUTHORIZED_FOR_PATHWAY', { stage: index, provider });
  // Capability selection at planning time, in the pathway's provider order. Deterministic; consulted before the job starts only.
  const found = (provider ? [provider] : allowed).map((p) => activeModelFor(p, role, env)).filter(Boolean);
  if (!found.length) throw new RenderPlanError('PLAN_NO_ACTIVE_MODEL_FOR_ROLE', { stage: index, role, providers: provider ? [provider] : allowed });
  if (!usesMask) return found[0];
  const masked = found.find((e) => e.caps.mask.supported === true && e.caps.mask.verified === true);
  if (!masked) throw new RenderPlanError('PLAN_MASK_UNSUPPORTED', { stage: index, role });
  return masked;
}

/**
 * @param env      Worker environment (read only)
 * @param request  { pathway, role, modelId?, provider?, usesMask?, extraStages?: [{ role, trigger, modelId?, provider?, usesMask? }] }
 * @param context  { devMock, adultAuthorized, screeningActive } passed to the per-stage gates
 */
export function planRender(env, request, context = {}) {
  const { pathway, role } = request ?? {};
  if (!ROLES.includes(role)) throw new RenderPlanError('PLAN_UNKNOWN_ROLE', { role });
  providerFor(env, pathway);                                   // validates pathway and provider setting (ImagePathError)
  const allowed = stageProvidersFor(env, pathway);
  const extra = Array.isArray(request.extraStages) ? request.extraStages : [];
  const limits = executionLimits(env);
  if (1 + extra.length > limits.maxStages) throw new RenderPlanError('PLAN_TOO_MANY_STAGES', { limit: limits.maxStages, requested: 1 + extra.length });

  const wanted = [{ role, modelId: request.modelId ?? null, provider: request.provider ?? null, usesMask: request.usesMask === true, extra: false, trigger: null },
    ...extra.map((s) => ({ role: s?.role, modelId: s?.modelId ?? null, provider: s?.provider ?? null, usesMask: s?.usesMask === true, extra: true, trigger: s?.trigger ?? null }))];

  const stages = wanted.map((w, index) => {
    if (!ROLES.includes(w.role)) throw new RenderPlanError('PLAN_UNKNOWN_ROLE', { stage: index, role: w.role });
    if (w.extra) {
      if (!(w.role in STAGE_TRIGGER_FOR_ROLE)) throw new RenderPlanError('PLAN_ROLE_NOT_AN_EXTRA_STAGE', { stage: index, role: w.role });
      if (w.trigger !== STAGE_TRIGGER_FOR_ROLE[w.role]) throw new RenderPlanError('PLAN_STAGE_TRIGGER_REQUIRED', { stage: index, role: w.role });
    }
    const entry = resolveStageModel({ env, allowed, role: w.role, modelId: w.modelId, provider: w.provider, usesMask: w.usesMask, index });
    if (w.usesMask && entry.caps.mask.supported !== true) throw new RenderPlanError('PLAN_MASK_UNSUPPORTED', { stage: index, modelId: entry.id });
    if (w.usesMask && entry.caps.mask.verified !== true) throw new RenderPlanError('PLAN_MASK_CONVENTION_UNVERIFIED', { stage: index, modelId: entry.id });
    // Independent authorization: this stage's own provider on this pathway, by the same function the renderer uses.
    resolveProviderGates(env, { provider: entry.provider, pathway, hasMask: w.usesMask, maskSupported: entry.caps.mask.supported === true && entry.caps.mask.verified === true, devMock: context.devMock === true, adultAuthorized: context.adultAuthorized === true,
      ...(context.screeningActive !== undefined ? { screeningActive: context.screeningActive } : {}) });
    return Object.freeze({
      index, role: w.role, modelId: entry.id, provider: entry.provider, modelRef: entry.modelRef, usesMask: w.usesMask, maskConvention: w.usesMask ? entry.caps.mask.convention : null, extra: w.extra, trigger: w.trigger,
      authorization: Object.freeze({ pathway, provider: entry.provider, gatesPassed: true }), onRefusal: 'terminate_job', onFailure: 'terminate_job'
    });
  });

  const sum = (pick) => stages.reduce((acc, s) => { const v = pick(getEntry(s.modelId)); return acc === null || v === null || v === undefined ? null : acc + v; }, 0);
  const estimate = Object.freeze({
    usdLow: sum((e) => e.published.usd?.[0]), usdHigh: sum((e) => e.published.usd?.[1]),
    secLow: sum((e) => e.published.sec?.[0]), secHigh: sum((e) => e.published.sec?.[1]),
    basis: 'provider-published figures from the Rendering Model Register; not measured by Telos; null means unpublished'
  });
  if (limits.maxUsd !== null) {
    if (estimate.usdHigh === null) throw new RenderPlanError('PLAN_COST_UNKNOWN', { limit: limits.maxUsd });
    if (estimate.usdHigh > limits.maxUsd) throw new RenderPlanError('PLAN_COST_LIMIT_EXCEEDED', { limit: limits.maxUsd, estimate: estimate.usdHigh });
  }
  if (limits.maxSeconds !== null) {
    if (estimate.secHigh === null) throw new RenderPlanError('PLAN_TIME_UNKNOWN', { limit: limits.maxSeconds });
    if (estimate.secHigh > limits.maxSeconds) throw new RenderPlanError('PLAN_TIME_LIMIT_EXCEEDED', { limit: limits.maxSeconds, estimate: estimate.secHigh });
  }
  const providers = [...new Set(stages.map((s) => s.provider))];
  return Object.freeze({
    pathway, providers: Object.freeze(providers), multiProvider: providers.length > 1, stages: Object.freeze(stages), limits, estimate,
    policy: Object.freeze({ plannedMultiProvider: providers.length > 1, runtimeSubstitution: false, fallback: false, refusalTerminal: true, failureTerminal: true,
      intermediatesDelivered: false, autoRetry: false, promptRewrite: false, stageCostBookedOnce: true })
  });
}
