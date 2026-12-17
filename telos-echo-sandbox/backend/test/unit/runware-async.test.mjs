import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createRunwareImageAdapter } from '../../../src/runware-image-api.mjs';
import { TASK_SCHEMA, bindTaskStore, getTask, listTasks } from '../../src/provider-tasks.mjs';
import { SCHEMA, recordUsageOnce, reconcileUsage } from '../../src/moderation-register.mjs';

// ---------- harness: in-memory task table, fake clock, scripted fake Runware (no network, nothing billable) ----------
const mkdb = () => {
  const d = new DatabaseSync(':memory:');
  d.exec('CREATE TABLE usage(id TEXT PRIMARY KEY, job_id TEXT, ts INTEGER, model TEXT, usd REAL, estimated INTEGER, raw TEXT)');
  for (const s of [...TASK_SCHEMA, ...SCHEMA]) d.exec(s);
  return { raw: d, run: (s, ...p) => d.prepare(s).run(...p), one: (s, ...p) => d.prepare(s).get(...p) ?? null, q: (s, ...p) => d.prepare(s).all(...p) };
};
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('decoded provider bytes '.repeat(40))]);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const REQ = { prompt: 'a tailored overcoat', surface: 'sfw', quality: 'high', size: '1024x1536', referenceImages: [{ bytes: new Uint8Array([1, 2, 3]), mime: 'image/png' }], taskFingerprint: 'fp1' };

function world({ readyAt = 0, cost = 0.0712, submit = {}, poll = {}, bytes = PNG } = {}) {
  const w = { t: 1_000_000, submissions: 0, polls: 0, calls: [], uuids: new Set(), submitAt: null, ...{} };
  w.now = () => w.t;
  w.sleep = async (ms) => { w.t += ms; };
  const reply = (status, body) => new Response(JSON.stringify(body), { status });
  w.fetch = async (_url, init) => {
    const [task] = JSON.parse(init.body);
    w.calls.push(task);
    if (task.taskType === 'imageInference') {
      w.submissions++; w.uuids.add(task.taskUUID); w.sendBody = task;
      if (submit.dropBeforeProvider) throw new TypeError('connection reset before the provider saw it');
      w.submitAt = w.t;                                                    // the provider received it
      if (submit.dropAfterProvider) throw new TypeError('connection dropped after the provider took it');
      if (submit.status) return reply(submit.status, submit.body ?? { errors: [{ code: submit.code, status: 'error', message: 'x', taskUUID: task.taskUUID }] });
      return reply(200, { data: [{ taskType: 'imageInference', taskUUID: task.taskUUID, status: 'processing' }] });
    }
    if (task.taskType === 'getResponse') {
      w.polls++;
      if (poll.throwEvery && w.polls % poll.throwEvery === 0) throw new TypeError('poll connection dropped');
      if (w.submitAt === null) return reply(200, { errors: [{ code: 'taskNotFound', status: 'error', message: 'unknown task', taskUUID: task.taskUUID }] });
      if (poll.error && w.t - w.submitAt >= readyAt) return reply(200, { errors: [{ code: poll.error, status: 'error', message: 'm', taskUUID: task.taskUUID }] });
      if (w.t - w.submitAt >= readyAt && !poll.never) return reply(200, { data: [{ taskType: 'imageInference', taskUUID: task.taskUUID, status: 'success', imageBase64Data: bytes.toString('base64'), cost, ...(poll.item ?? {}) }] });
      return reply(200, { data: [{ taskType: 'getResponse', taskUUID: task.taskUUID, status: 'processing', progress: 20 }] });
    }
    throw new Error('unexpected task type ' + task.taskType);
  };
  return w;
}
const adapterFor = (w, db, extra = {}) => createRunwareImageAdapter({
  apiKey: 'test-key', fetchFn: w.fetch, now: w.now, sleep: w.sleep, taskStore: bindTaskStore(db, { taskKey: 'rw:job1', jobId: 'job1' }), ...extra
});
const code = async (p) => { try { await p; return null; } catch (e) { return e; } };

test('delayed completion: one async submission, same UUID polled, decoded bytes hashed, latency/cost/poll count recorded', async () => {
  const db = mkdb(), w = world({ readyAt: 111_000 });                      // Runware documents ~1m51s for reference-to-image
  const out = await adapterFor(w, db)(REQ);
  assert.equal(w.submissions, 1);
  assert.equal(w.sendBody.deliveryMethod, 'async');
  assert.ok(w.polls > 5, 'polled repeatedly while processing');
  assert.ok(w.calls.filter((c) => c.taskType === 'getResponse').every((c) => c.taskUUID === w.sendBody.taskUUID), 'every poll uses the stored UUID');
  assert.equal(out.taskUUID, w.sendBody.taskUUID);
  assert.ok(Buffer.from(out.bytes).equals(PNG));
  assert.equal(out.providerSha256, sha(PNG));                               // hash of the DECODED bytes, not of the base64 text
  assert.equal(out.costUsd, 0.0712);
  const t = getTask(db, 'rw:job1');
  assert.equal(t.state, 'succeeded'); assert.equal(t.costKind, 'billed'); assert.equal(t.providerSha256, sha(PNG)); assert.equal(t.providerBytes, PNG.length);
  const [row] = listTasks(db);
  assert.ok(row.latency.totalMs >= 111_000 && row.latency.totalMs < 125_000, `total latency ${row.latency.totalMs}`);
  assert.equal(row.latency.pollCount, w.polls);
  assert.ok(row.latency.ackMs !== null);
  assert.equal(t.leaseUntil, null, 'lease released');
});

test('interrupted connection after the provider took the request: the response is lost but nothing is resubmitted', async () => {
  const db = mkdb(), w = world({ readyAt: 20_000, submit: { dropAfterProvider: true } });
  const out = await adapterFor(w, db)(REQ);
  assert.equal(w.submissions, 1);
  assert.equal(out.taskUUID, w.sendBody.taskUUID);
  assert.equal(getTask(db, 'rw:job1').state, 'succeeded');
});

test('interrupted poll connections are tolerated without changing the task', async () => {
  const db = mkdb(), w = world({ readyAt: 40_000, poll: { throwEvery: 2 } });
  const out = await adapterFor(w, db)(REQ);
  assert.equal(w.submissions, 1); assert.ok(Buffer.from(out.bytes).equals(PNG));
});

test('submission lost BEFORE the provider saw it: polled, never resubmitted, declared unrecoverable with UNKNOWN cost after the grace period', async () => {
  const db = mkdb(), w = world({ submit: { dropBeforeProvider: true } });
  const e = await code(adapterFor(w, db, { notFoundGraceMs: 30_000 })(REQ));
  assert.equal(e.message, 'IMAGE_PROVIDER_TASK_UNRECOVERABLE');
  assert.equal(e.runware.costKind, 'unknown'); assert.equal(e.runware.costUsd, null);
  assert.equal(w.submissions, 1, 'exactly one send attempt, ever');
  const t = getTask(db, 'rw:job1');
  assert.equal(t.state, 'unrecoverable'); assert.equal(t.costKind, 'unknown');
  // a later redo replays the terminal state without any provider call
  const before = w.calls.length;
  assert.equal((await code(adapterFor(w, db)(REQ))).message, 'IMAGE_PROVIDER_TASK_UNRECOVERABLE');
  assert.equal(w.calls.length, before);
});

test('Worker restart / delayed completion: invocation 1 parks (pending, not failed); a NEW adapter instance resumes the same UUID; still one submission', async () => {
  const db = mkdb(), w = world({ readyAt: 300_000 });
  const first = await code(adapterFor(w, db, { maxWaitMs: 60_000 })(REQ));
  assert.equal(first.message, 'IMAGE_PROVIDER_TASK_PENDING'); assert.equal(first.pending, true);
  assert.equal(first.runware.costKind, 'pending', 'nothing is booked while the task is unresolved');
  const parked = getTask(db, 'rw:job1');
  assert.equal(parked.state, 'queued'); assert.ok(parked.nextPollAt > w.now()); assert.equal(parked.leaseUntil, null);
  const uuid = parked.taskUUID;
  w.t += 600_000;                                                           // the Worker was gone for a while; the provider finished meanwhile
  const out = await adapterFor(w, db, { maxWaitMs: 60_000 })(REQ);          // brand-new instance, no in-memory state, would mint a new UUID if it could
  assert.equal(out.taskUUID, uuid);
  assert.equal(w.submissions, 1);
  assert.ok(Buffer.from(out.bytes).equals(PNG));
  assert.equal(getTask(db, 'rw:job1').taskUUID, uuid);
});

test('a crash between the write-ahead row and the send: the next instance uses the same stored UUID', async () => {
  const db = mkdb(), w = world({ readyAt: 5_000 });
  bindTaskStore(db, { taskKey: 'rw:job1', jobId: 'job1' }).prepare({ taskUUID: '11111111-2222-4333-8444-555555555555', model: 'm', fingerprint: 'fp1' });   // process died right here
  const out = await adapterFor(w, db)(REQ);
  assert.equal(out.taskUUID, '11111111-2222-4333-8444-555555555555');
  assert.equal(w.sendBody.taskUUID, '11111111-2222-4333-8444-555555555555');
});

test('duplicate processing: a second invocation during a live lease does no provider work; after completion a redo re-fetches and never resubmits', async () => {
  const db = mkdb(), w = world({ readyAt: 50_000 });
  const store = bindTaskStore(db, { taskKey: 'rw:job1', jobId: 'job1' });
  store.prepare({ taskUUID: 'u-1', model: 'm' });
  assert.equal(store.acquireLease({ now: w.now(), ms: 60_000 }), true);     // invocation A is polling
  const busy = await code(adapterFor(w, db)(REQ));
  assert.equal(busy.message, 'IMAGE_PROVIDER_TASK_BUSY'); assert.equal(busy.runware.costKind, 'pending');
  assert.equal(w.calls.length, 0, 'the second invocation made no provider call at all');
  store.releaseLease({ now: w.now() });
  const done = await adapterFor(w, db)(REQ);
  assert.equal(w.submissions, 1);
  const redo = await adapterFor(w, db)(REQ);                                // job re-run after a crash that happened after the result arrived
  assert.equal(w.submissions, 1, 'a redo never submits again');
  assert.equal(redo.providerSha256, done.providerSha256);
  assert.equal(redo.taskUUID, done.taskUUID);
});

test('terminal refusal at poll time: distinct code, ZERO cost, stored, and a redo replays it without calling the provider', async () => {
  const db = mkdb(), w = world({ readyAt: 8_000, poll: { error: 'invalidProviderContent' } });
  const e = await code(adapterFor(w, db)(REQ));
  assert.equal(e.message, 'IMAGE_PROVIDER_REFUSED_CONTENT'); assert.equal(e.runware.costKind, 'zero'); assert.equal(e.runware.costUsd, 0); assert.equal(e.retryable, false);
  const t = getTask(db, 'rw:job1');
  assert.equal(t.state, 'failed'); assert.equal(t.failureLabel, 'IMAGE_PROVIDER_REFUSED_CONTENT'); assert.equal(t.providerCode, 'invalidProviderContent'); assert.equal(t.costKind, 'zero');
  const calls = w.calls.length;
  const again = await code(adapterFor(w, db)(REQ));
  assert.equal(again.message, 'IMAGE_PROVIDER_REFUSED_CONTENT'); assert.equal(again.runware.costKind, 'zero');
  assert.equal(w.calls.length, calls, 'no provider call for a replayed terminal refusal');
  assert.equal(w.submissions, 1);
});

test('refusal at the door (rejectedContent, HTTP 4xx): zero cost, nothing queued, never retried or reworded', async () => {
  const db = mkdb(), w = world({ submit: { status: 400, code: 'rejectedContent' } });
  const e = await code(adapterFor(w, db)(REQ));
  assert.equal(e.message, 'IMAGE_PROVIDER_REQUEST_BLOCKED'); assert.equal(e.runware.costKind, 'zero');
  assert.equal(w.submissions, 1); assert.equal(w.polls, 0);
  assert.equal(getTask(db, 'rw:job1').state, 'failed');
});

test('serviceOverloaded at submit: documented as never queued => zero cost, no auto-retry', async () => {
  const db = mkdb(), w = world({ submit: { status: 503, code: 'serviceOverloaded' } });
  const e = await code(adapterFor(w, db)(REQ));
  assert.equal(e.runware.costKind, 'zero'); assert.equal(w.submissions, 1);
});

test('conflictTaskUUID is treated as "the provider already has this task": polled, not failed, not resent', async () => {
  const db = mkdb(), w = world({ readyAt: 3_000, submit: { status: 409, code: 'conflictTaskUUID' } });
  const out = await adapterFor(w, db)(REQ);
  assert.ok(Buffer.from(out.bytes).equals(PNG)); assert.equal(w.submissions, 1);
});

test('an admitted task that fails for another reason is UNKNOWN cost, not zero', async () => {
  const db = mkdb(), w = world({ readyAt: 8_000, poll: { error: 'timeoutProvider' } });
  const e = await code(adapterFor(w, db)(REQ));
  assert.equal(e.runware.costKind, 'unknown'); assert.equal(e.runware.costUsd, null);
  assert.equal(getTask(db, 'rw:job1').costKind, 'unknown');
});

test('unrecoverable by age: a task still processing past the maximum age is declared unrecoverable (UNKNOWN cost), never resubmitted', async () => {
  const db = mkdb(), w = world({ poll: { never: true } });
  const first = await code(adapterFor(w, db, { maxWaitMs: 30_000, maxTaskAgeMs: 120_000 })(REQ));
  assert.equal(first.message, 'IMAGE_PROVIDER_TASK_PENDING');
  w.t += 200_000;
  const second = await code(adapterFor(w, db, { maxWaitMs: 30_000, maxTaskAgeMs: 120_000 })(REQ));
  assert.equal(second.message, 'IMAGE_PROVIDER_TASK_UNRECOVERABLE'); assert.equal(second.runware.costKind, 'unknown');
  assert.equal(w.submissions, 1);
  assert.equal(getTask(db, 'rw:job1').state, 'unrecoverable');
});

test('finished task with no image: billed if the provider reported a price, otherwise unknown', async () => {
  for (const [item, kind] of [[{ imageBase64Data: undefined, cost: 0.05 }, 'billed'], [{ imageBase64Data: undefined, cost: undefined }, 'unknown']]) {
    const db = mkdb(), w = world({ readyAt: 1_000, poll: { item } });
    const e = await code(adapterFor(w, db)(REQ));
    assert.equal(e.message, 'IMAGE_PROVIDER_EMPTY_RESULT'); assert.equal(e.runware.costKind, kind);
  }
});

// ---------- ledger reconciliation with mocks (usage rows are what the Durable Object settles the ledger from) ----------
test('ledger: a parked task books nothing; unrecoverable books ONE estimate; reconcile replaces it exactly once', async () => {
  const db = mkdb(), w = world({ poll: { never: true } });
  const e1 = await code(adapterFor(w, db, { maxWaitMs: 10_000, maxTaskAgeMs: 60_000 })(REQ));
  assert.equal(e1.runware.costKind, 'pending');                              // the wrapper must not call recordUsageOnce for 'pending'
  assert.equal(db.q('SELECT * FROM usage').length, 0);
  w.t += 100_000;
  const e2 = await code(adapterFor(w, db, { maxWaitMs: 10_000, maxTaskAgeMs: 60_000 })(REQ));
  const m = e2.runware;
  recordUsageOnce(db, { jobId: 'job1', taskUUID: m.taskUUID, model: m.model, costKind: m.costKind, costUsd: m.costUsd, estimateUsd: 0.2 });
  recordUsageOnce(db, { jobId: 'job1', taskUUID: m.taskUUID, model: m.model, costKind: m.costKind, costUsd: m.costUsd, estimateUsd: 0.2 });   // replayed: still one row
  assert.deepEqual(db.q('SELECT usd,estimated FROM usage').map((r) => [r.usd, r.estimated]), [[0.2, 1]]);
  const r = reconcileUsage(db, { jobId: 'job1', taskUUID: m.taskUUID, usd: 0.0712 });
  assert.deepEqual(r, { jobUsd: 0.0712, stillEstimated: false });
  assert.throws(() => reconcileUsage(db, { jobId: 'job1', taskUUID: m.taskUUID, usd: 0.0712 }), /ALREADY_ACTUAL/);
  assert.equal(db.one('SELECT SUM(usd) s FROM usage').s, 0.0712);
});

test('ledger: a delayed success books the provider-reported price exactly once even when delivered via a resumed invocation', async () => {
  const db = mkdb(), w = world({ readyAt: 200_000 });
  assert.equal((await code(adapterFor(w, db, { maxWaitMs: 30_000 })(REQ))).message, 'IMAGE_PROVIDER_TASK_PENDING');
  w.t += 300_000;
  const out = await adapterFor(w, db)(REQ);
  for (let i = 0; i < 3; i++) recordUsageOnce(db, { jobId: 'job1', taskUUID: out.taskUUID, model: out.model, costKind: 'billed', costUsd: out.costUsd, estimateUsd: 0.2 });
  assert.deepEqual(db.q('SELECT usd,estimated FROM usage').map((r) => [r.usd, r.estimated]), [[0.0712, 0]]);
});

test('no taskStore: legacy single synchronous request, exactly as before (no async delivery, no getResponse)', async () => {
  const w = world({ readyAt: 0 });
  w.fetch = async (_u, init) => { const [t] = JSON.parse(init.body); w.calls.push(t); return new Response(JSON.stringify({ data: [{ taskUUID: t.taskUUID, imageBase64Data: PNG.toString('base64'), cost: 0.01 }] })); };
  const out = await createRunwareImageAdapter({ apiKey: 'k', fetchFn: w.fetch })({ prompt: 'p', surface: 'sfw' });
  assert.equal(w.calls.length, 1); assert.equal(w.calls[0].taskType, 'imageInference'); assert.equal(w.calls[0].deliveryMethod, undefined);
  assert.ok(Buffer.from(out.bytes).equals(PNG));
});

test('lease: default length is 60 s and every poll renews it to now + 60 s (a 150 s task never lets it lapse)', async () => {
  const db = mkdb(), w = world({ readyAt: 150_000 });
  const store = bindTaskStore(db, { taskKey: 'rw:job1', jobId: 'job1' });
  const seen = [];
  const spy = { ...store, renewLease: (o) => { seen.push({ now: o.now, ms: o.ms }); const t = getTask(db, 'rw:job1'); if (t.leaseUntil && t.leaseUntil <= o.now) seen.lapsed = true; return store.renewLease(o); } };
  await createRunwareImageAdapter({ apiKey: 'k', fetchFn: w.fetch, now: w.now, sleep: w.sleep, taskStore: spy })(REQ);
  assert.ok(seen.length > 10, 'renewed on every poll');
  assert.ok(seen.every((s) => s.ms === 60_000), 'default lease length is 60 s');
  assert.ok(!seen.lapsed, 'the lease never expired while the task was being polled');
  assert.equal(getTask(db, 'rw:job1').leaseUntil, null, 'released at the end');
});

test('idempotent redo after success: re-running the same job key stores one task row, one usage row, one price', async () => {
  const db = mkdb(), w = world({ readyAt: 5_000 });
  for (let i = 0; i < 3; i++) {
    const out = await adapterFor(w, db)(REQ);
    recordUsageOnce(db, { jobId: 'job1', taskUUID: out.taskUUID, model: out.model, costKind: 'billed', costUsd: out.costUsd, estimateUsd: 0.2 });
  }
  assert.equal(w.submissions, 1);
  assert.equal(db.q('SELECT * FROM provider_tasks').length, 1);
  assert.deepEqual(db.q('SELECT usd FROM usage').map((r) => r.usd), [0.0712]);
});
