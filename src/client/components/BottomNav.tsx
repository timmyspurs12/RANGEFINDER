import { PlayIcon, ShieldCheckIcon, TrophyIcon } from './icons';

type BottomNavProps = {
  /** Which stage is the player currently viewing ('challenge' | 'result' | 'leaderboard'). */
  active: 'challenge' | 'result' | 'leaderboard';
  /** A finalized result exists — enables the result stage button. */
  hasResult: boolean;
  /** Open (or close) the leaderboard overlay. */
  onLeaderboard: () => void;
  /** Leave the leaderboard overlay back to the underlying stage. */
  onExitOverlay: () => void;
  /** Go to the result stage (only meaningful when hasResult). */
  onResult: () => void;
};

/**
 * Phase E — the three-stage nav bar: Play (challenge), Result, Leaderboard,
 * each a 12px label beneath its icon. The active stage is amber with the
 * glowing dot; inactive stages sit at the full stone tone (never over-dimmed).
 * Buttons are honest state, not fake navigation: the result stage stays
 * disabled until a submission exists, and the leaderboard button toggles the
 * real, data-driven standings sheet. All targets are ≥44 px.
 */
export const BottomNav = ({ active, hasResult, onLeaderboard, onExitOverlay, onResult }: BottomNavProps) => {
  return (
    <nav className="rf-nav" aria-label="Rangefinder stages">
      {active === 'leaderboard' ? (
        <button
          type="button"
          className="rf-nav-btn is-active"
          onClick={onExitOverlay}
          aria-label="Close the leaderboard"
        >
          <PlayIcon size={22} />
          <span className="rf-nav-label" aria-hidden="true">
            Play
          </span>
          <i className="rf-nav-dot" aria-hidden="true" />
        </button>
      ) : (
        <span
          className={`rf-nav-btn${active === 'challenge' ? ' is-active' : ''}`}
          aria-current={active === 'challenge' ? 'location' : undefined}
        >
          <PlayIcon size={22} />
          <span className="rf-nav-label" aria-hidden="true">
            Play
          </span>
          {active === 'challenge' ? <i className="rf-nav-dot" aria-hidden="true" /> : null}
          <span className="rf-visually-hidden">
            {active === 'challenge' ? 'Challenge stage' : 'Challenge completed'}
          </span>
        </span>
      )}

      {hasResult ? (
        <button
          type="button"
          className={`rf-nav-btn${active === 'result' ? ' is-active' : ''}`}
          onClick={active === 'leaderboard' ? onResult : undefined}
          aria-label="View result"
        >
          <ShieldCheckIcon size={22} />
          <span className="rf-nav-label" aria-hidden="true">
            Result
          </span>
          {active === 'result' ? <i className="rf-nav-dot" aria-hidden="true" /> : null}
        </button>
      ) : (
        <span className="rf-nav-btn is-disabled" aria-disabled="true">
          <ShieldCheckIcon size={22} />
          <span className="rf-nav-label" aria-hidden="true">
            Result
          </span>
          <span className="rf-visually-hidden">Result available after locking an estimate</span>
        </span>
      )}

      <button
        type="button"
        className={`rf-nav-btn${active === 'leaderboard' ? ' is-active' : ''}`}
        onClick={onLeaderboard}
        aria-label={active === 'leaderboard' ? 'Close the leaderboard' : 'Open the leaderboard'}
        aria-expanded={active === 'leaderboard'}
      >
        <TrophyIcon size={22} />
        <span className="rf-nav-label" aria-hidden="true">
          Leaderboard
        </span>
        {active === 'leaderboard' ? <i className="rf-nav-dot" aria-hidden="true" /> : null}
      </button>
    </nav>
  );
};
