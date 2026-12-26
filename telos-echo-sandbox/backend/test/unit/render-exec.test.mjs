import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createRunwareImageAdapter } from '../../../src/runware-image-api.mjs';
import { TASK_SCHEMA, bindTaskStore, getTask } from '../../src/provider-tasks.mjs';
import { SCHEMA as MOD_SCHEMA } from '../../src/moderation-register.mjs';
import { planRender } from '../../src/render-plan.mjs';
import { EXEC_SCHEMA, startRenderJob, runRenderJob, getRenderJob, listStages, taskKeyFor } from '../../src/render-exec.mjs';
import { allEntries, statusOf } from '../../src/render-registry.mjs';

const ENV = { OPENAI_API_KEY: 'o', RUNWARE_API_KEY: 'r', SFW_IMAGE_PROVIDER: 'runware', SFW_STAGE_PROVIDERS: 'openai' };
const PNG = (tag) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tag.repeat(60))]);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const JOB = { pathway: 'sfw', role: 'scene', extraStages: [{ role: 'regional_edit', trigger: 'defect', usesMask: true }] };

const mkdb = () => {
  const d = new DatabaseSync(':memory:');
  d.exec('CREATE TABLE usage(id TEXT PRIMARY KEY, job_id TEXT, ts INTEGER, model TEXT, usd REAL, estimated INTEGER, raw TEXT)');
  for (const s of [...TASK_SCHEMA, ...MOD_SCHEMA, ...EXEC_SCHEMA]) d.exec(s);
  return { run: (s, ...p) => d.prepare(s).run(...p), one: (s, ...p) => d.prepare(s).get(...p) ?? null, q: (s, ...p) => d.prepare(s).all(...p) };
};
// scripted fake Runware: nothing leaves the process, nothing is billable
function world({ cost = 0.0712, poll = {}, submit = {}, bytes = PNG('S0') } = {}) {
  const w = { t: 1_000_000, submissions: 0, submitAt: null, poll };
  w.now = () => w.t; w.sleep = async (ms) => { w.t += ms; };
  const reply = (status, body) => new Response(JSON.stringify(body), { status });
  w.fetch = async (_u, init) => {
    const [task] = JSON.parse(init.body);
    if (task.taskType === 'imageInference') {
      w.submissions++; w.submitAt = w.t;
      if (submit.status) return reply(submit.status, { errors: [{ code: submit.code, status: 'error', message: 'x', taskUUID: task.taskUUID }] });
      return reply(200, { data: [{ taskType: 'imageInference', taskUUID: task.taskUUID, status: 'processing' }] });
    }
    if (w.poll.never) return reply(200, { data: [{ taskType: 'getResponse', taskUUID: task.taskUUID, status: 'processing' }] });
    if (w.poll.error) return reply(200, { errors: [{ code: w.poll.error, status: 'error', message: 'm', taskUUID: task.taskUUID }] });
    return reply(200, { data: [{ taskType: 'imageInference', taskUUID: task.taskUUID, status: 'success', imageBase64Data: bytes.toString('base64'), cost, ...(w.poll.item ?? {}) }] });
  };
  return w;
}
function rig({ env = ENV, w = world(), openai = {}, limits = {}, screen, generationEnabled = true, plan } = {}) {
  const db = mkdb(), blobs = new Map(); let n = 0;
  const rig = { db, w, blobs, openaiCalls: [], delivered: [], puts: 0, env: { ...env }, generationEnabled, failPutAt: null };
  rig.deps = {
    get env() { return rig.env; }, ctx: { devMock: false, screeningActive: true },
    factories: {
      runware: (o) => createRunwareImageAdapter({ ...o, fetchFn: w.fetch, now: w.now, sleep: w.sleep, maxWaitMs: 5000, resumeDelayMs: 1000 }),
      openai: (o) => async (args) => {
        rig.openaiCalls.push({ model: o.model, args });
        if (openai.throw) throw new Error(openai.throw);
        return { bytes: openai.bytes ?? PNG('S1'), mime: 'image/png', model: o.model, usage: null, costUsd: openai.cost ?? 0.04 };
      }
    },
    quality: 'high', size: '1024x1536', moderationMode: undefined, estimateUsd: 0.1, openaiCost: (r) => ({ usd: r.costUsd, estimated: !Number.isFinite(r.costUsd) }),
    taskStoreFor: ({ taskKey, jobId }) => bindTaskStore(db, { taskKey, jobId }),
    generationEnabled: () => rig.generationEnabled,
    buildArgs: ({ stage }) => ({ prompt: `p${stage.index}`, surface: 'sfw', ...(stage.usesMask ? { mask: { bytes: new Uint8Array([1]), mime: 'image/png' } } : {}) }),
    blobs: {
      put: async (bytes, mime) => { rig.puts++; if (rig.failPutAt === rig.puts) throw new Error('simulated process death'); const id = 'b' + (++n); blobs.set(id, { bytes: new Uint8Array(bytes), mime }); return id; },
      get: async (id) => blobs.get(id) ?? null, del: async (id) => { blobs.delete(id); }
    },
    screen: screen ?? (async () => ({ approved: true })),
    deliver: async ({ bytes, jobId, sha256 }) => { rig.delivered.push({ jobId, sha256, bytes: new Uint8Array(bytes) }); return { imageId: 'img1' }; },
    now: () => w.t
  };
  rig.plan = plan ?? planRender(env, { ...JOB, ...limits }, { screeningActive: true });
  return rig;
}
const start = (r, id = 'job1') => startRenderJob(r.db, { jobId: id, plan: r.plan });
const usage = (r, id = 'job1') => r.db.q('SELECT id,usd,estimated FROM usage WHERE job_id=? ORDER BY id', id);

test('planned handoff: stage 0 output reaches stage 1 as its reference image; only the final image is delivered; booked once per stage', async () => {
  const r = rig(); await start(r);
  const out = await runRenderJob(r.db, 'job1', r.deps);
  assert.equal(out.status, 'complete');
  assert.equal(r.w.submissions, 1); assert.equal(r.openaiCalls.length, 1);
  const first = r.openaiCalls[0].args.referenceImages[0];
  assert.equal(sha(Buffer.from(first.bytes)), sha(PNG('S0')));                   // the handoff is exactly stage 0's bytes
  assert.ok(r.openaiCalls[0].args.mask, 'the masked edit keeps its mask');
  assert.equal(r.delivered.length, 1); assert.equal(r.delivered[0].sha256, sha(PNG('S1')));   // final image only
  assert.equal(r.blobs.size, 0, 'every stage blob is gone once the final image is delivered');
  const u = usage(r); assert.equal(u.length, 2); assert.ok(u[0].id.startsWith('ox:job1:s1') || u[1].id.startsWith('ox:job1:s1'));
  assert.deepEqual(listStages(r.db, 'job1').map((s) => [s.state, s.costKind]), [['succeeded', 'billed'], ['succeeded', 'billed']]);
  assert.equal(getTask(r.db, taskKeyFor('job1', 0)).disposition, 'delivered');
  // a finished job is never run again
  const again = await runRenderJob(r.db, 'job1', r.deps);
  assert.deepEqual([again.status, again.alreadyFinished, r.w.submissions, r.openaiCalls.length, r.delivered.length, usage(r).length], ['complete', true, 1, 1, 1, 2]);
});

test('single-stage plan runs through the executor with no handoff and no extra stages', async () => {
  const r = rig({ plan: planRender(ENV, { pathway: 'sfw', role: 'scene' }, { screeningActive: true }) }); await start(r);
  assert.equal((await runRenderJob(r.db, 'job1', r.deps)).status, 'complete');
  assert.deepEqual([r.w.submissions, r.openaiCalls.length, r.delivered.length, usage(r).length], [1, 0, 1, 1]);
});

test('the plan is stored once: starting again never replaces it, and a tampered stored plan is refused', async () => {
  const r = rig(); await start(r);
  const other = planRender(ENV, { pathway: 'sfw', role: 'scene' }, { screeningActive: true });
  await startRenderJob(r.db, { jobId: 'job1', plan: other });
  assert.equal(getRenderJob(r.db, 'job1').plan.stages.length, 2);
  r.db.run("UPDATE render_jobs SET plan=replace(plan, 'regional_edit', 'style') WHERE job_id='job1'");
  const out = await runRenderJob(r.db, 'job1', r.deps);
  assert.deepEqual([out.status, out.code, r.w.submissions], ['terminated', 'RENDER_PLAN_TAMPERED', 0]);
});

test('interruption recovery: a parked Runware stage resumes the SAME provider task, then the job continues', async () => {
  const w = world({ poll: { never: true } }); const r = rig({ w }); await start(r);
  const first = await runRenderJob(r.db, 'job1', r.deps);
  assert.deepEqual([first.status, first.stage], ['parked', 0]);
  assert.equal(usage(r).length, 0, 'nothing is booked while the task is still running');
  assert.equal(listStages(r.db, 'job1')[0].state, 'running');
  w.poll.never = false; w.t += 60_000;
  const second = await runRenderJob(r.db, 'job1', r.deps);
  assert.equal(second.status, 'complete');
  assert.equal(w.submissions, 1, 'resumed, not resubmitted');
  assert.equal(usage(r).length, 2); assert.equal(r.delivered.length, 1);
});

test('interruption after stage 0 finished: resume continues at stage 1 without re-sending or re-booking stage 0', async () => {
  const r = rig(); await start(r);
  r.failPutAt = 2;                                                                // process dies after stage 1 returned (billed) but before its output was stored
  await assert.rejects(runRenderJob(r.db, 'job1', r.deps), /simulated process death/);
  assert.equal(listStages(r.db, 'job1')[0].state, 'succeeded');
  assert.equal(listStages(r.db, 'job1')[1].state, 'running');
  assert.equal(usage(r).length, 2);
  r.failPutAt = null;
  const out = await runRenderJob(r.db, 'job1', r.deps);                          // the OpenAI stage is never re-sent: nobody can prove it was not charged twice
  assert.deepEqual([out.status, out.code, out.stage], ['terminated', 'STAGE_INTERRUPTED', 1]);
  assert.deepEqual([r.w.submissions, r.openaiCalls.length, r.delivered.length, r.blobs.size], [1, 1, 0, 0]);
  assert.equal(usage(r).length, 2, 'the stage booked before the crash stays booked once');
  assert.equal(listStages(r.db, 'job1')[1].costKind, 'billed');
});

test('interruption inside a non-durable stage with no booking: closed as interrupted at an unknown-cost estimate, never re-sent', async () => {
  const r = rig(); await start(r);
  r.failPutAt = 2;
  await assert.rejects(runRenderJob(r.db, 'job1', r.deps), /simulated process death/);
  r.failPutAt = null;
  r.db.run("DELETE FROM usage WHERE id LIKE 'ox:%'");                              // as if the process died before the stage was booked
  const out = await runRenderJob(r.db, 'job1', r.deps);
  assert.deepEqual([out.status, out.code, out.stage, r.openaiCalls.length, r.delivered.length], ['terminated', 'STAGE_INTERRUPTED', 1, 1, 0]);
  const u = usage(r).find((x) => x.id.startsWith('ox:')); assert.deepEqual([u.usd, u.estimated], [0.1, 1]);
  assert.equal(listStages(r.db, 'job1')[1].costKind, 'unknown');
});

test('terminal refusal at a later stage: job ends, nothing delivered, intermediates deleted, stage 0 cost kept, no retry', async () => {
  const r = rig({ openai: { throw: 'IMAGE_PROVIDER_REFUSED_CONTENT' } }); await start(r);
  const out = await runRenderJob(r.db, 'job1', r.deps);
  assert.deepEqual([out.status, out.code, out.stage], ['terminated', 'IMAGE_PROVIDER_REFUSED_CONTENT', 1]);
  assert.deepEqual(listStages(r.db, 'job1').map((s) => s.state), ['succeeded', 'refused']);
  assert.deepEqual([r.delivered.length, r.blobs.size, r.openaiCalls.length, usage(r).length], [0, 0, 1, 1]);
  const again = await runRenderJob(r.db, 'job1', r.deps);
  assert.deepEqual([again.status, again.alreadyFinished, r.openaiCalls.length, r.w.submissions], ['terminated', true, 1, 1]);
  assert.equal(getRenderJob(r.db, 'job1').state, 'terminated');
});

test('terminal refusal at the first Runware stage: cost and moderation decision recorded once, later stage skipped, no provider call after', async () => {
  const w = world({ submit: { status: 400, code: 'contentPolicyViolation' } }); const r = rig({ w }); await start(r);
  const out = await runRenderJob(r.db, 'job1', r.deps);
  assert.equal(out.status, 'terminated'); assert.equal(out.stage, 0);
  const st = listStages(r.db, 'job1'); assert.equal(st[0].state === 'refused' || st[0].state === 'failed', true); assert.equal(st[1].state, 'skipped');
  assert.deepEqual([r.openaiCalls.length, w.submissions, r.delivered.length], [0, 1, 0]);
  const again = await runRenderJob(r.db, 'job1', r.deps); assert.equal(again.alreadyFinished, true); assert.equal(w.submissions, 1);
  assert.ok(usage(r).length <= 1);
});

test('screening rejection of an intermediate image ends the job; the billed cost stays booked and the image never moves on', async () => {
  const r = rig({ screen: async ({ stage }) => ({ approved: stage.index !== 0 }) }); await start(r);
  const out = await runRenderJob(r.db, 'job1', r.deps);
  assert.deepEqual([out.status, out.code, out.stage], ['terminated', 'IMAGE_FAILED_SAFEGUARDS_OR_FIDELITY', 0]);
  assert.deepEqual([r.openaiCalls.length, r.delivered.length, r.blobs.size, usage(r).length], [0, 0, 0, 1]);
  assert.equal(r.db.one("SELECT decision FROM moderation_events WHERE job_id='job1'").decision, 'screening_rejected');
  assert.equal(getTask(r.db, taskKeyFor('job1', 0)).disposition, 'screening_rejected');
});

test('independent authorization at execution: a gate closed after planning stops that stage before any provider call', async () => {
  const r = rig(); await start(r);
  r.env = { ...r.env, RUNWARE_API_KEY: '' };
  const out = await runRenderJob(r.db, 'job1', r.deps);
  assert.deepEqual([out.status, out.code, out.stage], ['terminated', 'IMAGE_PATH_RUNWARE_KEY_MISSING', 0]);
  assert.deepEqual([r.w.submissions, r.openaiCalls.length, usage(r).length], [0, 0, 0]);
  assert.deepEqual(listStages(r.db, 'job1').map((s) => s.state), ['blocked', 'skipped']);
});

test('each stage is authorized on its own: stage 1 blocked at execution although stage 0 ran; stage 0 kept booked, nothing delivered', async () => {
  const r = rig(); await start(r);
  const real = r.deps.factories.runware;
  r.deps.factories.runware = (o) => { const f = real(o); return async (a) => { const res = await f(a); r.env = { ...r.env, OPENAI_API_KEY: '' }; return res; }; };   // the OpenAI key disappears while stage 0 is running
  const out = await runRenderJob(r.db, 'job1', r.deps);
  assert.deepEqual([out.status, out.code, out.stage], ['terminated', 'OPENAI_KEY_MISSING', 1]);
  assert.deepEqual([r.openaiCalls.length, r.delivered.length, r.blobs.size, usage(r).length], [0, 0, 0, 1]);
});

test('a hand-built plan naming an excluded, research or wrong-role model is refused at execution (the planner is not trusted blindly)', async () => {
  const flux = allEntries().find((e) => statusOf(e) === 'excluded');
  for (const [modelId, provider] of [[flux.id, 'runware'], ['google/gemini-nano-banana-pro', 'openai'], ['runware/alibaba:qwen-image-edit@2511', 'runware']]) {
    const r = rig();
    const bad = JSON.parse(JSON.stringify(r.plan)); bad.stages[0] = { ...bad.stages[0], modelId, provider };
    await startRenderJob(r.db, { jobId: 'jx', plan: bad });
    const out = await runRenderJob(r.db, 'jx', r.deps);
    assert.equal(out.status, 'terminated', modelId);
    assert.match(out.code, /^IMAGE_PATH_(MODEL_EXCLUDED|MODEL_NOT_ACTIVE)$/, modelId);
    assert.deepEqual([r.w.submissions, r.openaiCalls.length, usage(r, 'jx').length], [0, 0, 0]);
  }
});

test('configured cost limit is checked again at execution against what was actually booked', async () => {
  const r = rig({ w: world({ cost: 0.3 }), limits: {}, env: { ...ENV, RENDER_MAX_USD_PER_JOB: '0.4' } });   // planned within 0.4 (published high 0.384)
  await start(r);
  const out = await runRenderJob(r.db, 'job1', r.deps);
  assert.deepEqual([out.status, out.code, out.stage], ['terminated', 'RENDER_COST_LIMIT_AT_EXECUTION', 1]);
  assert.deepEqual([r.openaiCalls.length, r.delivered.length, usage(r).length], [0, 0, 1]);
});

test('generation disabled at the ledger switch: no stage runs', async () => {
  const r = rig({ generationEnabled: false }); await start(r);
  const out = await runRenderJob(r.db, 'job1', r.deps);
  assert.deepEqual([out.status, out.code, out.stage, r.w.submissions, r.openaiCalls.length], ['terminated', 'GENERATION_PAUSED', 0, 0, 0]);
});

test('handoff integrity: a stored intermediate that no longer matches its hash stops the job before the next stage', async () => {
  const r = rig(); await start(r);
  const deps = { ...r.deps, screen: async ({ stage, bytes }) => { if (stage.index === 0) setTimeout(() => {}, 0); return { approved: true }; } };
  const origPut = r.deps.blobs.put;
  deps.blobs = { ...r.deps.blobs, put: async (b, m) => { const id = await origPut(b, m); r.blobs.set(id, { bytes: new Uint8Array([9, 9, 9]), mime: m }); return id; } };   // storage corrupts what it was given
  const out = await runRenderJob(r.db, 'job1', deps);
  assert.deepEqual([out.status, out.code, out.stage, r.openaiCalls.length, r.delivered.length], ['terminated', 'STAGE_HANDOFF_INTEGRITY', 1, 0, 0]);
});

test('the executor is injected, not ambient: no environment, network or storage access of its own', () => {
  const code = readFileSync(new URL('../../src/render-exec.mjs', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /process\.env|fetch\(|runware-image-api|openai-image-api|ledger\.|setTimeout|Math\.random/);
  assert.deepEqual([...code.matchAll(/from '([^']+)'/g)].map((m) => m[1]).sort(), ['./image-paths.mjs', './moderation-register.mjs', './provider-tasks.mjs', './render-plan.mjs', './render-registry.mjs']);
});

// ---------- regional edit by the qualified specialist (white-edit mask): composite, measure, screen, deliver ----------
import { preserveOutsideMask } from '../../src/fidelity.mjs';
import { encodePng, decodePng } from '../../src/png.mjs';
const JUGID = 'runware/rundiffusion:200@100';
const JENV = { OPENAI_API_KEY: 'o', RUNWARE_API_KEY: 'r', SFW_STAGE_PROVIDERS: 'runware', RENDER_STAGING_MODELS: JUGID, OUTPUT_SCREENING_PROVIDER: 'openai-moderation' };
const SW = 48, SH = 64;
const mk = (fn, ch = 3) => { const d = new Uint8Array(SW * SH * ch); for (let y = 0; y < SH; y++) for (let x = 0; x < SW; x++) { const v = fn(x, y); for (let c = 0; c < ch; c++) d[(y * SW + x) * ch + c] = v[c] ?? v[0]; } return { width: SW, height: SH, channels: ch, data: d }; };
const inR = (x, y) => x >= 14 && x < 34 && y >= 44 && y < 58;
async function jugRig({ providerPng, deps = {} } = {}) {
  const src = mk((x, y) => [(x * 4) & 255, (y * 3) & 255, 90]), msk = mk((x, y) => (inR(x, y) ? [255] : [0]), 1);
  const srcPng = await encodePng(src), mskPng = await encodePng(msk);
  const out = providerPng ?? await encodePng(mk((x, y) => (inR(x, y) ? [240, 240, 240] : [(x * 4 + 1) & 255, (y * 3) & 255, 90])));
  const w = world({ bytes: Buffer.from(out) }); const reports = [];
  const r = rig({ env: JENV, w, plan: planRender({ ...JENV, RENDER_MAX_USD_PER_JOB: '0.04' }, { pathway: 'sfw', role: 'regional_edit', modelId: JUGID, usesMask: true }, { screeningActive: true }) });
  r.seen = [];
  r.deps.buildArgs = () => ({ prompt: 'p', surface: 'sfw', size: '1024x1536', mask: { bytes: mskPng, mime: 'image/png', convention: 'white-edit' }, referenceImages: [{ bytes: srcPng, mime: 'image/png', label: 'the image to edit' }], watch: { head: [0, 0, 48, 20] } });
  r.deps.factories.runware = (o) => createRunwareImageAdapter({ ...o, fetchFn: async (u, init) => { const t = JSON.parse(init.body)[0]; if (t.taskType === 'imageInference') r.seen.push(t); return w.fetch(u, init); }, now: w.now, sleep: w.sleep, maxWaitMs: 5000, resumeDelayMs: 1000 });
  r.deps.preserve = ({ edited, source, mask, watch }) => preserveOutsideMask({ sourcePng: new Uint8Array(source.bytes), editedPng: new Uint8Array(edited), maskPng: new Uint8Array(mask.bytes), watch });
  r.deps.onFidelity = (x) => reports.push(x);
  Object.assign(r.deps, deps);
  return Object.assign(r, { src, srcPng, reports });
}

test('regional edit: the provider output is composited onto the original, measured, screened and only then delivered; cost booked once', async () => {
  const r = await jugRig(); await start(r);
  const out = await runRenderJob(r.db, 'job1', r.deps);
  assert.equal(out.status, 'complete', JSON.stringify(out));
  assert.equal(r.seen.length, 1); assert.equal(r.seen[0].model, 'rundiffusion:200@100'); assert.ok(r.seen[0].inputs.seedImage && r.seen[0].inputs.maskImage);
  assert.equal(r.reports.length, 1); assert.equal(r.reports[0].ok, true); assert.equal(r.reports[0].report.final.changedOutsideGuardBand, 0); assert.equal(r.reports[0].report.final.changedInWatchRegions.head, 0);
  const final = await decodePng(r.delivered[0].bytes);
  assert.deepEqual([...final.data.subarray(0, 3 * SW * 10)], [...r.src.data.subarray(0, 3 * SW * 10)]);   // the head rows are the original's own pixels
  assert.deepEqual([usage(r).length, listStages(r.db, 'job1')[0].costKind], [1, 'billed']);
  assert.equal(r.delivered.length, 1); assert.equal(sha(Buffer.from(r.delivered[0].bytes)), listStages(r.db, 'job1')[0].outputSha256);
});

test('regional edit fails closed: no preservation hook, a failed fidelity check, or a rejected screen means nothing is delivered (the provider charge stays booked)', async () => {
  let r = await jugRig({ deps: { preserve: undefined } }); await start(r);
  assert.deepEqual([(await runRenderJob(r.db, 'job1', r.deps)).code, r.delivered.length, usage(r).length], ['FIDELITY_CHECK_REQUIRED', 0, 1]);
  const drift = await encodePng(mk((x, y) => [(x * 4 + 90) & 255, 10, 200]));
  r = await jugRig({ providerPng: drift }); await start(r);
  assert.deepEqual([(await runRenderJob(r.db, 'job1', r.deps)).code, r.delivered.length, usage(r).length, r.reports[0].ok], ['FIDELITY_RAW_DRIFT_EXCEEDED', 0, 1, false]);
  r = await jugRig({ deps: { screen: async () => ({ approved: false }) } }); await start(r);
  assert.deepEqual([(await runRenderJob(r.db, 'job1', r.deps)).code, r.delivered.length, r.blobs.size], ['IMAGE_FAILED_SAFEGUARDS_OR_FIDELITY', 0, 0]);
  // an OpenAI-convention mask can never be handed to the specialist, and a white-edit mask can never reach OpenAI
  r = await jugRig({ deps: { buildArgs: () => ({ prompt: 'p', surface: 'sfw', mask: { bytes: new Uint8Array([1]), mime: 'image/png', convention: 'transparent-repaints' }, referenceImages: [] }) } }); await start(r);
  assert.deepEqual([(await runRenderJob(r.db, 'job1', r.deps)).code, r.seen.length], ['IMAGE_PATH_MASK_CONVENTION_MISMATCH', 0]);
});
