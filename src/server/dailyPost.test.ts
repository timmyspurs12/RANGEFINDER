// Unit tests for the shared idempotent daily-post module (REVISED per review:
// ambiguous claims are never auto-released; reconciliation via the
// installation's own subreddit; moderator two-click override).
//
// HONEST SCOPE NOTE (same as store.test.ts): these tests exercise the claim
// state machine, recovery and dedup logic against faithful in-memory mocks.
// They are NOT live-Redis/live-Reddit proof — that is verified in playtest
// (docs/PLAYTEST-RUNBOOK.md §D3), including the atomicity of the real SET(NX).
//
// Run: npm run test:unit

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DAILY_POST_CLAIM_TTL_SECONDS,
  DAILY_POST_OVERRIDE_TTL_SECONDS,
  DAILY_POST_STALE_MS,
  dailyPostClaimKey,
  dailyPostOverrideKey,
  ensureDailyPostForUtcDay,
  armDailyPostOverride,
  isDailyPostOverrideArmed,
} from './core/dailyPost.ts';
import type { DailyPostDeps, DailyPostLike } from './core/dailyPost.ts';
import { scheduledChallengeIdFor } from './challenge.ts';

const NS = 't5_testsub';
const SUB = 'RangefinderTestSub';
const DAY0 = '2026-11-26'; // rotation epoch → earth-circumference-v1
const DAY1 = '2026-11-27'; // → burj-khalifa-height-v1
const CH0 = 'earth-circumference-v1';
const NOW = Date.UTC(2026, 10, 26, 0, 5, 0); // 2026-11-26 00:05:00 UTC

class MockRedis {
  strings = new Map<string, string>();
  expiries = new Map<string, number>();

  async get(key: string): Promise<string | undefined> {
    return this.strings.get(key);
  }
  async set(
    key: string,
    value: string,
    options?: { nx?: boolean; expiration?: Date }
  ): Promise<unknown> {
    if (options?.nx && this.strings.has(key)) return undefined;
    this.strings.set(key, value);
    if (options?.expiration) this.expiries.set(key, options.expiration.getTime());
    return 'OK';
  }
  async del(key: string): Promise<unknown> {
    return this.strings.delete(key) ? 1 : 0;
  }
}

class MockReddit {
  /** Captured submitCustomPost calls. */
  submits: Array<{ title: string; postData: { challengeId: string; day: string; v: number } }> = [];
  posts = new Map<string, { challengeId: string; day: string }>();
  failGetPostById = false;
  /** When set, getNewPosts throws (enumeration unavailable). */
  failEnumeration: string | null = null;
  nextId = 1;

  async submitCustomPost(opts: {
    title: string;
    postData: { challengeId: string; day: string; v: number };
  }): Promise<{ id: string }> {
    this.submits.push(opts);
    const id = `t3_${this.nextId++}`;
    this.posts.set(id, { challengeId: opts.postData.challengeId, day: opts.postData.day });
    return { id };
  }

  async getPostById(id: string): Promise<DailyPostLike> {
    if (this.failGetPostById) throw new Error('post not found (mock)');
    const post = this.posts.get(id);
    if (!post) throw new Error('post not found (mock)');
    return { id, getPostData: async () => ({ challengeId: post.challengeId, day: post.day }) };
  }

  getNewPosts(_opts: {
    subredditName?: string;
    limit?: number;
    pageSize?: number;
  }): { all(): Promise<DailyPostLike[]> } {
    return {
      all: async () => {
        if (this.failEnumeration) throw new Error(this.failEnumeration);
        return [...this.posts.entries()].map(([id, post]) => ({
          id,
          getPostData: async () => ({ challengeId: post.challengeId, day: post.day }),
        }));
      },
    };
  }
}

function mkDeps(
  redditMock: MockReddit = new MockReddit(),
  redisMock: MockRedis = new MockRedis()
): DailyPostDeps & { redditMock: MockReddit; redisMock: MockRedis } {
  const deps: DailyPostDeps = {
    redis: redisMock as unknown as DailyPostDeps['redis'],
    reddit: redditMock as unknown as DailyPostDeps['reddit'],
    namespace: NS,
    subredditName: SUB,
  };
  return { ...deps, redditMock, redisMock };
}

const seedClaim = (redis: MockRedis, claim: Record<string, unknown>): Promise<unknown> =>
  redis.set(dailyPostClaimKey(NS, DAY0), JSON.stringify(claim));

test('invalid utcDay format is rejected before any Redis or Reddit call', async () => {
  const { redditMock } = mkDeps();
  const result = await ensureDailyPostForUtcDay('nov 26', { now: NOW, deps: mkDeps(redditMock) });
  assert.equal(result.status, 'invalid-day');
  assert.equal(result.postId, null);
  assert.equal(redditMock.submits.length, 0);
});

test('creates the day’s post; postData carries only challengeId, day, v — never the answer', async () => {
  const { redditMock, redisMock } = mkDeps();
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps: { ...mkDeps(redditMock, redisMock), redditMock, redisMock } });
  assert.equal(result.status, 'created');
  assert.equal(result.postId, 't3_1');
  assert.equal(result.challengeId, scheduledChallengeIdFor(DAY0));
  assert.equal(redditMock.submits.length, 1);
  assert.deepEqual(redditMock.submits[0]!.postData, { challengeId: CH0, day: DAY0, v: 1 });
  const claim = JSON.parse((await redisMock.get(dailyPostClaimKey(NS, DAY0)))!) as {
    phase: string;
    postId: string | null;
  };
  assert.equal(claim.phase, 'done');
  assert.equal(claim.postId, 't3_1');
  assert.equal(
    redisMock.expiries.get(dailyPostClaimKey(NS, DAY0)),
    NOW + DAILY_POST_CLAIM_TTL_SECONDS * 1000
  );
});

test('repeated scheduler delivery returns the existing post — no second submission', async () => {
  const { redditMock, redisMock } = mkDeps();
  const deps = mkDeps(redditMock, redisMock);
  const first = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps });
  assert.equal(first.status, 'created');
  const second = await ensureDailyPostForUtcDay(DAY0, { now: NOW + 60_000, deps });
  assert.equal(second.status, 'exists');
  assert.equal(second.postId, first.postId);
  assert.equal((await redisMock.get(dailyPostClaimKey(NS, DAY0))) !== null, true);
  // second call made NO submit (single mock, one submit captured)
});

test('scheduled and manual paths share ONE idempotency domain — same result, no duplicate', async () => {
  const { redditMock, redisMock } = mkDeps();
  const deps = mkDeps(redditMock, redisMock);
  const scheduled = await ensureDailyPostForUtcDay(DAY0, { reason: 'scheduler', now: NOW, deps });
  const manual = await ensureDailyPostForUtcDay(DAY0, { reason: 'menu', now: NOW + 500, deps });
  assert.equal(manual.status, 'exists');
  assert.equal(manual.postId, scheduled.postId);
  assert.equal(manual.challengeId, scheduled.challengeId);
  assert.equal(redditMock.submits.length, 1);
});

test('CONCURRENT scheduled + moderator: fresh pre-submit claim blocks creation (loser never creates)', async () => {
  const { redditMock, redisMock } = mkDeps();
  await seedClaim(redisMock, {
    phase: 'pre-submit',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW,
  });
  const loser = await ensureDailyPostForUtcDay(DAY0, { now: NOW + 1000, deps: mkDeps(redditMock, redisMock) });
  assert.equal(loser.status, 'in-progress');
  assert.equal(loser.postId, null);
  assert.equal(redditMock.submits.length, 0);
});

test('lost NX race: the caller re-reads the winner’s done claim and does not create', async () => {
  const { redditMock, redisMock } = mkDeps();
  redditMock.posts.set('t3_42', { challengeId: CH0, day: DAY0 });
  await seedClaim(redisMock, {
    phase: 'done',
    challengeId: CH0,
    day: DAY0,
    postId: 't3_42',
    at: NOW,
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW + 1000, deps: mkDeps(redditMock, redisMock) });
  assert.equal(result.status, 'exists');
  assert.equal(result.postId, 't3_42');
  assert.equal(redditMock.submits.length, 0);
});

test('UTC date boundaries: consecutive days create distinct posts with their own challenges', async () => {
  const { redditMock, redisMock } = mkDeps();
  const deps = mkDeps(redditMock, redisMock);
  const day0 = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps });
  const day1 = await ensureDailyPostForUtcDay(DAY1, { now: NOW + 86_400_000, deps });
  assert.equal(day0.challengeId, CH0);
  assert.equal(day1.challengeId, 'burj-khalifa-height-v1');
  assert.notEqual(day0.postId, day1.postId);
  assert.ok(await redisMock.get(dailyPostClaimKey(NS, DAY0)));
  assert.ok(await redisMock.get(dailyPostClaimKey(NS, DAY1)));
  assert.equal(redditMock.submits.length, 2);
  const day1Again = await ensureDailyPostForUtcDay(DAY1, { now: NOW + 90_000_000, deps });
  assert.equal(day1Again.status, 'exists');
  assert.equal(day1Again.postId, day1.postId);
  assert.equal(redditMock.submits.length, 2);
});

// ---- directive 6: crash AFTER Reddit accepted, BEFORE postId persistence ----

test('crash after Reddit accepted + orphan discovery SUCCEEDS → adopted, no duplicate', async () => {
  const { redditMock, redisMock } = mkDeps();
  // The crashed run got its post accepted ('t3_orphan') but never persisted
  // the id: claim stuck in 'submitting', now stale.
  redditMock.posts.set('t3_orphan', { challengeId: CH0, day: DAY0 });
  await seedClaim(redisMock, {
    phase: 'submitting',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - DAILY_POST_STALE_MS - 1000,
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW , deps: mkDeps(redditMock, redisMock)});
  assert.equal(result.status, 'exists');
  assert.equal(result.postId, 't3_orphan');
  assert.equal(redditMock.submits.length, 0); // adopted — never recreated
  const claim = JSON.parse((await redisMock.get(dailyPostClaimKey(NS, DAY0)))!) as {
    phase: string;
    postId: string;
  };
  assert.equal(claim.phase, 'done');
  assert.equal(claim.postId, 't3_orphan');
});

test('crash after Reddit accepted + orphan discovery FAILS → UNCERTAIN, claim RETAINED, no creation', async () => {
  const { redditMock, redisMock } = mkDeps();
  await seedClaim(redisMock, {
    phase: 'submitting',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - DAILY_POST_STALE_MS - 1000,
  });
  redditMock.failEnumeration = 'listing unavailable (mock)';
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW , deps: mkDeps(redditMock, redisMock)});
  assert.equal(result.status, 'uncertain');
  assert.equal(result.postId, null);
  assert.equal(redditMock.submits.length, 0); // NO automatic duplicate
  // The claim is retained (still 'submitting') and its TTL refreshed.
  const claim = JSON.parse((await redisMock.get(dailyPostClaimKey(NS, DAY0)))!) as {
    phase: string;
  };
  assert.equal(claim.phase, 'submitting');
  assert.equal(
    redisMock.expiries.get(dailyPostClaimKey(NS, DAY0)),
    NOW + DAILY_POST_CLAIM_TTL_SECONDS * 1000
  );
  assert.match(result.message ?? '', /moderator|tap/i);
});

test('enumeration ran clean but found no match → STILL uncertain (absence is not proof), no creation', async () => {
  const { redditMock, redisMock } = mkDeps();
  await seedClaim(redisMock, {
    phase: 'submitting',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - DAILY_POST_STALE_MS - 1000,
  });
  // enumeration works; the crashed run's post is NOT there (or not visible yet)
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW , deps: mkDeps(redditMock, redisMock)});
  assert.equal(result.status, 'uncertain');
  assert.equal(redditMock.submits.length, 0);
  assert.equal(
    (JSON.parse((await redisMock.get(dailyPostClaimKey(NS, DAY0)))!) as { phase: string }).phase,
    'submitting'
  );
});

test('creator running LONGER than 15 minutes: fresh-ish submitting claim → in-progress (no reconcile)', async () => {
  const { redditMock, redisMock } = mkDeps();
  await seedClaim(redisMock, {
    phase: 'submitting',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - DAILY_POST_STALE_MS + 5000, // still inside the stale window
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW , deps: mkDeps(redditMock, redisMock)});
  assert.equal(result.status, 'in-progress');
  assert.equal(redditMock.submits.length, 0);
});

test('creator running longer than 15 minutes with enumeration available → uncertain, retained', async () => {
  const { redditMock, redisMock } = mkDeps();
  await seedClaim(redisMock, {
    phase: 'submitting',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - DAILY_POST_STALE_MS - 60000, // 16 minutes — LONGER than 15
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW , deps: mkDeps(redditMock, redisMock)});
  assert.equal(result.status, 'uncertain');
  assert.equal(redditMock.submits.length, 0);
});

test('stale PRE-SUBMIT claim (died before any Reddit call) IS released and recreated', async () => {
  const { redditMock, redisMock } = mkDeps();
  await seedClaim(redisMock, {
    phase: 'pre-submit',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - DAILY_POST_STALE_MS - 1000,
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW , deps: mkDeps(redditMock, redisMock)});
  assert.equal(result.status, 'created'); // confirmed pre-submission → safe retry
  assert.equal(redditMock.submits.length, 1);
});

test('fresh pre-submit claim → in-progress, no release', async () => {
  const { redditMock, redisMock } = mkDeps();
  await seedClaim(redisMock, {
    phase: 'pre-submit',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - 5000,
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW , deps: mkDeps(redditMock, redisMock)});
  assert.equal(result.status, 'in-progress');
  assert.equal(redditMock.submits.length, 0);
  assert.equal(await redisMock.get(dailyPostClaimKey(NS, DAY0)) !== null, true);
});

test('failed creation (throw) RETAINS the claim as uncertain — released only via moderator override', async () => {
  const { redditMock, redisMock } = mkDeps();
  // Make the submission throw.
  redditMock.submitCustomPost = async () => {
    throw new Error('simulated submit failure');
  };
  const failed = await ensureDailyPostForUtcDay(DAY0, { now: NOW , deps: mkDeps(redditMock, redisMock)});
  assert.equal(failed.status, 'uncertain');
  // claim NOT released (previous revision released here — the review bug)
  const claim = JSON.parse((await redisMock.get(dailyPostClaimKey(NS, DAY0)))!) as {
    phase: string;
  };
  assert.equal(claim.phase, 'submitting');

  // Recovery without override: once STALE (>15 min), still uncertain, still
  // no duplicate (fresh claims report in-progress — the holder may be slow).
  const working = new MockReddit();
  const deps2 = mkDeps(working, redisMock);
  const retried = await ensureDailyPostForUtcDay(DAY0, {
    deps: deps2,
    now: NOW + DAILY_POST_STALE_MS + 60_000, // 16 min after the failure
  });
  assert.equal(retried.status, 'uncertain');
  assert.equal(working.submits.length, 0);

  // Moderator override: arm → confirm → replacement created.
  await armDailyPostOverride(DAY0, { deps: deps2, now: NOW + DAILY_POST_STALE_MS + 60_000 });
  assert.equal(await isDailyPostOverrideArmed(DAY0, { deps: deps2 }), true);
  const overridden = await ensureDailyPostForUtcDay(DAY0, {
    deps: deps2,
    now: NOW + DAILY_POST_STALE_MS + 70_000,
    moderatorOverride: true,
  });
  assert.equal(overridden.status, 'created');
  assert.equal(working.submits.length, 1);
  const finalClaim = JSON.parse((await redisMock.get(dailyPostClaimKey(NS, DAY0)))!) as {
    phase: string;
    postId: string;
  };
  assert.equal(finalClaim.phase, 'done');
  assert.equal(finalClaim.postId, 't3_1');
});

test('moderator override on an uncertain day with the orphan present → adopts, does not create', async () => {
  const { redditMock, redisMock } = mkDeps();
  redditMock.posts.set('t3_orphan', { challengeId: CH0, day: DAY0 });
  await seedClaim(redisMock, {
    phase: 'submitting',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - DAILY_POST_STALE_MS - 1000,
  });
  await armDailyPostOverride(DAY0, { deps: mkDeps(redditMock, redisMock), now: NOW });
  const result = await ensureDailyPostForUtcDay(DAY0, {
    now: NOW,
    moderatorOverride: true,
    deps: mkDeps(redditMock, redisMock),
  });
  assert.equal(result.status, 'exists'); // final reconciliation found it
  assert.equal(result.postId, 't3_orphan');
  assert.equal(redditMock.submits.length, 0);
});

test('override arm TTL is 2 minutes and namespaced per day', async () => {
  const { redditMock, redisMock } = mkDeps();
  await armDailyPostOverride(DAY0, { deps: mkDeps(redditMock, redisMock), now: NOW });
  assert.equal(
    redisMock.expiries.get(dailyPostOverrideKey(NS, DAY0)),
    NOW + DAILY_POST_OVERRIDE_TTL_SECONDS * 1000
  );
  assert.equal(await isDailyPostOverrideArmed(DAY1, { deps: mkDeps() }), false); // different day
});

test('legacy claim (previous revision, no phase) with postId → honoured as done', async () => {
  const { redditMock, redisMock } = mkDeps();
  redditMock.posts.set('t3_legacy', { challengeId: CH0, day: DAY0 });
  await seedClaim(redisMock, { challengeId: CH0, postId: 't3_legacy', at: NOW });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW + 1000 , deps: mkDeps(redditMock, redisMock)});
  assert.equal(result.status, 'exists');
  assert.equal(result.postId, 't3_legacy');
  assert.equal(redditMock.submits.length, 0);
});

test('legacy postId-less claim → treated as submitting (conservative): uncertain, retained', async () => {
  const { redditMock, redisMock } = mkDeps();
  const legacyRaw = JSON.stringify({ challengeId: CH0, postId: null, at: NOW - DAILY_POST_STALE_MS - 1000 });
  await redisMock.set(dailyPostClaimKey(NS, DAY0), legacyRaw);
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps: mkDeps(redditMock, redisMock) });
  assert.equal(result.status, 'uncertain');
  assert.equal(redditMock.submits.length, 0);
  // Retained verbatim (refresh preserves the original shape); still parsed
  // conservatively as 'submitting' — a second call stays uncertain.
  assert.equal(await redisMock.get(dailyPostClaimKey(NS, DAY0)), legacyRaw);
  const again = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps: mkDeps(redditMock, redisMock) });
  assert.equal(again.status, 'uncertain');
});

test('unrecognised claim shape → retained uncertain, never auto-released', async () => {
  const { redditMock, redisMock } = mkDeps();
  await redisMock.set(dailyPostClaimKey(NS, DAY0), 'not-even-json');
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW , deps: mkDeps(redditMock, redisMock)});
  assert.equal(result.status, 'uncertain');
  assert.equal(redditMock.submits.length, 0);
  assert.equal(await redisMock.get(dailyPostClaimKey(NS, DAY0)), 'not-even-json');
});

test('recorded postId that Reddit cannot serve → unreachable, never recreated automatically', async () => {
  const { redditMock, redisMock } = mkDeps();
  redditMock.failGetPostById = true;
  await seedClaim(redisMock, {
    phase: 'done',
    challengeId: CH0,
    day: DAY0,
    postId: 't3_gone',
    at: NOW,
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW + 1000 , deps: mkDeps(redditMock, redisMock)});
  assert.equal(result.status, 'unreachable');
  assert.equal(result.postId, 't3_gone');
  assert.equal(redditMock.submits.length, 0);
});

test('reconciliation matches BOTH day and challenge (ids recur across the 34-day cycle)', async () => {
  const { redditMock, redisMock } = mkDeps();
  // An OLD post of the same challenge from a previous cycle must NOT be adopted.
  redditMock.posts.set('t3_oldcycle', { challengeId: CH0, day: '2026-10-23' });
  await seedClaim(redisMock, {
    phase: 'submitting',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - DAILY_POST_STALE_MS - 1000,
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW , deps: mkDeps(redditMock, redisMock)});
  assert.equal(result.status, 'uncertain'); // no day-matching post → retained
  assert.equal(result.postId, null);
});
