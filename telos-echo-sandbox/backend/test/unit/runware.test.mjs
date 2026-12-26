import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunwareImageAdapter, RUNWARE_DEFAULT_MODEL } from '../../../src/runware-image-api.mjs';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8]);
const ref = (mime = 'image/png') => ({ bytes: Buffer.from([1, 2, 3, 4]), mime });

/** Mock Runware: records the request, answers with the given item(s) or a failure. */
function mock({ status = 200, body, item } = {}) {
  const calls = [];
  const fetchFn = async (url, init) => {
    const task = JSON.parse(init.body)[0];
    calls.push({ url, init, task });
    const payload = body ?? { data: [{ taskType: 'imageInference', taskUUID: task.taskUUID, imageUUID: 'u', imageBase64Data: PNG.toString('base64'), cost: 0.0682, ...item }] };
    return new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), { status });
  };
  return { fetchFn, calls };
}
const make = (m, extra = {}) => createRunwareImageAdapter({ apiKey: 'k', fetchFn: m.fetchFn, ...extra });
const base = { prompt: 'a portrait', surface: 'sfw' };

test('runware: request shape, refs as data URIs, PNG base64 out, real cost returned', async () => {
  const m = mock();
  const r = await make(m)({ ...base, referenceImages: [ref(), ref('image/jpeg')], quality: 'high', size: '1024x1536' });
  const { task, init, url } = m.calls[0];
  assert.equal(url, 'https://api.runware.ai/v1');
  assert.equal(init.headers.Authorization, 'Bearer k');
  assert.equal(task.taskType, 'imageInference');
  assert.equal(task.model, RUNWARE_DEFAULT_MODEL);
  assert.equal(task.model, 'openai:gpt-image@2.6-sunburst');
  assert.deepEqual([task.width, task.height], [1024, 1536]);
  assert.equal(task.outputType, 'base64Data'); assert.equal(task.outputFormat, 'PNG'); assert.equal(task.includeCost, true);
  assert.equal(task.settings.quality, 'high'); assert.equal(task.settings.moderation, 'auto');
  assert.equal(task.inputs.referenceImages.length, 2);
  assert.match(task.inputs.referenceImages[0], /^data:image\/png;base64,/);
  assert.match(task.inputs.referenceImages[1], /^data:image\/jpeg;base64,/);
  assert.deepEqual(r.bytes, PNG); assert.equal(r.mime, 'image/png'); assert.equal(r.costUsd, 0.0682);
  assert.equal(r.provider, 'runware'); assert.equal(r.usage, null);
});

test('runware: no references means no inputs block; data-URI responses decode too', async () => {
  const m = mock({ item: { imageBase64Data: undefined, imageDataURI: `data:image/png;base64,${PNG.toString('base64')}` } });
  const r = await make(m)(base);
  assert.equal(m.calls[0].task.inputs, undefined);
  assert.deepEqual(r.bytes, PNG);
});

test('runware: moderation low only under the same rule as the OpenAI adapter', async () => {
  const run = async (extra, args) => { const m = mock(); const r = await make(m, extra)({ ...base, ...args }); return [m.calls[0].task.settings.moderation, r.moderation]; };
  assert.deepEqual(await run({}, { surface: 'adult' }), ['auto', 'auto']);                                              // switch off -> auto, even on adult
  assert.deepEqual(await run({ allowLowModeration: true }, { surface: 'sfw' }), ['auto', 'auto']);                     // switch on, plain sfw -> auto
  assert.deepEqual(await run({ allowLowModeration: true }, { surface: 'adult' }), ['low', 'low']);
  assert.deepEqual(await run({ allowLowModeration: true }, { moderationMode: 'low' }), ['low', 'low']);                // server-snapshotted per-user mode
});

test('runware: fails closed on bad input, masks, and missing key', async () => {
  const m = mock(); const render = make(m);
  await assert.rejects(render({ ...base, surface: 'whatever' }), /UNTRUSTED_SURFACE/);
  await assert.rejects(render({ ...base, prompt: '' }), /PROMPT_REQUIRED/);
  await assert.rejects(render({ ...base, mask: { bytes: PNG, mime: 'image/png' } }), /RUNWARE_MASK_UNSUPPORTED/);
  await assert.rejects(render({ ...base, quality: 'ultra' }), /INVALID_IMAGE_QUALITY/);
  await assert.rejects(render({ ...base, size: '1000x1000' }), /INVALID_IMAGE_SIZE/);                                  // not a multiple of 16
  await assert.rejects(render({ ...base, referenceImages: [ref('image/gif')] }), /UNSUPPORTED_CANON_REFERENCE_FORMAT/);
  await assert.rejects(render({ ...base, referenceImages: Array(17).fill(ref()) }), /TOO_MANY_REFERENCES/);
  assert.equal(m.calls.length, 0);                                                                                      // nothing reached the provider
  assert.throws(() => createRunwareImageAdapter({ apiKey: '' }), /RUNWARE_API_KEY_REQUIRED_SERVER_SIDE/);
});

test('runware: every existing app size is accepted', async () => {
  for (const size of ['1024x1536', '1024x1024', '1536x1024']) { const m = mock(); await make(m)({ ...base, size }); assert.deepEqual([m.calls[0].task.width, m.calls[0].task.height], size.split('x').map(Number)); }
});

test('runware: provider failures carry status/retryable, hide raw text, and empty results are errors', async () => {
  const fail = async (m) => { try { await make(m)(base); } catch (e) { return e; } };
  const e429 = await fail(mock({ status: 429, body: 'slow down' }));
  assert.equal(e429.message, 'IMAGE_PROVIDER_HTTP_429'); assert.equal(e429.retryable, true); assert.equal(e429.providerDiagnostic, 'slow down');
  const e400 = await fail(mock({ status: 400, body: { errors: [{ code: 'x', message: 'bad prompt' }] } }));
  assert.equal(e400.retryable, false);
  const e200 = await fail(mock({ body: { errors: [{ status: 503, code: 'busy' }] } }));                                   // errors inside a 200 body still fail
  assert.equal(e200.status, 503); assert.equal(e200.retryable, true);
  const empty = await fail(mock({ body: { data: [{ taskUUID: 'x', imageUUID: 'u' }] } }));
  assert.equal(empty.message, 'IMAGE_PROVIDER_EMPTY_RESULT');
});

test('runware: cost is null (not guessed) when the provider omits it; NSFW flag passes through', async () => {
  const r = await make(mock({ item: { cost: undefined, NSFWContent: true } }))(base);
  assert.equal(r.costUsd, null); assert.equal(r.providerNsfwFlag, true);
});
