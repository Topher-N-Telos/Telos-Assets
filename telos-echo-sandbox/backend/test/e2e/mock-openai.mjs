/** Local stand-in for api.openai.com/v1/images/*. Records what the Worker sent; never contacts OpenAI. */
import http from 'node:http';
import { makePng } from './png.mjs';
import { decodePng, encodePng } from '../../src/png.mjs';
const dataUri = (u) => Buffer.from(String(u).split(',')[1] ?? '', 'base64');
/** Mock Runware inpaint: returns the seed with the masked (white) pixels painted and +1 drift elsewhere, like a diffusion round trip. */
async function mockInpaint(task) {
  const src = await decodePng(dataUri(task.inputs.seedImage)), msk = await decodePng(dataUri(task.inputs.maskImage));
  const d = new Uint8Array(src.data);
  for (let p = 0; p < src.width * src.height; p++) for (let c = 0; c < 3; c++) { const i = p * src.channels + c; d[i] = msk.data[p * msk.channels] >= 128 ? 238 : Math.min(255, d[i] + 1); }
  return Buffer.from(await encodePng({ width: src.width, height: src.height, channels: src.channels, data: d }));
}
export function startMock(port = 8799) {
  const log = [], rwLog = [], modLog = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/runware' && req.method === 'POST') {   // Runware stand-in: async acknowledgment, then getResponse returns the edited image
        const [task] = JSON.parse(Buffer.concat(chunks).toString());
        const send = (body) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
        if (req.headers.authorization !== 'Bearer mock-rw') { res.statusCode = 401; return send({ errors: [{ code: 'invalidApiKey', status: 'error' }] }); }
        if (task.taskType === 'imageInference') { rwLog.push(task); return send({ data: [{ taskType: 'imageInference', taskUUID: task.taskUUID, status: 'processing' }] }); }
        const orig = rwLog.find((t) => t.taskUUID === task.taskUUID);
        return mockInpaint(orig).then((png) => send({ data: [{ taskType: 'imageInference', taskUUID: task.taskUUID, status: 'success', imageBase64Data: png.toString('base64'), cost: 0.0187 }] }));
      }
      if (req.url === '/v1/moderations' && req.method === 'POST') {   // OpenAI moderation stand-in
        modLog.push({ auth: req.headers.authorization, bytes: Buffer.concat(chunks).length });
        res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ results: [{ flagged: false, category_scores: { sexual: 0.01, violence: 0.01 } }] }));
      }
      if (req.url === '/__log') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(log)); }
      const raw = Buffer.concat(chunks).toString('latin1');
      const multipart = (req.headers['content-type'] || '').startsWith('multipart/');
      const field = (n) => (multipart ? (raw.match(new RegExp(`name="${n}"\\r\\n\\r\\n([^\\r]*)`)) || [])[1] : (() => { try { return JSON.parse(raw)[n]; } catch { return undefined; } })());
      const entry = { path: req.url, auth: req.headers.authorization, multipart, model: field('model'), moderation: field('moderation'), quality: field('quality'), background: field('background'), size: field('size'), n: field('n'), prompt: String(field('prompt') ?? '').slice(0, 6000),
        hasMask: raw.includes('name="mask"'), imageParts: multipart ? (raw.match(/name="image\[\]"/g) || []).length : 0, hasSafetyId: raw.includes('safety_identifier') };
      log.push(entry);
      const send = (status, body) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
      if (entry.auth !== 'Bearer mock-key') return send(401, { error: { message: 'bad key' } });
      if (raw.includes('FORCE_400')) return send(400, { error: { code: 'moderation_blocked', message: 'blocked by mock' } });
      if (raw.includes('FORCE_FACE') && raw.includes('Face-detail close-up')) return send(400, { error: { code: 'moderation_blocked', message: 'face half blocked by mock' } });
      if (raw.includes('FORCE_429')) return send(429, { error: { message: 'rate' } });
      setTimeout(() => send(200, {
        data: [{ b64_json: makePng(64, 96, [90 + log.length * 7 % 120, 120, 200]).toString('base64') }],
        usage: { input_tokens: 1500, output_tokens: 6200, input_tokens_details: { text_tokens: 700, image_tokens: 800 } }
      }), 150);
    });
  });
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r({ server, log, rwLog, modLog })));
}
