import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  TASK_SCHEMA, prepareTask, getTask, markSubmitting, markQueued, markSucceeded, markFailed, markUnrecoverable, recordPoll, setNextPoll,
  setDisposition, recordIntegrity, acquireLease, renewLease, releaseLease, dueTasks, openTaskForJob, earliestOpenWake, listTasks, DISPOSITIONS
} from '../../src/provider-tasks.mjs';

const mkdb = () => {
  const d = new DatabaseSync(':memory:');
  for (const s of TASK_SCHEMA) d.exec(s);
  return { raw: d, run: (s, ...p) => d.prepare(s).run(...p), one: (s, ...p) => d.prepare(s).get(...p) ?? null, q: (s, ...p) => d.prepare(s).all(...p) };
};
const mk = (db, key = 'rw:j1', over = {}) => prepareTask(db, { taskKey: key, jobId: 'j1', taskUUID: `uuid-${key}`, model: 'm', fingerprint: 'fp', now: 1000, ...over });

test('identity: a second prepare for the same key returns the ORIGINAL row and UUID, never the new one', () => {
  const db = mkdb();
  const a = mk(db);
  const b = prepareTask(db, { taskKey: 'rw:j1', jobId: 'j1', taskUUID: 'a-different-uuid', now: 5000 });
  assert.equal(b.taskUUID, a.taskUUID); assert.equal(b.createdAt, 1000);
  assert.equal(db.q('SELECT * FROM provider_tasks').length, 1);
});

test('states only move forward and a terminal row is never overwritten', () => {
  const db = mkdb(); mk(db);
  markSubmitting(db, 'rw:j1', 1100); markQueued(db, 'rw:j1', 1200);
  assert.equal(markSubmitting(db, 'rw:j1', 1300).changed, false, 'cannot go back to submitting');
  assert.equal(getTask(db, 'rw:j1').state, 'queued');
  markFailed(db, 'rw:j1', { label: 'IMAGE_PROVIDER_REFUSED_CONTENT', providerCode: 'invalidProviderContent', costKind: 'zero', costUsd: 0, now: 1400 });
  assert.equal(markSucceeded(db, 'rw:j1', { costKind: 'billed', costUsd: 1, providerSha256: 'x', now: 1500 }).changed, false);
  assert.equal(markUnrecoverable(db, 'rw:j1', { now: 1600 }).changed, false);
  const t = getTask(db, 'rw:j1');
  assert.equal(t.state, 'failed'); assert.equal(t.costKind, 'zero'); assert.equal(t.completedAt, 1400); assert.equal(t.providerSha256, null);
});

test('submit time is write-ahead and is never moved by later calls', () => {
  const db = mkdb(); mk(db);
  markSubmitting(db, 'rw:j1', 1100); markSubmitting(db, 'rw:j1', 9999);
  assert.equal(getTask(db, 'rw:j1').submitStartedAt, 1100);
});

test('disposition is written once; unknown dispositions are rejected', () => {
  const db = mkdb(); mk(db);
  assert.equal(setDisposition(db, 'rw:j1', 'delivered', 2000), true);
  assert.equal(setDisposition(db, 'rw:j1', 'unrecoverable', 3000), false);
  assert.equal(getTask(db, 'rw:j1').disposition, 'delivered'); assert.equal(getTask(db, 'rw:j1').dispositionAt, 2000);
  assert.throws(() => setDisposition(db, 'rw:j1', 'released', 1), /UNKNOWN_DISPOSITION/);
  assert.ok(!DISPOSITIONS.includes('released'));
});

test('integrity: provider decoded-bytes hash vs delivered hash — match, mismatch, and written once', () => {
  const db = mkdb(); mk(db); mk(db, 'rw:j2', { jobId: 'j2' });
  for (const k of ['rw:j1', 'rw:j2']) { markSubmitting(db, k, 1); markQueued(db, k, 2); markSucceeded(db, k, { costKind: 'billed', costUsd: 0.07, providerSha256: 'abc', providerBytes: 10, now: 3 }); }
  assert.equal(recordIntegrity(db, 'rw:j1', 'abc'), 'match');
  assert.equal(recordIntegrity(db, 'rw:j2', 'abd'), 'mismatch');
  assert.equal(recordIntegrity(db, 'rw:j1', 'zzz'), 'match', 'first verdict stands');
  assert.equal(getTask(db, 'rw:j1').deliveredSha256, 'abc');
  const db2 = mkdb(); mk(db2);
  assert.equal(recordIntegrity(db2, 'rw:j1', 'abc'), 'no_provider_hash');
});

test('lease: one poller at a time; an expired lease can be taken over (crashed holder)', () => {
  const db = mkdb(); mk(db);
  assert.equal(acquireLease(db, 'rw:j1', { now: 1000, ms: 60000 }), true);
  assert.equal(acquireLease(db, 'rw:j1', { now: 2000, ms: 60000 }), false);
  assert.equal(acquireLease(db, 'rw:j1', { now: 61001, ms: 60000 }), true);
  releaseLease(db, 'rw:j1', 61500);
  assert.equal(acquireLease(db, 'rw:j1', { now: 61600, ms: 60000 }), true);
  renewLease(db, 'rw:j1', { now: 90000, ms: 60000 });
  assert.equal(getTask(db, 'rw:j1').leaseUntil, 150000);
});

test('due tasks: only open, lease-expired, next-poll-reached tasks; terminal tasks never resume', () => {
  const db = mkdb();
  mk(db, 'rw:a', { jobId: 'a' }); mk(db, 'rw:b', { jobId: 'b' }); mk(db, 'rw:c', { jobId: 'c' }); mk(db, 'rw:d', { jobId: 'd' });
  for (const k of ['rw:a', 'rw:b', 'rw:c', 'rw:d']) { markSubmitting(db, k, 1); markQueued(db, k, 2); }
  acquireLease(db, 'rw:b', { now: 1000, ms: 60000 });               // being polled right now
  setNextPoll(db, 'rw:c', 50000, 1000);                             // parked until later
  markFailed(db, 'rw:d', { label: 'X', costKind: 'zero', costUsd: 0, now: 3 });
  assert.deepEqual(dueTasks(db, 10000).map((t) => t.taskKey), ['rw:a']);
  assert.deepEqual(dueTasks(db, 70000).map((t) => t.taskKey), ['rw:a', 'rw:b', 'rw:c']);
  assert.equal(openTaskForJob(db, 'd'), null); assert.equal(openTaskForJob(db, 'a').taskKey, 'rw:a');
  assert.ok(earliestOpenWake(db) !== null);
});

test('owner listing derives latency and carries cost, state and disposition; it holds no imagery or prompt text', () => {
  const db = mkdb(); mk(db);
  markSubmitting(db, 'rw:j1', 1000); markQueued(db, 'rw:j1', 1400); recordPoll(db, 'rw:j1', { now: 1500 }); recordPoll(db, 'rw:j1', { now: 2500 });
  markSucceeded(db, 'rw:j1', { costKind: 'billed', costUsd: 0.0712, providerSha256: 'h', providerBytes: 99, now: 112000 });
  setDisposition(db, 'rw:j1', 'delivered', 112500);
  const [t] = listTasks(db);
  assert.deepEqual(t.latency, { ackMs: 400, totalMs: 111000, pollCount: 2 });
  assert.equal(t.costUsd, 0.0712); assert.equal(t.disposition, 'delivered');
  const cols = db.q('PRAGMA table_info(provider_tasks)').map((c) => c.name);
  assert.ok(!cols.some((c) => /prompt|image_b64|bytes_blob|data$|blob/.test(c)), cols.join());
  assert.ok(db.q('PRAGMA table_info(provider_tasks)').every((c) => c.type !== 'BLOB'));
});

test('source guards: nothing deletes provider_tasks rows; the task table authorizes nothing; durable mode has exactly one inference submission site; gates untouched', () => {
  const src = readdirSync(new URL('../../src/', import.meta.url)).filter((f) => f.endsWith('.mjs')).map((f) => [f, readFileSync(new URL(`../../src/${f}`, import.meta.url), 'utf8')]);
  for (const [f, s] of src) assert.ok(!/DELETE\s+FROM\s+provider_tasks/i.test(s), `${f} deletes provider tasks`);
  const gates = src.filter(([f]) => ['image-paths.mjs', 'safety.mjs'].includes(f));
  for (const [f, s] of gates) assert.ok(!/provider_tasks|provider-tasks/.test(s), `${f} must not consult the task table`);
  const adapter = readFileSync(new URL('../../../src/runware-image-api.mjs', import.meta.url), 'utf8');
  const durable = adapter.slice(adapter.indexOf('async function durableRender'), adapter.indexOf('/** Reference format'));
  assert.equal((durable.match(/deliveryMethod: 'async'/g) ?? []).length, 1, 'one async submission site');
  assert.equal((durable.match(/taskType: 'imageInference'/g) ?? []).length, 0, 'durable mode never builds an inference request itself');
  assert.ok(!/RUNWARE_ADULT_PATH_AUTHORIZED|screeningActive/.test(adapter), 'the adapter holds no authorization logic');
  const doSrc = readFileSync(new URL('../../src/user-do.mjs', import.meta.url), 'utf8');
  assert.ok(!/\/api\/_admin\/runware\/(qualify|generate)/.test(doSrc + readFileSync(new URL('../../src/worker.mjs', import.meta.url), 'utf8')), 'no separate generation route');
  assert.ok(!/UPDATE\s+provider_tasks/i.test(doSrc), 'the Durable Object only goes through the provider-tasks module');
});
