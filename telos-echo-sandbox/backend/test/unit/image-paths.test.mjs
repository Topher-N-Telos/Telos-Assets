import test from 'node:test';
import assert from 'node:assert/strict';
import { PATHWAYS, PATHWAY_VAR, pathwayFor, providerFor, resolveImagePath, selectRenderer, ImagePathError } from '../../src/image-paths.mjs';
import { createRunwareImageAdapter } from '../../../src/runware-image-api.mjs';
import { createOpenAIImageAdapter } from '../../../src/openai-image-api.mjs';

const OK = { OPENAI_API_KEY: 'o', RUNWARE_API_KEY: 'r' };
const ADULT = { RUNWARE_ADULT_PATH_AUTHORIZED: 'true' };
const MASK = { bytes: Buffer.from([1]), mime: 'image/png' };
const code = (fn) => { try { fn(); } catch (e) { return e instanceof ImagePathError ? e.code : `OTHER:${e.message}`; } return null; };

/** Fake factories that record which provider was constructed and called. */
function fakes() {
  const log = { built: [], called: [] };
  const mk = (name) => (opts) => { log.built.push({ name, opts }); return async (a) => { log.called.push({ name, a }); return { bytes: Buffer.from([1]), mime: 'image/png', model: name }; }; };
  return { log, factories: { openai: mk('openai'), runware: mk('runware') } };
}
const sel = (env, args, extra = {}) => { const f = fakes(); const r = selectRenderer(env, args, { screeningActive: true, factories: f.factories, openaiModel: 'm', quality: 'high', size: '1024x1536', moderationMode: 'auto', ...extra }); return { r, ...f }; };

test('defaults: with nothing configured every pathway is OpenAI (pre-Runware behavior)', async () => {
  for (const pw of PATHWAYS) assert.equal(providerFor({}, pw), 'openai');
  assert.equal(providerFor({ SFW_IMAGE_PROVIDER: '' }, 'sfw'), 'openai');
  const { r, log } = sel({ OPENAI_API_KEY: 'o' }, { surface: 'sfw' });
  await r.call({ surface: 'sfw', prompt: 'x' });
  assert.deepEqual(log.built.map((b) => b.name), ['openai']);
  assert.equal(r.pathway, 'sfw');
});

test('each pathway has its own variable; setting one never changes the other', () => {
  assert.notEqual(PATHWAY_VAR.sfw, PATHWAY_VAR.lowmod);
  const env = { ...OK, LOWMOD_IMAGE_PROVIDER: 'runware' };
  assert.equal(providerFor(env, 'sfw'), 'openai');
  assert.equal(providerFor(env, 'lowmod'), 'runware');
  const env2 = { ...OK, SFW_IMAGE_PROVIDER: 'runware' };
  assert.equal(providerFor(env2, 'sfw'), 'runware');
  assert.equal(providerFor(env2, 'lowmod'), 'openai');
});

test('isolation: lowmod->runware leaves SFW renders on OpenAI and never constructs the Runware adapter for them', async () => {
  const env = { ...OK, ...ADULT, LOWMOD_IMAGE_PROVIDER: 'runware' };
  const sfw = sel(env, { surface: 'sfw' }, { moderationMode: 'auto' });
  await sfw.r.call({ surface: 'sfw', prompt: 'x' });
  assert.deepEqual(sfw.log.built.map((b) => b.name), ['openai']);
  assert.equal(sfw.r.pathway, 'sfw');
  const low = sel(env, { surface: 'sfw' }, { moderationMode: 'low', adultAuthorized: true });
  await low.r.call({ surface: 'sfw', prompt: 'x' });
  assert.deepEqual(low.log.built.map((b) => b.name), ['runware']);
  assert.equal(low.r.pathway, 'lowmod');
});

test('isolation: a pathway on OpenAI never receives the Runware key, and Runware never receives the OpenAI key', () => {
  const a = sel({ ...OK, ...ADULT, LOWMOD_IMAGE_PROVIDER: 'runware' }, { surface: 'sfw' }, { moderationMode: 'low', adultAuthorized: true });
  assert.equal(a.log.built[0].opts.apiKey, 'r');
  const b = sel(OK, { surface: 'sfw' });
  assert.equal(b.log.built[0].opts.apiKey, 'o');
});

test('pathway comes from server facts only: low needs the deployment switch AND adult surface or the snapshotted low mode', () => {
  assert.equal(pathwayFor({ surface: 'sfw', moderationMode: 'auto', allowLowModeration: true }), 'sfw');
  assert.equal(pathwayFor({ surface: 'sfw', moderationMode: 'low', allowLowModeration: true }), 'lowmod');
  assert.equal(pathwayFor({ surface: 'adult', moderationMode: 'auto', allowLowModeration: true }), 'lowmod');
  assert.equal(pathwayFor({ surface: 'sfw', moderationMode: 'low', allowLowModeration: false }), 'sfw');
  assert.equal(pathwayFor({ surface: 'adult', moderationMode: 'low', allowLowModeration: false }), 'sfw');
  // ECHO_LOW_MODERATION=false must force even a low-snapshotted job back to the sfw pathway end to end
  const r = sel({ ...OK, ...ADULT, ECHO_LOW_MODERATION: 'false', LOWMOD_IMAGE_PROVIDER: 'runware' }, { surface: 'sfw' }, { moderationMode: 'low', adultAuthorized: true });
  assert.equal(r.r.pathway, 'sfw'); assert.equal(r.r.provider, 'openai');
});

test('explicit error, no fallback: Runware pathway without a key throws and OpenAI is never built', () => {
  const f = fakes();
  assert.throws(() => selectRenderer({ OPENAI_API_KEY: 'o', SFW_IMAGE_PROVIDER: 'runware' }, { surface: 'sfw' }, { factories: f.factories, moderationMode: 'auto' }), /IMAGE_PATH_RUNWARE_KEY_MISSING/);
  assert.deepEqual(f.log.built, []);
  assert.equal(code(() => resolveImagePath({ LOWMOD_IMAGE_PROVIDER: 'runware', OPENAI_API_KEY: 'o', ...ADULT }, { pathway: 'lowmod', adultAuthorized: true })), 'IMAGE_PATH_RUNWARE_KEY_MISSING');
});

test('explicit error, no fallback: masked edit on a Runware pathway throws instead of rerouting to OpenAI', () => {
  const f = fakes();
  assert.throws(() => selectRenderer({ ...OK, SFW_IMAGE_PROVIDER: 'runware' }, { surface: 'sfw', mask: MASK }, { factories: f.factories, moderationMode: 'auto' }), /IMAGE_PATH_RUNWARE_MASK_UNSUPPORTED/);
  assert.deepEqual(f.log.built, []);
  // the same masked edit on the default OpenAI pathway is untouched
  const ok = sel(OK, { surface: 'sfw', mask: MASK });
  assert.equal(ok.r.provider, 'openai');
});

test('explicit error: unknown provider values are rejected, never treated as openai', () => {
  for (const bad of ['Runware', 'RUNWARE', 'openAI', 'azure', 'true', ' runware']) {
    assert.equal(code(() => providerFor({ SFW_IMAGE_PROVIDER: bad }, 'sfw')), 'IMAGE_PATH_PROVIDER_INVALID', bad);
  }
  assert.equal(code(() => providerFor({}, 'nope')), 'IMAGE_PATH_UNKNOWN');
});

test('explicit error: OpenAI pathway without its key keeps the existing OPENAI_KEY_MISSING code; dev mock still allowed', () => {
  assert.equal(code(() => resolveImagePath({ RUNWARE_API_KEY: 'r' }, { pathway: 'sfw' })), 'OPENAI_KEY_MISSING');
  assert.equal(code(() => resolveImagePath({}, { pathway: 'sfw', devMock: true })), null);
});

test('a Runware key alone changes nothing: with no pathway pointed at it, the Runware adapter is never built', () => {
  const r = sel({ OPENAI_API_KEY: 'o', RUNWARE_API_KEY: 'r' }, { surface: 'sfw' }, { moderationMode: 'low' });
  assert.equal(r.r.provider, 'openai');
  assert.deepEqual(r.log.built.map((b) => b.name), ['openai']);
});

test('a provider failure surfaces as that provider\'s own error; the other provider is not called as a fallback', async () => {
  const built = [];
  const factories = {
    openai: () => { built.push('openai'); return async () => ({ bytes: Buffer.from([1]), mime: 'image/png' }); },
    runware: () => { built.push('runware'); return async () => { const e = new Error('IMAGE_PROVIDER_HTTP_429'); e.retryable = true; throw e; }; }
  };
  const r = selectRenderer({ ...OK, ...ADULT, LOWMOD_IMAGE_PROVIDER: 'runware' }, { surface: 'sfw' }, { screeningActive: true, factories, moderationMode: 'low', adultAuthorized: true, quality: 'high', size: '1024x1536' });
  await assert.rejects(r.call({ surface: 'sfw', prompt: 'x' }), /IMAGE_PROVIDER_HTTP_429/);
  assert.deepEqual(built, ['runware']);
});

test('real adapters, mocked network: the Runware pathway hits only api.runware.ai and the OpenAI pathway only api.openai.com; no network is used', async () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const hosts = [];
  const fetchFn = async (url, init) => {
    hosts.push(new URL(url).host);
    if (url.includes('runware')) { const t = JSON.parse(init.body)[0]; return new Response(JSON.stringify({ data: [{ taskUUID: t.taskUUID, imageBase64Data: PNG.toString('base64'), cost: 0.01 }] })); }
    return new Response(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }], usage: {} }));
  };
  const factories = { openai: (o) => createOpenAIImageAdapter({ ...o, fetchFn }), runware: (o) => createRunwareImageAdapter({ ...o, fetchFn }) };
  const env = { ...OK, ...ADULT, LOWMOD_IMAGE_PROVIDER: 'runware' };
  const run = (moderationMode) => selectRenderer(env, { surface: 'sfw' }, { screeningActive: true, factories, moderationMode, adultAuthorized: true, quality: 'low', size: '1024x1024', openaiModel: 'm' }).call({ surface: 'sfw', prompt: 'x' });
  await run('auto'); await run('low');
  assert.deepEqual(hosts, ['api.openai.com', 'api.runware.ai']);
});

test('Runware sends moderation low only under the same conditions as OpenAI', async () => {
  const seen = [];
  const fetchFn = async (url, init) => { const t = JSON.parse(init.body)[0]; seen.push(t.settings.moderation); return new Response(JSON.stringify({ data: [{ taskUUID: t.taskUUID, imageBase64Data: Buffer.from([1, 2]).toString('base64') }] })); };
  const factories = { openai: () => { throw new Error('must not build'); }, runware: (o) => createRunwareImageAdapter({ ...o, fetchFn }) };
  const env = { ...OK, ...ADULT, SFW_IMAGE_PROVIDER: 'runware', LOWMOD_IMAGE_PROVIDER: 'runware' };
  const go = (e, m) => selectRenderer(e, { surface: 'sfw' }, { screeningActive: true, factories, moderationMode: m, adultAuthorized: true, quality: 'low', size: '1024x1024' }).call({ surface: 'sfw', prompt: 'x' });
  await go(env, 'auto'); await go(env, 'low'); await go({ ...env, ECHO_LOW_MODERATION: 'false' }, 'low');
  assert.deepEqual(seen, ['auto', 'low', 'auto']);
});

test('adult authorization: lowmod->runware needs the deployment flag AND the per-user adult authorization, not just low moderation', () => {
  const env = { ...OK, LOWMOD_IMAGE_PROVIDER: 'runware' };
  const f = fakes();
  const go = (e, extra) => selectRenderer(e, { surface: 'sfw' }, { screeningActive: true, factories: f.factories, moderationMode: 'low', ...extra });
  // low moderation alone is not enough
  assert.throws(() => go(env, { adultAuthorized: true }), /IMAGE_PATH_RUNWARE_ADULT_NOT_AUTHORIZED/);
  assert.throws(() => go({ ...env, RUNWARE_ADULT_PATH_AUTHORIZED: 'false' }, { adultAuthorized: true }), /IMAGE_PATH_RUNWARE_ADULT_NOT_AUTHORIZED/);
  assert.throws(() => go({ ...env, RUNWARE_ADULT_PATH_AUTHORIZED: '1' }, { adultAuthorized: true }), /IMAGE_PATH_RUNWARE_ADULT_NOT_AUTHORIZED/);
  // deployment flag without the user's adult authorization is not enough either
  assert.throws(() => go({ ...env, ...ADULT }, { adultAuthorized: false }), /IMAGE_PATH_USER_ADULT_NOT_AUTHORIZED/);
  assert.throws(() => go({ ...env, ...ADULT }, {}), /IMAGE_PATH_USER_ADULT_NOT_AUTHORIZED/);
  assert.deepEqual(f.log.built, [], 'no adapter is built and nothing falls back to OpenAI');
  // both present: allowed
  assert.equal(go({ ...env, ...ADULT }, { adultAuthorized: true }).provider, 'runware');
});

test('adult authorization is not required for, and does not change, the existing OpenAI low-moderation behavior', () => {
  const r = sel(OK, { surface: 'sfw' }, { moderationMode: 'low' });
  assert.equal(r.r.pathway, 'lowmod'); assert.equal(r.r.provider, 'openai');
  // the SFW pathway on Runware does not need or use the adult flags
  assert.equal(sel({ ...OK, SFW_IMAGE_PROVIDER: 'runware' }, { surface: 'sfw' }, { moderationMode: 'auto' }).r.provider, 'runware');
});

test('provider moderation: an NSFW flag from Runware on the sfw pathway rejects the render (job fails, hold released)', async () => {
  const factories = { openai: () => { throw new Error('must not build'); }, runware: () => async () => ({ bytes: Buffer.from([1]), mime: 'image/png', providerNsfwFlag: true }) };
  const r = selectRenderer({ ...OK, SFW_IMAGE_PROVIDER: 'runware' }, { surface: 'sfw' }, { screeningActive: true, factories, moderationMode: 'auto' });
  await assert.rejects(r.call({ surface: 'sfw', prompt: 'x' }), /^Error: IMAGE_PROVIDER_CONTENT_FLAGGED$/);
  const ok = selectRenderer({ ...OK, SFW_IMAGE_PROVIDER: 'runware' }, { surface: 'sfw' }, { screeningActive: true, factories: { ...factories, runware: () => async () => ({ bytes: Buffer.from([1]), providerNsfwFlag: false }) }, moderationMode: 'auto' });
  assert.equal((await ok.call({ surface: 'sfw', prompt: 'x' })).providerNsfwFlag, false);
});

test('provider moderation: the Runware request never disables provider safety (no safety/checkContent/blockContent overrides, moderation auto by default)', async () => {
  let task;
  const fetchFn = async (url, init) => { task = JSON.parse(init.body)[0]; return new Response(JSON.stringify({ data: [{ taskUUID: task.taskUUID, imageBase64Data: Buffer.from([1, 2]).toString('base64') }] })); };
  const factories = { openai: () => { throw new Error('x'); }, runware: (o) => createRunwareImageAdapter({ ...o, fetchFn }) };
  await selectRenderer({ ...OK, SFW_IMAGE_PROVIDER: 'runware' }, { surface: 'sfw' }, { screeningActive: true, factories, moderationMode: 'auto', quality: 'low', size: '1024x1024' }).call({ surface: 'sfw', prompt: 'x' });
  assert.equal(task.settings.moderation, 'auto');
  const body = JSON.stringify(task);
  for (const k of ['checkContent', 'blockContent', 'safety', 'NSFW', 'disableSafety']) assert.ok(!body.includes(k), k);
});

test('a provider content refusal is a coded failure with no retry, no reworded prompt and no second provider', async () => {
  let runwareCalls = 0, openaiBuilt = 0;
  const factories = {
    openai: () => { openaiBuilt++; return async () => ({ bytes: Buffer.from([1]) }); },
    runware: () => async () => { runwareCalls++; const e = new Error('IMAGE_PROVIDER_HTTP_400'); e.retryable = false; throw e; }
  };
  const r = selectRenderer({ ...OK, SFW_IMAGE_PROVIDER: 'runware' }, { surface: 'sfw' }, { screeningActive: true, factories, moderationMode: 'auto' });
  await assert.rejects(r.call({ surface: 'sfw', prompt: 'x' }), /IMAGE_PROVIDER_HTTP_400/);
  assert.equal(runwareCalls, 1); assert.equal(openaiBuilt, 0);
});

test('staging config: generation off, no shared resources, DOs defined without script_name (own storage), adult flag unset', async () => {
  const { readFileSync } = await import('node:fs');
  const toml = readFileSync(new URL('../../wrangler.toml', import.meta.url), 'utf8');
  const staging = toml.slice(toml.indexOf('[env.staging]'));
  assert.match(staging, /name = "telos-echo-api-staging"/);
  assert.match(staging, /GENERATION_ENABLED = "false"/);
  assert.doesNotMatch(staging, /script_name|kv_namespaces|r2_buckets|d1_databases|services|routes?\s*=|RUNWARE_ADULT_PATH_AUTHORIZED|DEV_BYPASS_AUTH|API_KEY\s*=/);
  const prod = toml.slice(0, toml.indexOf('# ----'));
  assert.match(prod, /SFW_IMAGE_PROVIDER = "openai"/); assert.match(prod, /LOWMOD_IMAGE_PROVIDER = "openai"/);
  assert.doesNotMatch(prod, /RUNWARE_ADULT_PATH_AUTHORIZED|GENERATION_ENABLED = "true"/);
});

test('registry guard: RUNWARE_MODEL can only name an ACTIVE model; unqualified, held and FLUX (incl. derivatives) never construct the adapter', () => {
  const env = (m) => ({ ...OK, SFW_IMAGE_PROVIDER: 'runware', ...(m === undefined ? {} : { RUNWARE_MODEL: m }) });
  for (const [m, want] of [['alibaba:qwen-image-edit@2511', 'IMAGE_PATH_MODEL_NOT_ACTIVE'], ['bytedance:seedream@5.5', 'IMAGE_PATH_MODEL_NOT_ACTIVE'], ['exactly:illustrative@training', 'IMAGE_PATH_MODEL_NOT_ACTIVE'],
    ['google:gemini-nano-banana@3', 'IMAGE_PATH_MODEL_NOT_ACTIVE'], ['bfl:2@1', 'IMAGE_PATH_MODEL_EXCLUDED'], ['somebody:flux-remix@7', 'IMAGE_PATH_MODEL_EXCLUDED'], ['not:in-register@1', 'IMAGE_PATH_MODEL_NOT_ACTIVE']]) {
    const f = fakes();
    assert.equal(code(() => selectRenderer(env(m), { surface: 'sfw' }, { screeningActive: true, factories: f.factories, moderationMode: 'auto' })), want, m);
    assert.equal(f.log.built.length, 0, `adapter must not be built for ${m}`);
  }
  // unset and the explicit default are unchanged behavior
  for (const m of [undefined, 'openai:gpt-image@2.6-sunburst']) {
    const f = fakes();
    const r = selectRenderer(env(m), { surface: 'sfw' }, { screeningActive: true, factories: f.factories, moderationMode: 'auto' });
    assert.deepEqual([r.provider, f.log.built.map((b) => b.name)], ['runware', ['runware']]);
  }
  // OpenAI pathways never consult the guard
  const f = fakes();
  selectRenderer({ ...OK, RUNWARE_MODEL: 'bfl:2@1' }, { surface: 'sfw' }, { factories: f.factories, moderationMode: 'auto', openaiModel: 'm' });
  assert.deepEqual(f.log.built.map((b) => b.name), ['openai']);
});
