/**
 * Render planner: turns a request into an ordered plan of one or more stages, each bound to an ACTIVE registry model.
 * Pure: no provider call, no storage, no billing. It validates; it does not run anything. (An executor that runs stages is a later
 * step and must book each stage's cost exactly once and treat any stage refusal as terminal for the whole job.)
 *
 * Policy encoded here (each point is pinned by test/unit/render-plan.test.mjs):
 *  - One stage is the default. A second stage exists only when the caller names a trigger for it (a defect to correct, a resolution
 *    shortfall, an isolation need). Stages with no trigger are rejected, so multi-pass is never mandatory and never silent.
 *  - At most HARD_MAX_STAGES (2) stages. RENDER_MAX_STAGES can only LOWER that, never raise it.
 *  - One job = one pathway = one provider. Every stage runs on the provider the pathway is configured for; a plan can never mix
 *    OpenAI and Runware, so there is no cross-provider fallback by construction.
 *  - Every stage must pass the existing pathway gates (resolveImagePath): key present, sfw screening for Runware, both adult locks
 *    for lowmod, no Runware mask. The planner cannot loosen a gate; it calls the same function the renderer uses.
 *  - A stage model must be ACTIVE and qualified for that stage's role. Excluded, held, research, unknown and not-live models fail.
 *  - A refusal at any stage is terminal (policy.refusalTerminal), intermediates are never delivered, no automatic retries or rewrites.
 *  - Cost and latency estimates are the providers' PUBLISHED figures from the register, not measurements. Missing = incomplete.
 */
import { resolveImagePath, providerFor } from './image-paths.mjs';
import { ROLES, activeModelFor, getEntry, statusOf, qualifiedFor, baseStatus, isExcludedFamily } from './render-registry.mjs';

export const HARD_MAX_STAGES = 2;
export const STAGE_TRIGGERS = Object.freeze(['defect', 'resolution', 'isolation']);
/** Roles that may be an optional second stage. The primary role of a job is separate. */
export const OPTIONAL_STAGE_ROLES = Object.freeze(['regional_edit', 'enhancement', 'asset_isolation']);
const TRIGGER_FOR_ROLE = Object.freeze({ regional_edit: 'defect', enhancement: 'resolution', asset_isolation: 'isolation' });

export class RenderPlanError extends Error {
  constructor(code, detail = {}) { super(code); this.code = code; this.detail = detail; }
}

export function maxStages(env) {
  const raw = Number.parseInt(env?.RENDER_MAX_STAGES, 10);
  return Number.isInteger(raw) && raw >= 1 ? Math.min(raw, HARD_MAX_STAGES) : HARD_MAX_STAGES;
}

function resolveStageModel({ provider, role, modelId, index }) {
  let entry;
  if (modelId) {
    entry = getEntry(modelId);
    if (!entry) {
      if (isExcludedFamily({ id: modelId })) throw new RenderPlanError('PLAN_MODEL_EXCLUDED', { stage: index, modelId });
      throw new RenderPlanError('PLAN_MODEL_UNKNOWN', { stage: index, modelId });
    }
    const base = baseStatus(entry);
    if (base === 'excluded') throw new RenderPlanError('PLAN_MODEL_EXCLUDED', { stage: index, modelId });
    if (statusOf(entry) !== 'active') throw new RenderPlanError('PLAN_MODEL_NOT_ACTIVE', { stage: index, modelId, status: statusOf(entry) });
    if (entry.provider !== provider) throw new RenderPlanError('PLAN_PROVIDER_MISMATCH', { stage: index, modelId, provider });
    if (!qualifiedFor(entry, role)) throw new RenderPlanError('PLAN_MODEL_ROLE_NOT_QUALIFIED', { stage: index, modelId, role });
    return entry;
  }
  entry = activeModelFor(provider, role);
  if (!entry) throw new RenderPlanError('PLAN_NO_ACTIVE_MODEL_FOR_ROLE', { stage: index, role, provider });
  return entry;
}

/**
 * @param env      Worker environment (read only)
 * @param request  { pathway, role, modelId?, usesMask?, optionalStages?: [{ role, trigger, modelId?, usesMask? }] }
 * @param context  { devMock, adultAuthorized, screeningActive } passed straight to resolveImagePath
 */
export function planRender(env, request, context = {}) {
  const { pathway, role } = request ?? {};
  if (!ROLES.includes(role)) throw new RenderPlanError('PLAN_UNKNOWN_ROLE', { role });
  const provider = providerFor(env, pathway);                 // throws ImagePathError for a bad pathway or provider value
  const optional = Array.isArray(request.optionalStages) ? request.optionalStages : [];
  const limit = maxStages(env);
  if (1 + optional.length > limit) throw new RenderPlanError('PLAN_TOO_MANY_STAGES', { limit, requested: 1 + optional.length });

  const wanted = [{ role, modelId: request.modelId ?? null, usesMask: request.usesMask === true, optional: false, trigger: null },
    ...optional.map((s) => ({ role: s?.role, modelId: s?.modelId ?? null, usesMask: s?.usesMask === true, optional: true, trigger: s?.trigger ?? null }))];

  const stages = wanted.map((w, index) => {
    if (!ROLES.includes(w.role)) throw new RenderPlanError('PLAN_UNKNOWN_ROLE', { stage: index, role: w.role });
    if (w.optional) {
      if (!OPTIONAL_STAGE_ROLES.includes(w.role)) throw new RenderPlanError('PLAN_ROLE_NOT_OPTIONAL', { stage: index, role: w.role });
      if (!STAGE_TRIGGERS.includes(w.trigger) || w.trigger !== TRIGGER_FOR_ROLE[w.role]) throw new RenderPlanError('PLAN_STAGE_TRIGGER_REQUIRED', { stage: index, role: w.role });
    }
    const entry = resolveStageModel({ provider, role: w.role, modelId: w.modelId, index });
    if (w.usesMask && entry.caps.mask.supported !== true) throw new RenderPlanError('PLAN_MASK_UNSUPPORTED', { stage: index, modelId: entry.id });
    if (w.usesMask && entry.caps.mask.verified !== true) throw new RenderPlanError('PLAN_MASK_CONVENTION_UNVERIFIED', { stage: index, modelId: entry.id });
    // The same gate function the renderer uses. Throws ImagePathError; never falls back.
    resolveImagePath(env, { pathway, hasMask: w.usesMask, devMock: context.devMock === true, adultAuthorized: context.adultAuthorized === true,
      ...(context.screeningActive !== undefined ? { screeningActive: context.screeningActive } : {}) });
    return Object.freeze({ index, role: w.role, modelId: entry.id, provider: entry.provider, modelRef: entry.modelRef, usesMask: w.usesMask, optional: w.optional, trigger: w.trigger });
  });

  const sum = (pick) => stages.reduce((acc, s) => { const v = pick(getEntry(s.modelId)); return acc === null || v === null || v === undefined ? null : acc + v; }, 0);
  const estimate = Object.freeze({
    usdLow: sum((e) => e.published.usd?.[0]), usdHigh: sum((e) => e.published.usd?.[1]),
    secLow: sum((e) => e.published.sec?.[0]), secHigh: sum((e) => e.published.sec?.[1]),
    basis: 'provider-published figures from the Rendering Model Register; not measured by Telos; null means unpublished'
  });
  return Object.freeze({
    pathway, provider, stages: Object.freeze(stages), maxStages: limit, estimate,
    policy: Object.freeze({ noFallback: true, refusalTerminal: true, intermediatesDelivered: false, autoRetry: false, promptRewrite: false, singleProvider: true })
  });
}
