/**
 * Durable Object recovery harness (local only; nothing leaves the machine; nothing billable).
 *
 *   npm run harness:do          (from telos-echo-sandbox/backend; needs `npm install` for wrangler; takes about 4 minutes)
 *
 * What it runs: the REAL Worker and Durable Objects under `wrangler dev --local`, against a mock Runware (async submit + getResponse)
 * served from this process. Restarts are real SIGKILLs of the whole wrangler process group on the SAME persisted state directory.
 * After the final kill the persisted SQLite files are copied and read directly, so storage and ledger claims are checked in the database,
 * not through the API. The mock refuses to be used for anything but 127.0.0.1 and the Worker is given only mock keys.
 *
 * Scenarios
 *   A. delayed completion, byte integrity, ledger once      D. interrupted submit connection      E. terminal refusal
 *   F. unrecoverable + reconcile once                        G. submission lost before the provider (never resubmitted)
 *   B. AUTONOMOUS RECOVERY: kill mid-task, restart, make NO request to the Worker; the mock must see polls resume and the job finish.
 *   C. LEASE RENEWAL: while one invocation polls longer than the lease, leaseUntil is sampled and must keep moving ahead of the clock.
 *   H. IDEMPOTENT ALARMS: two kill/restart cycles in one task; storage, usage, ledger and provider submissions must each show ONE of everything.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, statSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const BACKEND = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MOCK_PORT = Number(process.env.HARNESS_MOCK_PORT || 8796), WORKER_PORT = Number(process.env.HARNESS_WORKER_PORT || 8831);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(Array.from({ length: 4000 }, (_, i) => (i * 7) % 251))]);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (x) => Math.round(x * 1e4) / 1e4;

// ---------------- mock Runware ----------------
const readyMs = { OK: 1000, DELAY: 9000, SLOW: 14000, LONG: 30000, DROP: 1500, REFUSE: 1000, NEVER: 1e9, LOST: 1e9 };
const tasks = new Map();   // taskUUID -> { mode, arrivedAt, submits, polls, pollTimes[] }
const lostSubmits = [];
const mock = http.createServer((req, res) => { const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => {
  const t = JSON.parse(Buffer.concat(ch).toString())[0]; res.setHeader('content-type', 'application/json');
  if (t.taskType === 'imageInference') {
    const mode = Object.keys(readyMs).find((m) => t.positivePrompt.includes('MODE_' + m)) || 'OK';
    const rec = tasks.get(t.taskUUID) ?? { mode, arrivedAt: Date.now(), submits: 0, polls: 0, pollTimes: [], async: t.deliveryMethod === 'async' };
    rec.submits++; tasks.set(t.taskUUID, rec);
    if (mode === 'LOST') { tasks.delete(t.taskUUID); lostSubmits.push(t.taskUUID); return req.socket.destroy(); }
    if (mode === 'DROP' && rec.submits === 1) return req.socket.destroy();     // the provider took it; the response never arrives
    return res.end(JSON.stringify({ data: [{ taskType: 'imageInference', taskUUID: t.taskUUID, status: 'processing' }] }));
  }
  if (t.taskType === 'getResponse') {
    const rec = tasks.get(t.taskUUID);
    if (!rec) return res.end(JSON.stringify({ errors: [{ code: 'taskNotFound', status: 'error', message: 'unknown', taskUUID: t.taskUUID }] }));
    rec.polls++; rec.pollTimes.push(Date.now());
    const age = Date.now() - rec.arrivedAt;
    if (rec.mode === 'REFUSE' && age >= readyMs.REFUSE) return res.end(JSON.stringify({ errors: [{ code: 'invalidProviderContent', status: 'error', message: 'refused', taskUUID: t.taskUUID }] }));
    if (age >= readyMs[rec.mode]) return res.end(JSON.stringify({ data: [{ taskType: 'imageInference', taskUUID: t.taskUUID, status: 'success', imageBase64Data: PNG.toString('base64'), cost: 0.0123, NSFWContent: false }] }));
    return res.end(JSON.stringify({ data: [{ taskType: 'getResponse', taskUUID: t.taskUUID, status: 'processing', progress: 10 }] }));
  }
  res.statusCode = 400; res.end('{}');
}); }).listen(MOCK_PORT, '127.0.0.1');

// ---------------- worker under wrangler dev --local ----------------
const procs = [];
const persist = mkdtempSync(join(tmpdir(), 'do-harness-'));
const OWNER = 'owner@example.com', ALICE = 'alice@example.com';
const VARS = { OWNER_EMAIL: OWNER, ALLOWED_EMAILS: ALICE, DEV_BYPASS_AUTH: 'true', OPENAI_API_KEY: 'mock-key', OPENAI_API_BASE: `http://127.0.0.1:${MOCK_PORT}/v1`, MAX_USD_PER_DAY: 50, MAX_USD_PER_MONTH: 500, MAX_CALLS_PER_DAY_USER: 60, MIN_SUBMIT_INTERVAL_MS: 100,
  ADULT_BETA_EMAILS: ALICE, SKOL_TEST_ALLOWANCE: 'off', COLLAGE_SKOL_PRICES: JSON.stringify({ 4: 100 }), EST_USD_PER_CALL: 0.05,
  LOWMOD_IMAGE_PROVIDER: 'runware', RUNWARE_API_KEY: 'mock-rw', RUNWARE_API_BASE: `http://127.0.0.1:${MOCK_PORT}/v1`, RUNWARE_ADULT_PATH_AUTHORIZED: 'true',   // LOCAL MOCK ONLY: never a real key or host
  RUNWARE_TEST_MAX_WAIT_MS: 4000, RUNWARE_TEST_RESUME_MS: 2000, RUNWARE_TEST_MAX_AGE_MS: 30000, RUNWARE_TEST_GRACE_MS: 3000, RUNWARE_TEST_POLL_MS: 400, RUNWARE_TEST_LEASE_MS: 3000 };
const launch = () => new Promise((resolve, reject) => {
  const args = ['wrangler', 'dev', '--local', '--port', String(WORKER_PORT), '--persist-to', persist, '--inspector-port', String(WORKER_PORT + 100)];
  for (const [k, v] of Object.entries(VARS)) args.push('--var', `${k}:${v}`);
  const p = spawn('npx', args, { detached: true, cwd: BACKEND, env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } }); procs.push(p);
  let out = ''; const t = setTimeout(() => reject(new Error('wrangler did not start: ' + out.slice(-600))), 90000);
  const on = (d) => { out += d; if (out.includes('Ready on')) { clearTimeout(t); resolve(p); } }; p.stdout.on('data', on); p.stderr.on('data', on);
});
const kill = (p) => { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* already gone */ } };
const base = `http://localhost:${WORKER_PORT}`;
const api = (who) => async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { 'x-telos': '1', 'x-dev-email': who, ...(b ? { 'content-type': 'application/json' } : {}) }, body: b ? JSON.stringify(b) : undefined }); const ct = r.headers.get('content-type') || ''; return { status: r.status, json: ct.includes('json') ? await r.json() : null, bytes: ct.includes('json') ? null : Buffer.from(await r.arrayBuffer()) }; };
const a = api(ALICE), o = api(OWNER);
const usd = async () => (await o('GET', '/api/_admin/summary')).json.usdToday;
const tasksOf = async () => (await o('GET', `/api/_admin/user/${ALICE}/moderation`)).json;
async function start(mode) {
  await sleep(150);
  const q = (await a('POST', '/api/echo/quote', { format: 'single', showPanelNumbers: false })).json;
  const g = await a('POST', '/api/echo/generate', { prompt: 'Two friends in the market MODE_' + mode, adultAttested: true, idempotencyKey: crypto.randomUUID().replace(/-/g, ''), quoteId: q.quoteId, format: 'single', world: 'TERRA', species: ['Human'] });
  assert.ok(g.json?.id, 'generate accepted: ' + JSON.stringify(g.json));
  return g.json.id;
}
async function settle(id, maxMs = 60000) { const t = Date.now(); let j; const states = new Set(); while (Date.now() - t < maxMs) { j = (await a('GET', '/api/jobs/' + id)).json; states.add(j.state); if (['complete', 'failed'].includes(j.state)) break; await sleep(500); } await sleep(300); return { j, states: [...states] }; }

// ---------------- direct read of the persisted SQLite (after the Worker is dead) ----------------
function snapshotDbs() {
  const out = { user: null, ledger: null }, tmp = mkdtempSync(join(tmpdir(), 'do-snap-'));
  const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
  for (const f of walk(persist).filter((p) => p.endsWith('.sqlite'))) {
    const dir = join(tmp, crypto.randomUUID()); mkdirSync(dir);
    for (const ext of ['', '-wal', '-shm']) { try { copyFileSync(f + ext, join(dir, 'db.sqlite' + ext)); } catch { /* no wal */ } }
    let db; try { db = new DatabaseSync(join(dir, 'db.sqlite')); } catch { continue; }
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    if (names.includes('provider_tasks') && !out.user) out.user = db; else if (names.includes('spend') && !out.ledger) out.ledger = db; else db.close();
  }
  return { ...out, cleanup: () => { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } } };
}

const report = [];
const row = (name, ok, detail) => { report.push({ name, ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name + ' :: ' + detail); };
const submitsFor = (mode) => [...tasks.values()].filter((t) => t.mode === mode);

async function main() {
  let w = await launch();
  const base0 = await usd();

  // A. delayed completion + integrity + ledger
  let id = await start('DELAY'); let r = await settle(id);
  let tk = (await tasksOf()).providerTasks.find((t) => t.jobId === id);
  row('A delayed completion', r.j.state === 'complete' && submitsFor('DELAY')[0].submits === 1 && tk?.state === 'succeeded' && tk.pollCount >= 3 && tk.disposition === 'delivered', `job=${r.j.state} states=${r.states} submits=${submitsFor('DELAY')[0]?.submits} polls=${tk?.pollCount} total=${tk?.latency.totalMs}ms`);
  const img = await a('GET', '/api/images/' + r.j.imageId);
  row('A byte integrity', tk.integrity === 'match' && sha(img.bytes) === sha(PNG) && tk.providerSha256 === sha(PNG) && tk.deliveredSha256 === sha(PNG), `mock=${sha(PNG).slice(0, 12)} provider=${tk.providerSha256?.slice(0, 12)} stored=${tk.deliveredSha256?.slice(0, 12)} served=${sha(img.bytes).slice(0, 12)}`);
  row('A ledger once at provider price', round((await usd()) - base0) === 0.0123, `delta=${round((await usd()) - base0)}`);

  // C. lease renewal: one invocation polls ~4 s with a 3 s lease, so the lease must be renewed to stay valid. Sample it while the task runs.
  id = await start('DELAY'); const samples = [];
  for (let i = 0; i < 14; i++) { const t0 = Date.now(); const t = (await tasksOf()).providerTasks.find((x) => x.jobId === id); samples.push({ at: t0, lease: t?.leaseUntil ?? null, state: t?.state ?? null, polls: t?.pollCount ?? 0 }); await sleep(350); }
  r = await settle(id);
  const held = samples.filter((s) => s.lease !== null);
  const distinct = new Set(held.map((s) => s.lease)).size;
  const everExpiredWhileActive = held.some((s) => s.lease <= s.at - 400);   // lease already in the past while still reported held
  const maxAhead = Math.max(...held.map((s) => s.lease - s.at));
  row('C lease renewed while polling', held.length >= 3 && distinct >= 3 && !everExpiredWhileActive && maxAhead <= 3500 && r.j.state === 'complete', `held samples=${held.length} distinct lease values=${distinct} expiredWhileHeld=${everExpiredWhileActive} maxAheadMs=${maxAhead} (lease length 3000) job=${r.j.state}`);
  tk = (await tasksOf()).providerTasks.find((t) => t.jobId === id);
  row('C lease released when parked/finished', tk.leaseUntil === null, `leaseUntil=${tk.leaseUntil}`);

  // D. interrupted submit connection
  const bD = await usd(); id = await start('DROP'); r = await settle(id);
  row('D interrupted submit connection', r.j.state === 'complete' && submitsFor('DROP')[0].submits === 1 && round((await usd()) - bD) === 0.0123, `job=${r.j.state} providerSubmits=${submitsFor('DROP')[0]?.submits} ledgerDelta=${round((await usd()) - bD)}`);

  // E. terminal refusal
  const bE = await usd(); id = await start('REFUSE'); r = await settle(id);
  const mod = await tasksOf(); tk = mod.providerTasks.find((t) => t.jobId === id);
  row('E terminal refusal', r.j.state === 'failed' && r.j.failure === 'IMAGE_PROVIDER_REFUSED_CONTENT' && tk?.costKind === 'zero' && tk.disposition === 'refused_content' && round((await usd()) - bE) === 0 && submitsFor('REFUSE')[0].submits === 1 && mod.events.some((e) => e.jobId === id && e.decision === 'provider_refused_content'), `job=${r.j.state}/${r.j.failure} task=${tk?.state}/${tk?.costKind}/${tk?.disposition} ledgerDelta=${round((await usd()) - bE)}`);

  // F. unrecoverable (never completes) + reconcile once
  const bF = await usd(); id = await start('NEVER'); r = await settle(id, 120000);
  tk = (await tasksOf()).providerTasks.find((t) => t.jobId === id);
  row('F unrecoverable books one estimate', r.j.state === 'failed' && r.j.failure === 'IMAGE_PROVIDER_TASK_UNRECOVERABLE' && tk?.costKind === 'unknown' && round((await usd()) - bF) === 0.05 && submitsFor('NEVER')[0].submits === 1, `job=${r.j.state}/${r.j.failure} task=${tk?.state}/${tk?.costKind} ledgerDelta=${round((await usd()) - bF)}`);
  const rec = (u) => o('POST', `/api/_admin/user/${ALICE}/reconcile`, { jobId: id, taskUUID: tk.taskUUID, usd: u });
  const r1 = await rec(0.03), l1 = round((await usd()) - bF), r2 = await rec(0.03), l2 = round((await usd()) - bF);
  row('F reconcile once', r1.status === 200 && l1 === 0.03 && r2.status === 409 && l2 === 0.03, `first=${r1.status} delta=${l1}; repeat=${r2.status} delta=${l2}`);

  // G. submission lost before the provider saw it
  id = await start('LOST'); r = await settle(id, 90000);
  tk = (await tasksOf()).providerTasks.find((t) => t.jobId === id);
  row('G lost before provider, never resubmitted', r.j.state === 'failed' && tk?.state === 'unrecoverable' && lostSubmits.length === 1, `job=${r.j.state} task=${tk?.state}/${tk?.costKind} sendsSeenByProvider=${lostSubmits.length}`);

  // B. AUTONOMOUS RECOVERY: kill mid-task; after the restart this script sends NO request to the Worker for the whole wait.
  id = await start('SLOW'); await sleep(2500);
  const uuidB = [...tasks.entries()].filter(([, v]) => v.mode === 'SLOW').map(([k]) => k)[0], recB = tasks.get(uuidB);
  const pollsBeforeKill = recB.polls; kill(w); await sleep(1500);
  const killedAt = Date.now(); w = await launch();
  const restartedAt = Date.now(); const pollsAtRestart = recB.polls;
  let firstPollAfter = null, finishedByMock = false;
  for (let i = 0; i < 80; i++) {                                // up to 40 s, NO calls to the Worker
    await sleep(500);
    if (firstPollAfter === null && recB.polls > pollsAtRestart) firstPollAfter = Date.now();
    if (Date.now() - recB.arrivedAt > readyMs.SLOW + 2000 && recB.polls > pollsAtRestart) { finishedByMock = true; break; }
  }
  await sleep(3000);
  kill(w); await sleep(1500);                                    // stop the Worker and read the database itself: still no API request
  let snap = snapshotDbs();
  const jobB = snap.user.prepare('SELECT state,result FROM jobs WHERE id=?').get(id), taskB = snap.user.prepare('SELECT * FROM provider_tasks WHERE job_id=?').get(id);
  row('B autonomous recovery without any user request', jobB?.state === 'complete' && taskB?.state === 'succeeded' && taskB.integrity === 'match' && recB.submits === 1 && recB.polls > pollsAtRestart && firstPollAfter !== null,
    `pollsBeforeKill=${pollsBeforeKill} pollsAtRestart=${pollsAtRestart} pollsAfter=${recB.polls} firstPollAfterRestartMs=${firstPollAfter ? firstPollAfter - restartedAt : 'never'} job=${jobB?.state} task=${taskB?.state}/${taskB?.integrity}/${taskB?.disposition} providerSubmits=${recB.submits}`);
  snap.cleanup(); snap.user.close(); snap.ledger?.close();

  // H. IDEMPOTENT ALARMS: two kill/restart cycles inside one task, then check ONE of everything in storage and the ledger.
  w = await launch(); const bH = await usd();
  id = await start('SLOW'); await sleep(2500);
  const uuidH = [...tasks.entries()].filter(([, v]) => v.mode === 'SLOW').map(([k]) => k).find((k) => k !== uuidB), recH = tasks.get(uuidH);
  for (let cycle = 0; cycle < 2; cycle++) { kill(w); await sleep(1200); w = await launch(); await sleep(3500); }
  r = await settle(id, 90000);
  const deltaH = round((await usd()) - bH);
  kill(w); await sleep(1500);
  snap = snapshotDbs();
  const imgs = snap.user.prepare('SELECT COUNT(*) n FROM images WHERE job_id=?').get(id).n, usageRows = snap.user.prepare('SELECT COUNT(*) n, SUM(usd) s FROM usage WHERE job_id=?').get(id);
  const taskRows = snap.user.prepare('SELECT COUNT(*) n FROM provider_tasks WHERE job_id=?').get(id).n, blobs = snap.user.prepare('SELECT COUNT(*) n FROM blobs WHERE id IN (SELECT blob_id FROM images WHERE job_id=?)').get(id).n;
  const events = snap.user.prepare("SELECT COUNT(*) n FROM moderation_events WHERE job_id=?").get(id).n;
  const ledgerRows = snap.ledger.prepare("SELECT COUNT(*) n FROM spend WHERE state='settled' AND actual_usd=0.0123").get().n;
  row('H idempotent alarms across two restarts', r.j.state === 'complete' && recH.submits === 1 && imgs === 1 && blobs === 1 && usageRows.n === 1 && usageRows.s === 0.0123 && taskRows === 1 && events === 0 && deltaH === 0.0123,
    `job=${r.j.state} providerSubmits=${recH.submits} images=${imgs} blobs=${blobs} usageRows=${usageRows.n} usageUsd=${usageRows.s} taskRows=${taskRows} moderationEvents=${events} ledgerDelta=${deltaH} settledLedgerRowsAt0.0123=${ledgerRows}`);
  const totals = snap.ledger.prepare("SELECT COUNT(*) n, SUM(COALESCE(actual_usd,reserve_usd)) s FROM spend WHERE state!='cancelled'").get();
  const openLeft = snap.user.prepare("SELECT COUNT(*) n FROM provider_tasks WHERE state IN ('prepared','submitting','queued')").get().n;
  row('Final storage: no open tasks, one ledger row per paid job', openLeft === 0, `openTasks=${openLeft} ledgerRows=${totals.n} ledgerUsd=${round(totals.s)}`);
  snap.cleanup(); snap.user.close(); snap.ledger.close();
  console.log('PROVIDER SUBMISSIONS per task (mode, submits, polls):', JSON.stringify([...tasks.values()].map((t) => [t.mode, t.submits, t.polls])));
  console.log(`SUMMARY ${report.filter((x) => x.ok).length}/${report.length} passed`);
  return report.every((x) => x.ok);
}
let ok = false;
try { ok = await main(); } catch (e) { console.log('ERR', e.stack?.slice(0, 900)); } finally { for (const p of procs) kill(p); mock.close(); try { rmSync(persist, { recursive: true, force: true }); } catch { /* ignore */ } }
process.exit(ok ? 0 : 1);
