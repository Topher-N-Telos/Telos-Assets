/**
 * Durable provider-task records (Runware path only). One row per provider inference task, keyed by a deterministic task key
 * (`rw:<jobId>`), so a task's identity survives timeouts, Worker restarts and delayed completion.
 *
 * Rules (each one is tested in test/unit/provider-tasks.test.mjs and runware-async.test.mjs):
 *  - WRITE-AHEAD. The provider task UUID is stored BEFORE the request is sent. After any interruption the same row is found, so the same
 *    UUID is polled; a new inference request is never built for a key that already has a row.
 *  - FORWARD-ONLY STATES. prepared -> submitting -> queued -> (succeeded | failed | unrecoverable). A state never moves backwards and a
 *    terminal state is never overwritten.
 *  - DISPOSITION IS WRITTEN ONCE. `disposition` records how the task finally ended (delivered, refused, flagged, ...). It is only set while NULL.
 *  - NO IMAGERY, NO PROMPT TEXT. Only hashes and sizes of the provider's decoded bytes are kept; the bytes themselves are re-fetched from the
 *    provider (getResponse) when needed, never stored here.
 *  - LEASE. One poller at a time. A second invocation that finds an unexpired lease does nothing (so duplicate processing cannot double-poll or
 *    double-deliver). A crashed holder's lease simply expires.
 *  - COST HONESTY. cost_kind is 'zero' | 'billed' | 'unknown', never 'pending' once terminal. Unknown is never stored as zero.
 *  - The table never authorizes anything. Nothing in the render path reads it to decide whether content may be released.
 */
export const TASK_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS provider_tasks(
     task_key TEXT PRIMARY KEY, job_id TEXT NOT NULL, task_uuid TEXT NOT NULL UNIQUE, provider TEXT NOT NULL, model TEXT,
     request_fingerprint TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL,
     submit_started_at INTEGER, acknowledged_at INTEGER, first_poll_at INTEGER, completed_at INTEGER,
     poll_count INTEGER NOT NULL DEFAULT 0, next_poll_at INTEGER, lease_until INTEGER,
     cost_kind TEXT, cost_usd REAL, provider_code TEXT, failure_label TEXT,
     provider_sha256 TEXT, provider_bytes INTEGER, delivered_sha256 TEXT, integrity TEXT,
     disposition TEXT, disposition_at INTEGER, updated_at INTEGER NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS provider_tasks_job ON provider_tasks(job_id)'
];

export const TASK_STATES = Object.freeze(['prepared', 'submitting', 'queued', 'succeeded', 'failed', 'unrecoverable']);
const RANK = Object.freeze({ prepared: 0, submitting: 1, queued: 2, succeeded: 3, failed: 3, unrecoverable: 3 });
export const OPEN_STATES = Object.freeze(['prepared', 'submitting', 'queued']);
export const DISPOSITIONS = Object.freeze(['delivered', 'refused_request', 'refused_content', 'flagged_withheld', 'screening_rejected', 'provider_failed', 'unrecoverable', 'late_discarded', 'integrity_mismatch']);
export const isTerminalState = (s) => RANK[s] === 3;

const fromRow = (r) => r && ({
  taskKey: r.task_key, jobId: r.job_id, taskUUID: r.task_uuid, provider: r.provider, model: r.model, requestFingerprint: r.request_fingerprint,
  state: r.state, createdAt: r.created_at, submitStartedAt: r.submit_started_at, acknowledgedAt: r.acknowledged_at, firstPollAt: r.first_poll_at,
  completedAt: r.completed_at, pollCount: r.poll_count, nextPollAt: r.next_poll_at, leaseUntil: r.lease_until,
  costKind: r.cost_kind, costUsd: r.cost_usd, providerCode: r.provider_code, failureLabel: r.failure_label,
  providerSha256: r.provider_sha256, providerBytes: r.provider_bytes, deliveredSha256: r.delivered_sha256, integrity: r.integrity,
  disposition: r.disposition, dispositionAt: r.disposition_at, updatedAt: r.updated_at
});

/** db = { run(sql,...p), one(sql,...p), q(sql,...p) } (the Durable Object's own helpers). */
export function getTask(db, taskKey) { return fromRow(db.one('SELECT * FROM provider_tasks WHERE task_key=?', taskKey)); }

/**
 * Create the row (with its task UUID) if none exists for this key; otherwise return the EXISTING row untouched. Returning the existing row is
 * what preserves task identity: the caller must use `row.taskUUID`, never the UUID it just generated.
 */
export function prepareTask(db, { taskKey, jobId, taskUUID, provider = 'runware', model = null, fingerprint = null, now = Date.now() }) {
  db.run('INSERT OR IGNORE INTO provider_tasks(task_key,job_id,task_uuid,provider,model,request_fingerprint,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
    taskKey, jobId, taskUUID, provider, model, fingerprint, 'prepared', now, now);
  return getTask(db, taskKey);
}

function advance(db, taskKey, to, sets, now) {
  const cur = getTask(db, taskKey);
  if (!cur) throw new Error('TASK_NOT_FOUND');
  if (RANK[to] === undefined) throw new Error('UNKNOWN_TASK_STATE');
  if (isTerminalState(cur.state)) return { changed: false, task: cur };          // terminal rows are never overwritten
  if (RANK[to] <= RANK[cur.state] && to !== cur.state) return { changed: false, task: cur };   // never backwards
  const cols = Object.keys(sets), vals = cols.map((c) => sets[c]);
  db.run(`UPDATE provider_tasks SET state=?, updated_at=?${cols.map((c) => `, ${c}=COALESCE(${c}, ?)`).join('')} WHERE task_key=?`, to, now, ...vals, taskKey);
  return { changed: true, task: getTask(db, taskKey) };
}

/** Called BEFORE the request is sent. If the process dies after this, the outcome of the send is unknown and the row says so. */
export const markSubmitting = (db, key, now = Date.now()) => advance(db, key, 'submitting', { submit_started_at: now }, now);
export const markQueued = (db, key, now = Date.now()) => advance(db, key, 'queued', { acknowledged_at: now }, now);
export const markSucceeded = (db, key, { costKind, costUsd, providerSha256, providerBytes, now = Date.now() }) =>
  advance(db, key, 'succeeded', { completed_at: now, cost_kind: costKind, cost_usd: Number.isFinite(costUsd) ? costUsd : null, provider_sha256: providerSha256 ?? null, provider_bytes: providerBytes ?? null }, now);
export const markFailed = (db, key, { label, providerCode = null, costKind, costUsd = null, now = Date.now() }) =>
  advance(db, key, 'failed', { completed_at: now, failure_label: label, provider_code: providerCode, cost_kind: costKind, cost_usd: Number.isFinite(costUsd) ? costUsd : null }, now);
export const markUnrecoverable = (db, key, { now = Date.now() } = {}) =>
  advance(db, key, 'unrecoverable', { completed_at: now, failure_label: 'IMAGE_PROVIDER_TASK_UNRECOVERABLE', cost_kind: 'unknown' }, now);

/** Poll bookkeeping (not a state change). `nextPollAt` is when a resumed worker should look again. */
export function recordPoll(db, key, { now = Date.now(), nextPollAt = null } = {}) {
  db.run('UPDATE provider_tasks SET poll_count=poll_count+1, first_poll_at=COALESCE(first_poll_at,?), next_poll_at=?, updated_at=? WHERE task_key=?', now, nextPollAt, now, key);
}
export function setNextPoll(db, key, nextPollAt, now = Date.now()) {
  db.run('UPDATE provider_tasks SET next_poll_at=?, updated_at=? WHERE task_key=?', nextPollAt, now, key);
}

/** Disposition is written once, when the task's final outcome is known. Returns whether this call wrote it. */
export function setDisposition(db, key, disposition, now = Date.now()) {
  if (!DISPOSITIONS.includes(disposition)) throw new Error('UNKNOWN_DISPOSITION');
  const before = getTask(db, key);
  if (!before || before.disposition) return false;
  db.run('UPDATE provider_tasks SET disposition=?, disposition_at=?, updated_at=? WHERE task_key=? AND disposition IS NULL', disposition, now, now, key);
  return true;
}

/**
 * Compare the SHA-256 of the provider's decoded bytes (recorded when the result arrived) with the SHA-256 of what was stored for delivery.
 * Written once. Returns 'match' | 'mismatch' | 'no_provider_hash'.
 */
export function recordIntegrity(db, key, deliveredSha256, now = Date.now()) {
  const t = getTask(db, key);
  if (!t) throw new Error('TASK_NOT_FOUND');
  if (t.integrity) return t.integrity;
  const verdict = !t.providerSha256 ? 'no_provider_hash' : t.providerSha256 === deliveredSha256 ? 'match' : 'mismatch';
  db.run('UPDATE provider_tasks SET delivered_sha256=?, integrity=?, updated_at=? WHERE task_key=? AND integrity IS NULL', deliveredSha256, verdict, now, key);
  return verdict;
}

/** Single-poller lease. True if this caller now holds it. DO storage is single-threaded and this has no await, so read-then-write is atomic. */
export function acquireLease(db, key, { now = Date.now(), ms = 60000 } = {}) {
  const t = getTask(db, key);
  if (!t) return false;
  if (t.leaseUntil && t.leaseUntil > now) return false;
  db.run('UPDATE provider_tasks SET lease_until=?, updated_at=? WHERE task_key=?', now + ms, now, key);
  return true;
}
export function renewLease(db, key, { now = Date.now(), ms = 60000 } = {}) { db.run('UPDATE provider_tasks SET lease_until=?, updated_at=? WHERE task_key=?', now + ms, now, key); }
export function releaseLease(db, key, now = Date.now()) { db.run('UPDATE provider_tasks SET lease_until=NULL, updated_at=? WHERE task_key=?', now, key); }

/** Open (non-terminal) tasks whose lease has expired and whose next look is due. These are the ones a restarted worker must resume. */
export function dueTasks(db, now = Date.now()) {
  return db.q(`SELECT * FROM provider_tasks WHERE state IN ('prepared','submitting','queued') AND (lease_until IS NULL OR lease_until<=?) AND (next_poll_at IS NULL OR next_poll_at<=?) ORDER BY created_at`, now, now).map(fromRow);
}
export function openTaskForJob(db, jobId) {
  return fromRow(db.one(`SELECT * FROM provider_tasks WHERE job_id=? AND state IN ('prepared','submitting','queued') ORDER BY created_at LIMIT 1`, jobId));
}
export function earliestOpenWake(db) {
  const r = db.one(`SELECT MIN(COALESCE(next_poll_at, lease_until, 0)) w FROM provider_tasks WHERE state IN ('prepared','submitting','queued')`);
  return r?.w ?? null;
}

/** Owner view: per-task identity, timing, cost and final disposition. Latency is derived, never stored twice. */
export function listTasks(db) {
  return db.q('SELECT * FROM provider_tasks ORDER BY created_at, rowid').map(fromRow).map((t) => ({
    ...t,
    latency: {
      ackMs: t.acknowledgedAt && t.submitStartedAt ? t.acknowledgedAt - t.submitStartedAt : null,
      totalMs: t.completedAt && t.submitStartedAt ? t.completedAt - t.submitStartedAt : null,
      pollCount: t.pollCount
    }
  }));
}

/**
 * The object the adapter receives: every call is bound to ONE task key, so the adapter cannot touch any other task.
 * All methods are synchronous (Durable Object SQLite), which is what makes the lease and the write-ahead step atomic.
 */
export function bindTaskStore(db, { taskKey, jobId, provider = 'runware' }) {
  return {
    taskKey,
    prepare: ({ taskUUID, model, fingerprint, now }) => prepareTask(db, { taskKey, jobId, taskUUID, provider, model, fingerprint, now }),
    get: () => getTask(db, taskKey),
    markSubmitting: ({ now } = {}) => markSubmitting(db, taskKey, now),
    markQueued: ({ now } = {}) => markQueued(db, taskKey, now),
    markSucceeded: (o) => markSucceeded(db, taskKey, o),
    markFailed: (o) => markFailed(db, taskKey, o),
    markUnrecoverable: (o) => markUnrecoverable(db, taskKey, o),
    recordPoll: (o) => recordPoll(db, taskKey, o),
    setNextPoll: ({ nextPollAt, now }) => setNextPoll(db, taskKey, nextPollAt, now),
    acquireLease: (o) => acquireLease(db, taskKey, o),
    renewLease: (o) => renewLease(db, taskKey, o),
    releaseLease: ({ now } = {}) => releaseLease(db, taskKey, now)
  };
}
