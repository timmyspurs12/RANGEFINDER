/**
 * Hit-routing geometry for the dual-handle slider (interaction-defect fix,
 * 2026-11-30). PURE module — no DOM, no React — so it is unit-testable.
 *
 * ROOT CAUSE (bug 1): both invisible native inputs cover the identical
 * full-rail surface, and the upper input is later in DOM order — so with
 * equal z-index it swallows EVERY pointerdown on the rail. The previous
 * z-index swap (`active === 'lower' ? 3 : 2`) was dead logic: `active`
 * could only be set by the lower input's own pointerdown, which can never
 * fire while the upper input is on top. The lower handle was therefore
 * unreachable by pointer (keyboard still worked) and drags at the lower
 * thumb moved the UPPER bound instead — exactly the playtest report.
 *
 * THE FIX: split the interactive surface at the MIDPOINT between the two
 * handles with clip-path, which clips HIT-TESTING as well as painting in
 * Chromium: the lower input owns everything left of the midpoint, the upper
 * input everything right of it. Each handle is always grabbed from its own
 * side — even when the handles are adjacent (the enforced 1-tick minimum
 * gap keeps the split strictly between them). Native pointer capture keeps
 * a started drag on its input even as the midpoint moves during the drag.
 *
 * The inputs overhang the rail by 10px on each side (edge-grab ergonomics),
 * so a rail fraction f maps into an input box at `10px + f * (100% - 20px)`.
 */

/** Midpoint (rail %) between the two handle positions, clamped to the rail. */
export function sliderSplitEdge(pctLower: number, pctUpper: number): number {
  const lo = Math.min(Math.max(pctLower, 0), 100);
  const hi = Math.min(Math.max(pctUpper, 0), 100);
  return (lo + hi) / 2;
}

/** CSS calc mapping a rail fraction (0..1) into the overhanging input box. */
export function railFractionToInputEdge(fraction: number): string {
  const f = Math.min(Math.max(fraction, 0), 1);
  return `calc(10px + ${f.toFixed(6)} * (100% - 20px))`;
}

/**
 * clip-path for the LOWER input: interactive strictly LEFT of the midpoint
 * (`inset` trims top/right/bottom, keeping the left portion).
 */
export function lowerInputClip(pctLower: number, pctUpper: number): string {
  const edge = railFractionToInputEdge(sliderSplitEdge(pctLower, pctUpper) / 100);
  return `inset(0 calc(100% - ${edge}) 0 0)`;
}

/**
 * clip-path for the UPPER input: interactive strictly RIGHT of the midpoint.
 */
export function upperInputClip(pctLower: number, pctUpper: number): string {
  const edge = railFractionToInputEdge(sliderSplitEdge(pctLower, pctUpper) / 100);
  return `inset(0 0 0 ${edge})`;
}
