import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodePng, encodePng } from '../../src/png.mjs';
import { preserveOutsideMask, FIDELITY_LIMITS } from '../../src/fidelity.mjs';
import { createRunwareImageAdapter, INPAINT_PROFILES } from '../../../src/runware-image-api.mjs';
import { openaiModerationScreener, screenOutput, outputScreeningActive, OUTPUT_SCREENERS } from '../../src/safety.mjs';
import { authorizeStage, resolveProviderGates, selectRenderer, ImagePathError } from '../../src/image-paths.mjs';
import { planRender } from '../../src/render-plan.mjs';
import { QUAL_ASSETS } from '../../src/qual-assets.mjs';

const JUG = 'runware/rundiffusion:200@100';
const ENV = { RUNWARE_API_KEY: 'r', OPENAI_API_KEY: 'o', SFW_STAGE_PROVIDERS: 'runware', RENDER_STAGING_MODELS: JUG, OUTPUT_SCREENING_PROVIDER: 'openai-moderation', RENDER_MAX_USD_PER_JOB: '0.04', RENDER_MAX_STAGES: '1' };
const W = 64, H = 96;
const img = (fn, channels = 3) => { const d = new Uint8Array(W * H * channels); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const v = fn(x, y); for (let c = 0; c < channels; c++) d[(y * W + x) * channels + c] = v[c] ?? v[0]; } return { width: W, height: H, channels, data: d }; };
const inRect = (x, y, r) => x >= r[0] && x < r[2] && y >= r[1] && y < r[3];
const RECT = [20, 70, 44, 90], HEAD = [10, 4, 54, 30];
const source = () => img((x, y) => [(x * 3) & 255, (y * 2) & 255, 120]);
const maskImg = (r = RECT) => img((x, y) => (inRect(x, y, r) ? [255] : [0]), 1);
const enc = (i) => encodePng(i);
const edited = ({ inside = [250, 250, 250], noise = 1, drift = null } = {}) => { const s = source(); const d = new Uint8Array(s.data); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) { const i = (y * W + x) * 3 + c; if (inRect(x, y, RECT)) d[i] = inside[c]; else d[i] = Math.min(255, d[i] + (drift ?? noise)); } return { ...s, data: d }; };

test('png: round trip for RGB, RGBA and grayscale; unsupported and corrupt input throws', async () => {
  for (const ch of [1, 3, 4]) { const i = img((x, y) => [(x * 5) & 255, (y * 7) & 255, 9, 200], ch); const o = await decodePng(await enc(i)); assert.deepEqual([o.width, o.height, o.channels], [W, H, ch]); assert.deepEqual(o.data, i.data); }
  await assert.rejects(decodePng(new Uint8Array([1, 2, 3])), /PNG_INVALID/);
  const real = readFileSync(new URL('../../public/_refs/terra-nova/qual-canvas.png', import.meta.url));
  const c = await decodePng(real); assert.deepEqual([c.width, c.height], [1024, 1536]);
  const m = await decodePng(readFileSync(new URL('../../public/_refs/terra-nova/qual-mask-shoes.png', import.meta.url))); assert.deepEqual([m.width, m.height, m.channels], [1024, 1536, 1]);
});

test('fidelity: composite equals the original everywhere outside the mask guard band; head region untouched; drift measured', async () => {
  const r = await preserveOutsideMask({ sourcePng: await enc(source()), editedPng: await enc(edited()), maskPng: await enc(maskImg()), watch: { head: HEAD } });
  assert.equal(r.ok, true, JSON.stringify(r.report));
  assert.equal(r.report.final.changedOutsideGuardBand, 0); assert.equal(r.report.final.outsideBandIdenticalToOriginal, true);
  assert.equal(r.report.final.changedInWatchRegions.head, 0);
  assert.ok(r.report.final.pixelsChangedFromOriginal > 0);   // the edit itself landed
  assert.ok(r.report.rawDriftOutsideMask.meanAbsDiff > 0.5 && r.report.rawDriftOutsideMask.meanAbsDiff < 2);   // the +1 noise the "provider" added outside was measured, then discarded
  const out = await decodePng(r.bytes), src = source();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 3; const near = x >= RECT[0] - 6 && x < RECT[2] + 6 && y >= RECT[1] - 6 && y < RECT[3] + 6;
    if (!near) assert.deepEqual([...out.data.subarray(i, i + 3)], [...src.data.subarray(i, i + 3)], `${x},${y}`);
  }
  const c = (RECT[0] + RECT[2]) >> 1, cy = (RECT[1] + RECT[3]) >> 1; assert.deepEqual([...out.data.subarray((cy * W + c) * 3, (cy * W + c) * 3 + 3)], [250, 250, 250]);   // deep inside the mask: the edit
});

test('fidelity fails closed: broad drift, size mismatch, empty mask, undecodable input', async () => {
  const s = await enc(source()), m = await enc(maskImg());
  assert.equal((await preserveOutsideMask({ sourcePng: s, editedPng: await enc(edited({ drift: 60 })), maskPng: m })).code, 'FIDELITY_RAW_DRIFT_EXCEEDED');
  const small = { width: 32, height: 48, channels: 3, data: new Uint8Array(32 * 48 * 3) };
  assert.equal((await preserveOutsideMask({ sourcePng: s, editedPng: await enc(small), maskPng: m })).code, 'FIDELITY_SIZE_MISMATCH');
  assert.equal((await preserveOutsideMask({ sourcePng: s, editedPng: await enc(edited()), maskPng: await enc(img(() => [0], 1)) })).code, 'FIDELITY_EMPTY_MASK');
  assert.equal((await preserveOutsideMask({ sourcePng: s, editedPng: new Uint8Array([9, 9, 9]), maskPng: m })).code, 'FIDELITY_DECODE_FAILED');
  const r = await preserveOutsideMask({ sourcePng: s, editedPng: await enc(edited({ drift: 60 })), maskPng: m }); assert.equal(r.bytes, undefined);   // nothing deliverable on failure
});

const PNGB = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const refs = [{ bytes: Buffer.from([1, 2, 3]), mime: 'image/png', label: 'the image to edit' }];
const mask = (convention = 'white-edit') => ({ bytes: Buffer.from([4, 5, 6]), mime: 'image/png', convention });
function mockFetch() { const calls = []; return { calls, fetchFn: async (_u, init) => { const task = JSON.parse(init.body)[0]; calls.push(task); return new Response(JSON.stringify({ data: [{ taskType: 'imageInference', taskUUID: task.taskUUID, imageBase64Data: PNGB.toString('base64'), cost: 0.0187 }] })); } }; }
const adapter = (m, o = {}) => createRunwareImageAdapter({ apiKey: 'k', fetchFn: m.fetchFn, model: 'rundiffusion:200@100', profile: 'runware-juggernaut-z-inpaint-v1', ...o });

test('runware inpaint profile: seedImage + maskImage (white = edit), fixed documented parameters, safety.blockContent, no OpenAI-style settings', async () => {
  const m = mockFetch();
  const r = await adapter(m)({ prompt: 'plain white sneakers', surface: 'sfw', referenceImages: refs, mask: mask(), size: '1024x1536' });
  const t = m.calls[0];
  assert.equal(t.model, 'rundiffusion:200@100'); assert.deepEqual([t.width, t.height], [1024, 1536]);
  assert.match(t.inputs.seedImage, /^data:image\/png;base64,/); assert.match(t.inputs.maskImage, /^data:image\/png;base64,/);
  assert.equal(t.inputs.referenceImages, undefined); assert.equal(t.settings, undefined);
  assert.deepEqual([t.steps, t.CFGScale, t.strength, t.maskMargin], [28, 6, 0.9, 64]);
  assert.deepEqual(t.safety, { blockContent: true }); assert.equal(t.outputType, 'base64Data'); assert.equal(t.includeCost, true);
  assert.equal(r.costUsd, 0.0187); assert.equal(m.calls.length, 1);
  assert.deepEqual(INPAINT_PROFILES['runware-juggernaut-z-inpaint-v1'].params, { steps: 28, CFGScale: 6, strength: 0.9, maskMargin: 64 });
});

test('runware masks are never silently translated or mixed up: wrong convention, missing source, two sources, no mask, and the baseline profile all refuse before any request', async () => {
  const m = mockFetch(), a = adapter(m), go = (o) => a({ prompt: 'p', surface: 'sfw', size: '1024x1536', ...o }).then(() => null, (e) => e.message);
  assert.equal(await go({ referenceImages: refs, mask: mask('transparent-repaints') }), 'RUNWARE_MASK_CONVENTION_MISMATCH');
  assert.equal(await go({ referenceImages: [], mask: mask() }), 'RUNWARE_INPAINT_REQUIRES_SOURCE_AND_MASK');
  assert.equal(await go({ referenceImages: refs }), 'RUNWARE_INPAINT_REQUIRES_SOURCE_AND_MASK');
  assert.equal(await go({ referenceImages: [...refs, ...refs], mask: mask() }), 'RUNWARE_INPAINT_ONE_SOURCE_ONLY');
  const base = createRunwareImageAdapter({ apiKey: 'k', fetchFn: m.fetchFn });   // the baseline Runware profile still refuses every mask
  assert.equal(await base({ prompt: 'p', surface: 'sfw', size: '1024x1536', referenceImages: refs, mask: mask() }).then(() => null, (e) => e.message), 'RUNWARE_MASK_UNSUPPORTED');
  assert.equal(m.calls.length, 0);
});

const okMod = (over = {}) => ({ fetchFn: async (u, init) => { okMod.last = { u, body: JSON.parse(init.body), auth: init.headers.Authorization }; return new Response(JSON.stringify({ results: [{ flagged: false, category_scores: { sexual: 0.01, violence: 0.02 }, ...over }] })); } });
test('output screener: registered, selected only by name, approves only a clean pass, and fails closed on everything else', async () => {
  assert.deepEqual(Object.keys(OUTPUT_SCREENERS), ['openai-moderation']);
  assert.equal(outputScreeningActive({ OUTPUT_SCREENING_PROVIDER: 'openai-moderation' }), true);
  assert.equal(outputScreeningActive({ OUTPUT_SCREENING_PROVIDER: 'something-else' }), false); assert.equal(outputScreeningActive({}), false);
  const bytes = new Uint8Array([1, 2, 3]), env = { OPENAI_API_KEY: 'o' };
  assert.deepEqual(await openaiModerationScreener({ bytes }, env, okMod()), { approved: true, status: 'moderation_passed' });
  assert.equal(okMod.last.u, 'https://api.openai.com/v1/moderations'); assert.equal(okMod.last.body.model, 'omni-moderation-latest'); assert.match(okMod.last.body.input[0].image_url.url, /^data:image\/png;base64,/); assert.equal(okMod.last.auth, 'Bearer o');
  assert.equal((await openaiModerationScreener({ bytes }, env, okMod({ flagged: true }))).approved, false);
  assert.equal((await openaiModerationScreener({ bytes }, env, okMod({ category_scores: { sexual: 0.5 } }))).approved, false);   // score at the limit rejects
  assert.equal((await openaiModerationScreener({ bytes }, {}, okMod())).status, 'screener_unavailable');                          // no key
  assert.equal((await openaiModerationScreener({ bytes }, env, { fetchFn: async () => new Response('x', { status: 500 }) })).approved, false);
  assert.equal((await openaiModerationScreener({ bytes }, env, { fetchFn: async () => { throw new Error('net'); } })).approved, false);
  assert.equal((await openaiModerationScreener({ bytes }, env, { fetchFn: async () => new Response('{}') })).status, 'screener_unreadable');
  assert.equal((await screenOutput({ bytes }, { ...env, OUTPUT_SCREENING_PROVIDER: 'openai-moderation' }, { fetchFn: async () => new Response('x', { status: 503 }) })).approved, false);   // selected screener decides, errors reject
  assert.equal((await screenOutput({ bytes }, { ...env, OUTPUT_SCREENING_PROVIDER: 'openai-moderation', SCREEN_MODE: 'reject-all' }, okMod())).approved, false);
  assert.equal((await screenOutput({ bytes }, {})).status, 'not_run');   // nothing selected: legacy stub, unchanged, and it does not count as screening
});

test('authorization: the specialist is planned-only, allowlisted, mask-convention checked and screener-gated; the baseline paths are unchanged', () => {
  const plan = planRender(ENV, { pathway: 'sfw', role: 'regional_edit', modelId: JUG, usesMask: true });
  const st = plan.stages[0];
  assert.deepEqual([st.provider, st.maskConvention, plan.estimate.usdLow, plan.estimate.usdHigh], ['runware', 'white-edit', 0.0096, 0.0225]);
  const ok = (env, over = {}) => authorizeStage(env, { stage: st, pathway: 'sfw', hasMask: true, maskConvention: 'white-edit', ...over });
  assert.equal(ok(ENV).provider, 'runware');
  const code = (f) => { try { f(); return null; } catch (e) { return e.code; } };
  assert.equal(code(() => ok(ENV, { maskConvention: 'transparent-repaints' })), 'IMAGE_PATH_MASK_CONVENTION_MISMATCH');
  assert.equal(code(() => ok({ ...ENV, RENDER_STAGING_MODELS: '' })), 'IMAGE_PATH_MODEL_NOT_ACTIVE');          // production: no allowlist
  assert.equal(code(() => ok({ ...ENV, OUTPUT_SCREENING_PROVIDER: undefined })), 'IMAGE_PATH_RUNWARE_SFW_SCREENING_REQUIRED');
  assert.equal(code(() => ok({ ...ENV, SFW_STAGE_PROVIDERS: undefined })), 'IMAGE_PATH_PROVIDER_NOT_AUTHORIZED');
  assert.equal(code(() => ok({ ...ENV, RUNWARE_API_KEY: undefined })), 'IMAGE_PATH_RUNWARE_KEY_MISSING');
  assert.equal(code(() => ok(ENV, { pathway: 'lowmod' })), 'IMAGE_PATH_PROVIDER_NOT_AUTHORIZED');                 // the low-moderation pathway cannot use it
  assert.equal(code(() => resolveProviderGates({ RUNWARE_API_KEY: 'r', OUTPUT_SCREENING_PROVIDER: 'openai-moderation' }, { provider: 'runware', pathway: 'sfw', hasMask: true })), 'IMAGE_PATH_RUNWARE_MASK_UNSUPPORTED');   // a mask never passes unless the entry proves it
  // never a pathway default, whatever RUNWARE_MODEL says
  assert.throws(() => selectRenderer({ ...ENV, SFW_IMAGE_PROVIDER: 'runware', RUNWARE_MODEL: 'rundiffusion:200@100' }, { surface: 'sfw' }, { factories: { runware: () => () => {}, openai: () => () => {} } }), (e) => e instanceof ImagePathError && e.code === 'IMAGE_PATH_MODEL_NOT_ACTIVE');
  // a stage with an unmasked scene role cannot use it, and an OpenAI-convention mask cannot reach OpenAI's own convention check
  assert.throws(() => planRender(ENV, { pathway: 'sfw', role: 'scene', modelId: JUG }), /PLAN_MODEL_ROLE_NOT_QUALIFIED/);
});

test('qualification asset: fixed size and mask, watch region inside the image, no explicit-content wording in the edit', () => {
  const a = QUAL_ASSETS['nova-shoes'];
  assert.equal(a.size, '1024x1536'); assert.ok(a.watch.head[2] <= 1024 && a.watch.head[3] <= 1536);
  const html = readFileSync(new URL('../../public/render-qual.html', import.meta.url), 'utf8');
  assert.match(html, /nova-shoes/); assert.match(html, /rundiffusion:200@100/);
  assert.ok(!/nsfw|nude|naked|explicit|lingerie/i.test(html.replace(/Fully clothed|Do not change/g, '')));
});
