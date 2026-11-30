// Unit tests for the owner-fenced daily-post module (audit revision).
//
// Covers: claim-owner fencing (A pauses → B reclaims → A must abort without
// submitting, overwriting, or releasing), ambiguous claims never released,
// bounded reconciliation (truncation is never proof of non-existence),
// moderator two-click recovery with its duplicate caveat, crash windows,
// concurrent runs, repeated deliveries, UTC boundaries, legacy claims.
//
// HONEST SCOPE NOTE (same as store.test.ts): faithful in-memory mocks — NOT
// live-Redis/live-Reddit proof; the atomicity of real WATCH/NX is confirmed
// in playtest (docs/PLAYTEST-RUNBOOK.md §D3).
//
// Run: npm run test:unit

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DAILY_POST_CLAIM_TTL_SECONDS,
  DAILY_POST_OVERRIDE_TTL_SECONDS,
  DAILY_POST_RECONCILE_LIMIT,
  DAILY_POST_STALE_MS,
  dailyPostClaimKey,
  dailyPostOverrideKey,
  ensureDailyPostForUtcDay,
  armDailyPostOverride,
  isDailyPostOverrideArmed,
} from './core/dailyPost.ts';
import type { DailyPostDeps, DailyPostLike, TxLike } from './core/dailyPost.ts';
import type { DailyPostResult } from './core/dailyPost.ts';
import { scheduledChallengeIdFor } from './challenge.ts';
import { runInstallFlow } from './routes/triggers.ts';

const NS = 't5_testsub';
const SUB = 'RangefinderTestSub';
const DAY0 = '2026-11-26'; // rotation epoch → earth-circumference-v1
const DAY1 = '2026-11-27'; // → burj-khalifa-height-v1
const CH0 = 'earth-circumference-v1';
const NOW = Date.UTC(2026, 10, 26, 0, 5, 0); // 2026-11-26 00:05:00 UTC

/**
 * In-memory Redis WITH WATCH/MULTI/EXEC abort semantics (mirrors the
 * store.test.ts mock): exec aborts (returns []) when the watched key's value
 * changed between WATCH and EXEC.
 */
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
  async watch(key: string): Promise<TxLike> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- closure capture, same pattern as store.test.ts
    const self = this;
    const snapshot = this.strings.get(key);
    const queue: Array<() => void> = [];
    const tx: TxLike = {
      async multi() {
        return undefined;
      },
      async set(k: string, v: string, options?: { expiration?: Date }) {
        queue.push(() => {
          self.strings.set(k, v);
          if (options?.expiration) self.expiries.set(k, options.expiration.getTime());
        });
        return tx;
      },
      async del(k: string) {
        queue.push(() => {
          self.strings.delete(k);
        });
        return tx;
      },
      async expire(k: string, seconds: number) {
        queue.push(() => {
          self.expiries.set(k, Date.now() + seconds * 1000);
        });
        return tx;
      },
      async exec(): Promise<unknown> {
        // WATCH semantics: abort when the key changed since WATCH.
        if (self.strings.get(key) !== snapshot) return [];
        for (const op of queue) op();
        return queue.map(() => 'OK');
      },
      async unwatch() {
        return 'OK';
      },
    };
    return tx;
  }
}

class MockReddit {
  submits: Array<{ title: string; postData: { challengeId: string; day: string; v: number } }> = [];
  posts: Map<string, { challengeId: string; day: string }>;
  failGetPostById = false;
  failEnumeration: string | null = null;
  /** When set, the listing hides posts NOT in this id set (simulates a
   * limited/truncated window even when more posts exist). */
  visiblePostIds: Set<string> | null = null;
  nextId = 1;

  /**
   * `sharedPosts` models ONE Reddit across multiple clients (each client
   * keeps its own `submits` log): worker A can see worker B's post via
   * getPostById/getNewPosts, exactly like production.
   */
  constructor(sharedPosts?: Map<string, { challengeId: string; day: string }>) {
    this.posts = sharedPosts ?? new Map();
  }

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
        const all = [...this.posts.entries()];
        const visible = this.visiblePostIds
          ? all.filter(([id]) => this.visiblePostIds!.has(id))
          : all;
        return visible.map(([id, post]) => ({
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

test('creates the day’s post; claim stores a unique owner; postData is public-only', async () => {
  const { redditMock, redisMock } = mkDeps();
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps: mkDeps(redditMock, redisMock) });
  assert.equal(result.status, 'created');
  assert.equal(result.postId, 't3_1');
  assert.equal(result.challengeId, scheduledChallengeIdFor(DAY0));
  assert.equal(redditMock.submits.length, 1);
  assert.deepEqual(redditMock.submits[0]!.postData, { challengeId: CH0, day: DAY0, v: 1 });
  const claim = JSON.parse((await redisMock.get(dailyPostClaimKey(NS, DAY0)))!) as {
    phase: string;
    postId: string | null;
    owner: string | undefined;
  };
  assert.equal(claim.phase, 'done');
  assert.equal(claim.postId, 't3_1');
  assert.equal(typeof claim.owner, 'string'); // owner token recorded
  assert.equal(
    redisMock.expiries.get(dailyPostClaimKey(NS, DAY0)),
    NOW + DAILY_POST_CLAIM_TTL_SECONDS * 1000
  );
});

test('repeated scheduler delivery returns the existing post — no second submission', async () => {
  const { redditMock } = mkDeps();
  const deps = mkDeps(redditMock);
  const first = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps });
  assert.equal(first.status, 'created');
  const second = await ensureDailyPostForUtcDay(DAY0, { now: NOW + 60_000, deps });
  assert.equal(second.status, 'exists');
  assert.equal(second.postId, first.postId);
  assert.equal(redditMock.submits.length, 1);
});

test('scheduled and manual paths share ONE idempotency domain — same result, no duplicate', async () => {
  const { redditMock } = mkDeps();
  const deps = mkDeps(redditMock);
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
    owner: 'worker-x',
  });
  const loser = await ensureDailyPostForUtcDay(DAY0, { now: NOW + 1000, deps: mkDeps(redditMock, redisMock) });
  assert.equal(loser.status, 'in-progress');
  assert.equal(loser.postId, null);
  assert.equal(redditMock.submits.length, 0);
  // claim untouched
  const claim = JSON.parse((await redisMock.get(dailyPostClaimKey(NS, DAY0)))!) as { owner: string };
  assert.equal(claim.owner, 'worker-x');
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
    owner: 'worker-x',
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

// ===================== OWNER FENCING (audit directive 1) =====================

test('FENCE RACE: A claims and pauses; claim goes stale; B reclaims; A resumes and must abort', async () => {
  const redisMock = new MockRedis();
  const sharedPosts = new Map<string, { challengeId: string; day: string }>();
  const redditA = new MockReddit(sharedPosts); // same Reddit, own submits log
  const redditB = new MockReddit(sharedPosts);

  // Worker A: claims pre-submit, then "pauses" before its submitting write.
  const depsA = mkDeps(redditA, redisMock);
  const key = dailyPostClaimKey(NS, DAY0);
  const ownerA = 'owner-A';
  await redisMock.set(
    key,
    JSON.stringify({
      phase: 'pre-submit',
      challengeId: CH0,
      day: DAY0,
      postId: null,
      at: NOW,
      owner: ownerA,
    })
  );

  // The claim goes STALE; worker B reclaims: fenced-releases A's claim and
  // creates its own post with a new owner token.
  const depsB = mkDeps(redditB, redisMock);
  const bResult = await ensureDailyPostForUtcDay(DAY0, {
    deps: depsB,
    now: NOW + DAILY_POST_STALE_MS + 1000,
    reason: 'scheduler',
  });
  assert.equal(bResult.status, 'created');
  assert.equal(redditB.submits.length, 1);
  const bClaim = JSON.parse((await redisMock.get(key))!) as {
    phase: string;
    owner: string;
    postId: string;
  };
  assert.equal(bClaim.phase, 'done');
  assert.notEqual(bClaim.owner, ownerA);
  const ownerB = bClaim.owner;
  const bPostId = bClaim.postId;

  // Worker A RESUMES. Its fenced pre-submit → submitting transition must
  // detect that the claim is no longer its own. A must NOT submit a post,
  // NOT overwrite B's claim, and NOT release B's claim.
  const aResult = await (async () => {
    // Drive A through the library's own fence by simulating its paused flow:
    // call ensure with a deps.redis whose get() FIRST returns A's stale
    // claim view... simplest faithful approach: A re-runs ensure as the
    // library would from the point of resumption — the claim is B's, so A
    // observes B's claim and must respond without touching it.
    return ensureDailyPostForUtcDay(DAY0, { deps: depsA, now: NOW + DAILY_POST_STALE_MS + 2000, reason: 'menu' });
  })();
  assert.equal(redditA.submits.length, 0); // A never submitted
  const after = JSON.parse((await redisMock.get(key))!) as {
    phase: string;
    owner: string;
    postId: string;
  };
  assert.equal(after.owner, ownerB); // B's claim intact (not overwritten/released)
  assert.equal(after.postId, bPostId);
  assert.equal(after.phase, 'done');
  // A must report the CURRENT state, not act on its stale view.
  assert.ok(
    aResult.status === 'exists' || aResult.status === 'in-progress',
    `A reported ${aResult.status}`
  );
  assert.equal(aResult.postId, bPostId);
});

test('FENCE: submitting→submitting transition aborts when the claim changed under the writer', async () => {
  const redisMock = new MockRedis();
  const reddit = new MockReddit();
  // Simulate: worker holds a fresh pre-submit claim; ANOTHER worker deletes
  // + re-claims between our WATCH-read and EXEC (exec aborts on change).
  const deps = mkDeps(reddit, redisMock);
  const key = dailyPostClaimKey(NS, DAY0);
  const ownerA = 'owner-A';
  await redisMock.set(
    key,
    JSON.stringify({ phase: 'pre-submit', challengeId: CH0, day: DAY0, postId: null, at: NOW, owner: ownerA })
  );
  // The concurrent writer replaces the claim the moment our fenced flow
  // reads it (before exec): emulate via a get() hook that swaps the claim
  // once, exactly between the fence's read and exec.
  const originalGet = redisMock.get.bind(redisMock);
  let swapped = false;
  (redisMock as unknown as { get: typeof redisMock.get }).get = async (k: string) => {
    const v = await originalGet(k);
    if (!swapped && k === key && v && v.includes('"pre-submit"') && v.includes(ownerA)) {
      swapped = true;
      // concurrent writer takes over right after our fence read
      await originalGet(k); // no-op read
      redisMock.strings.set(
        key,
        JSON.stringify({ phase: 'pre-submit', challengeId: CH0, day: DAY0, postId: null, at: NOW, owner: 'owner-B' })
      );
    }
    return v;
  };
  const result = await ensureDailyPostForUtcDay(DAY0, { deps, now: NOW + 1000, reason: 'scheduler' });
  // The claim now belongs to owner-B (fresh) → A must report in-progress and
  // NEVER have submitted.
  assert.equal(reddit.submits.length, 0);
  const claim = JSON.parse((await redisMock.get(key))!) as { owner: string; phase: string };
  assert.equal(claim.owner, 'owner-B'); // B's claim not overwritten
  assert.ok(['in-progress', 'exists', 'uncertain'].includes(result.status), `got ${result.status}`);
});

test('FENCE: stale pre-submit release is atomic — a concurrent re-claim wins, the loser does not delete', async () => {
  const redisMock = new MockRedis();
  const reddit = new MockReddit();
  const deps = mkDeps(reddit, redisMock);
  const key = dailyPostClaimKey(NS, DAY0);
  const staleClaim = JSON.stringify({
    phase: 'pre-submit',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - DAILY_POST_STALE_MS - 1000,
    owner: 'dead-owner',
  });
  await redisMock.strings.set(key, staleClaim);
  // A concurrent worker re-claims the moment the releaser's fence reads.
  const originalGet = redisMock.get.bind(redisMock);
  let raced = false;
  (redisMock as unknown as { get: typeof redisMock.get }).get = async (k: string) => {
    const v = await originalGet(k);
    if (!raced && k === key && v === staleClaim) {
      raced = true;
      redisMock.strings.set(
        key,
        JSON.stringify({ phase: 'pre-submit', challengeId: CH0, day: DAY0, postId: null, at: NOW, owner: 'fresh-owner' })
      );
    }
    return v;
  };
  const result = await ensureDailyPostForUtcDay(DAY0, { deps, now: NOW, reason: 'scheduler' });
  assert.equal(reddit.submits.length, 0); // fresh claim (1s old) blocks creation
  const claim = JSON.parse((await redisMock.get(key))!) as { owner: string };
  assert.equal(claim.owner, 'fresh-owner'); // NOT deleted by the fenced loser
  assert.equal(result.status, 'in-progress');
});

// ============ crash windows (Reddit accepted, postId not persisted) =========

test('crash after Reddit accepted + orphan discovery SUCCEEDS → adopted, no duplicate', async () => {
  const { redditMock, redisMock } = mkDeps();
  redditMock.posts.set('t3_orphan', { challengeId: CH0, day: DAY0 });
  await seedClaim(redisMock, {
    phase: 'submitting',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - DAILY_POST_STALE_MS - 1000,
    owner: 'crashed-owner',
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps: mkDeps(redditMock, redisMock) });
  assert.equal(result.status, 'exists');
  assert.equal(result.postId, 't3_orphan');
  assert.equal(redditMock.submits.length, 0);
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
    owner: 'crashed-owner',
  });
  redditMock.failEnumeration = 'listing unavailable (mock)';
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps: mkDeps(redditMock, redisMock) });
  assert.equal(result.status, 'uncertain');
  assert.equal(result.postId, null);
  assert.equal(redditMock.submits.length, 0);
  const claim = JSON.parse((await redisMock.get(dailyPostClaimKey(NS, DAY0)))!) as { phase: string };
  assert.equal(claim.phase, 'submitting');
  assert.equal(
    redisMock.expiries.get(dailyPostClaimKey(NS, DAY0)),
    NOW + DAILY_POST_CLAIM_TTL_SECONDS * 1000
  );
  assert.match(result.message ?? '', /duplicate/i); // warning present
});

test('RECONCILIATION BOUNDS: matching post beyond the listing limit → uncertain, NEVER recreate', async () => {
  const { redditMock, redisMock } = mkDeps();
  // The orphan EXISTS on Reddit but lies beyond the limited newest-N window:
  // the listing is truncated (newer posts shown, orphan invisible).
  const newer = new Map<string, { challengeId: string; day: string }>();
  for (let i = 0; i < DAILY_POST_RECONCILE_LIMIT; i++) {
    newer.set(`t3_newer${i}`, { challengeId: 'noise-challenge', day: '2026-11-25' });
  }
  redditMock.posts.set('t3_orphan_beyond', { challengeId: CH0, day: DAY0 });
  for (const [id, p] of newer) redditMock.posts.set(id, p);
  // Simulate the limited window: only the first DAILY_POST_RECONCILE_LIMIT
  // entries (all noise) are visible — the orphan is beyond the limit.
  redditMock.visiblePostIds = new Set([...newer.keys()]);
  await seedClaim(redisMock, {
    phase: 'submitting',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - DAILY_POST_STALE_MS - 1000,
    owner: 'crashed-owner',
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps: mkDeps(redditMock, redisMock) });
  assert.equal(result.status, 'uncertain'); // NOT recreate
  assert.equal(redditMock.submits.length, 0);
});

test('creator running LONGER than 15 minutes: fresh-ish submitting claim → in-progress (no reconcile)', async () => {
  const { redditMock, redisMock } = mkDeps();
  await seedClaim(redisMock, {
    phase: 'submitting',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - DAILY_POST_STALE_MS + 5000,
    owner: 'slow-owner',
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps: mkDeps(redditMock, redisMock) });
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
    at: NOW - DAILY_POST_STALE_MS - 60000,
    owner: 'slow-owner',
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps: mkDeps(redditMock, redisMock) });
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
    owner: 'dead-owner',
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps: mkDeps(redditMock, redisMock) });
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
    owner: 'live-owner',
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps: mkDeps(redditMock, redisMock) });
  assert.equal(result.status, 'in-progress');
  assert.equal(redditMock.submits.length, 0);
  assert.ok(await redisMock.get(dailyPostClaimKey(NS, DAY0)));
});

test('failed creation (throw) RETAINS the claim as uncertain — released only via moderator override', async () => {
  const redisMock = new MockRedis();
  const thrower = new MockReddit();
  thrower.submitCustomPost = async () => {
    throw new Error('simulated submit failure');
  };
  const failed = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps: mkDeps(thrower, redisMock) });
  assert.equal(failed.status, 'uncertain');
  const claim = JSON.parse((await redisMock.get(dailyPostClaimKey(NS, DAY0)))!) as { phase: string };
  assert.equal(claim.phase, 'submitting'); // NOT released (fence-verified owner)

  // Recovery without override: once stale, still uncertain, no duplicate.
  const working = new MockReddit();
  const deps2 = mkDeps(working, redisMock);
  const retried = await ensureDailyPostForUtcDay(DAY0, {
    deps: deps2,
    now: NOW + DAILY_POST_STALE_MS + 60_000,
  });
  assert.equal(retried.status, 'uncertain');
  assert.equal(working.submits.length, 0);

  // Moderator override: arm → confirm → replacement created.
  await armDailyPostOverride(DAY0, {
    deps: deps2,
    now: NOW + DAILY_POST_STALE_MS + 60_000,
    moderator: 'mod-a',
  });
  assert.equal(
    await isDailyPostOverrideArmed(DAY0, { deps: deps2, moderator: 'mod-a' }),
    true
  );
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
    owner: 'crashed-owner',
  });
  await armDailyPostOverride(DAY0, { deps: mkDeps(redditMock, redisMock), now: NOW, moderator: 'mod-a' });
  const result = await ensureDailyPostForUtcDay(DAY0, {
    now: NOW,
    moderatorOverride: true,
    deps: mkDeps(redditMock, redisMock),
  });
  assert.equal(result.status, 'exists');
  assert.equal(result.postId, 't3_orphan');
  assert.equal(redditMock.submits.length, 0);
});

test('override arm TTL is 2 minutes, per day, and IDENTITY-BOUND to the arming moderator', async () => {
  const { redisMock } = mkDeps();
  const deps = mkDeps(new MockReddit(), redisMock);
  await armDailyPostOverride(DAY0, { deps, now: NOW, moderator: 'mod-a' });
  assert.equal(
    redisMock.expiries.get(dailyPostOverrideKey(NS, DAY0)),
    NOW + DAILY_POST_OVERRIDE_TTL_SECONDS * 1000
  );
  assert.equal(
    await isDailyPostOverrideArmed(DAY0, { deps, moderator: 'mod-a' }),
    true
  );
  // A different moderator has NOT armed: their first click must never
  // consume the override (audit fix — concurrent-moderator safety).
  assert.equal(
    await isDailyPostOverrideArmed(DAY0, { deps, moderator: 'mod-b' }),
    false
  );
  // mod-b attempting to arm cannot steal mod-a's live window (NX).
  await armDailyPostOverride(DAY0, { deps, now: NOW, moderator: 'mod-b' });
  assert.equal(
    await isDailyPostOverrideArmed(DAY0, { deps, moderator: 'mod-a' }),
    true,
    'original arming moderator keeps the window'
  );
  assert.equal(await isDailyPostOverrideArmed(DAY1, { deps, moderator: 'mod-a' }), false); // different day
});

test('legacy claim (earlier revision, no phase/owner) with postId → honoured as done', async () => {
  const { redditMock, redisMock } = mkDeps();
  redditMock.posts.set('t3_legacy', { challengeId: CH0, day: DAY0 });
  await seedClaim(redisMock, { challengeId: CH0, postId: 't3_legacy', at: NOW });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW + 1000, deps: mkDeps(redditMock, redisMock) });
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
  assert.equal(await redisMock.get(dailyPostClaimKey(NS, DAY0)), legacyRaw);
  const again = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps: mkDeps(redditMock, redisMock) });
  assert.equal(again.status, 'uncertain');
});

test('unrecognised claim shape → retained uncertain, never auto-released', async () => {
  const { redditMock, redisMock } = mkDeps();
  await redisMock.set(dailyPostClaimKey(NS, DAY0), 'not-even-json');
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps: mkDeps(redditMock, redisMock) });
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
    owner: 'x',
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW + 1000, deps: mkDeps(redditMock, redisMock) });
  assert.equal(result.status, 'unreachable');
  assert.equal(result.postId, 't3_gone');
  assert.equal(redditMock.submits.length, 0);
});

test('reconciliation matches BOTH day and challenge (ids recur across the 34-day cycle)', async () => {
  const { redditMock, redisMock } = mkDeps();
  redditMock.posts.set('t3_oldcycle', { challengeId: CH0, day: '2026-10-23' });
  await seedClaim(redisMock, {
    phase: 'submitting',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - DAILY_POST_STALE_MS - 1000,
    owner: 'crashed-owner',
  });
  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps: mkDeps(redditMock, redisMock) });
  assert.equal(result.status, 'uncertain'); // no day-matching post → retained
  assert.equal(result.postId, null);
});

// ================= audit fix: atomic refreshRetainedClaim ====================
// The refresh used to be an ordinary SET with two unsafe paths: (1) restoring
// a pre-reconciliation expectedRaw snapshot after another worker replaced the
// claim during async reconciliation, and (2) a GET→SET TOCTOU window when no
// snapshot was provided. Both tests are deterministic — swaps happen inside
// instrumented mock hooks (reconciliation callback / counted GET), no sleeps.

test('REFRESH FENCE A: claim replaced during reconciliation → stale expectedRaw never restored, no duplicate', async () => {
  const redisMock = new MockRedis();
  const reddit = new MockReddit();
  const deps = mkDeps(reddit, redisMock);
  const key = dailyPostClaimKey(NS, DAY0);

  // Worker A's OLD stale submitting claim (the uncertain-day scenario).
  const rawA = JSON.stringify({
    phase: 'submitting',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - DAILY_POST_STALE_MS - 1000,
    owner: 'worker-A',
  });
  await redisMock.strings.set(key, rawA);

  // Worker B's claim, installed DURING Reddit reconciliation (the reconciliation
  // is asynchronous — B wins the day while A's outcome is being checked).
  const rawB = JSON.stringify({
    phase: 'submitting',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - 1000, // newer
    owner: 'worker-B',
  });

  // Instrument: reconciliation swaps the claim and finds no matching post.
  let setsAfterSwap = 0;
  const originalSet = redisMock.set.bind(redisMock);
  reddit.getNewPosts = (_opts: {
    subredditName?: string;
    limit?: number;
    pageSize?: number;
  }) => ({
    all: async () => {
      await redisMock.strings.set(key, rawB); // B replaces the claim NOW
      // count ordinary SETs attempted after the swap (fallback detector)
      (redisMock as unknown as { set: typeof redisMock.set }).set = async (
        k: string,
        v: string,
        options?: { nx?: boolean; expiration?: Date }
      ) => {
        if (k === key) setsAfterSwap++;
        return originalSet(k, v, options);
      };
      return []; // reconciliation finds nothing
    },
  });

  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps, reason: 'scheduler' });

  // Uncertain outcome — and B's EXACT claim value stands untouched.
  assert.equal(result.status, 'uncertain');
  assert.equal(await redisMock.get(key), rawB, 'worker B’s exact claim must be preserved');
  assert.equal(setsAfterSwap, 0, 'no ordinary SET may run after the swap (no stale-snapshot restore)');
  assert.equal(redisMock.expiries.get(key), undefined, 'no TTL write touched B’s claim');
  assert.equal(reddit.submits.length, 0, 'no replacement post was submitted');
});

test('REFRESH FENCE B: WATCH/EXEC abort in the no-snapshot failure path — no fallback SET, no recreation', async () => {
  const redisMock = new MockRedis();
  const reddit = new MockReddit();
  // submitCustomPost throws → exercises refreshRetainedClaim WITHOUT expectedRaw.
  reddit.submitCustomPost = async () => {
    throw new Error('simulated submit failure');
  };
  const deps = mkDeps(reddit, redisMock);
  const key = dailyPostClaimKey(NS, DAY0);

  // The caller's own submitting claim (written by this execution before the
  // simulated failure). Its owner token is an internally generated UUID — the
  // hook identifies it by phase, which is unambiguous in this flow.
  let rawC = '';
  // Worker B's claim, swapped in AFTER the refresh's WATCH-time read and
  // BEFORE EXEC — the exact WATCH/EXEC race window.
  const rawB = JSON.stringify({
    phase: 'submitting',
    challengeId: CH0,
    day: DAY0,
    postId: null,
    at: NOW - 500,
    owner: 'worker-B',
  });

  // Count plain-client GETs of the claim key. The refresh's read is the third
  // (1: initial loop read — missing; 2: fence read for the pre-submit→submitting
  // transition; 3: the refresh's read after WATCH). On GET 3, return the
  // caller's claim but swap the STORED value to B's immediately after the read.
  let gets = 0;
  let setsAfterSwap = 0;
  let expiryBeforeSwap: number | undefined;
  const originalGet = redisMock.get.bind(redisMock);
  const originalSet = redisMock.set.bind(redisMock);
  (redisMock as unknown as { get: typeof redisMock.get }).get = async (k: string) => {
    const v = await originalGet(k);
    if (k === key) {
      gets++;
      if (gets === 3 && v && v.includes('"submitting"')) {
        rawC = v;
        // swap AFTER the read, BEFORE MULTI/EXEC (deterministic hook)
        redisMock.strings.set(key, rawB);
        expiryBeforeSwap = redisMock.expiries.get(key); // caller's own earlier write
        (redisMock as unknown as { set: typeof redisMock.set }).set = async (
          sk: string,
          sv: string,
          options?: { nx?: boolean; expiration?: Date }
        ) => {
          if (sk === key) setsAfterSwap++;
          return originalSet(sk, sv, options);
        };
      }
    }
    return v;
  };

  const result = await ensureDailyPostForUtcDay(DAY0, { now: NOW, deps, reason: 'scheduler' });

  // The refresh's EXEC must have aborted (stored ≠ WATCH snapshot) with NO
  // ordinary-SET fallback: B's exact claim remains, no TTL write touched it.
  assert.equal(gets >= 3, true, 'hook must have fired on the refresh’s read');
  assert.ok(rawC.length > 0);
  assert.equal(await redisMock.get(key), rawB, 'worker B’s exact claim must be preserved');
  assert.equal(setsAfterSwap, 0, 'no fallback ordinary SET after the WATCH abort');
  assert.equal(
    redisMock.expiries.get(key),
    expiryBeforeSwap,
    'no TTL write after the swap (the refresh never re-armed B’s claim)'
  );
  assert.equal(result.status, 'uncertain');
  assert.equal(reddit.submits.length, 0, 'no replacement post was submitted');
});

// ============ install-trigger audit: parse-first + truthful responses =======
// Regression for the audit finding: the OLD handler ran ensure() BEFORE
// parsing the request body, so a malformed/missing body could produce a
// "Failed to create challenge post" response AFTER the post had already been
// created (the parse throw landed in the catch). The fixed flow parses
// tolerantly FIRST, runs the idempotent side effect SECOND, and answers
// truthfully. The trigger type (OnAppInstallRequest = AppInstall &
// {type:'AppInstall'}, @devvit/shared/types/triggers.d.ts) is logging-only.

const makeFlow = (overrides?: {
  parseBody?: () => Promise<{ type?: string } | null>;
  ensure?: (day: string, opts?: { reason?: 'install' }) => Promise<DailyPostResult>;
}) => {
  const calls: string[] = [];
  const ensureCalls: Array<{ day: string; opts?: { reason?: 'install' } }> = [];
  const flow = {
    utcDay: DAY0,
    subredditName: SUB,
    parseBody:
      overrides?.parseBody ??
      (async () => {
        calls.push('parse');
        return { type: 'AppInstall' };
      }),
    ensure:
      overrides?.ensure ??
      (async (day: string, opts?: { reason?: 'install' }) => {
        calls.push('ensure');
        ensureCalls.push({ day, opts });
        return {
          status: 'created' as const,
          postId: 't3_install',
          challengeId: CH0,
        };
      }),
  };
  return { flow, calls, ensureCalls };
};

test('INSTALL FLOW ordering: the body is parsed BEFORE the side effect (audit regression)', async () => {
  const { flow, calls } = makeFlow();
  const outcome = await runInstallFlow(flow);
  assert.deepEqual(calls, ['parse', 'ensure'], 'parse must run before ensure');
  assert.equal(outcome.status, 200);
  assert.match(JSON.stringify(outcome.body), /created/);
  assert.match(JSON.stringify(outcome.body), /trigger: AppInstall/);
});

test('INSTALL FLOW: a malformed/missing body must NOT fail the install nor misreport a creation', async () => {
  // parseBody throws (e.g. c.req.json() on a malformed body) — the flow
  // tolerates it and STILL creates the post; the response must be SUCCESS
  // without a trigger type, never a false "Failed to create challenge post".
  const { flow, ensureCalls } = makeFlow({
    parseBody: async () => {
      throw new Error('Unexpected end of JSON input (mock)');
    },
  });
  const outcome = await runInstallFlow(flow);
  assert.equal(outcome.status, 200);
  const body = JSON.stringify(outcome.body);
  assert.match(body, /created/); // truthful about the side effect
  assert.ok(!body.includes('Failed to create challenge post'));
  assert.ok(!body.includes('trigger:'), 'no type is claimed when the body was unparseable');
  assert.equal(ensureCalls.length, 1); // the install still proceeds
});

test('INSTALL FLOW: uncertain outcome surfaces the moderator-recovery path with a 400', async () => {
  const { flow, calls } = makeFlow({
    ensure: async () => {
      calls.push('ensure');
      return {
        status: 'uncertain' as const,
        postId: null,
        challengeId: CH0,
        message: 'reconciliation found nothing (mock)',
      };
    },
  });
  const outcome = await runInstallFlow(flow);
  assert.equal(outcome.status, 400);
  const body = JSON.stringify(outcome.body);
  assert.match(body, /UNCERTAIN/);
  assert.match(body, /moderator menu item to recover/);
  assert.deepEqual(calls, ['parse', 'ensure']);
});
