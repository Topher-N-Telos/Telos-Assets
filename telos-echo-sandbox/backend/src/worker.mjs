/**
 * Worker entry: authenticate EVERY request (Cloudflare Access JWT + tester allowlist), apply CSRF + security
 * headers, serve the test UI, and forward /api/* to the caller's OWN Durable Object (named by their verified email,
 * never by anything the client sends). Owner-only admin routes live under /api/_admin/.
 * `/` serves the Telōs app (public/telos.html via the ASSETS binding); `/test` serves the small image test harness.
 */
import { authenticate, AuthError } from './auth.mjs';
import { runwareCheck } from './runware-check.mjs';
import { PREBUILT, allRefFiles } from './prebuilt-canon.mjs';
import { relayClaude } from './claude-relay.mjs';
import { QUAL_ASSETS, isQualAsset } from './qual-assets.mjs';
import html from '../ui/index.html';
export { UserState } from './user-do.mjs';
export { Ledger } from './ledger-do.mjs';

const SEC = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow',
  'cache-control': 'no-store', 'x-frame-options': 'DENY', 'permissions-policy': 'camera=(), microphone=(), geolocation=()'
};
const APP_CSP = [
  "default-src 'none'", "script-src 'unsafe-inline' https://cdn.jsdelivr.net", "style-src 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:", "img-src 'self' data: blob:", "media-src 'self' data: blob:", "connect-src 'self'",
  "frame-src blob: data: 'self'", "worker-src blob:", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"
].join('; ');
const CASINO_PATH = /^\/casino\/(?:[A-Za-z0-9_-]+\/){0,3}[A-Za-z0-9][A-Za-z0-9_.-]*\.(html|js|mjs|css|webp|png|ttf|txt|md)$/;
const CASINO_TYPES = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  webp: 'image/webp', png: 'image/png', ttf: 'font/ttf', txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8'
};
const CASINO_CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:", "img-src 'self' data: blob:",
  "media-src 'self' data: blob:", "connect-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'"
].join('; ');
const withSec = (res, extra = {}) => {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries({ ...SEC, ...extra })) h.set(k, v);
  return new Response(res.body, { status: res.status, headers: h });
};
const err = (status, code) => withSec(new Response(JSON.stringify({ error: code }), { status, headers: { 'content-type': 'application/json' } }));
const ok_status = (status, data) => withSec(new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } }));
const ok = (data) => withSec(new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } }));

export default {
  async fetch(request, env) {
    let who;
    try { who = await authenticate(request, env); }
    catch (e) { return e instanceof AuthError ? err(e.status, e.code) : err(500, 'AUTH_ERROR'); }

    const url = new URL(request.url);
    if (url.pathname === '/' || url.pathname === '/index.html') {
      // The Telōs app itself (public/telos.html), served from the SAME origin as /api/* so the Access cookie and CSRF header apply.
      // The bundle is one big inline script, so script/style 'unsafe-inline' is required; everything else stays locked to 'self'.
      if (request.method !== 'GET') return err(405, 'METHOD_NOT_ALLOWED');
      const asset = await env.ASSETS.fetch(new Request(new URL('/telos.html', request.url)));
      if (!asset.ok) return err(404, 'APP_NOT_DEPLOYED');
      return withSec(new Response(asset.body, { headers: { 'content-type': 'text/html; charset=utf-8' } }), { 'content-security-policy': APP_CSP, 'cache-control': 'private, no-cache' });
    }
    // Casino tables (public/casino/**): standalone game pages shown inside the app in a same-origin frame. Same login gate, strict path pattern.
    if (url.pathname.startsWith('/casino/')) {
      if (request.method !== 'GET') return err(405, 'METHOD_NOT_ALLOWED');
      if (!CASINO_PATH.test(url.pathname) || url.pathname.includes('..')) return err(404, 'NOT_FOUND');
      const asset = await env.ASSETS.fetch(new Request(url, { method: 'GET' }));
      if (!asset.ok) return err(404, 'NOT_FOUND');
      const ext = url.pathname.slice(url.pathname.lastIndexOf('.') + 1);
      const isPage = ext === 'html';
      return withSec(new Response(asset.body, { headers: { 'content-type': CASINO_TYPES[ext] } }), {
        'x-frame-options': 'SAMEORIGIN',
        'cache-control': ['html', 'js', 'mjs', 'css'].includes(ext) ? 'private, no-cache' : 'private, max-age=86400',
        ...(isPage ? { 'content-security-policy': CASINO_CSP } : {})
      });
    }
    // App art and fonts (public/_blob/<32-hex>.jpg|png, public/_fonts/*.woff2): same login gate, strict path pattern, long cache (names never change).
    if (/^\/(_blob\/(cards\/)?[A-Za-z0-9][A-Za-z0-9_.-]{0,100}\.(jpg|png|webp)|_fonts\/[a-z0-9-]+\.woff2)$/.test(url.pathname) && !url.pathname.includes('..')) {
      if (request.method !== 'GET') return err(405, 'METHOD_NOT_ALLOWED');
      const asset = await env.ASSETS.fetch(new Request(url, { method: 'GET' }));
      if (!asset.ok) return err(404, 'NOT_FOUND');
      const type = url.pathname.endsWith('.jpg') ? 'image/jpeg' : url.pathname.endsWith('.png') ? 'image/png' : url.pathname.endsWith('.webp') ? 'image/webp' : 'font/woff2';
      return withSec(new Response(asset.body, { headers: { 'content-type': type } }), { 'cache-control': 'private, max-age=31536000, immutable' });
    }
    // Wardrobe layer test page (public/wardrobe-test.html): same login gate and CSP as the app.
    if (url.pathname === '/wardrobe-test') {
      if (request.method !== 'GET') return err(405, 'METHOD_NOT_ALLOWED');
      const asset = await env.ASSETS.fetch(new Request(new URL('/wardrobe-test.html', request.url)));
      if (!asset.ok) return err(404, 'NOT_FOUND');
      return withSec(new Response(asset.body, { headers: { 'content-type': 'text/html; charset=utf-8' } }), { 'content-security-policy': APP_CSP, 'cache-control': 'private, no-cache' });
    }
    // Owner-only render qualification page (public/render-qual.html): starts the one qualified regional-edit job and shows original and edited side by side.
    if (url.pathname === '/render-qual' || url.pathname === '/render-editor') {
      if (request.method !== 'GET') return err(405, 'METHOD_NOT_ALLOWED');
      if (!who.isOwner) return err(403, 'OWNER_ONLY');
      const asset = await env.ASSETS.fetch(new Request(new URL(url.pathname === '/render-editor' ? '/render-editor.html' : '/render-qual.html', request.url)));
      if (!asset.ok) return err(404, 'NOT_FOUND');
      const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
      const csp = `default-src 'none'; img-src 'self' blob: data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
      return withSec(new Response((await asset.text()).replaceAll('__NONCE__', nonce).replaceAll('__EMAIL__', JSON.stringify(String(who.email ?? '')).replace(/</g, '\\u003c')), { headers: { 'content-type': 'text/html; charset=utf-8' } }), { 'content-security-policy': csp, 'cache-control': 'private, no-store' });
    }
    if (url.pathname === '/test') {
      if (request.method !== 'GET') return err(405, 'METHOD_NOT_ALLOWED');
      const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
      const csp = `default-src 'none'; img-src 'self' blob: data:; style-src 'self' 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
      return withSec(new Response(html.replaceAll('__NONCE__', nonce), { headers: { 'content-type': 'text/html; charset=utf-8' } }), { 'content-security-policy': csp });
    }
    if (!url.pathname.startsWith('/api/')) return err(404, 'NOT_FOUND');

    if (!['GET', 'HEAD'].includes(request.method)) {
      if (request.headers.get('x-telos') !== '1') return err(403, 'CSRF_HEADER_REQUIRED');
      const origin = request.headers.get('origin');
      if (origin && new URL(origin).host !== url.host) return err(403, 'CSRF_ORIGIN');
    }

    const parts = url.pathname.split('/').filter(Boolean);
    const ledger = env.LEDGER.get(env.LEDGER.idFromName('global'));

    if (parts[1] === '_admin') {
      if (!who.isOwner) return err(403, 'OWNER_ONLY');
      const m = request.method, sub = parts[2];
      if (sub === 'summary' && m === 'GET') return ok(await ledger.summary());
      if (sub === 'runware' && parts[3] === 'check' && m === 'GET') { const r = await runwareCheck(env); return ok_status(r.status, r.body); }
      if (sub === 'pause' && m === 'POST') { const j = await request.json().catch(() => ({})); return ok(await ledger.setPaused(j.paused === true)); }
      // per-user admin actions: /api/_admin/user/<email>/<action>
      if (sub === 'user' && parts[3]) {
        const target = decodeURIComponent(parts[3]).toLowerCase();
        if (parts[4] === 'regional-edit' && target !== who.email.toLowerCase()) return err(403, 'OWNER_ACCOUNT_ONLY');
        const stub = env.USER_STATE.get(env.USER_STATE.idFromName(target));
        const inner = new URL(request.url); inner.pathname = `/api/_admin/${parts.slice(4).join('/') || 'overview'}`; inner.search = url.search;
        let bodyOut = m === 'GET' ? undefined : request.body;
        if (m === 'POST' && parts[4] === 'render') {
          // A render job that names a qualification asset: copy that asset (source image + mask, private files in this Worker's assets) into the user's Durable Object once.
          const text = await request.text(); bodyOut = text;
          let j = null; try { j = JSON.parse(text); } catch { /* the Durable Object rejects a bad body */ }
          const name = j?.stageRequests?.[0]?.qualAsset;
          if (isQualAsset(name) && !(await stub.hasQual(name))) {
            const get = async (f) => { const a = await env.ASSETS.fetch(new Request(new URL(`/_refs/${f}`, request.url))); return a.ok ? new Uint8Array(await a.arrayBuffer()) : null; };
            const [source, mask] = await Promise.all([get(QUAL_ASSETS[name].source), get(QUAL_ASSETS[name].mask)]);
            if (!source || !mask) return err(503, 'QUAL_ASSET_NOT_DEPLOYED');
            await stub.seedQual(name, { source, mask });
          }
        }
        const req = new Request(inner, { method: m, headers: { 'x-telos-user': target, 'content-type': 'application/json' }, body: bodyOut });
        return withSec(await stub.fetch(req));
      }
      return err(404, 'NOT_FOUND');
    }

    // The one reference image a signed-in tester may fetch: the registration canvas the wardrobe layers are drawn on (body only, no outfit art).
    if (parts[1] === 'prebuilt' && parts[3] === 'base' && request.method === 'GET' && PREBUILT[parts[2]]?.canvas) {
      const a = await env.ASSETS.fetch(new Request(new URL(`/_refs/${PREBUILT[parts[2]].dir}/canvas.jpg`, request.url)));
      if (!a.ok) return err(503, 'CANON_NOT_DEPLOYED');
      return withSec(new Response(a.body, { headers: { 'content-type': 'image/jpeg' } }), { 'cache-control': 'private, max-age=3600' });
    }
    const stub = env.USER_STATE.get(env.USER_STATE.idFromName(who.email));
    // Prebuilt Telōs: reference images live in the Worker's private assets (public/_refs, never served to clients). Before the first
    // generation for a character, copy them into this user's own DO over RPC (once per canon version), then forward the request as normal.
    if (parts[1] === 'prebuilt' && parts[3] === 'generate' && request.method === 'POST' && PREBUILT[parts[2]] && !(await stub.hasCanon(parts[2]))) {
      const files = {};
      for (const f of allRefFiles(parts[2])) {
        const a = await env.ASSETS.fetch(new Request(new URL(`/_refs/${f}`, request.url)));
        if (!a.ok) return err(503, 'CANON_NOT_DEPLOYED');
        files[f] = new Uint8Array(await a.arrayBuffer());
      }
      await stub.seedCanon(parts[2], files);
    }
    // Claude relay (src/claude-relay.mjs): lets the app reach Claude without the browser ever holding a key.
    if (parts[1] === 'claude' && parts.length === 2) {
      if (request.method !== 'POST') return err(405, 'METHOD_NOT_ALLOWED');
      const body = await request.json().catch(() => null);
      const out = await relayClaude({ body, env, stub });
      return ok_status(out.status, out.json);
    }
    const headers = new Headers(request.headers);
    headers.set('x-telos-user', who.email);          // set by the Worker only; overwrites anything the client sent
    return withSec(await stub.fetch(new Request(request, { headers })));
  }
};
