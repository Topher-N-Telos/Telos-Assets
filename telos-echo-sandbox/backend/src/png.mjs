/**
 * Minimal PNG codec for server-side image checks (Worker and Node): 8-bit, non-interlaced, grayscale / RGB / RGBA (+ gray-alpha) only.
 * Anything else throws PNG_UNSUPPORTED, which callers treat as a failed fidelity check (fail closed). Uses only web-standard
 * CompressionStream / DecompressionStream, so there is no dependency.
 */
const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const fail = (code) => { throw new Error(code); };

async function pipe(bytes, stream) {
  const out = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

/** @returns {{width:number,height:number,channels:number,data:Uint8Array}} data = width*height*channels bytes, row-major */
export async function decodePng(input) {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (b.length < 33 || SIG.some((v, i) => b[i] !== v)) fail('PNG_INVALID');
  let pos = 8, width = 0, height = 0, depth = 0, ctype = -1, interlace = 0;
  const idat = [];
  while (pos + 8 <= b.length) {
    const len = u32(b, pos), type = String.fromCharCode(b[pos + 4], b[pos + 5], b[pos + 6], b[pos + 7]);
    if (pos + 12 + len > b.length) fail('PNG_INVALID');
    const body = b.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { width = u32(body, 0); height = u32(body, 4); depth = body[8]; ctype = body[9]; interlace = body[12]; }
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!width || !height || width * height > 16_000_000) fail('PNG_UNSUPPORTED');
  const channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 })[ctype];
  if (depth !== 8 || !channels || interlace !== 0) fail('PNG_UNSUPPORTED');
  const total = idat.reduce((n, c) => n + c.length, 0), joined = new Uint8Array(total);
  let o = 0; for (const c of idat) { joined.set(c, o); o += c.length; }
  let raw;
  try { raw = await pipe(joined, new DecompressionStream('deflate')); } catch { fail('PNG_INVALID'); }
  const stride = width * channels;
  if (raw.length !== (stride + 1) * height) fail('PNG_INVALID');
  const data = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride, up = dst - stride;
    for (let x = 0; x < stride; x++) {
      const r = raw[src + x], a = x >= channels ? data[dst + x - channels] : 0, u = y ? data[up + x] : 0, c = x >= channels && y ? data[up + x - channels] : 0;
      let v;
      if (f === 0) v = r; else if (f === 1) v = r + a; else if (f === 2) v = r + u; else if (f === 3) v = r + ((a + u) >> 1);
      else if (f === 4) { const p = a + u - c, pa = Math.abs(p - a), pb = Math.abs(p - u), pc = Math.abs(p - c); v = r + (pa <= pb && pa <= pc ? a : pb <= pc ? u : c); }
      else fail('PNG_INVALID');
      data[dst + x] = v & 255;
    }
  }
  return { width, height, channels, data };
}

/** Encode 8-bit RGB (channels 3) or RGBA (channels 4) as PNG (filter 0). */
export async function encodePng({ width, height, channels, data }) {
  const ctype = channels === 3 ? 2 : channels === 4 ? 6 : channels === 1 ? 0 : fail('PNG_UNSUPPORTED');
  const stride = width * channels, raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const z = await pipe(raw, new CompressionStream('deflate'));
  const chunk = (type, body) => { const out = new Uint8Array(12 + body.length), dv = new DataView(out.buffer); dv.setUint32(0, body.length); for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i); out.set(body, 8); dv.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length))); return out; };
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer); dv.setUint32(0, width); dv.setUint32(4, height); ihdr[8] = 8; ihdr[9] = ctype;
  const parts = [new Uint8Array(SIG), chunk('IHDR', ihdr), chunk('IDAT', z), chunk('IEND', new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
