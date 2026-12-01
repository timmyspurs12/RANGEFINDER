import './index.css';

import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type {
  ChallengePublic,
  DateStamp,
  ErrorResponse,
  ScoreRecord,
  StateResponse,
  SubmitResponse,
} from '../shared/api';
import { formatUtcDayLabel } from '../shared/dayKey';
import { BottomNav } from './components/BottomNav';
import { ChallengeCard } from './components/ChallengeCard';
import { IdentityHeader } from './components/IdentityHeader';
import { InfoIcon } from './components/icons';
import { Leaderboard } from './components/Leaderboard';
import { ShareSheet } from './components/ShareSheet';
import { ResultReveal } from './components/ResultReveal';

type Phase = 'loading' | 'error' | 'ready' | 'submitting' | 'result' | 'failed';

type GameMode = {
  phase: Phase;
  challenge: ChallengePublic | null;
  loggedIn: boolean;
  result: ScoreRecord | null;
  alreadySubmitted: boolean;
  l: number;
  u: number;
  message: string | null;
  /** The challenge's own day stamp (server-derived) — never the live clock. */
  stamp: (DateStamp & { iso: string }) | null;
  /** The signed-in viewer's resolved public username (null when unknown). */
  viewerName: string | null;
};

const DEFAULT_VIEW = { l: 3.0, u: 5.0 }; // centred, wide start (never leaks the answer)

const loadState = async (): Promise<StateResponse> => {
  const res = await fetch('/api/state');
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const err = (await res.json()) as ErrorResponse;
      message = err.message ?? message;
    } catch {
      // keep default message
    }
    throw new Error(message);
  }
  const data = (await res.json()) as StateResponse;
  if (data.type !== 'state') throw new Error('Unexpected response');
  return data;
};

export const App = () => {
  const [mode, setMode] = useState<GameMode>({
    phase: 'loading',
    challenge: null,
    loggedIn: false,
    result: null,
    alreadySubmitted: false,
    l: DEFAULT_VIEW.l,
    u: DEFAULT_VIEW.u,
    message: null,
    stamp: null,
    viewerName: null,
  });
  const draftTimer = useRef<number | null>(null);
  const dirtyRef = useRef(false);

  useEffect(() => {
    const init = async () => {
      try {
        const data = await loadState();
        const restored = data.result ? DEFAULT_VIEW : (data.draft ?? DEFAULT_VIEW);
        setMode({
          phase: data.result ? 'result' : 'ready',
          challenge: data.challenge,
          loggedIn: data.loggedIn,
          result: data.result,
          alreadySubmitted: data.submitted,
          l: restored.l,
          u: restored.u,
          message: null,
          // Truthful date stamp (playtest fix): the challenge's own day from
          // the server — a previous day's post shows ITS day and a notice,
          // never a live-clock date masquerading as a fresh daily challenge.
          stamp: {
            label: data.day
              ? formatUtcDayLabel(Date.parse(data.day))
              : formatUtcDayLabel(Date.parse(data.today)),
            stale: data.day !== null && data.day !== data.today,
            iso: data.day ?? data.today,
          },
          viewerName: data.viewerName ?? null,
        });
        setDaily(data.daily);
      } catch (err) {
        console.error('Failed to load state', err);
        setMode((prev) => ({
          ...prev,
          phase: 'error',
          message: err instanceof Error ? err.message : 'Could not load the challenge.',
        }));
      }
    };
    void init();
  }, []);

  const scheduleDraft = useCallback(
    (l: number, u: number, challengeId: string) => {
      if (!mode.loggedIn || mode.result) return;
      dirtyRef.current = true;
      if (draftTimer.current !== null) window.clearTimeout(draftTimer.current);
      draftTimer.current = window.setTimeout(() => {
        void fetch('/api/draft', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ challengeId, l, u }),
        }).catch(() => {
          // Draft saves are best-effort; the estimate itself is validated on submit.
        });
      }, 500);
    },
    [mode.loggedIn, mode.result]
  );

  const onDialChange = useCallback(
    (l: number, u: number) => {
      setMode((prev) => {
        if (prev.challenge) scheduleDraft(l, u, prev.challenge.id);
        return { ...prev, l, u };
      });
    },
    [scheduleDraft]
  );

  const submit = useCallback(async () => {
    const challenge = mode.challenge;
    if (!challenge) return;
    setMode((prev) => ({ ...prev, phase: 'submitting', message: null }));

    const doSubmit = async (): Promise<SubmitResponse> => {
      const res = await fetch('/api/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId: challenge.id, l: mode.l, u: mode.u }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as ErrorResponse | null;
        const httpError = new Error(err?.message ?? `HTTP ${res.status}`) as Error & {
          status?: number;
        };
        httpError.status = res.status;
        throw httpError;
      }
      const data = (await res.json()) as SubmitResponse;
      if (data.type !== 'submit') throw new Error('Unexpected response');
      return data;
    };

    try {
      let data: SubmitResponse;
      try {
        data = await doSubmit();
      } catch (firstError) {
        // One automatic retry for interrupted requests; the server's
        // idempotent finalization guarantees this cannot double-score.
        if ((firstError as Error & { status?: number }).status !== undefined) {
          throw firstError; // server-answered failure: do not blind-retry
        }
        console.warn('submit interrupted, retrying once', firstError);
        await new Promise((resolve) => window.setTimeout(resolve, 600));
        data = await doSubmit();
      }
      dirtyRef.current = false;
      if (data.daily) setDaily(data.daily); // refreshed stats incl. own percentile
      setMode((prev) => ({
        ...prev,
        phase: 'result',
        result: data.result,
        alreadySubmitted: data.alreadySubmitted,
        message: null,
      }));
    } catch (err) {
      const status = (err as Error & { status?: number }).status;
      const message =
        status === 401
          ? (err as Error).message
          : status === 409
            ? 'This post belongs to a different challenge — reload the post and try again.'
            : status === 400
              ? (err as Error).message
              : 'Your estimate was NOT recorded — nothing was scored. Check your connection and try again.';
      setMode((prev) => ({ ...prev, phase: 'failed', message }));
    }
  }, [mode.challenge, mode.l, mode.u]);
  // Two-stage lock: a short press arms ("tap again to confirm"), a sustained
  // ~550 ms hold locks immediately. Prevents accidental submissions. The
  // amber sweep across the button is presentation only — the hold duration
  // and the arm/confirm flow are exactly as approved.
  const [daily, setDaily] = useState<StateResponse['daily']>(undefined);
  const [shareOpen, setShareOpen] = useState(false);
  const [lbOpen, setLbOpen] = useState(false);
  const [armed, setArmed] = useState(false);
  const [holding, setHolding] = useState(false);
  const holdTimer = useRef<number | null>(null);
  const armTimer = useRef<number | null>(null);
  const HOLD_MS = 550;
  const holdFillRef = useRef<HTMLSpanElement | null>(null);
  const fillRaf = useRef<number | null>(null);
  const reducedMotion = useRef(
    typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
  const disarm = useCallback((): void => {
    setArmed(false);
    if (armTimer.current !== null) window.clearTimeout(armTimer.current);
  }, []);
  const stopFill = useCallback((easeBack: boolean): void => {
    if (fillRaf.current !== null) {
      window.cancelAnimationFrame(fillRaf.current);
      fillRaf.current = null;
    }
    const el = holdFillRef.current;
    if (!el) return;
    if (reducedMotion.current) {
      el.style.transition = 'none';
      el.style.transform = 'scaleX(0)';
      return;
    }
    if (easeBack) {
      // Released early: the fill eases back instead of snapping.
      el.style.transition = 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1)';
      el.style.transform = 'scaleX(0)';
    } else {
      // Hold completed: seal the sweep, then let the loading state fade it.
      el.style.transition = 'transform 120ms ease, opacity 200ms ease 140ms';
      el.style.transform = 'scaleX(1)';
    }
  }, []);
  const startFill = useCallback((): void => {
    const el = holdFillRef.current;
    if (!el) return;
    el.style.transition = 'none';
    el.style.opacity = '1';
    const started = performance.now();
    const step = (now: number): void => {
      const t = Math.min(1, (now - started) / HOLD_MS);
      if (holdFillRef.current) holdFillRef.current.style.transform = `scaleX(${t})`;
      if (t < 1) {
        fillRaf.current = window.requestAnimationFrame(step);
      } else {
        fillRaf.current = null;
      }
    };
    fillRaf.current = window.requestAnimationFrame(step);
  }, []);
  useEffect(
    () => () => {
      if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
      if (armTimer.current !== null) window.clearTimeout(armTimer.current);
      if (fillRaf.current !== null) window.cancelAnimationFrame(fillRaf.current);
    },
    []
  );
  const beginPress = useCallback((): void => {
    if (mode.phase !== 'ready' && mode.phase !== 'failed') return;
    if (armed) {
      disarm();
      void submit();
      return;
    }
    if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
    setHolding(true);
    startFill();
    holdTimer.current = window.setTimeout(() => {
      holdTimer.current = null;
      stopFill(false);
      setHolding(false);
      void submit();
    }, HOLD_MS);
  }, [armed, disarm, mode.phase, startFill, stopFill, submit]);
  const endPress = useCallback((): void => {
    if (holdTimer.current !== null) {
      // Released before the hold completed: arm for a confirm tap.
      window.clearTimeout(holdTimer.current);
      holdTimer.current = null;
      stopFill(true);
      setHolding(false);
      setArmed(true);
      if (armTimer.current !== null) window.clearTimeout(armTimer.current);
      armTimer.current = window.setTimeout(disarm, 4000);
    }
  }, [disarm, stopFill]);

  if (mode.phase === 'loading') {
    return (
      <div className="rf-app rf-center" tabIndex={0}>
        <div className="rf-brand">RANGEFINDER</div>
        <div className="rf-kick">Sighting in…</div>
      </div>
    );
  }

  if (mode.phase === 'error' || !mode.challenge) {
    return (
      <div className="rf-app rf-center">
        <div className="rf-brand">RANGEFINDER</div>
        <div className="rf-hint" style={{ textAlign: 'center', maxWidth: 420 }}>
          {mode.message ?? 'Something went wrong loading today’s challenge.'}
        </div>
      </div>
    );
  }

  // Phase D — compact player identity header + screen heading block (the
  // reference layout): avatar + greeting + status chip, then the stage title
  // with the challenge's own UTC date rule.
  const stampIso = mode.stamp?.iso ?? null;
  const heading = (title: string) => (
    <>
      <h1 className="rf-screen-title">{title}</h1>
      <p className="rf-screen-date">
        {mode.stamp?.stale ? 'That day' : 'Today'} · UTC {stampIso ?? '—'}
        <span className="rf-screen-rule" aria-hidden="true" />
      </p>
    </>
  );
  const identity = (chip: React.ReactNode) => (
    <IdentityHeader name={mode.viewerName} loggedIn={mode.loggedIn} chip={chip} />
  );
  const staleNotice =
    mode.stamp && mode.stamp.stale ? (
      <p className="rf-stale-note" style={{ margin: '12px 0 0' }} role="status">
        You’re viewing the {mode.stamp.label} challenge — today’s challenge is the newest post in
        the subreddit.
      </p>
    ) : null;

  if (mode.phase === 'result' && mode.result) {
    return (
      <div className="rf-app" tabIndex={0}>
        <div className="rf-body">
        {identity(
          <span className={`rf-status-chip ${mode.result.caught ? 'is-caught' : 'is-missed'}`}>
            {mode.result.caught ? 'CAUGHT' : 'MISSED'}
          </span>
        )}
        {staleNotice}
        {heading('RESULT')}
        <ResultReveal
          challenge={mode.challenge}
          result={mode.result}
          alreadySubmitted={mode.alreadySubmitted}
          daily={daily}
          onShare={() => setShareOpen(true)}
          onLeaderboard={() => setLbOpen(true)}
        />
        <p className="rf-hint" style={{ textAlign: 'center' }}>
          New challenges daily. Discuss the answer in the comments — no spoilers for late players,
          please.
        </p>
        <BottomNav
          active="result"
          hasResult
          onLeaderboard={() => setLbOpen(true)}
          onExitOverlay={() => setLbOpen(false)}
          onResult={() => setLbOpen(false)}
        />
        {shareOpen ? (
          <ShareSheet
            challenge={mode.challenge}
            result={mode.result}
            daily={daily}
            dateStamp={mode.stamp ?? undefined}
            onClose={() => setShareOpen(false)}
          />
        ) : null}
        {lbOpen ? (
          <Leaderboard
            viewerName={mode.viewerName}
            loggedIn={mode.loggedIn}
            hasResult
            viewerScore={mode.result?.S ?? null}
            onClose={() => setLbOpen(false)}
          />
        ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="rf-app" tabIndex={0}>
      <div className="rf-body">
      {identity(
        mode.loggedIn ? (
          <span className="rf-status-chip is-open">NOT SUBMITTED</span>
        ) : undefined
      )}
      {staleNotice}
      {heading('DAILY CHALLENGE')}
      <ChallengeCard
        challenge={mode.challenge}
        l={mode.l}
        u={mode.u}
        disabled={mode.phase === 'submitting'}
        onChange={onDialChange}
      />
      {mode.phase === 'failed' && mode.message ? (
        <p
          className="rf-hint rf-failed"
          style={{ color: 'var(--rf-bad)', textAlign: 'center' }}
          role="alert"
        >
          {mode.message}
        </p>
      ) : null}
      <button
        className={`rf-btn rf-lock${armed ? ' is-armed' : ''}${holding ? ' is-holding' : ''}${
          mode.phase === 'submitting' ? ' is-loading' : ''
        }`}
        style={{ marginTop: 'auto', width: '100%' }}
        disabled={mode.phase === 'submitting'}
        aria-live="polite"
        onPointerDown={(e) => {
          e.preventDefault();
          beginPress();
        }}
        onPointerUp={endPress}
        onPointerLeave={endPress}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) {
            e.preventDefault();
            beginPress();
          }
        }}
        onKeyUp={(e) => {
          if (e.key === 'Enter' || e.key === ' ') endPress();
        }}
      >
        <span className="rf-hold-fill" aria-hidden="true" ref={holdFillRef} />
        <span className="rf-lock-label">
          {mode.phase === 'submitting' ? (
            <>
              <span className="rf-spin" aria-hidden="true" />
              Locking…
            </>
          ) : holding ? (
            'Keep holding'
          ) : armed ? (
            'Tap again to confirm'
          ) : mode.phase === 'ready' ? (
            'HOLD TO LOCK IN'
          ) : (
            'Lock estimate'
          )}
        </span>
      </button>
      <p className="rf-privacy-note">Answer stays hidden until reveal</p>
      <details className="rf-hintbox">
        <summary>
          <InfoIcon size={15} />
          How the measurement works
        </summary>
        <p className="rf-howto">
          Drag the <b>lower</b> and <b>upper</b> handles (arrow keys fine-step, Shift jumps
          further), use the <b>±5%</b> fine controls, or tap a readout to type it. Wider windows
          are safer but score less; missing the truth scores <b>negative</b>.
        </p>
      </details>
      {!mode.loggedIn ? (
        <p className="rf-hint" style={{ textAlign: 'center' }}>
          Sign in to Reddit to lock an estimate and record your result.
        </p>
      ) : null}
      <BottomNav
        active="challenge"
        hasResult={false}
        onLeaderboard={() => setLbOpen(true)}
        onExitOverlay={() => setLbOpen(false)}
        onResult={() => setLbOpen(false)}
      />
      {lbOpen ? (
        <Leaderboard
          viewerName={mode.viewerName}
          loggedIn={mode.loggedIn}
          hasResult={mode.result !== null}
          viewerScore={mode.result?.S ?? null}
          onClose={() => setLbOpen(false)}
        />
      ) : null}
      </div>
    </div>
  );
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
