import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA, requestFingerprint, reconcileUsage, recordUsageOnce, recordEvent, appendDispute, listRegister, decisionForError, DECISIONS } from '../../src/moderation-register.mjs';
import { resolveImagePath, selectRenderer, ImagePathError } from '../../src/image-paths.mjs';
import { createRunwareImageAdapter, failureCostKind } from '../../../src/runware-image-api.mjs';
import { outputScreeningActive } from '../../src/safety.mjs';

const mkdb = () => {
  const d = new DatabaseSync(':memory:');
  d.exec('CREATE TABLE usage(id TEXT PRIMARY KEY, job_id TEXT, ts INTEGER, model TEXT, usd REAL, estimated INTEGER, raw TEXT)');
  for (const s of SCHEMA) d.exec(s);
  return { raw: d, run: (s, ...p) => d.prepare(s).run(...p), one: (s, ...p) => d.prepare(s).get(...p) ?? null, q: (s, ...p) => d.prepare(s).all(...p) };
};
const REQ = { prompt: 'a calm man in a linen shirt', model: 'm', size: '1024x1536', quality: 'high', surface: 'sfw', pathway: 'sfw', hasMask: false, referenceImages: [{ mime: 'image/png', bytes: new Uint8Array([1, 2, 3]) }] };
const ev = (db, over = {}) => recordEvent(db, { jobId: 'j1', taskUUID: 't1', pathway: 'sfw', provider: 'runware', model: 'm', decision: 'provider_refused_content', providerCode: 'invalidProviderContent', fingerprint: 'fp', costKind: 'zero', costUsd: 0, ...over });

test('fingerprint: stable, sensitive to prompt/settings/references, and reveals neither prompt nor image bytes', async () => {
  const a = await requestFingerprint(REQ), b = await requestFingerprint({ ...REQ });
  assert.equal(a, b); assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, await requestFingerprint({ ...REQ, prompt: 'x' }));
  assert.notEqual(a, await requestFingerprint({ ...REQ, size: '1024x1024' }));
  assert.notEqual(a, await requestFingerprint({ ...REQ, referenceImages: [{ mime: 'image/png', bytes: new Uint8Array([9]) }] }));
  assert.ok(!a.includes('linen'));
  // a caller-supplied stable basis wins over the (per-job) assembled prompt, so retries with different assembled prompts still link
  assert.equal(await requestFingerprint({ ...REQ, basis: { b: 1 }, prompt: 'job-1' }), await requestFingerprint({ ...REQ, basis: { b: 1 }, prompt: 'job-2' }));
  assert.notEqual(await requestFingerprint({ ...REQ, basis: { b: 1 } }), await requestFingerprint({ ...REQ, basis: { b: 2 } }));
});

test('register is append-only: retries keep every earlier decision and number the attempts; replay of the same call adds nothing', () => {
  const db = mkdb();
  assert.equal(ev(db, { taskUUID: 't1' }).attempt, 1);
  assert.equal(ev(db, { taskUUID: 't1' }).duplicate, true);                                   // same job + task + decision = replay
  assert.equal(ev(db, { jobId: 'j2', taskUUID: 't2', decision: 'output_flagged', costKind: 'billed', costUsd: 0.01 }).attempt, 2);
  assert.equal(ev(db, { jobId: 'j3', taskUUID: 't3', decision: 'provider_refused_request' }).attempt, 3);
  const r = listRegister(db);
  assert.deepEqual(r.map((e) => [e.jobId, e.decision, e.attempt, e.providerTaskUuid]), [['j1', 'provider_refused_content', 1, 't1'], ['j2', 'output_flagged', 2, 't2'], ['j3', 'provider_refused_request', 3, 't3']]);
  assert.ok(r.every((e) => e.requestFingerprint === 'fp'));
});

test('disputes append to a history; a later outcome never rewrites an earlier one or the event', () => {
  const db = mkdb(); const { id } = ev(db);
  const before = JSON.stringify(db.q('SELECT * FROM moderation_events'));
  appendDispute(db, { eventId: id, status: 'opened', note: 'looks like a false positive', now: 1000 });
  appendDispute(db, { eventId: id, status: 'submitted_to_provider', now: 2000 });
  appendDispute(db, { eventId: id, status: 'provider_upheld', note: 'provider kept the refusal', now: 3000 });
  appendDispute(db, { eventId: id, status: 'provider_overturned', now: 4000 });
  const e = listRegister(db)[0];
  assert.deepEqual(e.disputeHistory.map((d) => d.status), ['opened', 'submitted_to_provider', 'provider_upheld', 'provider_overturned']);
  assert.equal(e.currentStatus, 'provider_overturned');
  assert.equal(JSON.stringify(db.q('SELECT * FROM moderation_events')), before);           // the event row itself never changed
  assert.throws(() => appendDispute(db, { eventId: 'nope', status: 'opened' }), /NOT_FOUND/);
  assert.throws(() => appendDispute(db, { eventId: id, status: 'released' }), /FIELD_INVALID/);   // no "release" status exists
  assert.throws(() => appendDispute(db, { eventId: id, status: 'opened', note: 'x'.repeat(501) }), /FIELD_INVALID/);
});

test('no imagery or prompt text can be stored: schema has no blob/prompt columns, and events hold only the documented fields', () => {
  const db = mkdb();
  const cols = db.q("SELECT name,type FROM pragma_table_info('moderation_events')").map((c) => c.name);
  assert.deepEqual(cols, ['id', 'job_id', 'ts', 'pathway', 'provider', 'model', 'decision', 'provider_code', 'provider_task_uuid', 'request_fingerprint', 'attempt', 'cost_kind', 'cost_usd']);
  assert.ok(!SCHEMA.join(' ').match(/BLOB|prompt|bytes|image_data/i));
});

test('the register can never authorize release: nothing in the render path reads it, and the source never UPDATEs or DELETEs it', () => {
  const dir = new URL('../../src/', import.meta.url);
  const own = ['moderation-register.mjs'];
  for (const f of readdirSync(dir)) {
    const src = readFileSync(new URL(f, dir), 'utf8');
    if (!own.includes(f)) assert.ok(!/moderation_disputes/.test(src), `${f} must not touch the disputes table directly`);
    assert.ok(!/(UPDATE|DELETE\s+FROM)\s+moderation_/i.test(src), `${f} must never UPDATE/DELETE the register`);
  }
  for (const f of ['image-paths.mjs', 'safety.mjs', 'echo.mjs', 'common.mjs']) assert.ok(!/listRegister|appendDispute|moderation-register/.test(readFileSync(new URL(f, dir), 'utf8')), `${f} must not consult the register`);
  assert.ok(!/listRegister|moderation_events/.test(readFileSync(new URL('../../../src/scene-image-service.mjs', import.meta.url), 'utf8')));
  const ud = readFileSync(new URL('user-do.mjs', dir), 'utf8');
  assert.equal((ud.match(/listRegister\(/g) ?? []).length, 1, 'listRegister only for the owner-only GET route');
  assert.ok(DECISIONS.every((d) => decisionForError({ provider_refused_request: 'IMAGE_PROVIDER_REQUEST_BLOCKED', provider_refused_content: 'IMAGE_PROVIDER_REFUSED_CONTENT', output_flagged: 'IMAGE_PROVIDER_CONTENT_FLAGGED', screening_rejected: 'IMAGE_FAILED_SAFEGUARDS_OR_FIDELITY' }[d]) === d));
});

test('accounting: billed once at the real price, unknown booked as an ESTIMATE (never zero), certain-zero books nothing; replays never double count', () => {
  const db = mkdb(); const usd = (id) => db.one('SELECT usd,estimated FROM usage WHERE id=?', id);
  assert.deepEqual(recordUsageOnce(db, { jobId: 'j', taskUUID: 'a', model: 'm', costKind: 'billed', costUsd: 0.0123, estimateUsd: 0.05 }), { booked: true, usd: 0.0123, estimated: false });
  recordUsageOnce(db, { jobId: 'j', taskUUID: 'a', model: 'm', costKind: 'billed', costUsd: 0.0123, estimateUsd: 0.05 });      // replay
  assert.equal(db.one('SELECT COUNT(*) n FROM usage').n, 1);
  assert.deepEqual({ ...usd('rw:j:a') }, { usd: 0.0123, estimated: 0 });
  assert.deepEqual(recordUsageOnce(db, { jobId: 'j', taskUUID: 'b', costKind: 'unknown', costUsd: null, estimateUsd: 0.05 }), { booked: true, usd: 0.05, estimated: true });
  assert.deepEqual({ ...usd('rw:j:b') }, { usd: 0.05, estimated: 1 });
  assert.deepEqual(recordUsageOnce(db, { jobId: 'j', taskUUID: 'c', costKind: 'billed', costUsd: null, estimateUsd: 0.05 }), { booked: true, usd: 0.05, estimated: true });   // "billed" without a price is still unknown
  assert.deepEqual(recordUsageOnce(db, { jobId: 'j', taskUUID: 'z', costKind: 'zero', costUsd: 0, estimateUsd: 0.05 }), { booked: false });
  assert.equal(usd('rw:j:z'), null);
  const sum = db.one('SELECT SUM(usd) usd, MAX(estimated) est, COUNT(*) n FROM usage'); assert.equal(sum.n, 3); assert.equal(sum.est, 1);
});

test('adapter failures carry task id and cost certainty: refusals/4xx = zero, 5xx / timeout / empty result = unknown', async () => {
  const run = (f) => createRunwareImageAdapter({ apiKey: 'k', fetchFn: f })({ prompt: 'x', surface: 'sfw', quality: 'low', size: '1024x1024' }).then(() => null, (e) => e);
  const j = (body, status = 200) => async () => new Response(JSON.stringify(body), { status });
  const refused = await run(j({ errors: [{ code: 'invalidProviderContent' }] }, 400));
  assert.equal(refused.message, 'IMAGE_PROVIDER_REFUSED_CONTENT'); assert.equal(refused.runware.costKind, 'zero'); assert.equal(refused.runware.costUsd, 0); assert.match(refused.runware.taskUUID, /^[0-9a-f-]{36}$/); assert.equal(refused.runware.providerCode, 'invalidProviderContent');
  assert.equal((await run(j({ errors: [{ code: 'rejectedContent' }] }))).runware.costKind, 'zero');
  assert.equal((await run(j({ error: 'x' }, 429))).runware.costKind, 'zero');
  const five = await run(j({ errors: [{ code: 'busy' }] }, 503)); assert.equal(five.runware.costKind, 'unknown'); assert.equal(five.runware.costUsd, null);
  assert.equal((await run(async () => { throw new Error('timeout'); })).runware.costKind, 'unknown');
  assert.equal((await run(async () => new Response('<html>', { status: 502 }))).runware.costKind, 'unknown');
  const empty = await run(async (u, init) => new Response(JSON.stringify({ data: [{ taskUUID: JSON.parse(init.body)[0].taskUUID }] })));
  assert.equal(empty.message, 'IMAGE_PROVIDER_EMPTY_RESULT'); assert.equal(empty.runware.costKind, 'unknown');
  assert.equal(failureCostKind('IMAGE_PROVIDER_HTTP_500', 500), 'unknown');
});

test('flagged output: rejected, carries task id + price (or unknown) for the ledger, and never returns the bytes', async () => {
  const env = { OPENAI_API_KEY: 'o', RUNWARE_API_KEY: 'r', SFW_IMAGE_PROVIDER: 'runware' };
  const go = (cost) => selectRenderer(env, { surface: 'sfw' }, { screeningActive: true, moderationMode: 'auto', quality: 'low', size: '1024x1024', factories: { openai: () => { throw new Error('no'); }, runware: () => async () => ({ bytes: Buffer.from('SECRET'), taskUUID: 'tk', model: 'm', costUsd: cost, providerNsfwFlag: true }) } }).call({ surface: 'sfw', prompt: 'x' });
  const e1 = await go(0.02).catch((e) => e); assert.equal(e1.message, 'IMAGE_PROVIDER_CONTENT_FLAGGED'); assert.deepEqual({ ...e1.runware }, { taskUUID: 'tk', model: 'm', providerCode: null, costKind: 'billed', costUsd: 0.02 });
  const e2 = await go(null).catch((e) => e); assert.equal(e2.runware.costKind, 'unknown'); assert.equal(e2.runware.costUsd, null);
  assert.ok(!JSON.stringify(e1, Object.getOwnPropertyNames(e1)).includes('SECRET'));
});

test('SFW activation of Runware requires real output screening; OpenAI SFW and the lowmod path are untouched by the gate', () => {
  const env = { OPENAI_API_KEY: 'o', RUNWARE_API_KEY: 'r', SFW_IMAGE_PROVIDER: 'runware' };
  assert.equal(outputScreeningActive({}), false);
  assert.throws(() => resolveImagePath(env, { pathway: 'sfw' }), (e) => e instanceof ImagePathError && e.code === 'IMAGE_PATH_RUNWARE_SFW_SCREENING_REQUIRED');
  // naming a screener that does not exist (or the SCREEN_MODE drill) is not screening
  assert.throws(() => resolveImagePath({ ...env, OUTPUT_SCREENING_PROVIDER: 'anything' }, { pathway: 'sfw' }), /IMAGE_PATH_RUNWARE_SFW_SCREENING_REQUIRED/);
  assert.throws(() => resolveImagePath({ ...env, SCREEN_MODE: 'reject-all' }, { pathway: 'sfw' }), /IMAGE_PATH_RUNWARE_SFW_SCREENING_REQUIRED/);
  assert.equal(resolveImagePath(env, { pathway: 'sfw', screeningActive: true }).provider, 'runware');
  assert.equal(resolveImagePath({ OPENAI_API_KEY: 'o' }, { pathway: 'sfw' }).provider, 'openai');
  assert.equal(resolveImagePath({ OPENAI_API_KEY: 'o', RUNWARE_API_KEY: 'r', LOWMOD_IMAGE_PROVIDER: 'runware', RUNWARE_ADULT_PATH_AUTHORIZED: 'true' }, { pathway: 'lowmod', adultAuthorized: true }).provider, 'runware');
  const toml = readFileSync(new URL('../../wrangler.toml', import.meta.url), 'utf8');
  // production (everything before [env.staging]) keeps the SFW default on openai; ONLY the staging block may select runware (owner approval 2026-12-25, one Sunburst 2.6 test) and the registered screener
  const prod = toml.slice(0, toml.indexOf('[env.staging]'));
  assert.match(prod, /SFW_IMAGE_PROVIDER = "openai"/); assert.match(prod, /LOWMOD_IMAGE_PROVIDER = "openai"/);
  assert.ok(!/SFW_IMAGE_PROVIDER = "runware"/.test(prod));
  assert.ok(!/OUTPUT_SCREENING_PROVIDER|RENDER_STAGING_MODELS|SFW_STAGE_PROVIDERS/.test(toml.slice(0, toml.indexOf('[env.staging]'))));
  assert.match(toml.slice(toml.indexOf('[env.staging.vars]')), /OUTPUT_SCREENING_PROVIDER = "openai-moderation"/);
  assert.match(toml, /GENERATION_ENABLED = "false"/);
});

test('reconcile: an estimate is replaced (set, not added) by the real price; a real charge is never touched; repeating changes nothing', () => {
  const db = mkdb(); const row = (id) => db.one('SELECT usd,estimated FROM usage WHERE id=?', id);
  recordUsageOnce(db, { jobId: 'j', taskUUID: 'real', costKind: 'billed', costUsd: 0.02, estimateUsd: 0.05 });
  recordUsageOnce(db, { jobId: 'j', taskUUID: 'est', costKind: 'unknown', costUsd: null, estimateUsd: 0.05 });
  assert.equal(db.one('SELECT SUM(usd) s FROM usage').s, 0.07);                                // 0.02 actual + 0.05 estimate
  assert.deepEqual(reconcileUsage(db, { jobId: 'j', taskUUID: 'est', usd: 0.03 }), { jobUsd: 0.05, stillEstimated: false });
  assert.deepEqual({ ...row('rw:j:est') }, { usd: 0.03, estimated: 0 });                       // replaced, not 0.05 + 0.03
  assert.equal(db.one('SELECT COUNT(*) n FROM usage').n, 2);
  assert.throws(() => reconcileUsage(db, { jobId: 'j', taskUUID: 'est', usd: 0.03 }), /ALREADY_ACTUAL/);   // second call is refused, total unchanged
  assert.throws(() => reconcileUsage(db, { jobId: 'j', taskUUID: 'real', usd: 0.5 }), /ALREADY_ACTUAL/);   // real charges are immutable
  assert.throws(() => reconcileUsage(db, { jobId: 'j', taskUUID: 'none', usd: 0.01 }), /NOT_FOUND/);
  assert.throws(() => reconcileUsage(db, { jobId: 'j', taskUUID: 'est', usd: -1 }), /FIELD_INVALID/);
  assert.equal(db.one('SELECT SUM(usd) s FROM usage').s, 0.05);
  // a later replay of the original failed call must not re-add the estimate
  recordUsageOnce(db, { jobId: 'j', taskUUID: 'est', costKind: 'unknown', costUsd: null, estimateUsd: 0.05 });
  assert.equal(db.one('SELECT SUM(usd) s FROM usage').s, 0.05);
});
