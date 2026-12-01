import { useEffect, useRef, useState } from 'react';

// Motion helpers (Phase E visual layer). Display-only: every hook here
// animates PRESENTATION of a server value (score count-up, readout tween) —
// the underlying values are never derived or altered. All hooks honour
// prefers-reduced-motion by jumping straight to the final value, and cancel
// cleanly on unmount.

/** ease-out-expo — the brief's hero curve (score count-up). */
export const easeOutExpo = (t: number): number => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));

/** Standard ease-out for the short readout tweens. */
export const easeOutCubic = (t: number): number => 1 - Math.pow(1 - t, 3);

const prefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Tween a numeric display value toward `target`. Returns the interpolated
 * display value; the caller formats it. With reduced motion the target is
 * returned immediately (no rAF loop is ever started).
 */
export const useTweenedNumber = (target: number, durationMs = 240): number => {
  const [display, setDisplay] = useState(target);
  const fromRef = useRef(target);
  const rafRef = useRef<number | null>(null);
  const startRef = useRef(0);

  useEffect(() => {
    if (display === target) return;
    if (prefersReducedMotion()) {
      // Async (rAF) so the effect never updates state synchronously.
      const raf = requestAnimationFrame(() => {
        fromRef.current = target;
        setDisplay(target);
      });
      return () => cancelAnimationFrame(raf);
    }
    const from = fromRef.current;
    const delta = target - from;
    if (Math.abs(delta) < 1e-9) return;
    startRef.current = performance.now();
    const step = (now: number): void => {
      const t = Math.min(1, (now - startRef.current) / durationMs);
      const next = from + delta * easeOutCubic(t);
      setDisplay(next);
      if (t < 1) {
        rafRef.current = requestAnimationFrame(step);
      } else {
        fromRef.current = target;
        rafRef.current = null;
      }
    };
    rafRef.current = requestAnimationFrame(step);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      // Freeze at the last painted value so an interrupt mid-tween resumes
      // smoothly from there rather than snapping.
      fromRef.current = display;
    };
    // `display` is intentionally excluded: restarts must not re-trigger on
    // our own intermediate paints, only on genuine target changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, durationMs]);

  return display;
};

/**
 * Score count-up for the result hero: 0 → target over `durationMs` with the
 * ease-out-expo curve. Reduced motion renders the final value instantly.
 * Negative targets simply count downward — the sign is part of the value.
 */
export const useCountUp = (target: number, durationMs = 900): number => {
  const [display, setDisplay] = useState(() => (prefersReducedMotion() ? target : 0));
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (prefersReducedMotion()) {
      // Async (rAF) so the effect never updates state synchronously.
      const raf = requestAnimationFrame(() => setDisplay(target));
      return () => cancelAnimationFrame(raf);
    }
    const start = performance.now();
    const step = (now: number): void => {
      const t = Math.min(1, (now - start) / durationMs);
      setDisplay(target * easeOutExpo(t));
      if (t < 1) {
        rafRef.current = requestAnimationFrame(step);
      } else {
        rafRef.current = null;
      }
    };
    rafRef.current = requestAnimationFrame(step);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    };
  }, [target, durationMs]);

  return display;
};
