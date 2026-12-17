/**
 * Regional-edit preservation. A masked edit may only change the masked region. This module takes the ORIGINAL image, the provider's
 * EDITED image and the mask (white = edit, the same convention the specialist model receives), and:
 *   1. measures how far the provider's raw output drifted from the original OUTSIDE the mask (and inside named watch regions such as the head);
 *   2. composites: final = original everywhere outside the mask guard band, edited inside it, with a short feathered seam;
 *   3. verifies that the final image equals the original, pixel for pixel, outside the guard band (count of differing pixels must be 0);
 *   4. fails closed (ok:false) if the provider's raw output drifted more than the limits, or anything cannot be decoded or does not match in size.
 * It records measurements only. It does not judge content (that is the output screener's job) and never rewrites a prompt.
 */
import { decodePng, encodePng } from './png.mjs';

export const FIDELITY_LIMITS = Object.freeze({
  featherPx: 4,            // seam width: the mask edge is blended over this many pixels
  guardPx: 6,              // pixels beyond the mask that are still allowed to change (feather reach + 2)
  maxMeanDriftOutside: 10, // mean absolute difference (0-255) of the provider's RAW output vs the original outside the guard band
  maxChangedFracOutside: 0.35, // fraction of outside pixels whose raw difference exceeds 24 levels
});

const lum = (d, i, ch) => (ch >= 3 ? (d[i] + d[i + 1] + d[i + 2]) / 3 : d[i]);

function boxBlur(src, w, h, r) {   // separable box blur on a Float32 plane
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h), n = 2 * r + 1;
  for (let y = 0; y < h; y++) { let s = 0; for (let x = -r; x <= r; x++) s += src[y * w + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) { tmp[y * w + x] = s / n; s += src[y * w + Math.min(w - 1, x + r + 1)] - src[y * w + Math.max(0, x - r)]; } }
  for (let x = 0; x < w; x++) { let s = 0; for (let y = -r; y <= r; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) { out[y * w + x] = s / n; s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x]; } }
  return out;
}

function dilate(bin, w, h, r) {   // square dilation of a 0/1 plane, separable
  const a = new Uint8Array(w * h), b = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { if (!bin[y * w + x]) continue; for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) a[y * w + k] = 1; }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { if (!a[y * w + x]) continue; for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) b[k * w + x] = 1; }
  return b;
}

/**
 * @param {{sourcePng:Uint8Array, editedPng:Uint8Array, maskPng:Uint8Array, watch?:Record<string,[number,number,number,number]>}} a
 * @returns {Promise<{ok:boolean, code?:string, bytes?:Uint8Array, report?:object}>}
 */
export async function preserveOutsideMask({ sourcePng, editedPng, maskPng, watch = {} }, limits = FIDELITY_LIMITS) {
  let src, edt, msk;
  try { [src, edt, msk] = await Promise.all([decodePng(sourcePng), decodePng(editedPng), decodePng(maskPng)]); }
  catch (e) { return { ok: false, code: 'FIDELITY_DECODE_FAILED', report: { error: String(e?.message ?? e) } }; }
  const { width: w, height: h } = src;
  if (edt.width !== w || edt.height !== h || msk.width !== w || msk.height !== h) return { ok: false, code: 'FIDELITY_SIZE_MISMATCH', report: { source: [w, h], edited: [edt.width, edt.height], mask: [msk.width, msk.height] } };
  const n = w * h;
  const bin = new Uint8Array(n), soft = new Float32Array(n);
  let maskPixels = 0;
  for (let p = 0; p < n; p++) { const v = lum(msk.data, p * msk.channels, msk.channels); if (v >= 128) { bin[p] = 1; soft[p] = 1; maskPixels++; } }
  if (!maskPixels) return { ok: false, code: 'FIDELITY_EMPTY_MASK', report: {} };
  const guard = dilate(bin, w, h, limits.guardPx);
  const alpha = boxBlur(soft, w, h, limits.featherPx);   // 0..1; >0 only within featherPx of the mask

  // raw drift of the provider output outside the guard band
  let sumDiff = 0, big = 0, outside = 0;
  const regionStats = Object.fromEntries(Object.keys(watch).map((k) => [k, { sum: 0, changed: 0, count: 0, rawMean: 0 }]));
  const rects = Object.entries(watch);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x; if (guard[p]) continue;
    let d = 0; for (let c = 0; c < 3; c++) d += Math.abs(src.data[p * src.channels + Math.min(c, src.channels - 1)] - edt.data[p * edt.channels + Math.min(c, edt.channels - 1)]);
    d /= 3; sumDiff += d; if (d > 24) big++; outside++;
    for (const [k, r] of rects) if (x >= r[0] && x < r[2] && y >= r[1] && y < r[3]) { const s = regionStats[k]; s.sum += d; s.count++; }
  }
  const meanDrift = outside ? sumDiff / outside : 0, bigFrac = outside ? big / outside : 0;
  for (const s of Object.values(regionStats)) { s.rawMean = s.count ? s.sum / s.count : 0; }

  // composite
  const out = new Uint8Array(n * 3);
  for (let p = 0; p < n; p++) {
    const a = alpha[p];
    for (let c = 0; c < 3; c++) {
      const s = src.data[p * src.channels + Math.min(c, src.channels - 1)], e = edt.data[p * edt.channels + Math.min(c, edt.channels - 1)];
      out[p * 3 + c] = a <= 0 ? s : a >= 1 ? e : Math.round(s * (1 - a) + e * a);
    }
  }
  // verify the composite equals the original outside the guard band, and inside the watch regions
  let differing = 0, edited = 0;
  const finalWatch = Object.fromEntries(Object.keys(watch).map((k) => [k, 0]));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x;
    let same = true; for (let c = 0; c < 3; c++) if (out[p * 3 + c] !== src.data[p * src.channels + Math.min(c, src.channels - 1)]) same = false;
    if (!same) { edited++; if (!guard[p]) differing++; for (const [k, r] of rects) if (x >= r[0] && x < r[2] && y >= r[1] && y < r[3]) finalWatch[k]++; }
  }
  const report = {
    size: [w, h], maskPixels, maskFraction: +(maskPixels / n).toFixed(5), guardPx: limits.guardPx, featherPx: limits.featherPx,
    rawDriftOutsideMask: { meanAbsDiff: +meanDrift.toFixed(3), fractionOver24: +bigFrac.toFixed(5), pixelsMeasured: outside },
    watchRegionsRawMeanDiff: Object.fromEntries(Object.entries(regionStats).map(([k, s]) => [k, +s.rawMean.toFixed(3)])),
    final: { pixelsChangedFromOriginal: edited, changedOutsideGuardBand: differing, changedInWatchRegions: finalWatch, outsideBandIdenticalToOriginal: differing === 0 }
  };
  if (differing !== 0) return { ok: false, code: 'FIDELITY_COMPOSITE_VIOLATION', report };
  if (meanDrift > limits.maxMeanDriftOutside || bigFrac > limits.maxChangedFracOutside) return { ok: false, code: 'FIDELITY_RAW_DRIFT_EXCEEDED', report };
  return { ok: true, bytes: await encodePng({ width: w, height: h, channels: 3, data: out }), report };
}
