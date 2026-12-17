/**
 * Render executor: runs a plan produced by render-plan.mjs, one stage at a time, with durable state.
 *
 * What it adds to the existing pieces (it replaces none of them):
 *  - registry/planner: the plan is persisted once and never re-planned; every stage is RE-AUTHORIZED immediately before it runs
 *    (authorizeStage: that stage's provider gates, and the model still active and qualified). A closed gate or a deactivated model ends the job.
 *  - durable task handling: each Runware stage has its own provider_tasks row (key rw:<job>:s<index>), so an interrupted or parked stage
 *    resumes the SAME provider task. A non-durable (OpenAI) stage is written ahead as 'running'; if the process died inside it nobody can
 *    know whether it was charged, so it is closed as interrupted, booked as an unknown-cost estimate, and the job ends. It is never re-sent.
 *  - cost ledger: usage rows use deterministic ids, so each stage is booked exactly once however often the job is resumed. The caller's
 *    existing ledger settlement sums those rows. A configured per-job cost limit is checked again before each stage against what is booked.
 *  - handoff: stage N's output is stored (internal blob), hashed, and given to stage N+1 as a reference image after its hash is re-checked.
 *  - terminal outcomes: a refusal, a provider failure, a screening rejection, a failed integrity check, a closed gate or a paused ledger ends
 *    the job. Remaining stages are marked skipped, intermediate images are deleted, nothing is retried, reworded, or sent to another model
 *    or provider. Only the FINAL stage's image is ever delivered, and only if every stage succeeded.
 *
 * Everything outside this file (renderers, storage, screening, delivery, clock) is injected, so it is tested with local mocks only.
 */
import { authorizeStage, buildStageRenderer, ImagePathError } from './image-paths.mjs';
import { planRender } from './render-plan.mjs';
import { getEntry } from './render-registry.mjs';
import { setDisposition, getTask } from './provider-tasks.mjs';
import { requestFingerprint, recordUsageOnce, recordEvent, decisionForError, sha256Hex } from './moderation-register.mjs';

export const EXEC_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS render_jobs(
     job_id TEXT PRIMARY KEY, plan TEXT NOT NULL, plan_sha256 TEXT NOT NULL, state TEXT NOT NULL, code TEXT, stage_failed INTEGER,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS render_stages(
     job_id TEXT NOT NULL, idx INTEGER NOT NULL, role TEXT NOT NULL, provider TEXT NOT NULL, model_id TEXT NOT NULL, state TEXT NOT NULL, code TEXT,
     task_key TEXT, input_sha256 TEXT, output_ref TEXT, output_sha256 TEXT, cost_kind TEXT, cost_usd REAL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
     PRIMARY KEY(job_id, idx))`
];
export const JOB_STATES = Object.freeze(['planned', 'running', 'complete', 'terminated']);
export const STAGE_STATES = Object.freeze(['pending', 'running', 'succeeded', 'refused', 'failed', 'blocked', 'skipped']);
const TERMINAL_JOB = new Set(['complete', 'terminated']);
const REFUSALS = new Set(['IMAGE_PROVIDER_REQUEST_BLOCKED', 'IMAGE_PROVIDER_REFUSED_CONTENT', 'IMAGE_PROVIDER_CONTENT_FLAGGED', 'IMAGE_FAILED_SAFEGUARDS_OR_FIDELITY']);
const DISPOSITION_BY_ERROR = Object.freeze({ IMAGE_PROVIDER_REQUEST_BLOCKED: 'refused_request', IMAGE_PROVIDER_REFUSED_CONTENT: 'refused_content', IMAGE_PROVIDER_CONTENT_FLAGGED: 'flagged_withheld', IMAGE_PROVIDER_TASK_UNRECOVERABLE: 'unrecoverable', IMAGE_INTEGRITY_MISMATCH: 'integrity_mismatch' });

export const taskKeyFor = (jobId, idx) => `rw:${jobId}:s${idx}`;
const usageIdForOpenAI = (jobId, idx) => `ox:${jobId}:s${idx}`;

export class RenderExecError extends Error { constructor(code, detail = {}) { super(code); this.code = code; this.detail = detail; } }

/** Persist the plan (idempotent: a second call for the same job changes nothing, so a resume can never swap in a different plan). */
export async function startRenderJob(db, { jobId, plan, now = Date.now() }) {
  const text = JSON.stringify(plan);
  const hash = await sha256Hex(text);
  db.run('INSERT OR IGNORE INTO render_jobs(job_id,plan,plan_sha256,state,created_at,updated_at) VALUES(?,?,?,?,?,?)', jobId, text, hash, 'planned', now, now);
  plan.stages.forEach((s) => db.run('INSERT OR IGNORE INTO render_stages(job_id,idx,role,provider,model_id,state,task_key,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
    jobId, s.index, s.role, s.provider, s.modelId, 'pending', s.provider === 'runware' ? taskKeyFor(jobId, s.index) : null, now, now));
  return getRenderJob(db, jobId);
}
export const getRenderJob = (db, jobId) => { const r = db.one('SELECT * FROM render_jobs WHERE job_id=?', jobId); return r && { jobId: r.job_id, state: r.state, code: r.code, stageFailed: r.stage_failed, planSha256: r.plan_sha256, plan: JSON.parse(r.plan) }; };
export const listStages = (db, jobId) => db.q('SELECT * FROM render_stages WHERE job_id=? ORDER BY idx', jobId).map((r) => ({ index: r.idx, role: r.role, provider: r.provider, modelId: r.model_id, state: r.state, code: r.code, taskKey: r.task_key, inputSha256: r.input_sha256, outputRef: r.output_ref, outputSha256: r.output_sha256, costKind: r.cost_kind, costUsd: r.cost_usd }));
export const isPlannedJob = (db, jobId) => !!db.one('SELECT 1 x FROM render_jobs WHERE job_id=?', jobId);

const setStage = (db, jobId, idx, cols, now) => {
  const keys = Object.keys(cols);
  db.run(`UPDATE render_stages SET ${keys.map((k) => `${k}=?`).join(',')}${keys.length ? ',' : ''}updated_at=? WHERE job_id=? AND idx=?`, ...keys.map((k) => cols[k]), now, jobId, idx);
};
const setJob = (db, jobId, state, code, stageFailed, now) => db.run('UPDATE render_jobs SET state=?,code=?,stage_failed=?,updated_at=? WHERE job_id=?', state, code ?? null, stageFailed ?? null, now, jobId);

/** Stage cost exactly once. Runware: the existing provider-task usage id. OpenAI: a stage-scoped deterministic id. */
function bookOnce(db, { jobId, idx, stage, taskUUID, model, costKind, costUsd, estimateUsd, now }) {
  if (stage.provider === 'runware') return recordUsageOnce(db, { jobId, taskUUID, model, costKind, costUsd, estimateUsd, now });
  if (costKind === 'zero') return { booked: false };
  const known = costKind === 'billed' && Number.isFinite(costUsd);
  const usd = known ? costUsd : estimateUsd;
  db.run('INSERT OR IGNORE INTO usage(id,job_id,ts,model,usd,estimated,raw) VALUES(?,?,?,?,?,?,?)', usageIdForOpenAI(jobId, idx), jobId, now, model ?? null, usd, known ? 0 : 1, JSON.stringify(null));
  return { booked: true, usd, estimated: !known };
}
const bookedUsd = (db, jobId) => db.one('SELECT COALESCE(SUM(usd),0) usd FROM usage WHERE job_id=?', jobId).usd;

/**
 * Run (or resume) a planned job. Returns { status: 'complete' | 'parked' | 'terminated', code?, stage?, result? }.
 * deps: { env, ctx:{devMock,adultAuthorized,screeningActive}, factories, quality, size, moderationMode, runwareOptions, estimateUsd, openaiCost(result),
 *         generationEnabled(), buildArgs({stage,index,handoff}), blobs:{put,get,del}, screen({bytes,stage}), deliver({bytes,mime,stage,jobId}), now() }
 */
export async function runRenderJob(db, jobId, deps) {
  const now = () => (deps.now ? deps.now() : Date.now());
  const job = getRenderJob(db, jobId);
  if (!job) throw new RenderExecError('RENDER_JOB_NOT_FOUND');
  if (TERMINAL_JOB.has(job.state)) return outcome(db, job);                       // a finished job is never run again
  if (await sha256Hex(JSON.stringify(job.plan)) !== job.planSha256) return terminate(db, deps, jobId, 'RENDER_PLAN_TAMPERED', null, now());
  setJob(db, jobId, 'running', null, null, now());
  const plan = job.plan, pathway = plan.pathway, limits = plan.limits ?? {};
  const bytesOf = (ref) => deps.blobs.get(ref);

  for (const stage of plan.stages) {
    const row = listStages(db, jobId)[stage.index];
    if (row.state === 'succeeded') continue;                                       // already done and booked: skip, never re-send
    if (['refused', 'failed', 'blocked', 'skipped'].includes(row.state)) return terminate(db, deps, jobId, row.code ?? 'STAGE_ENDED', stage.index, now());

    // 1. ledger switch and the job's own cost limit, against what is actually booked
    if (deps.generationEnabled && deps.generationEnabled() !== true) return failStage(db, deps, jobId, stage, 'blocked', 'GENERATION_PAUSED', now());
    if (limits.maxUsd != null) {
      const high = getEntry(stage.modelId)?.published?.usd?.[1];
      if (!Number.isFinite(high)) return failStage(db, deps, jobId, stage, 'blocked', 'RENDER_COST_UNKNOWN_AT_EXECUTION', now());
      if (bookedUsd(db, jobId) + high > limits.maxUsd) return failStage(db, deps, jobId, stage, 'blocked', 'RENDER_COST_LIMIT_AT_EXECUTION', now());
    }

    // 2. build this stage's request; a stage after the first receives the previous stage's verified output
    let handoff = null;
    if (stage.index > 0) {
      const prev = listStages(db, jobId)[stage.index - 1];
      const blob = prev.outputRef ? await bytesOf(prev.outputRef) : null;
      if (!blob || (await sha256Hex(new Uint8Array(blob.bytes))) !== prev.outputSha256) return failStage(db, deps, jobId, stage, 'blocked', 'STAGE_HANDOFF_INTEGRITY', now());
      handoff = { bytes: blob.bytes, mime: blob.mime, sha256: prev.outputSha256, label: `the output of stage ${prev.index} (${prev.role}); edit or build on this image` };
    }
    const built = await deps.buildArgs({ stage, index: stage.index, handoff });
    const args = { ...built, referenceImages: [...(handoff ? [{ bytes: handoff.bytes, mime: handoff.mime, label: handoff.label }] : []), ...(built.referenceImages ?? [])] };

    // 3. independent authorization at execution time
    try { authorizeStage(deps.env, { stage, pathway, hasMask: !!args.mask, ...(args.mask?.convention ? { maskConvention: args.mask.convention } : {}), devMock: deps.ctx?.devMock === true, adultAuthorized: deps.ctx?.adultAuthorized === true, ...(deps.ctx?.screeningActive !== undefined ? { screeningActive: deps.ctx.screeningActive } : {}) }); }
    catch (e) { if (e instanceof ImagePathError) return failStage(db, deps, jobId, stage, 'blocked', e.code, now()); throw e; }

    // 4. a non-durable stage that was in flight when the process died is never re-sent
    if (row.state === 'running' && stage.provider !== 'runware') {
      // If the call had already returned and been booked before the crash, that booking stands (deterministic id => no second row); otherwise book an estimate.
      bookOnce(db, { jobId, idx: stage.index, stage, taskUUID: null, model: getEntry(stage.modelId).modelRef, costKind: 'unknown', costUsd: null, estimateUsd: deps.estimateUsd, now: now() });
      const u = db.one('SELECT estimated FROM usage WHERE id=?', usageIdForOpenAI(jobId, stage.index));
      setStage(db, jobId, stage.index, { cost_kind: u && !u.estimated ? 'billed' : 'unknown' }, now());
      return failStage(db, deps, jobId, stage, 'failed', 'STAGE_INTERRUPTED', now());
    }
    setStage(db, jobId, stage.index, { state: 'running', input_sha256: handoff?.sha256 ?? null }, now());   // write-ahead

    const taskKey = taskKeyFor(jobId, stage.index);
    const render = buildStageRenderer(deps.env, stage, { factories: deps.factories, devMock: deps.ctx?.devMock === true, quality: deps.quality, size: deps.size, moderationMode: deps.moderationMode,
      runwareOptions: stage.provider === 'runware' ? { ...(deps.runwareOptions ?? {}), taskStore: deps.taskStoreFor({ taskKey, jobId }) } : {} });
    const fp = await requestFingerprint({ basis: { jobId, stage: stage.index, role: stage.role, modelId: stage.modelId, request: args.prompt }, prompt: args.prompt, model: stage.modelId, size: args.size ?? deps.size, quality: deps.quality, surface: args.surface, pathway, hasMask: !!args.mask, referenceImages: args.referenceImages });

    let result;
    try { result = await render(stage.provider === 'runware' ? { ...args, taskFingerprint: fp } : args); }
    catch (e) {
      const m = e?.runware;
      if (m?.costKind === 'pending') return { status: 'parked', stage: stage.index };         // same provider task is polled again later; nothing booked yet
      const code = e?.message ?? 'STAGE_FAILED';
      if (stage.provider === 'runware' && m) {
        setDisposition(db, taskKey, DISPOSITION_BY_ERROR[code] ?? 'provider_failed');
        bookOnce(db, { jobId, idx: stage.index, stage, taskUUID: m.taskUUID, model: m.model, costKind: m.costKind, costUsd: m.costUsd, estimateUsd: deps.estimateUsd, now: now() });
        setStage(db, jobId, stage.index, { cost_kind: m.costKind, cost_usd: Number.isFinite(m.costUsd) ? m.costUsd : null }, now());
        const decision = decisionForError(code);
        if (decision) recordEvent(db, { jobId, taskUUID: m.taskUUID, pathway, provider: 'runware', model: m.model, decision, providerCode: m.providerCode, fingerprint: fp, costKind: m.costKind, costUsd: m.costUsd });
      }
      return failStage(db, deps, jobId, stage, REFUSALS.has(code) ? 'refused' : 'failed', code, now());   // terminal: no retry, no rewrite, no other model or provider
    }

    // 5. book once, then verify and store the output
    const costKind = stage.provider === 'runware' ? (Number.isFinite(result.costUsd) ? 'billed' : 'unknown') : (deps.openaiCost(result).estimated ? 'unknown' : 'billed');
    const usd = stage.provider === 'runware' ? (Number.isFinite(result.costUsd) ? result.costUsd : null) : (deps.openaiCost(result).estimated ? null : deps.openaiCost(result).usd);
    bookOnce(db, { jobId, idx: stage.index, stage, taskUUID: result.taskUUID ?? null, model: result.model, costKind, costUsd: usd, estimateUsd: deps.estimateUsd, now: now() });
    setStage(db, jobId, stage.index, { cost_kind: costKind, cost_usd: usd }, now());
    let bytes = new Uint8Array(result.bytes);
    if (args.mask?.convention === 'white-edit') {
      // Regional edit: the provider's output is never delivered as returned. It is composited back onto the original so everything outside the
      // mask is the original's own pixels, and the drift is measured. No preservation hook = nothing is delivered (fail closed).
      if (!deps.preserve) return failStage(db, deps, jobId, stage, 'failed', 'FIDELITY_CHECK_REQUIRED', now());
      const source = args.referenceImages?.[0];
      const pr = source ? await deps.preserve({ stage, edited: bytes, source, mask: args.mask, watch: args.watch ?? {} }) : { ok: false, code: 'FIDELITY_SOURCE_MISSING' };
      if (deps.onFidelity) { try { deps.onFidelity({ jobId, stage: stage.index, ok: pr.ok === true, code: pr.code ?? null, report: pr.report ?? null }); } catch { /* reporting only */ } }
      if (!pr.ok) return failStage(db, deps, jobId, stage, 'failed', pr.code ?? 'FIDELITY_CHECK_FAILED', now());
      bytes = new Uint8Array(pr.bytes);
    }
    const verdict = await deps.screen({ bytes, stage });
    if (!verdict?.approved) {
      if (stage.provider === 'runware') { setDisposition(db, taskKey, 'screening_rejected'); recordEvent(db, { jobId, taskUUID: result.taskUUID ?? null, pathway, provider: 'runware', model: result.model, decision: 'screening_rejected', providerCode: null, fingerprint: fp, costKind, costUsd: usd }); }
      return failStage(db, deps, jobId, stage, 'refused', 'IMAGE_FAILED_SAFEGUARDS_OR_FIDELITY', now());
    }
    const sha = await sha256Hex(bytes);
    const ref = await deps.blobs.put(bytes, result.mime ?? 'image/png');
    setStage(db, jobId, stage.index, { state: 'succeeded', output_ref: ref, output_sha256: sha, code: null }, now());
    if (stage.provider === 'runware') setDisposition(db, taskKey, 'delivered');   // consumed by the next stage or the final delivery
  }

  // every stage succeeded: deliver ONLY the final image, then drop all stage blobs
  const stages = listStages(db, jobId), last = stages[stages.length - 1];
  const fin = await deps.blobs.get(last.outputRef);
  if (!fin || (await sha256Hex(new Uint8Array(fin.bytes))) !== last.outputSha256) return terminate(db, deps, jobId, 'STAGE_HANDOFF_INTEGRITY', last.index, now());
  const delivered = await deps.deliver({ bytes: fin.bytes, mime: fin.mime, stage: plan.stages[last.index], jobId, sha256: last.outputSha256 });
  await dropStageBlobs(db, deps, jobId);
  setJob(db, jobId, 'complete', null, null, now());
  return { status: 'complete', result: delivered };
}

async function dropStageBlobs(db, deps, jobId) {
  for (const s of listStages(db, jobId)) if (s.outputRef) { try { await deps.blobs.del(s.outputRef); } catch { /* best effort */ } setStage(db, jobId, s.index, { output_ref: null }, Date.now()); }
}
async function failStage(db, deps, jobId, stage, state, code, now) {
  setStage(db, jobId, stage.index, { state, code }, now);
  return terminate(db, deps, jobId, code, stage.index, now);
}
/** Terminal: later stages are skipped, intermediates deleted, nothing delivered. Idempotent. */
async function terminate(db, deps, jobId, code, stageFailed, now) {
  for (const s of listStages(db, jobId)) if (['pending', 'running'].includes(s.state) && s.index !== stageFailed) setStage(db, jobId, s.index, { state: 'skipped', code: 'JOB_TERMINATED' }, now);
  await dropStageBlobs(db, deps, jobId);
  setJob(db, jobId, 'terminated', code, stageFailed, now);
  return { status: 'terminated', code, stage: stageFailed };
}
function outcome(db, job) { return job.state === 'complete' ? { status: 'complete', result: null, alreadyFinished: true } : { status: 'terminated', code: job.code, stage: job.stageFailed, alreadyFinished: true }; }

/** Plan then persist, for callers that hold the request. The plan is computed ONCE; a resume reads the stored plan. */
export async function planAndStart(db, { jobId, env, request, context, now }) {
  const existing = getRenderJob(db, jobId);
  if (existing) return existing;
  return startRenderJob(db, { jobId, plan: planRender(env, request, context), now });
}
export { getTask };
