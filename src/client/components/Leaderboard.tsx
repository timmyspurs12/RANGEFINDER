import { useCallback, useEffect, useRef, useState } from 'react';
import type { ErrorResponse, LeaderboardEntry, LeaderboardResponse } from '../../shared/api';
import { formatUtcDayLabel } from '../../shared/dayKey';

type LeaderboardProps = {
  onClose: () => void;
};

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: LeaderboardResponse };

/**
 * Phase C — the daily community leaderboard, presented as a modal overlay in
 * the approved Alpine Precision language (graphite panel, brass accents,
 * mineral-green wins, warm-ivory text). Every number comes from the server's
 * /api/leaderboard read model: ranks, resolved public usernames (or neutral
 * fallback labels) and the exact approved scores. No redesign of the game —
 * this opens from the result screen's LEADERBOARD action and closes back to it.
 */
export const Leaderboard = ({ onClose }: LeaderboardProps) => {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    sheetRef.current?.focus();
  }, []);

  const load = useCallback(async (): Promise<void> => {
    // Never setState synchronously inside the mount effect — the first
    // render already carries the loading state; every setState below follows
    // an await.
    try {
      const res = await fetch('/api/leaderboard');
      if (!res.ok) {
        let message = `HTTP ${res.status}`;
        try {
          const err = (await res.json()) as ErrorResponse;
          message = err.message ?? message;
        } catch {
          // keep default message
        }
        setState({ status: 'error', message });
        return;
      }
      const data = (await res.json()) as LeaderboardResponse;
      if (data.type !== 'leaderboard') {
        setState({ status: 'error', message: 'unexpected response' });
        return;
      }
      setState({ status: 'ready', data });
    } catch (error) {
      setState({ status: 'error', message: error instanceof Error ? error.message : 'network error' });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, attempt]);

  const dayLabel =
    state.status === 'ready' ? formatUtcDayLabel(Date.parse(`${state.data.day}T00:00:00Z`)) : null;
  const viewerInTop10 = state.status === 'ready' && state.data.entries.some((e) => e.isViewer);

  return (
    <div className="rf-modal-wrap" role="dialog" aria-modal="true" aria-label="Daily community leaderboard">
      <div className="rf-modal-backdrop" onClick={onClose} />
      <div className="rf-modal rf-lb" ref={sheetRef} tabIndex={-1}>
        <div className="rf-modal-head">
          <span className="rf-modal-title">Community Standings</span>
          <button type="button" className="rf-modal-close" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        <p className="rf-lb-day">
          {dayLabel ? (
            <>
              TODAY’S CHALLENGE · <b>{dayLabel}</b> UTC
            </>
          ) : (
            'TODAY’S CHALLENGE'
          )}
        </p>

        {state.status === 'loading' ? (
          <div className="rf-lb-state" aria-live="polite">
            <span className="rf-lb-pulse" aria-hidden="true" />
            <p>Reading the standings…</p>
          </div>
        ) : null}

        {state.status === 'error' ? (
          <div className="rf-lb-state" aria-live="polite">
            <p className="rf-lb-err">Standings are unavailable right now — {state.message}</p>
            <button
              type="button"
              className="rf-btn-ghost"
              onClick={() => {
                setState({ status: 'loading' });
                setAttempt((n) => n + 1);
              }}
            >
              TRY AGAIN
            </button>
          </div>
        ) : null}

        {state.status === 'ready' && state.data.total === 0 ? (
          <div className="rf-lb-state" aria-live="polite">
            <p>
              <b>No readings locked yet today.</b>
            </p>
            <p className="rf-lb-sub">Lock an estimate on the measurement screen to claim the first row.</p>
          </div>
        ) : null}

        {state.status === 'ready' && state.data.total > 0 ? (
          <>
            <ol className="rf-lb-rows">
              {state.data.entries.map((e) => (
                <BoardRow key={`${e.rank}-${e.fallbackLabel}-${e.score}`} entry={e} />
              ))}
            </ol>
            {state.data.viewer && !viewerInTop10 ? (
              <>
                <div className="rf-lb-gap" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </div>
                <ol className="rf-lb-rows is-viewer-solo">
                  <BoardRow entry={state.data.viewer} />
                </ol>
              </>
            ) : null}
            <p className="rf-lb-total">
              <b>{state.data.total}</b> {state.data.total === 1 ? 'player' : 'players'} with locked readings
              today
            </p>
            <p className="rf-lb-note">
              Daily total = the approved score of your locked reading. Equal scores share a rank;
              negative scores are valid. Names resolve from Reddit; unresolved accounts appear as
              Player #N.
            </p>
          </>
        ) : null}
      </div>
    </div>
  );
};

/** One board row — rank medal, resolved name (or fallback), exact score. */
const BoardRow = ({ entry }: { entry: LeaderboardEntry }) => {
  const medal = entry.rank <= 3 ? ` rf-lb-medal-${entry.rank}` : '';
  return (
    <li className={`rf-lb-row${entry.isViewer ? ' is-viewer' : ''}${medal}`}>
      <span className="rf-lb-rank" aria-label={`rank ${entry.rank}`}>
        {entry.rank}
      </span>
      <span className="rf-lb-name">
        {entry.isViewer ? <span className="rf-lb-you">YOU</span> : null}
        {entry.name ?? (entry.isViewer ? null : entry.fallbackLabel)}
      </span>
      <span className={`rf-lb-score${entry.score < 0 ? ' is-negative' : ''}`}>
        {entry.score.toFixed(1)}
      </span>
    </li>
  );
};
