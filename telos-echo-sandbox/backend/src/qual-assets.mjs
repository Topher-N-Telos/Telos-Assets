/**
 * Server-side qualification assets: a canonical source image and the mask for ONE named, non-explicit regional correction.
 * Files live in public/_refs (never served to clients); only the Worker reads them (ASSETS) and seeds them into the owner's Durable Object.
 * Masks use Runware's convention: white = the region to edit, black = keep. `watch` rectangles ([x0,y0,x1,y1] in source pixels) are regions that
 * must stay identical to the original (the head: face and hair), measured and reported on every run.
 */
export const QUAL_ASSETS = Object.freeze({
  'nova-shoes': Object.freeze({
    character: 'Nova (TERRA)', source: 'terra-nova/qual-canvas.png', mask: 'terra-nova/qual-mask-shoes.png', size: '1024x1536',
    watch: Object.freeze({ head: Object.freeze([300, 160, 610, 455]) }),
    description: 'Nova registration canvas; the edit region is the two bare feet only.'
  })
});
export const isQualAsset = (name) => typeof name === 'string' && Object.prototype.hasOwnProperty.call(QUAL_ASSETS, name);
