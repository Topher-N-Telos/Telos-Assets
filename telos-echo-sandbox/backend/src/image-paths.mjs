/**
 * Rendering pathways. Each pathway has its OWN provider setting, so enabling one can never change another.
 *
 *   sfw     every render that is not low-moderation          SFW_IMAGE_PROVIDER      (default: openai)
 *   lowmod  renders that run with low moderation             LOWMOD_IMAGE_PROVIDER   (default: openai)
 *
 * A pathway is chosen from server-side facts only (trusted surface, the per-user moderation mode snapshotted on the job,
 * the deployment switch ECHO_LOW_MODERATION); nothing the browser sends can move a job to another pathway.
 *
 * Rules (each one is tested in test/unit/image-paths.test.mjs):
 *  - Unset means OpenAI, exactly the pre-Runware behavior. Only the literal values "openai" and "runware" are accepted.
 *  - There is NO fallback between providers. A pathway pointed at Runware that cannot run (missing key, masked edit,
 *    bad value) throws a coded error; the job fails, the allotment hold is released, and nothing is sent to OpenAI.
 *  - A pathway pointed at OpenAI never touches the Runware adapter or key, and vice versa.
 *  - lowmod -> runware additionally needs TWO separate adult authorizations, not just a low-moderation setting:
 *      1. deployment: RUNWARE_ADULT_PATH_AUTHORIZED === 'true' (owner sets it only after Runware confirms its moderation review
 *         workflow and the adult experience is authorized; absent = denied), and
 *      2. per user: the job's server-side `adultAuthorized` snapshot (adult-beta allowlist at admission; to be replaced by the
 *         real age-verification result when that exists).
 *    Either one missing is an explicit error; nothing is rendered and nothing is sent to another provider.
 *  - Runware output flagged NSFW by the provider is rejected on the sfw pathway.
 *  - Runware may NOT serve the sfw pathway until a real output screener is registered and selected (safety.mjs OUTPUT_SCREENERS).
 */
import { outputScreeningActive } from './safety.mjs';
import { RUNWARE_DEFAULT_MODEL_ID, isActive, isExcludedId, getEntry, statusOf, qualifiedFor, envAllows, isPlannedOnly } from './render-registry.mjs';

export const PATHWAYS = Object.freeze(['sfw', 'lowmod']);
export const PROVIDERS = Object.freeze(['openai', 'runware']);
export const PATHWAY_VAR = Object.freeze({ sfw: 'SFW_IMAGE_PROVIDER', lowmod: 'LOWMOD_IMAGE_PROVIDER' });

export class ImagePathError extends Error {
  constructor(code, pathway) { super(code); this.code = code; this.pathway = pathway; }
}

/** Same condition the adapters use to decide that moderation is 'low' (so the pathway matches what is actually sent). */
export function pathwayFor({ surface, moderationMode, allowLowModeration }) {
  return allowLowModeration === true && (surface === 'adult' || moderationMode === 'low') ? 'lowmod' : 'sfw';
}

export function providerFor(env, pathway) {
  if (!PATHWAYS.includes(pathway)) throw new ImagePathError('IMAGE_PATH_UNKNOWN', pathway);
  const raw = env?.[PATHWAY_VAR[pathway]];
  if (raw === undefined || raw === null || raw === '') return 'openai';
  if (!PROVIDERS.includes(raw)) throw new ImagePathError('IMAGE_PATH_PROVIDER_INVALID', pathway);
  return raw;
}

/**
 * The gates for ONE provider on ONE pathway. resolveImagePath (below) uses it with the pathway's configured provider; the render
 * planner uses it once per stage, so each stage of a planned multi-provider job is authorized on its own provider's gates.
 * Passing one stage's gates never authorizes another stage. Throws ImagePathError; never falls back.
 */
export function resolveProviderGates(env, { provider, pathway, hasMask = false, maskSupported = false, devMock = false, adultAuthorized = false, screeningActive = outputScreeningActive(env) }) {
  if (!PATHWAYS.includes(pathway)) throw new ImagePathError('IMAGE_PATH_UNKNOWN', pathway);
  if (!PROVIDERS.includes(provider)) throw new ImagePathError('IMAGE_PATH_PROVIDER_INVALID', pathway);
  if (provider === 'runware') {
    if (!env.RUNWARE_API_KEY) throw new ImagePathError('IMAGE_PATH_RUNWARE_KEY_MISSING', pathway);
    if (hasMask && maskSupported !== true) throw new ImagePathError('IMAGE_PATH_RUNWARE_MASK_UNSUPPORTED', pathway);   // only a stage whose registry entry has a verified mask convention may pass maskSupported
    if (pathway === 'sfw' && screeningActive !== true) throw new ImagePathError('IMAGE_PATH_RUNWARE_SFW_SCREENING_REQUIRED', pathway);
    if (pathway === 'lowmod') {
      if (env.RUNWARE_ADULT_PATH_AUTHORIZED !== 'true') throw new ImagePathError('IMAGE_PATH_RUNWARE_ADULT_NOT_AUTHORIZED', pathway);
      if (adultAuthorized !== true) throw new ImagePathError('IMAGE_PATH_USER_ADULT_NOT_AUTHORIZED', pathway);
    }
  } else if (!env.OPENAI_API_KEY && !devMock) {
    throw new ImagePathError('OPENAI_KEY_MISSING', pathway);
  }
  return { pathway, provider };
}

/** Everything that can be known before any provider is called. Throws ImagePathError; never falls back. */
export function resolveImagePath(env, { pathway, hasMask = false, devMock = false, adultAuthorized = false, screeningActive = outputScreeningActive(env) }) {
  const provider = providerFor(env, pathway);
  return resolveProviderGates(env, { provider, pathway, hasMask, devMock, adultAuthorized, screeningActive });
}

/**
 * Providers a PLANNED job may use on a pathway. Unset = only the pathway's own provider (so nothing changes until the owner opts in).
 * Setting SFW_STAGE_PROVIDERS / LOWMOD_STAGE_PROVIDERS (comma list of openai, runware) lets planned stages span providers; the
 * pathway's own provider always comes first. This is planning-time authorization, not fallback: nothing here is consulted after a
 * failure or refusal.
 */
export const PATHWAY_STAGE_VAR = Object.freeze({ sfw: 'SFW_STAGE_PROVIDERS', lowmod: 'LOWMOD_STAGE_PROVIDERS' });
export function stageProvidersFor(env, pathway) {
  const primary = providerFor(env, pathway);
  const raw = env?.[PATHWAY_STAGE_VAR[pathway]];
  if (raw === undefined || raw === null || raw === '') return [primary];
  const listed = String(raw).split(',').map((x) => x.trim()).filter(Boolean);
  if (!listed.length || listed.some((x) => !PROVIDERS.includes(x))) throw new ImagePathError('IMAGE_PATH_STAGE_PROVIDERS_INVALID', pathway);
  return [...new Set([primary, ...listed])];
}

/**
 * Build the renderer for one call. `factories` = { openai(opts), runware(opts) } (the real adapter constructors in production,
 * fakes in tests). Only the chosen provider's factory is ever invoked.
 */
export function selectRenderer(env, args, { factories, devMock = false, openaiModel, quality, size, moderationMode, adultAuthorized = false, screeningActive = outputScreeningActive(env), runwareOptions = {} }) {
  const allowLowModeration = env.ECHO_LOW_MODERATION !== 'false';
  const pathway = pathwayFor({ surface: args.surface, moderationMode, allowLowModeration });
  const { provider } = resolveImagePath(env, { pathway, hasMask: !!args.mask, devMock, adultAuthorized, screeningActive });
  if (provider === 'runware') {
    // Registry guard: a Runware model must be ACTIVE in the render registry. RUNWARE_MODEL can no longer point a pathway at an
    // unqualified, held or excluded (FLUX and derivatives) model. Unset still means the existing default, so behavior is unchanged.
    const modelId = env.RUNWARE_MODEL || RUNWARE_DEFAULT_MODEL_ID;
    if (isExcludedId(`runware/${modelId}`) || isExcludedId(modelId)) throw new ImagePathError('IMAGE_PATH_MODEL_EXCLUDED', pathway);
    if (!isActive(`runware/${modelId}`) || isPlannedOnly(getEntry(`runware/${modelId}`))) throw new ImagePathError('IMAGE_PATH_MODEL_NOT_ACTIVE', pathway);   // a planned-only specialist is never a pathway default
  }
  const render = provider === 'runware'
    ? factories.runware({
        apiKey: env.RUNWARE_API_KEY, allowLowModeration,
        ...(env.RUNWARE_MODEL ? { model: env.RUNWARE_MODEL } : {}),
        ...runwareOptions,   // durable task store + timing knobs; never reaches the OpenAI factory
        ...(devMock && env.RUNWARE_API_BASE ? { apiRoot: env.RUNWARE_API_BASE } : {})
      })
    : factories.openai({
        apiKey: env.OPENAI_API_KEY || (devMock ? 'mock-key' : undefined), model: openaiModel, allowLowModeration,
        ...(devMock ? { apiRoot: env.OPENAI_API_BASE } : {})
      });
  const call = async (a) => {
    const result = await render({ ...a, quality, size: a.size || size, moderationMode });
    if (provider === 'runware' && pathway === 'sfw' && result?.providerNsfwFlag === true) {
      // The output was generated and billed, then withheld. Carry the price (or its absence) so the ledger can book it; bytes are dropped here.
      const e = new Error('IMAGE_PROVIDER_CONTENT_FLAGGED');
      const known = Number.isFinite(result.costUsd);
      e.runware = { taskUUID: result.taskUUID ?? null, model: result.model ?? null, providerCode: null, costKind: known ? 'billed' : 'unknown', costUsd: known ? result.costUsd : null };
      throw e;
    }
    return result;
  };
  return { pathway, provider, render, call };
}

/**
 * EXECUTION-time authorization of one planned stage. The planner authorized the stage when the job was planned; nothing carries over
 * from that moment. Before every stage actually runs, this re-checks, with the current environment: the stage's own provider gates on
 * the job's pathway, and that the stage's model is still ACTIVE in the render registry and qualified for the stage's role (so a model
 * deactivated, or a gate closed, between planning and execution stops the job). Never falls back to another model or provider.
 */
export function authorizeStage(env, { stage, pathway, hasMask = false, maskConvention = 'transparent-repaints', devMock = false, adultAuthorized = false, screeningActive = outputScreeningActive(env) }) {
  if (!stage || !stage.modelId || !stage.provider) throw new ImagePathError('IMAGE_PATH_STAGE_INVALID', pathway);
  const entry = getEntry(stage.modelId);
  if (!entry || entry.provider !== stage.provider) throw new ImagePathError('IMAGE_PATH_MODEL_NOT_ACTIVE', pathway);
  if (isExcludedId(stage.modelId) || statusOf(entry) === 'excluded') throw new ImagePathError('IMAGE_PATH_MODEL_EXCLUDED', pathway);
  if (!isActive(stage.modelId) || !qualifiedFor(entry, stage.role)) throw new ImagePathError('IMAGE_PATH_MODEL_NOT_ACTIVE', pathway);
  if (!envAllows(env, entry)) throw new ImagePathError('IMAGE_PATH_MODEL_NOT_ACTIVE', pathway);
  if (hasMask && !(entry.caps.mask.supported === true && entry.caps.mask.verified === true)) throw new ImagePathError('IMAGE_PATH_MASK_UNSUPPORTED', pathway);
  if (hasMask && entry.caps.mask.convention !== maskConvention) throw new ImagePathError('IMAGE_PATH_MASK_CONVENTION_MISMATCH', pathway);   // a mask is only ever given to a model that reads that convention
  if (!stageProvidersFor(env, pathway).includes(stage.provider)) throw new ImagePathError('IMAGE_PATH_PROVIDER_NOT_AUTHORIZED', pathway);
  resolveProviderGates(env, { provider: stage.provider, pathway, hasMask, maskSupported: hasMask && entry.caps.mask.supported === true && entry.caps.mask.verified === true, devMock, adultAuthorized, screeningActive });
  return { entry, pathway, provider: stage.provider };
}

/** Build the renderer for an already-authorized stage: the stage's own provider and model, nothing inferred from the pathway default. */
export function buildStageRenderer(env, stage, { factories, devMock = false, quality, size, moderationMode, runwareOptions = {} }) {
  const allowLowModeration = env.ECHO_LOW_MODERATION !== 'false';
  const entry = getEntry(stage.modelId);
  const render = stage.provider === 'runware'
    ? factories.runware({ apiKey: env.RUNWARE_API_KEY, allowLowModeration, model: entry.modelRef, ...(entry.profile ? { profile: entry.profile } : {}), ...runwareOptions, ...(devMock && env.RUNWARE_API_BASE ? { apiRoot: env.RUNWARE_API_BASE } : {}) })
    : factories.openai({ apiKey: env.OPENAI_API_KEY || (devMock ? 'mock-key' : undefined), model: entry.modelRef, allowLowModeration, ...(devMock ? { apiRoot: env.OPENAI_API_BASE } : {}) });
  return async (a) => {
    const result = await render({ ...a, quality, size: a.size || size, moderationMode });
    if (stage.provider === 'runware' && result?.providerNsfwFlag === true) {   // same rule as selectRenderer: generated and billed, then withheld
      const e = new Error('IMAGE_PROVIDER_CONTENT_FLAGGED');
      const known = Number.isFinite(result.costUsd);
      e.runware = { taskUUID: result.taskUUID ?? null, model: result.model ?? null, providerCode: null, costKind: known ? 'billed' : 'unknown', costUsd: known ? result.costUsd : null };
      throw e;
    }
    return result;
  };
}
