import { useEffect, useRef, useState } from 'react';
import type { ErrorResponse, LeaderboardEntry, LeaderboardResponse } from '../../shared/api';
import { formatUtcDayLabel } from '../../shared/dayKey';
import { BottomNav } from './BottomNav';
import { CloseIcon, CrownIcon, initialsFor, RetryIcon, StarIcon, UserCircleIcon } from './icons';
import { IdentityHeader } from './IdentityHeader';

type LeaderboardProps = {
  onClose: () => void;
  /** The viewer's resolved public username (header), null when unknown. */
  viewerName: string | null | undefined;
  /** Signed-in state — controls the identity header's honest greeting. */
  loggedIn: boolean;
  /** A finalized result exists for the viewer (enables the result nav stage). */
  hasResult: boolean;
  /**
   * The viewer's own finalized score from /api/state (null when none). Used
   * for honest fallbacks: the board never hides a submitted player, and an
   * error state can still show their real score.
   */
  viewerScore: number | null | undefined;
};

type LoadState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: LeaderboardResponse };

/**
 * Phase D — the daily community leaderboard per the reference designs
 * (Main.pdf: top-10 + outside-top-10 states; Stage3-States.pdf: loading /
 * empty / error). A full-height panel on mobile, a centred card on desktop.
 * Every number comes from the server's /api/leaderboard read model: ranks,
 * resolved public usernames (or neutral fallback labels) and exact scores.
 * No fabricated users, ranks or scores anywhere; raw Reddit user IDs never
 * reach this component.
 */
export const Leaderboard = ({ onClose, viewerName, loggedIn, hasResult, viewerScore }: LeaderboardProps) => {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLOListElement | null>(null);
  const pinnedRef = useRef<HTMLDivElement | null>(null);
  // Initially-loading: the first render already carries the skeleton state,
  // so the fetch effect below never needs a synchronous setState.
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  /** Bumped by the retry button — re-runs the fetch effect. */
  const [reloadKey, setReloadKey] = useState(0);
  /** Monotonic load counter — a stale response must never win. */
  const loadSeqRef = useRef(0);
  const [pulse, setPulse] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      // Focus trap: Tab cycles inside the sheet, never into the dimmed page.
      const panel = sheetRef.current;
      if (!panel) return;
      const focusables = [
        ...panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'
        ),
      ];
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || active === panel) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !panel.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    sheetRef.current?.focus();
  }, []);

  // Loading flow (react-hooks/set-state-in-effect): this effect owns the
  // /api/leaderboard fetch and NEVER calls setState synchronously in its
  // body — every update happens inside a promise callback (`apply`), guarded
  // by (a) the cleanup `cancelled` flag so an unmounted dialog never
  // receives updates and (b) the sequence counter so a stale response can
  // never overwrite a newer one (retry, StrictMode double-mount).
  useEffect(() => {
    let cancelled = false;
    const seq = ++loadSeqRef.current;
    const apply = (next: LoadState): void => {
      if (cancelled || seq !== loadSeqRef.current) return;
      setState(next);
    };
    fetch('/api/leaderboard')
      .then(async (res): Promise<LoadState> => {
        if (!res.ok) {
          let message = `HTTP ${res.status}`;
          try {
            const err = (await res.json()) as ErrorResponse;
            message = err.message ?? message;
          } catch {
            // keep the HTTP status as the message
          }
          return { status: 'error', message };
        }
        const data = (await res.json()) as LeaderboardResponse;
        if (data.type !== 'leaderboard') {
          return { status: 'error', message: 'unexpected response' };
        }
        return { status: 'ready', data };
      })
      .then((next) => apply(next))
      .catch((error: unknown) =>
        apply({
          status: 'error',
          message: error instanceof Error ? error.message : 'network error',
        })
      );
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const data = state.status === 'ready' ? state.data : null;
  const viewerInList = data?.entries.some((e) => e.isViewer) ?? false;
  const viewerOutside = Boolean(data?.viewer) && !viewerInList;
  // Real participant count (bug-3 fix): the server's total is authoritative,
  // but a submitted player is never erased by a stale/empty board read — the
  // count is the maximum of every real signal we hold (server total, actual
  // rows, the viewer's own finalized score). No bracket placeholder, ever.
  const count = Math.max(
    data?.total ?? 0,
    data?.entries.length ?? 0,
    viewerScore != null ? 1 : 0
  );
  // A submitted player with an otherwise-empty list still gets their row
  // (first row, YOU) — the empty state is only for truly zero submissions.
  const fallbackViewerRow: LeaderboardEntry | null =
    viewerScore != null && (data?.entries.length ?? 0) === 0 && !data?.viewer
      ? { rank: 0, name: null, fallbackLabel: 'You', score: viewerScore, isViewer: true }
      : null;
  const hasBoard = data !== null && (data.entries.length > 0 || fallbackViewerRow !== null);
  // Layout C (podium + rows 4+) when the viewer is inside the top 10 or not
  // on the board at all; layout D (full list + pinned row) when outside.
  const showPodium = hasBoard && !viewerOutside && (data?.entries.length ?? 0) >= 3;
  const showRows = hasBoard;
  const dayLabel = data ? formatUtcDayLabel(Date.parse(`${data.day}T00:00:00Z`)) : null;

  /** MY POSITION — scrolls the list to the viewer's row / pulses the pinned row. */
  const myPosition = (): void => {
    if (!data) return;
    // setState fires from rAF/timeouts (never synchronously in an effect).
    const flash = (): void => {
      setPulse(true);
      window.setTimeout(() => setPulse(false), 1200);
    };
    if (viewerOutside) {
      pinnedRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      window.requestAnimationFrame(flash);
      return;
    }
    const row = listRef.current?.querySelector('.rf-lb-row.is-viewer');
    if (row) {
      row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      window.requestAnimationFrame(flash);
    }
  };

  return (
    <div className="rf-modal-wrap rf-lb-wrap" role="dialog" aria-modal="true" aria-label="Daily community leaderboard">
      <div className="rf-modal-backdrop" onClick={onClose} />
      <div className="rf-modal rf-lb" ref={sheetRef} tabIndex={-1}>
        <button type="button" className="rf-modal-close rf-lb-close" onClick={onClose} aria-label="Close the leaderboard">
          <CloseIcon size={18} />
        </button>

        <IdentityHeader
          name={viewerName}
          loggedIn={loggedIn}
          chip={
            state.status === 'ready' ? (
              <span className="rf-players-chip">
                <b>{count}</b> {count === 1 ? 'player' : 'players'}
              </span>
            ) : null
          }
        />

        <h1 className="rf-lb-title">Leaderboard</h1>
        <p className="rf-screen-date">
          Today · UTC {dayLabel ?? '—'}
          <span className="rf-screen-rule" aria-hidden="true" />
        </p>

        {state.status === 'loading' ? (
          <div className="rf-lb-skeleton" aria-live="polite" aria-label="Loading the standings">
            <div className="rf-lb-sk-podium" aria-hidden="true">
              <span className="rf-lb-sk-circle" />
              <span className="rf-lb-sk-circle is-big" />
              <span className="rf-lb-sk-circle" />
            </div>
            {Array.from({ length: 6 }, (_, i) => (
              <div className="rf-lb-sk-row" key={i} aria-hidden="true">
                <span className="rf-lb-sk-rank" />
                <span className="rf-lb-sk-avatar" />
                <span className="rf-lb-sk-name" />
                <span className="rf-lb-sk-score" />
              </div>
            ))}
          </div>
        ) : null}

        {state.status === 'error' ? (
          <div className="rf-lb-state" aria-live="polite">
            <p className="rf-lb-err-title">Can’t reach the leaderboard</p>
            <p className="rf-lb-sub">Check your connection and try again.</p>
            {viewerScore != null ? (
              <p className="rf-lb-mine">
                Your latest reading scored <b>{fmtScore(viewerScore)}</b>
              </p>
            ) : null}
            <button
              type="button"
              className="rf-btn rf-lb-retry"
              onClick={() => {
                // User-initiated (an event handler, not an effect): flip to
                // the skeleton immediately, then re-run the fetch effect.
                setState({ status: 'loading' });
                setReloadKey((k) => k + 1);
              }}
            >
              <RetryIcon size={18} />
              Retry
            </button>
          </div>
        ) : null}

        {state.status === 'ready' && !hasBoard ? (
          <div className="rf-lb-state" aria-live="polite">
            <span className="rf-lb-state-icon" aria-hidden="true">
              <StarIcon size={26} />
            </span>
            <p className="rf-lb-err-title">No readings yet</p>
            <p className="rf-lb-sub">Be the first to submit today’s challenge.</p>
            <button type="button" className="rf-btn rf-lb-retry" onClick={onClose}>
              Play today’s challenge
            </button>
          </div>
        ) : null}

        {showRows ? (
          <>
            {showPodium ? (
              <button
                type="button"
                className="rf-lb-mypos"
                onClick={myPosition}
                disabled={!viewerInList}
                aria-disabled={!viewerInList}
              >
                My position
              </button>
            ) : null}

            {showPodium ? (
              <div className={`rf-podium${pulse ? ' is-pulsing' : ''}`}>
                {data.entries.slice(0, 3).map((e, i) => (
                  <PodiumSpot key={`${e.rank}-${e.name ?? e.fallbackLabel}`} entry={e} place={i} />
                ))}
              </div>
            ) : null}

            <ol className={`rf-lb-list${showPodium ? '' : ' is-full'}`} ref={listRef}>
              {(showPodium ? data!.entries.slice(3) : data!.entries.length > 0 ? data!.entries : [fallbackViewerRow!]).map(
                (e, i, arr) => (
                  <BoardRow
                    key={`${e.rank}-${e.name ?? e.fallbackLabel}-${i}`}
                    entry={e}
                    tied={e.rank > 0 && i > 0 && arr[i - 1]!.score === e.score && arr[i - 1]!.rank > 0}
                  />
                )
              )}
            </ol>

            {data.viewer && viewerOutside ? (
              <>
                <div className="rf-lb-gap" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </div>
                <div className={`rf-lb-pinned${pulse ? ' is-pulsing' : ''}`} ref={pinnedRef}>
                  <BoardRow entry={data.viewer} tied={false} pinned />
                </div>
              </>
            ) : null}

            <p className="rf-lb-total">
              <b>{count}</b> {count === 1 ? 'player' : 'players'} with locked readings today
            </p>
            <p className="rf-lb-note">
              Daily total = the approved score of your locked reading. Equal scores share a rank;
              negative scores are valid. Names resolve from Reddit; unresolved accounts appear as
              Player #N.
            </p>
          </>
        ) : null}

        <BottomNav
          active="leaderboard"
          hasResult={hasResult}
          onLeaderboard={onClose}
          onExitOverlay={onClose}
          onResult={onClose}
        />
      </div>
    </div>
  );
};

/** Score formatting: one decimal, a typographic minus, never "-0.0". */
const fmtScore = (s: number): string => s.toFixed(1).replace('-', '−');

/** Podium column — 1st centre (crown, gold ring + one-time sheen), 2nd champagne, 3rd bronze. */
const PodiumSpot = ({ entry, place }: { entry: LeaderboardEntry; place: number }) => {
  const placeClass = [' is-first', ' is-second', ' is-third'][place];
  const initials = entry.name ? initialsFor(entry.name) : null;
  return (
    <div className={`rf-pod${placeClass}${entry.isViewer ? ' is-viewer' : ''}`}>
      {place === 0 ? (
        <span className="rf-pod-crown" aria-hidden="true">
          <CrownIcon size={20} />
        </span>
      ) : (
        <span className="rf-pod-badge" aria-hidden="true">
          {entry.rank}
        </span>
      )}
      <span className={`rf-pod-avatar${initials ? '' : ' is-generic'}`} aria-hidden="true">
        {initials ?? <UserCircleIcon size={22} />}
      </span>
      <span className="rf-pod-name">{entry.isViewer ? 'You' : entry.name ? `u/${entry.name}` : entry.fallbackLabel}</span>
      <span className="rf-pod-score">{fmtScore(entry.score)}</span>
    </div>
  );
};

/** One ranked row — rank (with '=' tie prefix), avatar, name, exact score. */
const BoardRow = ({
  entry,
  tied,
  pinned,
}: {
  entry: LeaderboardEntry;
  tied: boolean;
  pinned?: boolean | undefined;
}) => {
  const initials = entry.name ? initialsFor(entry.name) : null;
  return (
    <li
      className={[
        'rf-lb-row',
        entry.isViewer ? 'is-viewer' : '',
        pinned ? 'is-pinned' : '',
        entry.rank > 0 && entry.rank <= 3 ? `rf-lb-medal-${entry.rank}` : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <span
        className="rf-lb-rank"
        aria-label={entry.rank > 0 ? `rank ${entry.rank}${tied ? ', tied' : ''}` : 'rank pending'}
      >
        {entry.rank === 0 ? '—' : tied ? `=${entry.rank}` : entry.rank}
      </span>
      <span className={`rf-lb-avatar${initials ? '' : ' is-generic'}`} aria-hidden="true">
        {initials ?? <UserCircleIcon size={18} />}
      </span>
      <span className="rf-lb-name">
        <span className="rf-lb-nametext">
          {entry.isViewer ? (
            <>
              <span className="rf-lb-you">YOU</span>
              {entry.name ? `u/${entry.name}` : null}
            </>
          ) : (
            entry.name ?? entry.fallbackLabel
          )}
        </span>
        <span className="rf-lb-subline">aggregate score</span>
      </span>
      <span className={`rf-lb-score${entry.score < 0 ? ' is-negative' : ''}`}>
        {fmtScore(entry.score)}
      </span>
    </li>
  );
};
