// Unit tests for the challenge module's PURE functions — the rotation mapping
// and the truthful challenge-day resolution added after the 2026-11-30
// playtest report ("previous day's session restored instead of a fresh daily
// challenge").
//
// Root cause the fix addresses: every post permanently embeds the challenge it
// was created with (postData.challengeId — Stage 2 design), while the client
// stamped every screen with the LIVE clock date. A previous day's post
// therefore replayed that day's session while looking like a fresh daily.
// resolveChallengeDay() gives the server a truthful day for each post so the
// client can stamp the CHALLENGE's day and mark previous-day posts.
//
// HONEST SCOPE NOTE: pure-function tests only — the context-dependent wiring
// (context.postData in /api/state) is covered by the playtest log line
// `[rangefinder:state] post=… challenge=… source=… day=… today=…`.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  CHALLENGE_ROTATION,
  challengeIdSource,
  mostRecentScheduledDayFor,
  resolveChallenge,
  resolveChallengeDay,
  scheduledChallengeIdFor,
} from './challenge.ts';

describe('rotation mapping (pinned)', () => {
  it('maps the rotation epoch 2026-11-26 to earth-circumference-v1 (index 0)', () => {
    assert.equal(scheduledChallengeIdFor('2026-11-26'), 'earth-circumference-v1');
  });

  it('maps 2026-11-27 to burj-khalifa-height-v1 (index 1)', () => {
    assert.equal(scheduledChallengeIdFor('2026-11-27'), 'burj-khalifa-height-v1');
  });

  it('maps 2026-11-30 (the playtest report day) to everest-height-v1 (index 4)', () => {
    assert.equal(scheduledChallengeIdFor('2026-11-30'), 'everest-height-v1');
  });

  it('wraps the 34-day cycle: epoch+34 days maps back to earth-circumference-v1', () => {
    assert.equal(CHALLENGE_ROTATION.length, 34);
    assert.equal(scheduledChallengeIdFor('2026-12-30'), 'earth-circumference-v1');
  });
});

describe('mostRecentScheduledDayFor (legacy day-less posts)', () => {
  it('returns the epoch day for the epoch challenge seen 4 days later', () => {
    // The day-1 post (earth-circumference-v1, created 2026-11-26 by v0.0.1
    // with no postData.day) opened on 2026-11-30 must stamp NOV 26 — not the
    // live clock's NOV 30 (the playtest root cause).
    assert.equal(mostRecentScheduledDayFor('earth-circumference-v1', '2026-11-30'), '2026-11-26');
  });

  it('returns today itself when the challenge IS today’s scheduled challenge', () => {
    assert.equal(mostRecentScheduledDayFor('everest-height-v1', '2026-11-30'), '2026-11-30');
  });

  it('returns the most recent day for a mid-cycle challenge', () => {
    // moon-landing-year-v1 is index 2 → scheduled 2026-11-28.
    assert.equal(mostRecentScheduledDayFor('moon-landing-year-v1', '2026-11-30'), '2026-11-28');
  });

  it('finds the previous cycle occurrence for a challenge not seen this cycle', () => {
    // 2026-12-03 is index 7 (canada-census); earth (index 0) was 7 days earlier.
    assert.equal(mostRecentScheduledDayFor('earth-circumference-v1', '2026-12-03'), '2026-11-26');
  });

  it('recognises the recurrence when a new cycle has begun', () => {
    assert.equal(mostRecentScheduledDayFor('earth-circumference-v1', '2026-12-30'), '2026-12-30');
  });

  it('returns null for an id outside the rotation', () => {
    assert.equal(mostRecentScheduledDayFor('not-a-challenge', '2026-11-30'), null);
  });

  it('returns null when today precedes the rotation epoch', () => {
    assert.equal(mostRecentScheduledDayFor('earth-circumference-v1', '2026-11-20'), null);
  });

  it('returns null for a malformed todayIso', () => {
    assert.equal(mostRecentScheduledDayFor('earth-circumference-v1', '30/11/2026'), null);
  });
});

describe('resolveChallengeDay (truthful post-day stamp)', () => {
  it('trusts postData.day when it matches the resolved challenge under the rotation', () => {
    // A v0.0.3.x daily-pipeline post: day written at creation, always consistent.
    assert.equal(
      resolveChallengeDay(
        { challengeId: 'everest-height-v1', day: '2026-11-30', v: 1 },
        'everest-height-v1',
        '2026-11-30'
      ),
      '2026-11-30'
    );
  });

  it('trusts an older consistent postData.day (previous day’s post keeps its day)', () => {
    assert.equal(
      resolveChallengeDay(
        { challengeId: 'burj-khalifa-height-v1', day: '2026-11-27', v: 1 },
        'burj-khalifa-height-v1',
        '2026-11-30'
      ),
      '2026-11-27'
    );
  });

  it('rejects an inconsistent postData.day and falls back to rotation inference', () => {
    // A hand-crafted/mismatched stamp must not make an old post look current.
    assert.equal(
      resolveChallengeDay(
        { challengeId: 'earth-circumference-v1', day: '2026-11-30', v: 1 },
        'earth-circumference-v1',
        '2026-11-30'
      ),
      '2026-11-26'
    );
  });

  it('rejects a future postData.day (clock-skew garbage) and infers instead', () => {
    assert.equal(
      resolveChallengeDay(
        { challengeId: 'everest-height-v1', day: '2026-12-05', v: 1 },
        'everest-height-v1',
        '2026-11-30'
      ),
      '2026-11-30'
    );
  });

  it('rejects malformed postData.day values (rollover dates included)', () => {
    for (const bad of ['Nov 30', '2026-13-40', '2026-02-30', '20261130', '']) {
      assert.equal(
        resolveChallengeDay({ challengeId: 'everest-height-v1', day: bad }, 'everest-height-v1', '2026-11-30'),
        '2026-11-30',
        `bad day value: ${JSON.stringify(bad)}`
      );
    }
  });

  it('infers the day for the legacy v0.0.1 post shape ({challengeId, v} — no day)', () => {
    // The exact day-1 post in the playtest report.
    assert.equal(
      resolveChallengeDay(
        { challengeId: 'earth-circumference-v1', v: 1 },
        'earth-circumference-v1',
        '2026-11-30'
      ),
      '2026-11-26'
    );
  });

  it('returns null when nothing is inferable (unknown challenge, no day)', () => {
    assert.equal(resolveChallengeDay({}, 'not-a-challenge', '2026-11-30'), null);
    assert.equal(resolveChallengeDay(undefined, 'earth-circumference-v1', '2026-11-20'), null);
  });
});

describe('challengeIdSource (playtest diagnostics)', () => {
  it("reports 'postData' when the post embeds a known challenge", () => {
    assert.equal(challengeIdSource({ challengeId: 'everest-height-v1', v: 1 }), 'postData');
  });

  it("reports 'fallback' for absent postData or altered/unknown ids", () => {
    assert.equal(challengeIdSource(undefined), 'fallback');
    assert.equal(challengeIdSource({}), 'fallback');
    assert.equal(challengeIdSource({ challengeId: 'bogus-id' }), 'fallback');
    assert.equal(challengeIdSource({ challengeId: 42 }), 'fallback');
  });
});

describe('resolveChallenge (behavior pinned during the diagnostics refactor)', () => {
  it('serves the post’s embedded challenge when the id is known', () => {
    assert.equal(resolveChallenge({ challengeId: 'burj-khalifa-height-v1' }).id, 'burj-khalifa-height-v1');
  });

  it('falls back to the default challenge for absent/unknown ids', () => {
    assert.equal(resolveChallenge(undefined).id, 'earth-circumference-v1');
    assert.equal(resolveChallenge({ challengeId: 'bogus-id' }).id, 'earth-circumference-v1');
  });
});
