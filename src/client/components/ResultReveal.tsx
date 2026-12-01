import { useEffect, useState } from 'react';
import { formatQuantity } from '../../shared/api';
import type { ChallengePublic, ScoreRecord, StateResponse } from '../../shared/api';
import { NEAR_MISS_DECADES } from '../../shared/tiers';
import { useCountUp } from '../anim';
import { AlertIcon, CheckIcon, TrophyIcon } from './icons';

type ResultRevealProps = {
  challenge: ChallengePublic;
  result: ScoreRecord;
  alreadySubmitted: boolean;
  /** Real daily stats from /api/state — rendered only when actually present. */
  daily?: StateResponse['daily'];
  /** Opens the share sheet. */
  onShare?: () => void;
  /** Opens the daily community leaderboard. */
  onLeaderboard?: () => void;
};

/**
 * Phase D — the result stage per the reference design: a compact identity
 * header lives at screen level (game.tsx); this component shows the
 * prominent server score, the interval comparison strip (window vs. the
 * revealed truth), the LOWER / ANSWER / UPPER columns and the two real
 * actions. Every number is server-verified; a single one-shot entrance
 * transition (disabled under prefers-reduced-motion) replaces the old
 * multi-second choreography. The revealed answer appears ONLY here — the
 * legitimate post-finalization result stage.
 */
export const ResultReveal = ({
  challenge,
  result,
  alreadySubmitted,
  daily,
  onShare,
  onLeaderboard,
}: ResultRevealProps) => {
  const span = challenge.domain.b - challenge.domain.a;
  const toPct = (v: number): number => ((v - challenge.domain.a) / span) * 100;
  const left = Math.min(toPct(result.l), toPct(result.u));
  const width = Math.abs(toPct(result.u) - toPct(result.l));

  const answerLog = Math.log10(result.answer);
  const truthPct = toPct(answerLog);
  const missFactor =
    result.caught == null || result.caught
      ? null
      : Math.pow(10, Math.max(result.l - answerLog, answerLog - result.u));
  const missDistance = missFactor !== null ? Math.log10(missFactor) : null;

  const bandEdge = truthPct < left ? truthPct : left + width;
  const gapLeft = Math.min(truthPct, bandEdge);
  const gapWidth = Math.abs(bandEdge - truthPct);
  const showGap = !result.caught && gapWidth > 4;

  // One-shot entrance: the strip's truth pin settles into place (CSS
  // transition; no-op under prefers-reduced-motion).
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  // Score count-up (Phase E): display-only tween from 0 to the server value
  // over 900ms ease-out-expo; reduced motion renders the final value at once.
  const displayScore = useCountUp(result.S, 900);

  const decades: number[] = [];
  for (let t = Math.ceil(challenge.domain.a); t <= Math.floor(challenge.domain.b); t++) {
    decades.push(t);
  }

  // Countdown to the next UTC challenge (single date source: UTC arithmetic).
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const cd = new Date(now);
  const nextUtcMidnight = Date.UTC(cd.getUTCFullYear(), cd.getUTCMonth(), cd.getUTCDate() + 1);
  const msLeft = Math.max(0, nextUtcMidnight - now);
  const hh = String(Math.floor(msLeft / 3600000)).padStart(2, '0');
  const mm = String(Math.floor((msLeft % 3600000) / 60000)).padStart(2, '0');
  const ss = String(Math.floor((msLeft % 60000) / 1000)).padStart(2, '0');

  return (
    <div className={`rf-result${ready ? ' is-ready' : ''}`} data-caught={String(result.caught)}>
      <section className="rf-scorebox" aria-live="polite">
        <p className="rf-scorebox-label">YOUR SCORE</p>
        <p className={`rf-scorebox-num${result.S < 0 ? ' is-negative' : ''}`}>
          {displayScore.toFixed(1)}
        </p>
        <p className="rf-scorebox-sub">
          Window {result.W.toFixed(3)} · Range {span.toFixed(1)} decades
        </p>
        {alreadySubmitted ? <span className="rf-restored-pill">restored reading</span> : null}
        {!result.caught && result.S < 0 ? (
          <p className="rf-flag">negative — the miss penalty outweighed your window</p>
        ) : null}
      </section>

      <div className={`rf-verdict ${result.caught ? 'is-caught' : 'is-missed'}`} role="status">
        <span className="rf-verdict-pill">
          {result.caught ? <CheckIcon size={14} /> : <AlertIcon size={14} />}
          {result.caught ? 'CAUGHT' : 'MISSED'}
        </span>
        <p className="rf-verdict-line">
          {result.caught ? 'The answer sat inside your window' : 'The answer sat outside your window'}
        </p>
      </div>

      <section className="rf-compare" aria-label="Interval comparison with the revealed answer">
        <div className="rf-rail" aria-hidden="true">
          <div className="rf-dim" style={{ left: 0, width: `${left}%` }} />
          <div className="rf-window" style={{ left: `${left}%`, width: `${width}%` }} />
          <div className="rf-dim" style={{ left: `${left + width}%`, right: 0 }} />
          {decades.map((t) => (
            <span key={t} className="rf-decmark" style={{ left: `${toPct(t)}%` }} />
          ))}
          <span className="rf-edge" style={{ left: `${left}%` }} />
          <span className="rf-edge" style={{ left: `${left + width}%` }} />
          {showGap ? (
            <span className="rf-gap" style={{ left: `${gapLeft}%`, width: `${gapWidth}%` }}>
              <span className="rf-gap-chip">×{missFactor?.toFixed(2)} OVER</span>
            </span>
          ) : null}
        </div>
        {/* The truth pin lives OUTSIDE the rail so its bezel is never clipped. */}
        <span
          className="rf-truth"
          style={{ ['--rf-tl' as string]: `${truthPct}%` }}
          aria-hidden="true"
        >
          <i className="rf-bezel" />
          <i className="rf-truth-label">ANSWER</i>
        </span>
        <div className="rf-ruler" aria-hidden="true">
          {decades.map((t) => (
            <span key={t}>{formatQuantity(Math.pow(10, t))}</span>
          ))}
        </div>

        <dl className="rf-anscols">
          <div className="rf-anscol">
            <dt>LOWER</dt>
            <dd>{formatQuantity(Math.pow(10, result.l))}</dd>
          </div>
          <div className="rf-anscol is-answer">
            <dt>ANSWER</dt>
            <dd>
              {result.answerLabel} {result.unit}
            </dd>
          </div>
          <div className="rf-anscol">
            <dt>UPPER</dt>
            <dd>{formatQuantity(Math.pow(10, result.u))}</dd>
          </div>
        </dl>

        <p className={`rf-caught-line${result.caught ? ' is-caught' : ' is-missed'}`}>
          {result.caught ? (
            <>
              the truth sat <b>inside</b> your window
              {missDistance !== null && missDistance < NEAR_MISS_DECADES
                ? ' — a close call held.'
                : '.'}
            </>
          ) : (
            <>
              the truth sat <b>outside</b> your window
              {missFactor != null ? <> — {missFactor.toFixed(2)}× beyond your nearest bound.</> : '.'}
            </>
          )}
        </p>
        {daily && daily.players > 0 && daily.percentile != null ? (
          <p className="rf-daily">
            Better than <b>{daily.percentile}%</b> of today’s {daily.players} players
          </p>
        ) : null}
      </section>

      <p className="rf-hint rf-explain">{result.explanation}</p>

      {daily && daily.players > 0 && daily.percentile == null ? (
        <p className="rf-daily-foot">Be among the first today — {daily.players} playing so far</p>
      ) : null}

      <div className="rf-result-foot">
        <p className="rf-source">
          Source:{' '}
          <a href={challenge.source.url} target="_blank" rel="noreferrer">
            {challenge.source.name}
          </a>
        </p>
        <p className="rf-countdown" role="timer" aria-label="Time until the next challenge">
          Next challenge in <b>{hh}:{mm}:{ss}</b> UTC
        </p>
      </div>

      {onShare || onLeaderboard ? (
        <div className="rf-rv-actions">
          {onShare ? (
            <button type="button" className="rf-btn rf-share-btn" onClick={onShare}>
              Share Reading
            </button>
          ) : null}
          {onLeaderboard ? (
            <button type="button" className="rf-btn-2 rf-lb-open" onClick={onLeaderboard}>
              <TrophyIcon size={18} />
              Leaderboard
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};
