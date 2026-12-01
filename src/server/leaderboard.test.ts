// Phase C — leaderboard read-model regression tests.
//
// HONEST SCOPE: the Redis fake below mirrors the semantics verified against
// the installed @devvit/redis 0.15.x typings and standard Redis 6.2 ZRANGE
// semantics (BYSCORE/REV/LIMIT; ascending order = score asc, ties member lex
// asc; zRank ascending 0-based with lowest score at rank 0). The ranking and
// shaping logic under test is the code that runs in production; the
// finalize-side write guarantees live in store.test.ts.
//
// Run: npm run test:unit

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  competitionRanks,
  fetchDailyLeaderboard,
  resolveNames,
  shapeLeaderboard,
  viewerCompetitionRank,
} from './leaderboard.ts';
import { leaderboardScoresKey } from './store.ts';

/** Faithful in-memory sorted set with the Redis semantics the board relies on. */
class FakeZsetRedis {
  zsets = new Map<string, Map<string, number>>();

  zAdd(key: string, ...members: { member: string; score: number }[]): void {
    let z = this.zsets.get(key);
    if (!z) {
      z = new Map();
      this.zsets.set(key, z);
    }
    for (const m of members) z.set(m.member, m.score);
  }

  /** Ascending entries: score asc, ties member lex asc (Redis ZRANGE order). */
  ascending(key: string): { member: string; score: number }[] {
    const z = this.zsets.get(key);
    if (!z) return [];
    return [...z.entries()]
      .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([member, score]) => ({ member, score }));
  }

  async zCard(key: string): Promise<number> {
    return this.zsets.get(key)?.size ?? 0;
  }

  async zScore(key: string, member: string): Promise<number | undefined> {
    return this.zsets.get(key)?.get(member);
  }

  /** Ascending 0-based rank; lowest score ranks 0 (installed-typings semantics). */
  async zRank(key: string, member: string): Promise<number | undefined> {
    const idx = this.ascending(key).findIndex((e) => e.member === member);
    return idx === -1 ? undefined : idx;
  }

  async zRange(
    key: string,
    start: number | string,
    stop: number | string,
    options?: { by: 'rank' | 'score' | 'lex'; reverse?: boolean; limit?: { offset: number; count: number } }
  ): Promise<{ member: string; score: number }[]> {
    let list = this.ascending(key);
    if (!options || options.by === 'rank') {
      // rank order: ascending by default; REV counts from the highest score.
      if (options?.reverse) list = [...list].reverse();
      const a = Number(start);
      const b = Number(stop);
      return list.slice(a, b + 1);
    }
    if (options.by === 'score') {
      const parse = (b: number | string, inf: number): { v: number; ex: boolean } => {
        if (typeof b === 'number') return { v: b, ex: false };
        if (b === '-inf') return { v: Number.NEGATIVE_INFINITY, ex: false };
        if (b === '+inf') return { v: Number.POSITIVE_INFINITY, ex: false };
        // '(' prefix = exclusive (Redis range syntax); plain strings inclusive.
        return b.startsWith('(') ? { v: Number(b.slice(1)), ex: true } : { v: Number(b), ex: false };
      };
      const lo = options.reverse ? parse(stop, -Infinity) : parse(start, -Infinity);
      const hi = options.reverse ? parse(start, Infinity) : parse(stop, Infinity);
      const inRange = (e: { member: string; score: number }): boolean =>
        (lo.ex ? e.score > lo.v : e.score >= lo.v) && (hi.ex ? e.score < hi.v : e.score <= hi.v);
      let matched = list.filter(inRange);
      if (options.reverse) matched = matched.reverse(); // ties: reverse lex (Redis REV)
      const lim = options.limit;
      return lim ? matched.slice(lim.offset, lim.offset + lim.count) : matched;
    }
    throw new Error('fake: by-lex not implemented');
  }
}

const CH = 'everest-height-v1';
const DAY = '2026-11-30';

test('competitionRanks: descending ordering with negative scores ranked correctly', () => {
  const rows = competitionRanks([
    { member: 't2_top', score: 99.5 },
    { member: 't2_mid', score: 33 },
    { member: 't2_neg1', score: -14.4 },
    { member: 't2_neg2', score: -226 },
  ]);
  assert.deepEqual(
    rows.map((r) => r.member),
    ['t2_top', 't2_mid', 't2_neg1', 't2_neg2']
  );
  assert.deepEqual(
    rows.map((r) => r.rank),
    [1, 2, 3, 4]
  ); // negative scores are valid and rank below positive ones
});

test('competitionRanks: unsorted input still ranks by score (descending contract)', () => {
  // Guard: a malformed (ascending) slice must not silently produce wrong ranks.
  const rows = competitionRanks([
    { member: 't2_low', score: 10 },
    { member: 't2_high', score: 90 },
  ]);
  assert.deepEqual(
    rows.map((r) => r.rank),
    [2, 1]
  );
});

test('competitionRanks: equal scores share a rank (no invented tie-breaker)', () => {
  const rows = competitionRanks([
    { member: 't2_a', score: 100 },
    { member: 't2_b', score: 100 },
    { member: 't2_c', score: 95 },
    { member: 't2_d', score: 95 },
    { member: 't2_e', score: 10 },
  ]);
  assert.deepEqual(
    rows.map((r) => r.rank),
    [1, 1, 3, 3, 5]
  ); // competition ranking: equal ranks, next distinct score skips
});

test('viewerCompetitionRank: tie-block end arithmetic', () => {
  // [90, 100×11] ascending → the 90 sits at index 0 → rank 12.
  assert.equal(viewerCompetitionRank(12, 0), 12);
  // [50, 90a, 90b, 95, 100] → tie block ends at index 2 → rank 3.
  assert.equal(viewerCompetitionRank(5, 2), 3);
});

test('fetchDailyLeaderboard: top-10 truncation keeps the ten highest scores', async () => {
  const r = new FakeZsetRedis();
  for (let i = 0; i < 23; i++) r.zAdd(leaderboardScoresKey(CH, DAY), { member: `t2_p${i}`, score: i });
  const data = (await fetchDailyLeaderboard(r, CH, DAY, 't2_p0'))!;
  assert.equal(data.total, 23);
  assert.equal(data.top10.length, 10);
  assert.equal(data.top10[0]!.member, 't2_p22'); // highest first
  assert.deepEqual(
    data.top10.map((e) => e.score),
    [22, 21, 20, 19, 18, 17, 16, 15, 14, 13]
  );
  assert.deepEqual(
    data.top10.map((e) => e.rank),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  );
});

test('fetchDailyLeaderboard: negative scores sort to the bottom of the board', async () => {
  const r = new FakeZsetRedis();
  r.zAdd(leaderboardScoresKey(CH, DAY), { member: 't2_bad', score: -226 });
  r.zAdd(leaderboardScoresKey(CH, DAY), { member: 't2_good', score: 42.5 });
  r.zAdd(leaderboardScoresKey(CH, DAY), { member: 't2_worse', score: -484.3 });
  const data = (await fetchDailyLeaderboard(r, CH, DAY, 't2_good'))!;
  assert.deepEqual(
    data.top10.map((e) => [e.member, e.rank] as const),
    [
      ['t2_good', 1],
      ['t2_bad', 2],
      ['t2_worse', 3],
    ]
  );
});

test('fetchDailyLeaderboard: equal scores share ranks on the real read path', async () => {
  const r = new FakeZsetRedis();
  r.zAdd(leaderboardScoresKey(CH, DAY), { member: 't2_a', score: 88 });
  r.zAdd(leaderboardScoresKey(CH, DAY), { member: 't2_b', score: 88 });
  r.zAdd(leaderboardScoresKey(CH, DAY), { member: 't2_c', score: 12 });
  const data = (await fetchDailyLeaderboard(r, CH, DAY, 't2_c'))!;
  assert.deepEqual(
    data.top10.map((e) => e.rank),
    [1, 1, 3]
  );
});

test('fetchDailyLeaderboard: viewer inside the top 10 is flagged, no outside row', async () => {
  const r = new FakeZsetRedis();
  for (let i = 0; i < 6; i++) r.zAdd(leaderboardScoresKey(CH, DAY), { member: `t2_p${i}`, score: 100 - i });
  const data = (await fetchDailyLeaderboard(r, CH, DAY, 't2_p3'))!;
  assert.equal(data.viewerOutside, null);
  const viewerRow = data.top10.find((e) => e.member === 't2_p3');
  assert.ok(viewerRow);
  assert.equal(viewerRow.rank, 4);
});

test('fetchDailyLeaderboard: viewer outside the top 10 gets their true rank', async () => {
  const r = new FakeZsetRedis();
  for (let i = 0; i < 14; i++) r.zAdd(leaderboardScoresKey(CH, DAY), { member: `t2_p${i}`, score: 200 - i });
  r.zAdd(leaderboardScoresKey(CH, DAY), { member: 't2_viewer', score: 55 });
  const data = (await fetchDailyLeaderboard(r, CH, DAY, 't2_viewer'))!;
  assert.equal(data.total, 15);
  assert.ok(data.viewerOutside);
  assert.equal(data.viewerOutside.rank, 15); // 14 strictly higher
  assert.equal(data.viewerOutside.score, 55);
});

test('fetchDailyLeaderboard: ties spanning the top-10 boundary rank consistently', async () => {
  const r = new FakeZsetRedis();
  r.zAdd(leaderboardScoresKey(CH, DAY), { member: 't2_top', score: 100 });
  for (let i = 0; i < 11; i++) r.zAdd(leaderboardScoresKey(CH, DAY), { member: `t2_t${i}`, score: 50 });
  // The viewer finalized too — tied with the eleven 50s. 't2_aaa' sorts
  // lex-smallest, so the reverse-lex top-10 slice holds other tied members
  // and the viewer sits outside the slice.
  r.zAdd(leaderboardScoresKey(CH, DAY), { member: 't2_aaa', score: 50 });
  const data = (await fetchDailyLeaderboard(r, CH, DAY, 't2_aaa'))!;
  assert.equal(data.total, 13);
  // t2_top ranks 1; every 50 ranks 2 — including members beyond the slice.
  assert.deepEqual(data.top10.map((e) => e.rank), [1, 2, 2, 2, 2, 2, 2, 2, 2, 2]);
  assert.ok(data.viewerOutside);
  assert.equal(data.viewerOutside.rank, 2); // same score ⇒ same rank, not position 13
  assert.equal(data.viewerOutside.score, 50);
});

test('fetchDailyLeaderboard: exact UTC-day isolation — other days are invisible', async () => {
  const r = new FakeZsetRedis();
  r.zAdd(leaderboardScoresKey(CH, '2026-11-30'), { member: 't2_nov', score: 90 });
  r.zAdd(leaderboardScoresKey(CH, '2027-01-03'), { member: 't2_jan', score: 40 });
  const nov = (await fetchDailyLeaderboard(r, CH, '2026-11-30', 't2_nov'))!;
  assert.equal(nov.total, 1);
  assert.equal(nov.top10[0]!.member, 't2_nov');
  const jan = (await fetchDailyLeaderboard(r, CH, '2027-01-03', 't2_jan'))!;
  assert.equal(jan.total, 1);
  assert.equal(jan.top10[0]!.member, 't2_jan');
});

test('fetchDailyLeaderboard: repeated challenge ids across 34-day cycles never combine', async () => {
  const r = new FakeZsetRedis();
  // 'everest-height-v1' recurs 2026-11-30 → 2027-01-03 (34 rotation days).
  r.zAdd(leaderboardScoresKey(CH, '2026-11-30'), { member: 't2_first_cycle', score: 91 });
  r.zAdd(leaderboardScoresKey(CH, '2027-01-03'), { member: 't2_second_cycle', score: 35 });
  const second = (await fetchDailyLeaderboard(r, CH, '2027-01-03', 't2_second_cycle'))!;
  assert.equal(second.total, 1); // the first cycle's score never leaks in
  assert.equal(second.top10.length, 1);
  assert.equal(second.top10[0]!.member, 't2_second_cycle');
});

test('fetchDailyLeaderboard: no submissions → empty board, viewer row absent', async () => {
  const r = new FakeZsetRedis();
  const data = (await fetchDailyLeaderboard(r, CH, DAY, 't2_anyone'))!;
  assert.equal(data.total, 0);
  assert.deepEqual(data.top10, []);
  assert.equal(data.viewerOutside, null);
});

test('fetchDailyLeaderboard: viewer without an accepted submission has no row', async () => {
  const r = new FakeZsetRedis();
  r.zAdd(leaderboardScoresKey(CH, DAY), { member: 't2_other', score: 70 });
  const data = (await fetchDailyLeaderboard(r, CH, DAY, 't2_not_submitted'))!;
  assert.equal(data.total, 1);
  assert.equal(data.viewerOutside, null);
  assert.equal(data.top10.some((e) => e.isViewer ?? false), false);
});

test('fetchDailyLeaderboard: client without zset support reports unavailability (null)', async () => {
  const r = {}; // e.g. the @devvit/test RedisMock — no sorted-set methods
  const data = await fetchDailyLeaderboard(r, CH, DAY, 't2_x');
  assert.equal(data, null);
});

test('resolveNames: resolution failures fall back per player, never reject', async () => {
  const names = await resolveNames(['t2_ok', 't2_gone', 't2_throws'], async (id) => {
    if (id === 't2_throws') throw new Error('reddit api down');
    if (id === 't2_gone') return undefined; // suspended/deleted account
    return { username: 'public_name' };
  });
  assert.equal(names.get('t2_ok'), 'public_name');
  assert.equal(names.get('t2_gone'), null);
  assert.equal(names.get('t2_throws'), null);
});

test('resolveNames: empty usernames are treated as unresolved', async () => {
  const names = await resolveNames(['t2_blank'], async () => ({ username: '' }));
  assert.equal(names.get('t2_blank'), null);
});

test('shapeLeaderboard: no Reddit user IDs and no answer values in the payload', async () => {
  const r = new FakeZsetRedis();
  r.zAdd(leaderboardScoresKey(CH, DAY), { member: 't2_visible', score: 99.9 });
  r.zAdd(leaderboardScoresKey(CH, DAY), { member: 't2_hidden', score: -7.25 });
  const data = (await fetchDailyLeaderboard(r, CH, DAY, 't2_hidden'))!;
  const names = await resolveNames([...data.top10.map((e) => e.member)], async () => ({ username: 'someone' }));
  const shaped = shapeLeaderboard(data, 't2_hidden', names);
  const json = JSON.stringify(shaped);
  assert.ok(!json.includes('t2_'), 'raw user IDs must never reach the client');
  assert.ok(!json.toLowerCase().includes('answer'), 'no answer fields in the payload');
  assert.ok(!json.includes('8848'), 'no answer values in the payload');
  // The viewer's own row is flagged with the neutral fallback, not their ID.
  assert.deepEqual(
    shaped.entries.map((e) => e.isViewer),
    [false, true]
  );
  assert.equal(shaped.viewer, null); // viewer is inside the top 10
});

test('shapeLeaderboard: fallback labels are neutral and position-stable', async () => {
  const data = {
    total: 3,
    top10: [
      { member: 't2_a', score: 10, rank: 1 },
      { member: 't2_b', score: 5, rank: 2 },
    ],
    viewerOutside: { rank: 9, score: -30 },
  };
  const names = new Map([
    ['t2_a', null],
    ['t2_b', 'realname'],
    ['t2_c', null],
  ]);
  const shaped = shapeLeaderboard(data, 't2_c', names);
  assert.equal(shaped.entries[0]!.name, null);
  assert.equal(shaped.entries[0]!.fallbackLabel, 'Player #1'); // unnamed non-viewer
  assert.equal(shaped.entries[1]!.fallbackLabel, 'Player #2'); // rank-derived, stable
  assert.equal(shaped.entries[1]!.name, 'realname'); // resolved public username
  assert.equal(shaped.viewer!.fallbackLabel, 'You'); // the viewer's own row
  assert.equal(shaped.viewer!.rank, 9);
  assert.equal(shaped.viewer!.name, null);
});
