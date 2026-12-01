import './index.css';

import { context, requestExpandedMode } from '@devvit/web/client';
import { useEffect, useState } from 'react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { ChallengePublic, DateStamp, StateResponse } from '../shared/api';
import { formatUtcDayLabel } from '../shared/dayKey';
import { FieldManual } from './components/FieldManual';
import { InfoIcon } from './components/icons';
import { InstrumentPlate } from './components/InstrumentPlate';

/**
 * Splash — the briefing screen (frontend redesign): an editorial opening
 * built ONLY from real data. The date chip stamps the CHALLENGE's own day
 * (server-derived — a previous day's post reads "PRIOR CHALLENGE"), the hero
 * is the actual question, the domain line is the actual permitted range, and
 * the surveyor count is shown only when the server reports real players.
 * The Field Manual opens as a modal; no fabricated issue numbers or counts.
 */
export const Splash = () => {
  const [challenge, setChallenge] = useState<ChallengePublic | null>(null);
  const [players, setPlayers] = useState<number | null>(null);
  // Truthful date stamp (playtest fix): the CHALLENGE's own day, never the
  // live clock — a previous day's post must never look like a fresh daily.
  const [stamp, setStamp] = useState<DateStamp | null>(null);
  const [manualOpen, setManualOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    fetch('/api/state')
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as StateResponse;
        if (data.type !== 'state') throw new Error('Unexpected response');
        if (alive) {
          setChallenge(data.challenge);
          // Real daily count only (Stage 3.7) — omitted entirely when absent.
          if (data.daily && data.daily.players > 0) setPlayers(data.daily.players);
          const label = data.day
            ? formatUtcDayLabel(Date.parse(data.day))
            : formatUtcDayLabel(Date.parse(data.today));
          setStamp({ label, stale: data.day !== null && data.day !== data.today });
        }
      })
      .catch(() => {
        /* splash degrades to generic copy; the game screen is authoritative */
      });
    return () => {
      alive = false;
    };
  }, []);

  // Pre-load (stamp null): the live clock as before. Once loaded: the
  // challenge's own day — "today" for the current challenge, the post's day
  // for a previous day's post (marked as prior, never as a fresh daily).
  const today = stamp ? stamp.label : formatUtcDayLabel();

  // The Devvit context is only populated inside the Reddit WebView; degrade
  // gracefully (no personalization, generic footnote) wherever it is absent.
  const username: string | null = (() => {
    try {
      return context?.username ?? null;
    } catch {
      return null;
    }
  })();

  return (
    <div className="rf-app rf-splash" tabIndex={0}>
      {manualOpen ? <FieldManual onClose={() => setManualOpen(false)} /> : null}

      <div className="rf-body">
      <header className="rf-nameplate">
        <span className="rf-brand">RANGEFINDER</span>
        <span className="rf-rule" aria-hidden="true" />
        <span className="rf-meta">
          <span className="rf-meta-full">DAILY ESTIMATE</span>
          <span className="rf-meta-short">DAILY</span>
        </span>
      </header>

      <div className={`rf-issue${stamp?.stale ? ' rf-issue-stale' : ''}`}>
        <span className={`rf-issue-label${stamp?.stale ? ' is-stale' : ''}`}>
          <span className="rf-dot" aria-hidden="true" />
          {stamp?.stale ? `PRIOR CHALLENGE · ${today}` : `TODAY · ${today}`}
        </span>
        {players !== null ? (
          <span className="rf-issue-count">{players} surveying</span>
        ) : null}
      </div>

      {stamp?.stale ? (
        <p className="rf-stale-note" style={{ marginTop: 10 }} role="status">
          You’re viewing the {today} challenge. Today’s challenge is the newest post in the
          subreddit — this one stays open for late measurements.
        </p>
      ) : null}

      {challenge ? (
        <>
          <h1 className="rf-q-hero">{challenge.prompt}</h1>
          <p className="rf-domain">
            log scale <b>{challenge.minLabel}</b> — <b>{challenge.maxLabel}</b>
          </p>
        </>
      ) : (
        <h1 className="rf-q-hero">How close can you get to the truth?</h1>
      )}

      <InstrumentPlate prompt={challenge?.prompt ?? ''} />

      <details className="rf-hintbox rf-scoring-hint">
        <summary>
          <InfoIcon size={15} />
          Calculated precision rewards you
        </summary>
        <p className="rf-scoring">
          Set the tightest window you believe contains the truth: a narrow range collects the most
          points if it catches, a wide range is safe but scores little — and missing the truth
          scores <b>negative</b>.
        </p>
      </details>

      <div className="rf-splash-foot">
        <button
          className="rf-btn rf-splash-cta"
          onClick={(e) => requestExpandedMode(e.nativeEvent, 'game')}
        >
          Start measuring
        </button>
        <button type="button" className="rf-quiet-link" onClick={() => setManualOpen(true)}>
          Field manual &amp; calibration rules
        </button>
        <div className="rf-footnote">
          {username ? `Sighting in as ${username}` : 'You’re about to make an estimate'}
        </div>
      </div>
      </div>
    </div>
  );
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Splash />
  </StrictMode>
);
