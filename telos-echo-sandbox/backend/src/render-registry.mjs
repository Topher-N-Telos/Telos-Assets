/**
 * Render registry: which models exist, what each one can be used for, and which of them may run.
 *
 * THREE separate questions, kept apart on purpose:
 *   1. INVENTORY   what is known about a model (src/render-inventory.mjs, generated from the Rendering Model Register v0.6).
 *                  Research evidence only. Role codes say a mechanism is documented, never that it works well or is permitted.
 *   2. STATUS      excluded | held | not_live | research | active (derived below, fail closed).
 *   3. ACTIVATION  the ONLY way a model becomes active is an entry in ACTIVATIONS in this file, with a qualification record,
 *                  a request profile (an adapter that knows how to call it), and a listed set of roles it is qualified for.
 *                  No environment variable, request field or inventory edit can activate a model.
 *
 * Standing rules enforced here (each pinned by test/unit/render-registry.test.mjs):
 *  - Black Forest Labs / FLUX is excluded, derivatives included. Matching is by inventory flag AND by identifier (any "flux" in the
 *    id or name, any bfl: prefix), so an id that was never inventoried is still caught. Excluded is terminal: nothing activates it.
 *  - The Exactly Illustrative training model is held (no training authorized). Models not live in the index are not selectable.
 *  - Gemini (Nano Banana) and every other candidate is a research candidate with no adapter, so it cannot run.
 *  - Today exactly two models are active: the existing OpenAI default and the existing Runware default (the same model family).
 *    Their behaviour is unchanged; the registry only describes them.
 *  - Activation is checked when this module loads. A bad activation throws at import, so a bad build cannot start.
 *
 * Roles (ten, from the register): scene, identity, multi_character, regional_edit, lora_inference, lora_training, style,
 * pose_control, asset_isolation, enhancement. A model may be a specialist in some and absent from others.
 */
import { INVENTORY, INVENTORY_SOURCE } from './render-inventory.mjs';

export { INVENTORY_SOURCE };
export const ROLES = Object.freeze(['scene', 'identity', 'multi_character', 'regional_edit', 'lora_inference', 'lora_training', 'style', 'pose_control', 'asset_isolation', 'enhancement']);
export const ROLE_INDEX = Object.freeze(Object.fromEntries(ROLES.map((r, i) => [r, i])));
export const ROLE_CODE_STRENGTH = Object.freeze({ D: 3, C: 2, S: 1, U: 0 });
export const STATUSES = Object.freeze(['active', 'research', 'not_live', 'held', 'excluded']);

/** Must equal RUNWARE_DEFAULT_MODEL in src/runware-image-api.mjs (a test pins this). */
export const RUNWARE_DEFAULT_MODEL_ID = 'openai:gpt-image@2.6-sunburst';
export const OPENAI_DEFAULT_MODEL_ID = 'gpt-image-2.6-sunburst';

/** Black Forest Labs / FLUX and any derivative, by identifier. Deliberately broad: a false positive only keeps a model inactive. */
const FLUX_PATTERN = /flux/i;
export function isExcludedFamily({ id = '', air = '', name = '' } = {}) {
  return /^bfl:/i.test(air) || /(^|\/)bfl:/i.test(id) || FLUX_PATTERN.test(`${id} ${air} ${name}`);
}

const MASK_UNVERIFIED = Object.freeze({ supported: 'unverified', convention: 'unverified', verified: false });
const MASK_NONE = Object.freeze({ supported: false, convention: null, verified: false });

function fromInventory(e) {
  const hasMask = e.edit && e.edit.includes('A');
  return {
    id: `runware/${e.air}`, provider: 'runware', modelRef: e.air, name: e.name,
    kind: e.kind, listed: e.listed, task: e.task, roles: e.roles, edit: e.edit,
    caps: { maxReferences: null, mask: hasMask ? MASK_UNVERIFIED : MASK_NONE },
    published: { usd: e.usd, sec: e.sec }, source: 'inventory', profile: null,
    inventoryExcluded: e.excluded === true, inventoryHeld: e.held === true
  };
}

const findInventory = (air) => INVENTORY.find((e) => e.air === air);
const baselineRunware = findInventory(RUNWARE_DEFAULT_MODEL_ID);

/**
 * Hand-authored entries. Role strings are the EFFECTIVE capability of the code that exists today, not the research code:
 *  - OpenAI direct: references up to 16 and a server-built mask (transparent pixels are repainted) are implemented and tested.
 *  - Runware baseline: references yes; masks are refused by the adapter (white = edit there, so semantics differ), so no regional edit.
 */
const HAND_AUTHORED = [
  {
    id: `openai/${OPENAI_DEFAULT_MODEL_ID}`, provider: 'openai', modelRef: OPENAI_DEFAULT_MODEL_ID, name: 'GPT-Image 2.6 Sunburst (OpenAI direct)',
    kind: 'model', listed: 'live', task: 'imageInference', roles: 'DDDD--U-D-', edit: 'AB',
    caps: { maxReferences: 16, mask: Object.freeze({ supported: true, convention: 'transparent-repaints', verified: true }) },
    published: { usd: baselineRunware?.usd ?? [null, null], sec: baselineRunware?.sec ?? [null, null] }, source: 'baseline', profile: 'openai-images-v1',
    inventoryExcluded: false, inventoryHeld: false
  },
  {
    ...fromInventory(baselineRunware),
    roles: 'DDD---U---', edit: null,
    caps: { maxReferences: 16, mask: Object.freeze({ supported: false, convention: null, verified: true }) },
    source: 'baseline', profile: 'runware-gpt-image-2.6-v1'
  },
  {
    // Master 23.1 names Gemini Nano Banana Pro (Google direct) for surgical edits. Kept as a research candidate: no adapter, no profile.
    id: 'google/gemini-nano-banana-pro', provider: 'google', modelRef: 'gemini-nano-banana-pro', name: 'Gemini Nano Banana Pro (Google direct)',
    kind: 'model', listed: 'live', task: 'imageInference', roles: 'DDUD--U---', edit: 'AB',
    caps: { maxReferences: null, mask: MASK_UNVERIFIED },
    published: { usd: [null, null], sec: [null, null] }, source: 'candidate', profile: null,
    inventoryExcluded: false, inventoryHeld: false
  }
];

/**
 * Juggernaut Z (RunDiffusion, Z-Image Base fine-tune), the single specialist under live qualification for REGIONAL EDITS only.
 * Mask convention is Runware's own: white = edit, black = keep (declared per request, never translated). `published` is the cost range for the
 * ONE request shape this profile sends (1024x1536, 28 steps): Runware's measured prices are $0.01092 (1024x1024, 20 steps) and $0.01794
 * (1024x1024, 35 steps) and an inpaint example at 768x1024 of $0.00962. The upper figure below is Telos's own extrapolation to 1024x1536 at 28 steps
 * (about $0.022), rounded up; the real per-call price comes back from the provider (includeCost) and is what gets booked.
 */
const juggernaut = findInventory('rundiffusion:200@100');
const JUGGERNAUT_Z = juggernaut && {
  ...fromInventory(juggernaut),
  roles: juggernaut.roles, edit: 'A',
  caps: { maxReferences: 1, mask: Object.freeze({ supported: true, convention: 'white-edit', verified: true }) },
  published: { usd: [0.0096, 0.0225], sec: [10, 40] },
  source: 'qualification', profile: 'runware-juggernaut-z-inpaint-v1'
};
if (!JUGGERNAUT_Z) throw new Error('RENDER_REGISTRY_JUGGERNAUT_Z_MISSING_FROM_INVENTORY');
HAND_AUTHORED.push(JUGGERNAUT_Z);

const HAND_IDS = new Set(HAND_AUTHORED.map((e) => e.id));
const ENTRIES = Object.freeze([
  ...HAND_AUTHORED,
  ...INVENTORY.map(fromInventory).filter((e) => !HAND_IDS.has(e.id))
].map((e) => Object.freeze(e)));
const BY_ID = new Map(ENTRIES.map((e) => [e.id, e]));
if (BY_ID.size !== ENTRIES.length) throw new Error('RENDER_REGISTRY_DUPLICATE_ID');

/**
 * Qualification records. The only way to activate a model. A record needs: roles it is qualified for (a subset of what the entry can
 * do), the evidence for it, and who approved it. Adding an entry here without a request profile throws at load.
 */
export const ACTIVATIONS = Object.freeze({
  [`runware/${JUGGERNAUT_Z.modelRef}`]: Object.freeze({
    qualifiedFor: Object.freeze(['regional_edit']),
    basis: 'Live qualification of one specialist for non-explicit regional edits, SFW pathway, planned stages only (Chris, 2026-12-17). Not qualified for any other role, pathway or use; no production, adult or commercial clearance.',
    approvedBy: 'owner',
    plannedOnly: true,                       // never selected as a pathway default (selectRenderer refuses it)
    envAllowlist: 'RENDER_STAGING_MODELS'    // runs only where this variable names the model; production never sets it
  }),
  [`openai/${OPENAI_DEFAULT_MODEL_ID}`]: Object.freeze({
    qualifiedFor: Object.freeze(['scene', 'identity', 'multi_character', 'regional_edit', 'style', 'asset_isolation']),
    basis: 'Production baseline: the existing OpenAI SFW pipeline (Master 23.1 lead model; Pass A adapter, 42 end-to-end tests).', approvedBy: 'owner'
  }),
  [`runware/${RUNWARE_DEFAULT_MODEL_ID}`]: Object.freeze({
    qualifiedFor: Object.freeze(['scene', 'identity', 'multi_character', 'style']),
    basis: 'Existing Runware adapter default (same model family as the OpenAI baseline); staging only, gated by the sfw screening and adult locks.', approvedBy: 'owner'
  })
});

/** Status of an entry WITHOUT considering activation. Fail closed: the first matching rule wins. */
export function baseStatus(e) {
  if (e.inventoryExcluded || isExcludedFamily({ id: e.id, air: e.modelRef, name: e.name })) return 'excluded';
  if (e.inventoryHeld) return 'held';
  if (e.listed !== 'live') return 'not_live';
  return 'research';
}

// Load-time validation of every activation (fail closed).
for (const [id, a] of Object.entries(ACTIVATIONS)) {
  const e = BY_ID.get(id);
  if (!e) throw new Error(`RENDER_REGISTRY_ACTIVATION_UNKNOWN_MODEL:${id}`);
  if (baseStatus(e) !== 'research') throw new Error(`RENDER_REGISTRY_ACTIVATION_NOT_ELIGIBLE:${id}:${baseStatus(e)}`);
  if (e.kind !== 'model') throw new Error(`RENDER_REGISTRY_ACTIVATION_NOT_A_CONCRETE_MODEL:${id}`);
  if (!e.profile) throw new Error(`RENDER_REGISTRY_ACTIVATION_NO_REQUEST_PROFILE:${id}`);
  if (!a.basis || !a.approvedBy || !Array.isArray(a.qualifiedFor) || !a.qualifiedFor.length) throw new Error(`RENDER_REGISTRY_ACTIVATION_INCOMPLETE:${id}`);
  for (const r of a.qualifiedFor) {
    if (!(r in ROLE_INDEX)) throw new Error(`RENDER_REGISTRY_ACTIVATION_UNKNOWN_ROLE:${id}:${r}`);
    if (!ROLE_CODE_STRENGTH.hasOwnProperty(roleCode(e, r))) throw new Error(`RENDER_REGISTRY_ACTIVATION_ROLE_NOT_SUPPORTED:${id}:${r}`);
  }
}

export function roleCode(entry, role) {
  if (!(role in ROLE_INDEX)) throw new RangeError('UNKNOWN_ROLE');
  return entry.roles[ROLE_INDEX[role]];
}
export const getEntry = (id) => BY_ID.get(id) ?? null;
/** An activation with an envAllowlist runs only where that variable (comma-separated model ids) names the model. Unset or absent = not allowed. */
export function envAllows(env, entry) {
  const a = ACTIVATIONS[entry?.id];
  if (!a) return false;
  if (!a.envAllowlist) return true;
  return String(env?.[a.envAllowlist] ?? '').split(',').map((x) => x.trim()).filter(Boolean).includes(entry.id);
}
export const isPlannedOnly = (entry) => ACTIVATIONS[entry?.id]?.plannedOnly === true;
export const statusOf = (entry) => (ACTIVATIONS[entry.id] ? 'active' : baseStatus(entry));
export const isActive = (id) => { const e = BY_ID.get(id); return !!e && statusOf(e) === 'active'; };
export const isExcludedId = (id) => { const e = BY_ID.get(id); return e ? baseStatus(e) === 'excluded' : isExcludedFamily({ id }); };

/** True only if the entry is active AND qualified for the role. */
export function qualifiedFor(entry, role) {
  const a = ACTIVATIONS[entry.id];
  return !!a && a.qualifiedFor.includes(role);
}

/** Entries that could do a role, best evidence first. Excluded and held models are never returned. Does not imply they may run. */
export function candidatesFor(role, { provider = null, includeNotLive = false, requireMask = false, activeOnly = false } = {}) {
  if (!(role in ROLE_INDEX)) throw new RangeError('UNKNOWN_ROLE');
  const out = [];
  for (const e of ENTRIES) {
    const s = statusOf(e);
    if (s === 'excluded' || s === 'held') continue;
    if (s === 'not_live' && !includeNotLive) continue;
    if (e.kind !== 'model') continue;
    if (provider && e.provider !== provider) continue;
    if (activeOnly && s !== 'active') continue;
    if (activeOnly && !qualifiedFor(e, role)) continue;
    const code = roleCode(e, role);
    if (!(code in ROLE_CODE_STRENGTH)) continue;
    if (requireMask && e.caps.mask.supported === false) continue;
    out.push({ entry: e, status: s, code });
  }
  const cost = (x) => x.entry.published.usd?.[0] ?? Infinity;
  return out.sort((a, b) => (ROLE_CODE_STRENGTH[b.code] - ROLE_CODE_STRENGTH[a.code]) || (cost(a) - cost(b)) || a.entry.name.localeCompare(b.entry.name));
}

/** The active model for a provider and role (what a job runs). Null if none: a missing model is an error, never a silent substitute. */
export function activeModelFor(provider, role, env = {}) {
  return candidatesFor(role, { provider, activeOnly: true }).find((c) => envAllows(env, c.entry))?.entry ?? null;
}

/** Summary used by tests and the owner view: counts by status. */
export function registrySummary() {
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const e of ENTRIES) counts[statusOf(e)] += 1;
  return { total: ENTRIES.length, counts, activeIds: ENTRIES.filter((e) => statusOf(e) === 'active').map((e) => e.id), inventory: INVENTORY_SOURCE };
}
export const allEntries = () => ENTRIES;
