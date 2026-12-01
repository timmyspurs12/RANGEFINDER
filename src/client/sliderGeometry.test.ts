// Regression tests for the dual-handle pointer routing (bug-1 fix,
// 2026-11-30): the invisible native inputs are clip-pathed to their own side
// of the midpoint between the handles. These pin the PURE geometry; the live
// pointer behaviour is verified by tools/ui-interaction-check.mjs against
// the real built client.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  lowerInputClip,
  railFractionToInputEdge,
  sliderSplitEdge,
  upperInputClip,
} from './sliderGeometry.ts';

describe('sliderSplitEdge — the midpoint between the handles', () => {
  it('splits strictly between the handles for a normal window', () => {
    const mid = sliderSplitEdge(35.97, 72.03);
    assert.ok(mid > 35.97 && mid < 72.03);
    assert.equal(mid, 54);
  });

  it('keeps a usable split when the handles are adjacent (minimum 1-tick gap)', () => {
    const mid = sliderSplitEdge(50, 50.01);
    assert.ok(mid > 50 && mid < 50.01);
    assert.ok(Math.abs(mid - 50.005) < 1e-9);
  });

  it('splits at 50% for a full-scale window', () => {
    assert.equal(sliderSplitEdge(0, 100), 50);
  });

  it('clamps inputs outside the rail before averaging', () => {
    assert.equal(sliderSplitEdge(-5, 105), 50);
    assert.equal(sliderSplitEdge(0, 150), 50);
  });
});

describe('railFractionToInputEdge — overhang-aware mapping', () => {
  it('maps rail 0 to the left overhang (10px into the input box)', () => {
    assert.equal(railFractionToInputEdge(0), 'calc(10px + 0.000000 * (100% - 20px))');
  });

  it('maps rail 1 to the right overhang', () => {
    const s = railFractionToInputEdge(1);
    assert.ok(s.startsWith('calc(10px + 1.000000 * (100% - 20px))'));
  });

  it('clamps fractions outside 0..1', () => {
    assert.ok(railFractionToInputEdge(-1).includes('0.000000'));
    assert.ok(railFractionToInputEdge(2).includes('1.000000'));
  });
});

describe('input clips — each handle is reachable only from its own side', () => {
  it('lower clip keeps everything LEFT of the split edge', () => {
    const clip = lowerInputClip(35.97, 72.03);
    // right inset = 100% - edge → interactive region ends at the edge
    assert.ok(clip.startsWith('inset(0 calc(100% - calc(10px + 0.540000'));
    assert.ok(clip.endsWith(') 0 0)'));
  });

  it('upper clip keeps everything RIGHT of the split edge', () => {
    const clip = upperInputClip(35.97, 72.03);
    assert.ok(clip.startsWith('inset(0 0 0 calc(10px + 0.540000'));
    assert.ok(clip.endsWith('))'));
  });

  it('the split edge sits strictly between the two handle positions', () => {
    // Parse the fraction back out of the lower clip's edge calc and verify
    // ordering: lower handle fraction < split fraction < upper handle fraction.
    const l = 20;
    const u = 80;
    const lowerClip = lowerInputClip(l, u);
    const m = lowerClip.match(/0\.\d{6}/);
    if (!m) throw new Error('lower clip embeds the split fraction');
    const frac = Number(m[0]);
    assert.ok(frac > l / 100 && frac < u / 100);
    assert.equal(frac, 0.5);
  });

  it('adjacent handles still split deterministically between them', () => {
    const l = 49.995;
    const u = 50.005;
    const m2 = lowerInputClip(l, u).match(/0\.\d{6}/);
    if (!m2) throw new Error('adjacent-handle clip embeds the split fraction');
    const frac = Number(m2[0]);
    assert.ok(frac > l / 100 && frac < u / 100);
  });
});
