// Owner editor contract for the existing, explicitly scoped regional-edit profile.
// No automatic model substitution, no new provider permissions and no image inference here.
import { encodePng } from './png.mjs';

export const EDIT_WIDTH = 1024;
export const EDIT_HEIGHT = 1536;
export const EDIT_SIZE = EDIT_WIDTH + 'x' + EDIT_HEIGHT;
export const EDIT_REQUEST = Object.freeze({
  pathway: 'sfw', role: 'regional_edit', modelId: 'runware/rundiffusion:200@100', usesMask: true
});
export const EDIT_KEY = /^editor-[a-f0-9]{32}$/;
export const SOURCE_ID = /^[a-f0-9]{22}$/;
export const MAX_SOURCE_BYTES = 20 * 1024 * 1024;

export function validRegion(r) {
  return Array.isArray(r) && r.length === 4 && r.every(Number.isInteger)
    && r[0] >= 0 && r[1] >= 0 && r[2] <= EDIT_WIDTH && r[3] <= EDIT_HEIGHT
    && r[2] > r[0] && r[3] > r[1]
    && (r[2] - r[0]) * (r[3] - r[1]) < EDIT_WIDTH * EDIT_HEIGHT;
}

// Read only a bounded PNG header before decoding. Unsupported geometry fails before a reservation.
export function supportedSource(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length < 33 || ![137,80,78,71,13,10,26,10].every((v,i) => b[i] === v)) return false;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return view.getUint32(8) === 13 && String.fromCharCode(...b.subarray(12,16)) === 'IHDR'
    && view.getUint32(16) === EDIT_WIDTH && view.getUint32(20) === EDIT_HEIGHT
    && b[24] === 8 && [2,6].includes(b[25]) && b[26] === 0 && b[27] === 0 && b[28] === 0;
}

export async function regionMask(region) {
  if (!validRegion(region)) throw new Error('INVALID_EDIT_REGION');
  const [x0,y0,x1,y1] = region, data = new Uint8Array(EDIT_WIDTH * EDIT_HEIGHT);
  for (let y=y0; y<y1; y++) data.fill(255, y * EDIT_WIDTH + x0, y * EDIT_WIDTH + x1);
  return encodePng({ width: EDIT_WIDTH, height: EDIT_HEIGHT, channels: 1, data });
}
