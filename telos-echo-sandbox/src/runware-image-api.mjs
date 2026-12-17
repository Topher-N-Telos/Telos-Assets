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
 *
 * DURABLE ASYNC MODE (when a `taskStore` is supplied; the Durable Object always supplies one, bare unit tests may not):
 *  - The provider task UUID is written to the store BEFORE the request is sent and is the only identity ever used for that task key.
 *  - The request is sent once, with deliveryMethod "async" (immediate acknowledgment), and the result is then fetched with the documented
 *    `getResponse` task. A timeout, a dropped connection, a Worker restart or a late completion never causes a second inference request:
 *    the stored UUID is simply polled again (a repeated send of the same UUID would in any case be refused by Runware with conflictTaskUUID).
 *  - If the outcome of the send itself is unknown, the task is polled; if the provider never knows it, it is declared unrecoverable
 *    (cost UNKNOWN, never zero) after a grace period. It is never silently re-submitted.
 *  - No automatic retries, no prompt rewriting after refusals, no provider fallback (all unchanged).
 *  - Records submit/ack/total latency, poll count, provider-reported cost, and the SHA-256 of the DECODED provider bytes, so delivery can be
 *    verified byte-for-byte against what the provider returned.
 */
const API_ROOT = 'https://api.runware.ai/v1';
const MAX_REFERENCE_IMAGES = 16;
const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;   // our own cap, tighter than Runware's 50 MB
export const RUNWARE_DEFAULT_MODEL = 'openai:gpt-image@2.6-sunburst';
const REF_MIMES = ['image/png', 'image/jpeg', 'image/webp'];
const QUALITIES = ['low', 'medium', 'high'];
/**
 * Request profiles for specialist inpaint models (white = edit). Parameters are the documented ones for the model (runware.ai/docs/models):
 * steps 1-50, CFGScale 0-20, strength 0-1 (needs inputs.seedImage), maskMargin 32-128. Fixed here so a job cannot choose them.
 */
export const INPAINT_PROFILES = Object.freeze({
  'runware-juggernaut-z-inpaint-v1': Object.freeze({ params: Object.freeze({ steps: 28, CFGScale: 6, strength: 0.9, maskMargin: 64 }) })
});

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
const UNCHARGED_LABELS = ['IMAGE_PROVIDER_AUTH_FAILED', 'IMAGE_PROVIDER_REQUEST_BLOCKED', 'IMAGE_PROVIDER_REFUSED_CONTENT'];
export function failureCostKind(label, status) {
  if (label === 'IMAGE_PROVIDER_AUTH_FAILED' || label === 'IMAGE_PROVIDER_REQUEST_BLOCKED' || label === 'IMAGE_PROVIDER_REFUSED_CONTENT') return 'zero';
  return Number.isInteger(status) && status >= 400 && status < 500 ? 'zero' : 'unknown';
}

function providerError(status, diagnostic, errors, meta = {}) {
  const label = classifyRunwareError(errors, status);
  const e = new Error(label);
  const costKind = meta.costKind ?? failureCostKind(label, status);
  e.runware = { taskUUID: meta.taskUUID ?? null, model: meta.model ?? null, providerCode: String((Array.isArray(errors) ? errors[0]?.code : '') ?? '') || null, costKind, costUsd: costKind === 'zero' ? 0 : null };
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


const sha256Hex = async (bytes) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NOT_FOUND = /not.?found|unknown.?task|no.?such.?task/i;

/** Task still unresolved: NOT a failure. The job stays parked and the same task UUID is polled again later. Nothing is billed or booked yet. */
function pendingError(meta, label = 'IMAGE_PROVIDER_TASK_PENDING') {
  const e = new Error(label);
  e.pending = true; e.retryable = false;
  e.runware = { taskUUID: meta.taskUUID ?? null, model: meta.model ?? null, providerCode: null, costKind: 'pending', costUsd: null };
  return e;
}
function unrecoverableError(meta) {
  const e = new Error('IMAGE_PROVIDER_TASK_UNRECOVERABLE');
  e.retryable = false;
  e.runware = { taskUUID: meta.taskUUID ?? null, model: meta.model ?? null, providerCode: null, costKind: 'unknown', costUsd: null };
  return e;
}
/** Rebuild the original terminal failure from the stored row (so a redo of an already-failed task never calls the provider again). */
function failureFromRow(row, meta) {
  const e = new Error(row.failureLabel || 'IMAGE_PROVIDER_FAILED');
  e.retryable = false;
  e.runware = { ...meta, providerCode: row.providerCode ?? null, costKind: row.costKind ?? 'unknown', costUsd: row.costKind === 'zero' ? 0 : Number.isFinite(row.costUsd) ? row.costUsd : null };
  return e;
}

export function createRunwareImageAdapter({
  apiKey,
  fetchFn = fetch,
  model = RUNWARE_DEFAULT_MODEL,
  allowLowModeration = false,
  timeoutMs = 180000,
  apiRoot = API_ROOT,   // overridable only for local mock-server tests
  profile = 'runware-gpt-image-2.6-v1',   // request profile: how this model is called (see INPAINT_PROFILES); the registry names it, nothing else selects it
  taskStore = null,     // durable async mode (see header); null = legacy single synchronous request
  submitTimeoutMs = 30000, pollTimeoutMs = 30000,
  pollInitialMs = 1500, pollMaxMs = 10000,
  maxWaitMs = 600000,         // longest one invocation keeps polling before parking the job (must stay under the Durable Object alarm limit)
  resumeDelayMs = 30000,      // when a parked task is looked at again
  maxTaskAgeMs = 1800000,     // a task still unresolved after this long is declared unrecoverable (cost UNKNOWN)
  notFoundGraceMs = 90000,    // how long the provider may say "unknown task" before an in-doubt submission is declared unrecoverable
  leaseMs = 60000,
  now = () => Date.now(), sleep = realSleep
}) {
  if (!apiKey) throw new Error('RUNWARE_API_KEY_REQUIRED_SERVER_SIDE');

  const post = async (body, timeout) => {
    const response = await fetchFn(apiRoot, { method: 'POST', headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
    const text = await response.text().catch(() => '');
    let payload = null; try { payload = JSON.parse(text); } catch { /* handled by callers */ }
    return { response, text, payload };
  };

  async function succeed({ item, meta, bytes }) {
    const costKnown = Number.isFinite(item.cost);
    const providerSha256 = await sha256Hex(bytes);
    taskStore.markSucceeded({ costKind: costKnown ? 'billed' : 'unknown', costUsd: costKnown ? item.cost : null, providerSha256, providerBytes: bytes.length, now: now() });
    const t = taskStore.get();
    return {
      taskUUID: meta.taskUUID, bytes, mime: 'image/png', usage: null, costUsd: costKnown ? item.cost : null,
      provider: 'runware', model: meta.model, moderation: meta.moderation,
      providerNsfwFlag: typeof item.NSFWContent === 'boolean' ? item.NSFWContent : null,
      providerSha256, providerBytes: bytes.length,
      latencyMs: t?.submitStartedAt ? now() - t.submitStartedAt : null, pollCount: t?.pollCount ?? 0
    };
  }

  async function durableRender({ task, model, moderation, fingerprint }) {
    // Task identity: an existing row ALWAYS wins over the UUID generated for this call.
    const row = taskStore.prepare({ taskUUID: task.taskUUID, model, fingerprint, now: now() });
    const taskUUID = row.taskUUID;
    const meta = { taskUUID, model, moderation };
    if (row.state === 'failed') throw failureFromRow(row, meta);
    if (row.state === 'unrecoverable') throw unrecoverableError(meta);
    if (!taskStore.acquireLease({ now: now(), ms: leaseMs })) throw pendingError(meta, 'IMAGE_PROVIDER_TASK_BUSY');   // another invocation is polling this task
    try {
      if (row.state === 'prepared') {
        taskStore.markSubmitting({ now: now() });   // write-ahead: from here on, the send's outcome is "unknown" until we hear otherwise
        let sent;
        try { sent = await post([{ ...task, taskUUID, deliveryMethod: 'async' }], submitTimeoutMs); }
        catch { sent = null; }   // timeout / dropped connection: do NOT resubmit; the stored UUID is polled below
        if (sent) {
          const { response, text, payload } = sent;
          const errs = Array.isArray(payload?.errors) ? payload.errors : [];
          const code = String(errs[0]?.code ?? '');
          if (code === 'conflictTaskUUID') taskStore.markQueued({ now: now() });          // the provider already has this UUID: exactly what we want
          else if (errs.length || !response.ok) {
            const status = Number(errs[0]?.status) || response.status;
            const e = providerError(status, errs.length ? JSON.stringify(errs) : text, errs, meta);
            if (e.runware.costKind === 'zero' || (status >= 400 && status < 500) || code === 'serviceOverloaded') {   // serviceOverloaded: documented as never having entered the queue   // refused or rejected at the door: nothing was queued, nothing was charged
              taskStore.markFailed({ label: e.message, providerCode: e.runware.providerCode, costKind: 'zero', costUsd: 0, now: now() });
              e.runware.costKind = 'zero'; e.runware.costUsd = 0;
              throw e;
            }
            // 5xx: in doubt whether it was queued; fall through to polling
          } else if (payload) {
            const ack = (Array.isArray(payload.data) ? payload.data : []).find((d) => d?.taskUUID === taskUUID) ?? payload.data?.[0];
            const bytes = bytesFromItem(ack);
            if (bytes?.length) return await succeed({ item: ack, meta, bytes });   // a result came back with the acknowledgment
            taskStore.markQueued({ now: now() });
          }
          // non-JSON 2xx: in doubt; fall through to polling
        }
      }

      // ----- poll the stored task (never a new inference request) -----
      const deadline = now() + maxWaitMs;
      let delay = pollInitialMs;
      for (;;) {
        taskStore.renewLease({ now: now(), ms: leaseMs });
        let polled = null;
        try { polled = await post([{ taskType: 'getResponse', taskUUID }], pollTimeoutMs); } catch { /* transient: keep waiting */ }
        taskStore.recordPoll({ now: now(), nextPollAt: null });
        if (polled?.payload) {
          const { response, payload } = polled;
          const errs = (Array.isArray(payload.errors) ? payload.errors : []).filter((x) => !x?.taskUUID || x.taskUUID === taskUUID);
          if (errs.length) {
            const code = String(errs[0]?.code ?? '');
            if (NOT_FOUND.test(code)) {
              const t = taskStore.get();
              if (now() - (t?.submitStartedAt ?? t?.createdAt ?? now()) >= notFoundGraceMs) { taskStore.markUnrecoverable({ now: now() }); throw unrecoverableError(meta); }
            } else if (!(Number(errs[0]?.status) >= 500 && errs[0]?.status !== 'error') && !/^serviceOverloaded$/.test(code)) {
              const status = Number(errs[0]?.status) || 400;
              const label = classifyRunwareError(errs, status);
              const costKind = UNCHARGED_LABELS.includes(label) ? 'zero' : 'unknown';   // an admitted task that failed for another reason may have been charged
              const e = providerError(status, JSON.stringify(errs), errs, { ...meta, costKind });
              taskStore.markFailed({ label: e.message, providerCode: e.runware.providerCode, costKind, costUsd: costKind === 'zero' ? 0 : null, now: now() });
              throw e;
            }
          } else if (response.ok) {
            const item = (Array.isArray(payload.data) ? payload.data : []).find((d) => d?.taskUUID === taskUUID);
            if (item) {
              const bytes = bytesFromItem(item);
              if (bytes?.length) return await succeed({ item, meta, bytes });
              if (item.status === 'success') {   // finished but carried no image: billed-or-not is unknown unless a cost came with it
                const known = Number.isFinite(item.cost);
                const e = new Error('IMAGE_PROVIDER_EMPTY_RESULT'); e.retryable = false;
                e.runware = { ...meta, providerCode: null, costKind: known ? 'billed' : 'unknown', costUsd: known ? item.cost : null };
                taskStore.markFailed({ label: e.message, costKind: e.runware.costKind, costUsd: e.runware.costUsd, now: now() });
                throw e;
              }
            }
          }
        }
        if (now() + delay > deadline) break;
        await sleep(delay);
        delay = Math.min(Math.round(delay * 1.6), pollMaxMs);
      }
      // Out of time for THIS invocation. Not a failure unless the task is too old to hope for.
      const t = taskStore.get();
      if (now() - (t?.createdAt ?? now()) >= maxTaskAgeMs) { taskStore.markUnrecoverable({ now: now() }); throw unrecoverableError(meta); }
      taskStore.setNextPoll({ nextPollAt: now() + resumeDelayMs, now: now() });
      throw pendingError(meta);
    } finally {
      try { taskStore.releaseLease({ now: now() }); } catch { /* best effort; the lease expires on its own */ }
    }
  }

  /** Reference format: {bytes: Buffer|Uint8Array, mime:'image/png'|'image/jpeg'|'image/webp'}. Trusted, server-retrieved assets only. */
  return async function render({ prompt, referenceImages = [], surface, quality = 'high', size = '1024x1536', background, mask, moderationMode, taskFingerprint = null }) {
    if (!['sfw', 'adult'].includes(surface)) throw new Error('UNTRUSTED_SURFACE');
    if (!prompt || typeof prompt !== 'string') throw new Error('PROMPT_REQUIRED');
    const inpaint = INPAINT_PROFILES[profile] ?? null;
    if (mask && !inpaint) throw new Error('RUNWARE_MASK_UNSUPPORTED');
    if (inpaint && (!mask || !referenceImages.length)) throw new Error('RUNWARE_INPAINT_REQUIRES_SOURCE_AND_MASK');
    // Mask semantics are explicit, never translated: a mask must be declared in Runware's own convention (white = edit, black = keep).
    if (inpaint && mask.convention !== 'white-edit') throw new Error('RUNWARE_MASK_CONVENTION_MISMATCH');
    if (inpaint && referenceImages.length !== 1) throw new Error('RUNWARE_INPAINT_ONE_SOURCE_ONLY');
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

    const dataUri = (m) => { if (!REF_MIMES.includes(m?.mime)) throw new Error('UNSUPPORTED_CANON_REFERENCE_FORMAT'); const b = Buffer.from(m.bytes); if (!b.length || b.length > MAX_REFERENCE_BYTES) throw new Error('CANON_REFERENCE_INVALID_SIZE'); return `data:${m.mime};base64,${b.toString('base64')}`; };
    const task = inpaint ? {
      taskType: 'imageInference',
      taskUUID: crypto.randomUUID(),
      model,
      positivePrompt: prompt,
      width, height,
      outputType: 'base64Data',
      outputFormat: 'PNG',
      numberResults: 1,
      includeCost: true,
      ...inpaint.params,
      safety: { blockContent: true },   // Runware screens the text and input image before generation, free of charge; our own output screening still runs after
      inputs: { seedImage: dataUri(referenceImages[0]), maskImage: dataUri(mask) }
    } : {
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

    if (taskStore) return durableRender({ task, model, moderation, fingerprint: taskFingerprint });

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
