/**
 * Runware image adapter. Runs ONLY on the trusted backend / background worker.
 *
 * Drop-in sibling of createOpenAIImageAdapter: same render() arguments, same result shape
 * ({ bytes, mime, usage, model, moderation }) plus { costUsd, provider, providerNsfwFlag }.
 * It talks to Runware's documented imageInference task for the OpenAI GPT-Image 2.6 Sunburst model
 * (default model id `openai:gpt-image@2.6-sunburst`). Same model family, different host.
 *
 * Mapping from the OpenAI adapter:
 *  - references   -> inputs.referenceImages (data URIs; Runware accepts 1-16 per request)
 *  - quality      -> settings.quality (low | medium | high)
 *  - moderation   -> settings.moderation ('low' only under exactly the same conditions as the OpenAI adapter)
 *  - size 'WxH'   -> width / height (all existing sizes are multiples of 16 and inside Runware's area limits)
 *  - output       -> PNG, returned as base64 so nothing is fetched from a third-party URL
 *  - cost         -> includeCost:true, so the real per-call USD price comes back (no estimate needed)
 *
 * NOT supported here: masked edits. OpenAI treats transparent mask pixels as the repaint area; Runware's
 * maskImage uses white = edit, so the semantics differ and are not silently translated. A call that carries a
 * mask throws RUNWARE_MASK_UNSUPPORTED; the router in user-do.mjs sends those calls to OpenAI instead.
 *
 * Does NOT bypass any provider content restriction, and never retries with a reworded prompt.
 */
const API_ROOT = 'https://api.runware.ai/v1';
const MAX_REFERENCE_IMAGES = 16;
const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;   // our own cap, tighter than Runware's 50 MB
export const RUNWARE_DEFAULT_MODEL = 'openai:gpt-image@2.6-sunburst';
const REF_MIMES = ['image/png', 'image/jpeg', 'image/webp'];
const QUALITIES = ['low', 'medium', 'high'];

function parseSize(size) {
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(String(size));
  if (!m) throw new Error('INVALID_IMAGE_SIZE');
  const width = Number(m[1]), height = Number(m[2]);
  const area = width * height, ratio = width / height;
  if (width % 16 || height % 16 || area < 655360 || area > 8294400 || ratio < 1 / 3 || ratio > 3) throw new Error('INVALID_IMAGE_SIZE');
  return { width, height };
}

/**
 * Runware error codes (documented at runware.ai/docs/models-api/content-safety and /docs/platform/authentication) mapped to distinct,
 * non-retryable outcomes so a content refusal is never confused with an outage, a bad key, or a flagged-but-delivered result:
 *   invalidApiKey                          -> IMAGE_PROVIDER_AUTH_FAILED
 *   rejectedContent / sensitiveContentDetected -> IMAGE_PROVIDER_REQUEST_BLOCKED  (Runware's own pre-generation check)
 *   invalidProviderContent                 -> IMAGE_PROVIDER_REFUSED_CONTENT      (the underlying model provider refused)
 * Anything else stays IMAGE_PROVIDER_HTTP_<status>. Refusals are never retried and never reworded.
 */
export function classifyRunwareError(errors, status) {
  const code = String(Array.isArray(errors) ? errors[0]?.code ?? '' : '');
  if (code === 'invalidApiKey') return 'IMAGE_PROVIDER_AUTH_FAILED';
  if (code === 'rejectedContent' || code === 'sensitiveContentDetected') return 'IMAGE_PROVIDER_REQUEST_BLOCKED';
  if (code === 'invalidProviderContent') return 'IMAGE_PROVIDER_REFUSED_CONTENT';
  return `IMAGE_PROVIDER_HTTP_${status}`;
}

/**
 * Cost certainty for a failed call, so accounting can tell "nothing was charged" from "we cannot know":
 *  - 'zero'    : Runware documents these as uncharged (pre-generation block, provider moderation refusal) or the request never reached
 *                generation (bad key, any 4xx).
 *  - 'unknown' : the request may have been processed (5xx, timeout, dropped connection, empty or unparsable reply).
 */
export function failureCostKind(label, status) {
  if (label === 'IMAGE_PROVIDER_AUTH_FAILED' || label === 'IMAGE_PROVIDER_REQUEST_BLOCKED' || label === 'IMAGE_PROVIDER_REFUSED_CONTENT') return 'zero';
  return Number.isInteger(status) && status >= 400 && status < 500 ? 'zero' : 'unknown';
}

function providerError(status, diagnostic, errors, meta = {}) {
  const label = classifyRunwareError(errors, status);
  const e = new Error(label);
  e.runware = { taskUUID: meta.taskUUID ?? null, model: meta.model ?? null, providerCode: String((Array.isArray(errors) ? errors[0]?.code : '') ?? '') || null, costKind: failureCostKind(label, status), costUsd: failureCostKind(label, status) === 'zero' ? 0 : null };
  e.status = status;
  e.retryable = label.startsWith('IMAGE_PROVIDER_HTTP_') && (status === 429 || status >= 500);
  e.providerDiagnostic = String(diagnostic ?? '').slice(0, 700);   // private server logs only, never shown to users
  return e;
}

function bytesFromItem(item) {
  if (typeof item?.imageBase64Data === 'string' && item.imageBase64Data.length) return Buffer.from(item.imageBase64Data, 'base64');
  if (typeof item?.imageDataURI === 'string') {
    const comma = item.imageDataURI.indexOf(',');
    if (item.imageDataURI.startsWith('data:') && comma > 0) return Buffer.from(item.imageDataURI.slice(comma + 1), 'base64');
  }
  return null;
}

export function createRunwareImageAdapter({
  apiKey,
  fetchFn = fetch,
  model = RUNWARE_DEFAULT_MODEL,
  allowLowModeration = false,
  timeoutMs = 180000,
  apiRoot = API_ROOT   // overridable only for local mock-server tests
}) {
  if (!apiKey) throw new Error('RUNWARE_API_KEY_REQUIRED_SERVER_SIDE');

  /** Reference format: {bytes: Buffer|Uint8Array, mime:'image/png'|'image/jpeg'|'image/webp'}. Trusted, server-retrieved assets only. */
  return async function render({ prompt, referenceImages = [], surface, quality = 'high', size = '1024x1536', background, mask, moderationMode }) {
    if (!['sfw', 'adult'].includes(surface)) throw new Error('UNTRUSTED_SURFACE');
    if (!prompt || typeof prompt !== 'string') throw new Error('PROMPT_REQUIRED');
    if (mask) throw new Error('RUNWARE_MASK_UNSUPPORTED');
    if (referenceImages.length > MAX_REFERENCE_IMAGES) throw new Error('TOO_MANY_REFERENCES');
    if (!QUALITIES.includes(quality)) throw new Error('INVALID_IMAGE_QUALITY');
    const { width, height } = parseSize(size);

    // Identical rule to the OpenAI adapter: 'low' needs the deployment switch AND (adult surface OR server-snapshotted per-user mode).
    const moderation = allowLowModeration === true && (surface === 'adult' || moderationMode === 'low') ? 'low' : 'auto';

    const refs = referenceImages.map((ref) => {
      if (!REF_MIMES.includes(ref.mime)) throw new Error('UNSUPPORTED_CANON_REFERENCE_FORMAT');
      const bytes = Buffer.from(ref.bytes);
      if (!bytes.length || bytes.length > MAX_REFERENCE_BYTES) throw new Error('CANON_REFERENCE_INVALID_SIZE');
      return `data:${ref.mime};base64,${bytes.toString('base64')}`;
    });

    const task = {
      taskType: 'imageInference',
      taskUUID: crypto.randomUUID(),
      model,
      positivePrompt: prompt,
      width, height,
      outputType: 'base64Data',
      outputFormat: 'PNG',
      numberResults: 1,
      includeCost: true,
      settings: {
        quality,
        moderation,
        ...(background === 'transparent' || background === 'opaque' ? { background } : {})
      },
      ...(refs.length ? { inputs: { referenceImages: refs } } : {})
    };

    const meta = { taskUUID: task.taskUUID, model };
    let response, text;
    try {
      response = await fetchFn(apiRoot, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify([task]),
        signal: AbortSignal.timeout(timeoutMs)
      });
      text = await response.text().catch(() => '');
    } catch (err) {   // sent but no usable answer (timeout, dropped connection): the provider may have processed it, so the cost is UNKNOWN, not zero
      try { err.runware = { ...meta, providerCode: null, costKind: 'unknown', costUsd: null }; } catch { /* frozen error */ }
      throw err;
    }
    let payload = null;
    try { payload = JSON.parse(text); } catch { /* handled below */ }
    if (!response.ok) throw providerError(response.status, text, payload?.errors, meta);   // never return raw provider errors/prompts to end users
    if (!payload) throw providerError(502, 'non-JSON body', undefined, meta);
    if (Array.isArray(payload?.errors) && payload.errors.length) throw providerError(Number(payload.errors[0]?.status) || 400, JSON.stringify(payload.errors), payload.errors, meta);
    const item = Array.isArray(payload?.data) ? payload.data.find((d) => d?.taskUUID === task.taskUUID) ?? payload.data[0] : null;
    const bytes = bytesFromItem(item);
    if (!bytes || !bytes.length) { const e = new Error('IMAGE_PROVIDER_EMPTY_RESULT'); e.runware = { ...meta, providerCode: null, costKind: 'unknown', costUsd: null }; throw e; }
    return {
      taskUUID: task.taskUUID,
      bytes, mime: 'image/png', usage: null,
      costUsd: Number.isFinite(item.cost) ? item.cost : null,
      provider: 'runware', model, moderation,
      providerNsfwFlag: typeof item.NSFWContent === 'boolean' ? item.NSFWContent : null
    };
  };
}
