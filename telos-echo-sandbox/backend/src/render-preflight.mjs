// Local admission checks shared with the read-only owner qualification status.
// No network or inference calls here; no model authorization or budget changes.
import { getEntry } from './render-registry.mjs';

export const QUALIFICATION_ID = 'render-qual-nova-shoes-v1';
export const QUALIFICATION_REQUEST = Object.freeze({
  pathway: 'sfw', role: 'regional_edit', modelId: 'runware/rundiffusion:200@100', usesMask: true
});

export function reservationUsd(plan, cfg) {
  return Math.round(plan.stages.reduce((sum, st) =>
    sum + Math.max(getEntry(st.modelId)?.published?.usd?.[1] ?? 0, cfg.estUsdPerCall), 0) * 10000) / 10000;
}

// A selected screener is not proof that its credentials are configured.
// Reject this known failure before reserving money for a Runware SFW call.
export function missingScreeningCredential(env, plan) {
  return plan.pathway === 'sfw' && plan.stages.some(s => s.provider === 'runware')
    && env.OUTPUT_SCREENING_PROVIDER === 'openai-moderation'
    && !String(env.OPENAI_API_KEY ?? '').trim();
}

export function localBudgetBlock(summary, reserve) {
  if (summary.paused) return 'GENERATION_PAUSED';
  if (summary.usdToday + reserve > summary.caps.usdPerDay) return 'DAILY_USD_CAP';
  if (summary.usdMonth + reserve > summary.caps.usdPerMonth) return 'MONTHLY_USD_CAP';
  return null;
}
