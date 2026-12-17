/**
 * Owner-only Runware connectivity check. Authentication ONLY: opens Runware's WebSocket endpoint and sends the single documented
 * message [{"taskType":"authentication","apiKey":...}] (runware.ai/docs/platform/authentication). It then closes the socket.
 * It never sends imageInference, accountManagement or modelSearch (their costs are unconfirmed, so they are deliberately deferred).
 * Enabled only where RUNWARE_CHECK_ENABLED=true (staging). The key is never returned.
 */
export const WS_URL = 'https://ws-api.runware.ai/v1';   // Workers open outbound sockets via fetch + Upgrade; the scheme is https
export const CHECK_TASK_TYPES = Object.freeze(['authentication']);

/** connect(): resolves a WebSocket-like object { send, close, addEventListener, accept? }. Injectable for tests. */
async function defaultConnect() {
  const res = await fetch(WS_URL, { headers: { Upgrade: 'websocket' } });
  const ws = res.webSocket;
  if (!ws) throw new Error('NO_WEBSOCKET');
  ws.accept();
  return ws;
}

export async function runwareCheck(env, connect = defaultConnect, timeoutMs = 10000) {
  if (env.RUNWARE_CHECK_ENABLED !== 'true') return { status: 404, body: { error: 'NOT_ENABLED' } };
  if (!env.RUNWARE_API_KEY) return { status: 503, body: { ok: false, error: 'RUNWARE_KEY_MISSING' } };
  const base = { tasksSent: CHECK_TASK_TYPES.slice(), transport: 'websocket', generation: false, generationEnabled: env.GENERATION_ENABLED !== 'false' };
  let ws;
  try { ws = await connect(); } catch { return { status: 502, body: { ...base, ok: false, authenticated: null, error: 'RUNWARE_UNREACHABLE' } }; }
  try {
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('TIMEOUT')), timeoutMs);
      ws.addEventListener('message', (ev) => { clearTimeout(timer); resolve(typeof ev.data === 'string' ? ev.data : ''); });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WS_ERROR')); });
      ws.addEventListener('close', () => { clearTimeout(timer); reject(new Error('WS_CLOSED')); });
      ws.send(JSON.stringify([{ taskType: 'authentication', apiKey: env.RUNWARE_API_KEY }]));
    });
    let p = null; try { p = JSON.parse(reply); } catch { /* below */ }
    const auth = Array.isArray(p?.data) ? p.data.find((d) => d?.taskType === 'authentication') : null;
    if (auth?.connectionSessionUUID) return { status: 200, body: { ...base, ok: true, authenticated: true } };
    const code = Array.isArray(p?.errors) ? String(p.errors[0]?.code ?? '') : '';
    if (code === 'invalidApiKey') return { status: 502, body: { ...base, ok: false, authenticated: false, error: 'IMAGE_PROVIDER_AUTH_FAILED' } };
    return { status: 502, body: { ...base, ok: false, authenticated: null, error: 'RUNWARE_UNEXPECTED_RESPONSE' } };
  } catch (e) {
    return { status: 502, body: { ...base, ok: false, authenticated: null, error: e.message === 'TIMEOUT' ? 'RUNWARE_TIMEOUT' : 'RUNWARE_UNREACHABLE' } };
  } finally { try { ws.close(1000, 'done'); } catch { /* already closed */ } }
}
