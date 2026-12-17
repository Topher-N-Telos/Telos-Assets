import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunwareImageAdapter, classifyRunwareError } from '../../../src/runware-image-api.mjs';
import { runwareCheck, CHECK_TASK_TYPES } from '../../src/runware-check.mjs';
import { selectRenderer } from '../../src/image-paths.mjs';

// ALL responses below are SIMULATED from Runware's documented shapes (runware.ai/docs/models-api/content-safety, /docs/platform/authentication). No network.
const j = (body, status = 200) => async () => new Response(JSON.stringify(body), { status });
const render = (fetchFn, extra = {}) => createRunwareImageAdapter({ apiKey: 'k', fetchFn, ...extra })({ prompt: 'x', surface: 'sfw', quality: 'low', size: '1024x1024' });
const fail = async (p) => { try { await p; } catch (e) { return e; } return null; };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]).toString('base64');

test('classification: each refusal type gets its own non-retryable code; other failures stay HTTP codes', async () => {
  const cases = [
    [{ errors: [{ code: 'invalidApiKey', message: 'Invalid API key' }] }, 401, 'IMAGE_PROVIDER_AUTH_FAILED'],
    [{ data: [], errors: [{ code: 'rejectedContent', message: 'The content was refused by moderation.', parameter: 'positivePrompt', retryable: false }] }, 200, 'IMAGE_PROVIDER_REQUEST_BLOCKED'],
    [{ data: [], errors: [{ code: 'sensitiveContentDetected' }] }, 200, 'IMAGE_PROVIDER_REQUEST_BLOCKED'],
    [{ data: [], errors: [{ code: 'invalidProviderContent' }] }, 400, 'IMAGE_PROVIDER_REFUSED_CONTENT'],
    [{ errors: [{ code: 'somethingElse', status: 503 }] }, 200, 'IMAGE_PROVIDER_HTTP_503']
  ];
  for (const [body, status, want] of cases) {
    const e = await fail(render(j(body, status)));
    assert.equal(e.message, want);
    if (want !== 'IMAGE_PROVIDER_HTTP_503') assert.equal(e.retryable, false, want);
  }
  assert.equal(classifyRunwareError(undefined, 500), 'IMAGE_PROVIDER_HTTP_500');
  assert.equal((await fail(render(j({ errors: [{ code: 'invalidProviderContent' }] }, 400)))).providerDiagnostic.includes('invalidProviderContent'), true);
});

test('refusal vs flagged: a refusal throws and returns no image; a flagged result is delivered WITH the flag and is not mistaken for a refusal', async () => {
  const refused = await fail(render(j({ data: [], errors: [{ code: 'invalidProviderContent' }] })));
  assert.equal(refused.message, 'IMAGE_PROVIDER_REFUSED_CONTENT');
  const flagged = await render(async (u, init) => { const t = JSON.parse(init.body)[0]; return new Response(JSON.stringify({ data: [{ taskUUID: t.taskUUID, imageBase64Data: PNG, NSFWContent: true, cost: 0.01 }] })); });
  assert.equal(flagged.providerNsfwFlag, true); assert.ok(flagged.bytes.length);
  const unchecked = await render(async (u, init) => { const t = JSON.parse(init.body)[0]; return new Response(JSON.stringify({ data: [{ taskUUID: t.taskUUID, imageBase64Data: PNG }] })); });
  assert.equal(unchecked.providerNsfwFlag, null, 'no checkContent => flag is unknown (null), not false');
});

test('end to end through the router: refusal and flagged outcomes on the sfw pathway are both failures with distinct codes', async () => {
  const env = { OPENAI_API_KEY: 'o', RUNWARE_API_KEY: 'r', SFW_IMAGE_PROVIDER: 'runware' };
  const mk = (fetchFn) => ({ openai: () => { throw new Error('must not build'); }, runware: (o) => createRunwareImageAdapter({ ...o, fetchFn }) });
  const go = (fetchFn) => selectRenderer(env, { surface: 'sfw' }, { screeningActive: true, factories: mk(fetchFn), moderationMode: 'auto', quality: 'low', size: '1024x1024' }).call({ surface: 'sfw', prompt: 'x' });
  assert.equal((await fail(go(j({ errors: [{ code: 'invalidProviderContent' }] })))).message, 'IMAGE_PROVIDER_REFUSED_CONTENT');
  assert.equal((await fail(go(async (u, init) => { const t = JSON.parse(init.body)[0]; return new Response(JSON.stringify({ data: [{ taskUUID: t.taskUUID, imageBase64Data: PNG, NSFWContent: true }] })); }))).message, 'IMAGE_PROVIDER_CONTENT_FLAGGED');
});

// Fake WebSocket: records what was sent, answers with `reply` (or nothing).
const fakeWs = (reply, log = {}) => async () => {
  const L = {};
  return { addEventListener: (t, fn) => { L[t] = fn; }, send: (m) => { log.sent = JSON.parse(m); log.sends = (log.sends ?? 0) + 1; if (reply !== undefined) setTimeout(() => L.message?.({ data: JSON.stringify(reply) }), 0); }, close: () => { log.closed = true; } };
};

test('connectivity check: disabled unless RUNWARE_CHECK_ENABLED=true (production default), 503 without a key, never connects in either case', async () => {
  let connects = 0; const c = async () => { connects++; throw new Error('x'); };
  assert.equal((await runwareCheck({ RUNWARE_API_KEY: 'k' }, c)).status, 404);
  assert.equal((await runwareCheck({ RUNWARE_CHECK_ENABLED: 'true' }, c)).body.error, 'RUNWARE_KEY_MISSING');
  assert.equal(connects, 0);
});

test('connectivity check: sends exactly one authentication message and nothing else; key not in result; socket closed', async () => {
  const log = {};
  const r = await runwareCheck({ RUNWARE_CHECK_ENABLED: 'true', RUNWARE_API_KEY: 'SECRETKEY', GENERATION_ENABLED: 'false' }, fakeWs({ data: [{ taskType: 'authentication', connectionSessionUUID: 'u-1' }] }, log));
  assert.equal(log.sends, 1);
  assert.deepEqual(log.sent, [{ taskType: 'authentication', apiKey: 'SECRETKEY' }]);
  assert.ok(!JSON.stringify(log.sent).match(/imageInference|accountManagement|modelSearch/));
  assert.deepEqual(CHECK_TASK_TYPES.slice(), ['authentication']);
  assert.equal(r.status, 200); assert.equal(r.body.authenticated, true); assert.equal(r.body.generation, false); assert.equal(r.body.generationEnabled, false);
  assert.ok(!JSON.stringify(r).includes('SECRETKEY') && !JSON.stringify(r).includes('u-1'));
  assert.equal(log.closed, true);
});

test('connectivity check: invalid key, unexpected reply, timeout and unreachable are distinct explicit results', async () => {
  const env = { RUNWARE_CHECK_ENABLED: 'true', RUNWARE_API_KEY: 'k' };
  const bad = await runwareCheck(env, fakeWs({ errors: [{ code: 'invalidApiKey', message: 'Invalid API key. Get one at https://runware.ai/signup', parameter: 'apiKey', taskType: 'authentication' }] }));
  assert.equal(bad.body.error, 'IMAGE_PROVIDER_AUTH_FAILED'); assert.equal(bad.body.authenticated, false);
  const odd = await runwareCheck(env, fakeWs({ hello: 1 }));
  assert.equal(odd.body.error, 'RUNWARE_UNEXPECTED_RESPONSE'); assert.equal(odd.body.authenticated, null);
  const slow = await runwareCheck(env, fakeWs(undefined), 20);
  assert.equal(slow.body.error, 'RUNWARE_TIMEOUT');
  const down = await runwareCheck(env, async () => { throw new Error('net'); });
  assert.equal(down.body.error, 'RUNWARE_UNREACHABLE');
});
