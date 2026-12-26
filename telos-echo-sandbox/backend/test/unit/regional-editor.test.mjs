import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EDIT_WIDTH as W, EDIT_HEIGHT as H, EDIT_REQUEST, validRegion, supportedSource, regionMask } from '../../src/regional-edit.mjs';
import { decodePng } from '../../src/png.mjs';
import { planRender } from '../../src/render-plan.mjs';

test('editor validates integer pixel coordinates and refuses an entire-canvas selection', () => {
  assert.equal(validRegion([0,0,25,25]),true);
  for(const bad of [null,[1,1,1,2],[0,0,W,H],[-1,1,2,3],[0,0,W+1,10],[0.1,0,3,3],[0,0,3,3,4]]) assert.equal(validRegion(bad),false);
});
test('server mask is white only in the chosen region (no provider or render request)', async () => {
  const [x0,y0,x1,y1]=[5,10,35,40];
  const mask=await decodePng(await regionMask([x0,y0,x1,y1]));
  assert.equal(mask.width,W);assert.equal(mask.height,H);assert.equal(mask.channels,1);
  assert.equal(mask.data[y0*W+x0],255);assert.equal(mask.data[(y1-1)*W+x1-1],255);
  assert.equal(mask.data[y0*W+x0-1],0);assert.equal(mask.data[y1*W+x0],0);
  assert.equal(mask.data.reduce((sum,v)=>sum+(v===255?1:0),0),(x1-x0)*(y1-y0));
});
test('source header allows only the exact supported PNG canvas', () => {
  const b=new Uint8Array(33);b.set([137,80,78,71,13,10,26,10]);const v=new DataView(b.buffer);v.setUint32(8,13);b.set([73,72,68,82],12);v.setUint32(16,W);v.setUint32(20,H);b[24]=8;b[25]=2;
  assert.equal(supportedSource(b),true);
  b[25]=6;assert.equal(supportedSource(b.buffer),true);
  b[28]=1;assert.equal(supportedSource(b),false);b[28]=0;
  v.setUint32(20,1024);assert.equal(supportedSource(b),false);
  assert.equal(supportedSource(new Uint8Array(10)),false);
});
test('editor uses existing fixed pathway and fails planning without authorization',()=>{
  assert.equal(EDIT_REQUEST.pathway,'sfw');assert.equal(EDIT_REQUEST.role,'regional_edit');assert.equal(EDIT_REQUEST.usesMask,true);
  assert.throws(()=>planRender({},EDIT_REQUEST));
});
