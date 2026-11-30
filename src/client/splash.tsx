import './index.css';

import { context, requestExpandedMode } from '@devvit/web/client';
import { useEffect, useState } from 'react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { ChallengePublic, DateStamp, StateResponse } from '../shared/api';
import { formatUtcDayLabel } from '../shared/dayKey';
import { GhostTutorial } from './components/GhostTutorial';
import { InstrumentPlate } from './components/InstrumentPlate';

/**
 * Splash (Stage 3.7): challenge-first, now with a skippable ghost-hand
 * tutorial. The real daily question is fetched read-only from GET /api/state
 * (public projection only — the answer never leaves the server
 * pre-submission) and becomes the hero, explained by the challenge-specific
 * instrument plate. The date comes from the single UTC-day source so the
 * stamp, header and challenge can never disagree.
 */
export const Splash = () => {
  const [challenge, setChallenge] = useState<ChallengePublic | null>(null);
  const [players, setPlayers] = useState<number | null>(null);
  // Truthful date stamp (playtest fix): the CHALLENGE's own day, never the
  // live clock — a previous day's post must never look like a fresh daily.
  const [stamp, setStamp] = useState<DateStamp | null>(null);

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
  const stampLabel = stamp
    ? stamp.label
    : formatUtcDayLabel();
  const today = stampLabel;
  const prompt = challenge?.prompt ?? 'How close can you get to the truth?';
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
    <div className="rf-app rf-splash rf-splash-t">
      <span className="rf-screw tl" aria-hidden="true" />
      <span className="rf-screw tr" aria-hidden="true" />
      <span className="rf-screw bl" aria-hidden="true" />
      <span className="rf-screw br" aria-hidden="true" />

      <header className="rf-nameplate">
        <span className="rf-brand">RANGEFINDER</span>
        <span className="rf-rule" aria-hidden="true" />
        <span className="rf-meta">
          <span className="rf-meta-full">
            {stamp?.stale ? 'PRIOR CHALLENGE' : 'DAILY SURVEY'} · {today}
            {players !== null ? (
              <>
                {' '}
                <span className="rf-meta-nowrap">· {players} SURVEYING</span>
              </>
            ) : null}
          </span>
          <span className="rf-meta-short">{today}</span>
        </span>
      </header>

      <span className="rf-kick">
        {challenge
          ? `${
              stamp?.stale ? `The ${today} measurement` : 'Today’s measurement'
            } · log scale ${challenge.minLabel}–${challenge.maxLabel}`
          : 'Today’s measurement'}
      </span>

      <h1 className="rf-q-hero">{prompt}</h1>

      <InstrumentPlate prompt={prompt} />

      <GhostTutorial />

      <div className="rf-splash-foot">
        <button
          className="rf-btn rf-splash-cta"
          onClick={(e) => requestExpandedMode(e.nativeEvent, 'game')}
        >
          START MEASURING
        </button>
        <div className="rf-footnote">
          {username ? `Sighting in as ${username}` : 'You’re about to make an estimate'}
        </div>
        {stamp?.stale ? (
          <div className="rf-footnote" style={{ marginTop: 6 }}>
            You’re viewing the {today} challenge — today’s challenge is the newest post in the
            subreddit.
          </div>
        ) : null}
      </div>
    </div>
  );
};

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Splash />
  </StrictMode>
);
