import { CrosshairIcon, ShieldCheckIcon, StarIcon } from './icons';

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
 * Phase D — the compact three-icon stage bar from the reference designs:
 * crosshair (challenge), shield-check (result), star (leaderboard). The
 * active stage carries an orange icon and the dot beneath it, exactly like
 * the reference. Buttons are honest state, not fake navigation: the result
 * button is disabled until a submission exists, and the leaderboard button
 * toggles the real, data-driven standings overlay. All targets are ≥44 px.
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
          <CrosshairIcon size={22} />
          <i className="rf-nav-dot" aria-hidden="true" />
        </button>
      ) : (
        <span className="rf-nav-btn is-active" aria-current={active === 'challenge' ? 'location' : undefined}>
          <CrosshairIcon size={22} />
          <i className="rf-nav-dot" aria-hidden="true" />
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
          {active === 'result' ? <i className="rf-nav-dot" aria-hidden="true" /> : null}
        </button>
      ) : (
        <span className="rf-nav-btn is-disabled" aria-disabled="true">
          <ShieldCheckIcon size={22} />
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
        <StarIcon size={22} filled={active === 'leaderboard'} />
        {active === 'leaderboard' ? <i className="rf-nav-dot" aria-hidden="true" /> : null}
      </button>
    </nav>
  );
};
