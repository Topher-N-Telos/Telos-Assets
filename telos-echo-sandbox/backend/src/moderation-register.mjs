/**
 * Owner-only moderation dispute register + provider-call cost accounting (Runware path only).
 *
 * Design rules (each is tested in test/unit/moderation-register.test.mjs):
 *  - APPEND-ONLY. Events and dispute entries are only ever INSERTed. A retry adds a new event with the next attempt number;
 *    a changed dispute outcome adds a new dispute row. Nothing is UPDATEd or DELETEd, so earlier decisions stay on record.
 *  - NO IMAGERY, NO PROMPT TEXT. An event holds the provider task id, the decision, a timestamp and a one-way request fingerprint
 *    (SHA-256 over prompt, settings and reference-image hashes). Withheld output bytes are never stored anywhere.
 *  - THE REGISTER NEVER AUTHORIZES ANYTHING. Nothing in the render path reads these tables. A dispute status such as
 *    'provider_overturned' only records what the provider said; releasing content would need a separate, deliberately built
 *    mechanism that does not exist. Provider refusals and NSFW-flag rejection stay enforced regardless of what is recorded here.
 *  - COST HONESTY. cost_kind is 'zero' (certain nothing was charged), 'billed' (provider reported a price) or 'unknown'
 *    (may have been charged, price not known). Unknown is never stored as zero; the ledger books it at the configured
 *    per-call estimate and marks it estimated.
 *  - EXACTLY ONCE. The usage row for one provider call has a deterministic id (job + provider task id) and is INSERT OR IGNORE.
 */
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS moderation_events(
     id TEXT PRIMARY KEY, job_id TEXT NOT NULL, ts INTEGER NOT NULL, pathway TEXT, provider TEXT NOT NULL, model TEXT,
     decision TEXT NOT NULL, provider_code TEXT, provider_task_uuid TEXT, request_fingerprint TEXT NOT NULL,
     attempt INTEGER NOT NULL, cost_kind TEXT NOT NULL, cost_usd REAL)`,
  'CREATE INDEX IF NOT EXISTS moderation_events_fp ON moderation_events(request_fingerprint)',
  `CREATE TABLE IF NOT EXISTS moderation_disputes(
     id TEXT PRIMARY KEY, event_id TEXT NOT NULL, ts INTEGER NOT NULL, status TEXT NOT NULL, note TEXT NOT NULL DEFAULT '')`
];

export const DECISIONS = Object.freeze(['provider_refused_request', 'provider_refused_content', 'output_flagged', 'screening_rejected']);
export const DISPUTE_STATUSES = Object.freeze(['opened', 'submitted_to_provider', 'provider_upheld', 'provider_overturned', 'withdrawn']);
export const COST_KINDS = Object.freeze(['zero', 'billed', 'unknown']);

const DECISION_BY_ERROR = Object.freeze({
  IMAGE_PROVIDER_REQUEST_BLOCKED: 'provider_refused_request',
  IMAGE_PROVIDER_REFUSED_CONTENT: 'provider_refused_content',
  IMAGE_PROVIDER_CONTENT_FLAGGED: 'output_flagged',
  IMAGE_FAILED_SAFEGUARDS_OR_FIDELITY: 'screening_rejected'
});
export const decisionForError = (code) => DECISION_BY_ERROR[code] ?? null;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
export const sha256Hex = async (data) => hex(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? new TextEncoder().encode(data) : data));

/**
 * One-way fingerprint of what was asked. Same request twice => same fingerprint (that is how retries are linked). No raw prompt or image kept.
 * `basis` is the caller's stable description of the request (the assembled prompt carries per-job ids, which would make every retry look new).
 */
export async function requestFingerprint({ basis, prompt, model, size, quality, surface, pathway, hasMask, referenceImages = [] }) {
  const refs = [];
  for (const r of referenceImages) refs.push(`${r.mime}:${await sha256Hex(r.bytes)}`);
  return sha256Hex(JSON.stringify({ request: basis ?? prompt, model: model ?? null, size: size ?? null, quality: quality ?? null, surface, pathway, hasMask: !!hasMask, refs }));
}

/** db = { run(sql,...p), one(sql,...p), q(sql,...p) } (the Durable Object's own helpers). */
export function recordUsageOnce(db, { jobId, taskUUID, model, costKind, costUsd, estimateUsd, now = Date.now() }) {
  if (costKind === 'zero') return { booked: false };                            // certain zero: no usage row => ledger releases the reservation
  const known = costKind === 'billed' && Number.isFinite(costUsd);
  const usd = known ? costUsd : estimateUsd;                                     // unknown => the configured estimate, flagged estimated=1
  db.run('INSERT OR IGNORE INTO usage(id,job_id,ts,model,usd,estimated,raw) VALUES(?,?,?,?,?,?,?)', `rw:${jobId}:${taskUUID}`, jobId, now, model ?? null, usd, known ? 0 : 1, JSON.stringify(null));
  return { booked: true, usd, estimated: !known };
}

export function recordEvent(db, ev) {
  if (!DECISIONS.includes(ev.decision)) throw new Error('UNKNOWN_DECISION');
  if (!COST_KINDS.includes(ev.costKind)) throw new Error('UNKNOWN_COST_KIND');
  const id = ev.id ?? `${ev.jobId}:${ev.taskUUID ?? 'none'}:${ev.decision}`;     // same job + provider task + decision = same event (replay-safe)
  if (db.one('SELECT 1 x FROM moderation_events WHERE id=?', id)) return { id, duplicate: true };
  const attempt = (db.one('SELECT COUNT(*) n FROM moderation_events WHERE request_fingerprint=?', ev.fingerprint)?.n ?? 0) + 1;
  db.run('INSERT INTO moderation_events(id,job_id,ts,pathway,provider,model,decision,provider_code,provider_task_uuid,request_fingerprint,attempt,cost_kind,cost_usd) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    id, ev.jobId, ev.now ?? Date.now(), ev.pathway ?? null, ev.provider, ev.model ?? null, ev.decision, ev.providerCode ?? null, ev.taskUUID ?? null, ev.fingerprint, attempt, ev.costKind, Number.isFinite(ev.costUsd) ? ev.costUsd : null);
  return { id, attempt, duplicate: false };
}

export function appendDispute(db, { eventId, status, note = '', now = Date.now() }) {
  if (!DISPUTE_STATUSES.includes(status)) throw new Error('FIELD_INVALID');
  if (typeof note !== 'string' || note.length > 500) throw new Error('FIELD_INVALID');
  if (!db.one('SELECT 1 x FROM moderation_events WHERE id=?', eventId)) throw new Error('NOT_FOUND');
  const id = `${eventId}:${now}:${db.one('SELECT COUNT(*) n FROM moderation_disputes WHERE event_id=?', eventId).n}`;
  db.run('INSERT INTO moderation_disputes(id,event_id,ts,status,note) VALUES(?,?,?,?,?)', id, eventId, now, status, note);
  return { id };
}

/** Whole history, oldest first. Each event lists every dispute entry in order; `currentStatus` is just the last one. */
export function listRegister(db) {
  const disputes = db.q('SELECT id,event_id,ts,status,note FROM moderation_disputes ORDER BY ts, rowid');
  return db.q('SELECT * FROM moderation_events ORDER BY ts, rowid').map((e) => {
    const history = disputes.filter((d) => d.event_id === e.id).map((d) => ({ ts: d.ts, status: d.status, note: d.note }));
    return { id: e.id, jobId: e.job_id, ts: e.ts, pathway: e.pathway, provider: e.provider, model: e.model, decision: e.decision, providerCode: e.provider_code,
      providerTaskUuid: e.provider_task_uuid, requestFingerprint: e.request_fingerprint, attempt: e.attempt, costKind: e.cost_kind, costUsd: e.cost_usd,
      currentStatus: history.length ? history.at(-1).status : 'none', disputeHistory: history };
  });
}

/**
 * Replace ONE estimated usage row with the provider's real price (e.g. read from Runware's usage report). SET, never add:
 * the row id is job+task, so the real figure takes the estimate's place and the job total cannot count the call twice.
 * A row that already holds a real charge is never changed. Returns the job's new total and whether any estimate remains.
 */
export function reconcileUsage(db, { jobId, taskUUID, usd }) {
  if (!Number.isFinite(usd) || usd < 0) throw new Error('FIELD_INVALID');
  const row = db.one('SELECT id,estimated FROM usage WHERE id=?', `rw:${jobId}:${taskUUID}`);
  if (!row) throw new Error('NOT_FOUND');
  if (row.estimated !== 1) throw new Error('ALREADY_ACTUAL');
  db.run('UPDATE usage SET usd=?,estimated=0 WHERE id=? AND estimated=1', usd, row.id);
  const t = db.one('SELECT SUM(usd) usd, MAX(estimated) est FROM usage WHERE job_id=?', jobId);
  return { jobUsd: t.usd, stillEstimated: t.est === 1 };
}
