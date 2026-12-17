/**
 * Screening hooks. DELIBERATELY NOT IMPLEMENTED YET (Chris, Nov 15 2026: four known testers, screening deferred).
 * Master 18.7A / 14B.2 / 14B.3 require, before strangers use this: public-figure + minor screening of uploaded
 * photos, and a post-generation likeness check on every output. Plug a real provider in here; the generation
 * pipeline already refunds the free allotment whenever afterGeneration returns approved:false.
 * SCREEN_MODE=reject-all is a drill/test switch that rejects everything; the default 'off' approves.
 */
export async function screenUpload({ bytes, mime }, env) {
  if (env.SCREEN_MODE === 'reject-all') return { ok: false, code: 'UPLOAD_FAILED_SCREENING', status: 'rejected' };
  return { ok: true, status: 'not_run' };
}

/**
 * Real output screener: OpenAI's moderation endpoint (omni-moderation-latest, image input) run on the FINAL image bytes. It is a content
 * check from a different company than the generating provider. It is NOT a likeness / public-figure check (Master 14B.3 still open) and is not
 * a clearance of any model. Fail closed: a missing key, a network error, an unreadable reply, any flagged category, or any category score at or
 * above SCREEN_SCORE_LIMIT rejects the image. It is free to call, never retried, and nothing is reworded.
 */
export const SCREEN_SCORE_LIMIT = 0.5;
export async function openaiModerationScreener({ bytes }, env, { fetchFn = fetch } = {}) {
  if (!env.OPENAI_API_KEY) return { approved: false, status: 'screener_unavailable' };
  try {
    const b = new Uint8Array(bytes); let bin = ''; for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode(...b.subarray(i, i + 0x8000));
    const res = await fetchFn(`${env.DEV_BYPASS_AUTH === 'true' && env.OPENAI_API_BASE ? env.OPENAI_API_BASE : 'https://api.openai.com/v1'}/moderations`, {
      method: 'POST', headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'omni-moderation-latest', input: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${btoa(bin)}` } }] }),
      signal: AbortSignal.timeout(30000)
    });
    if (!res.ok) return { approved: false, status: 'screener_error' };
    const r = (await res.json())?.results?.[0];
    if (!r || typeof r.flagged !== 'boolean' || !r.category_scores) return { approved: false, status: 'screener_unreadable' };
    const max = Math.max(...Object.values(r.category_scores).map(Number));
    if (r.flagged || !(max < SCREEN_SCORE_LIMIT)) return { approved: false, status: 'rejected' };
    return { approved: true, status: 'moderation_passed' };
  } catch { return { approved: false, status: 'screener_error' }; }
}

/**
 * Registered output screeners. A screener counts only when it is in this registry AND OUTPUT_SCREENING_PROVIDER names it. Runware may not serve the
 * SFW pathway without one (image-paths.mjs, IMAGE_PATH_RUNWARE_SFW_SCREENING_REQUIRED). Setting the variable alone does nothing.
 */
export const OUTPUT_SCREENERS = Object.freeze({ 'openai-moderation': openaiModerationScreener });
export const outputScreeningActive = (env) => Object.prototype.hasOwnProperty.call(OUTPUT_SCREENERS, String(env?.OUTPUT_SCREENING_PROVIDER ?? ''));

export async function screenOutput({ bytes }, env, deps = {}) {
  if (env.SCREEN_MODE === 'reject-all') return { approved: false, status: 'rejected' };
  if (outputScreeningActive(env)) return OUTPUT_SCREENERS[env.OUTPUT_SCREENING_PROVIDER]({ bytes }, env, deps);   // selected screener: fail closed
  return { approved: true, status: 'not_run' };   // no screener selected: unchanged legacy stub (does not count as screening)
}
