// Phase C — daily community leaderboard read model.
//
// DESIGN (all ranking authoritative on the server; the client receives a
// privacy-shaped payload only — never Reddit user IDs, never answer values):
//
// DATA SOURCE: the day-scoped sorted set `challenge:{id}:scores:{day}`
// (leaderboardScoresKey in store.ts), written exactly once per accepted
// submission inside the atomic finalize transaction. The existing
// challenge-id-scoped `challenge:{id}:scores` is deliberately NOT read here:
// challenge ids recur every 34 rotation days while the keys live 35 days, so
// that set mixes different UTC days' scores (disclosed limitation — see
// store.ts). Equal-score ties carry no invented breaker: standard competition
// ranking (equal scores share a rank; the rank equals 1 + the count of
// strictly higher scores), mirroring the strictly-lower percentile convention
// already approved in shared/community.ts.
//
// READ BUDGET: every Redis call below is bounded — zCard (a scalar), one
// top-10 range (≤10 members), zScore (a scalar), a one-member tie-edge probe
// and zRank (a scalar). No unbounded member scans.
//
// NAME RESOLUTION: stored Reddit user IDs are resolved server-side through
// the documented Devvit Reddit API (`reddit.getUserById` — requires the
// `reddit` permission in devvit.json, verified against the installed
// @devvit/reddit 0.15.x typings where User exposes a public `username`).
// Only the public username is read; failures degrade per player to a neutral
// fallback label and never fail the board. Resolved names are not persisted,
// so the user-data erasure surface is unchanged.

import { leaderboardScoresKey } from './store.ts';

/** How many players the board lists (the task's "top 10"). */
export const LEADERBOARD_TOP = 10;

/**
 * Structural read surface for the leaderboard. The zset methods are optional
 * for the same reason DailyStatsClient's are: the @devvit/test RedisMock does
 * not model sorted sets, so the harness keeps working while the board reports
 * unavailability instead of fabricating standings.
 */
export interface LeaderboardReadClient {
  zCard?(key: string): Promise<number | unknown>;
  zRange?(
    key: string,
    start: number | string,
    stop: number | string,
    options?: { by: 'rank' | 'score' | 'lex'; reverse?: boolean; limit?: { offset: number; count: number } }
  ): Promise<{ member: string; score: number }[] | unknown>;
  zScore?(key: string, member: string): Promise<number | null | undefined | unknown>;
  zRank?(key: string, member: string): Promise<number | null | undefined | unknown>;
}

/** One scored member straight from Redis (member = the raw Reddit user ID). */
export type ScoredMember = { member: string; score: number };

/** A ranked row before name resolution (member still internal). */
export type RankedMember = ScoredMember & { rank: number };

/**
 * PURE — competition ranks over an array of scored members: rank = 1 + the
 * count of strictly higher scores IN THE ARRAY. Equal scores share a rank;
 * the next distinct score skips (1, 1, 3) — factual position, no tie-breaker.
 *
 * EXACTNESS ON THE TOP-10 SLICE: every member strictly higher than a top-10
 * member is itself inside the top 10, so counting within the slice equals
 * counting within the full set — applying this function to the Redis top-10
 * slice (a descending array) yields the same ranks as ranking the full set.
 */
export function competitionRanks(members: ScoredMember[]): RankedMember[] {
  return members.map((entry) => ({
    ...entry,
    rank: 1 + members.filter((other) => other.score > entry.score).length,
  }));
}

/**
 * PURE — the viewer's competition rank from the tie-block edge. Redis orders
 * equal scores by member; the probe returns the tie block's lex-GREATEST
 * member (the block's LAST member in ascending order), whose ascending 0-based
 * rank r₂ means every member with index ≤ r₂ has a score ≤ the viewer's — so
 * the members with a strictly higher score number total − (r₂ + 1), and the
 * competition rank is 1 + that count:
 *     rank = total − r₂
 * (equal scores share this rank; no tie-breaker invented).
 */
export function viewerCompetitionRank(total: number, tieBlockEndAscendingRank: number): number {
  return total - tieBlockEndAscendingRank;
}

export type LeaderboardData = {
  /** Total eligible players — members of this day's board. */
  total: number;
  /** The true top 10 in descending score order. */
  top10: RankedMember[];
  /** The viewer's own row when they finalized but sit outside the top 10. */
  viewerOutside: { rank: number; score: number } | null;
};

/**
 * BOUNDED, tie-exact read of one day's board (see the module header for the
 * read budget). Returns null when the client cannot read sorted sets (harness
 * mock) — callers surface that as "standings unavailable", never fake data.
 *
 * Viewer rank when outside the top 10 (all verified against the installed
 * @devvit/redis 0.15.x typings; zRange options carry standard Redis 6.2
 * ZRANGE BYSCORE/REV/LIMIT semantics):
 *   1. zScore  → the viewer's score (undefined → not on this board).
 *   2. zRange by score DESCENDING (reverse: true, min bound = their score,
 *      limit 1) → the first member with score ≤ theirs in descending order,
 *      i.e. the lex-GREATEST member of their equal-score block (the block's
 *      last member in ascending order).
 *   3. zRank of that member (ascending, 0-based, lowest score = rank 0)
 *      → r₂, the block's end index → competition rank = total − r₂.
 * Scores reach Redis through String(), whose shortest round-trip
 * representation always re-parses to the identical IEEE-754 double — an
 * inclusive bound matches the stored score exactly.
 */
export async function fetchDailyLeaderboard(
  client: LeaderboardReadClient,
  challengeId: string,
  day: string,
  viewerId: string
): Promise<LeaderboardData | null> {
  const key = leaderboardScoresKey(challengeId, day);
  if (!client.zCard || !client.zRange || !client.zScore || !client.zRank) return null;

  const card = await client.zCard(key);
  const total = typeof card === 'number' ? card : Number(card);
  if (!Number.isFinite(total) || total <= 0) {
    return { total: 0, top10: [], viewerOutside: null };
  }

  const topRaw = await client.zRange(key, 0, LEADERBOARD_TOP - 1, { by: 'rank', reverse: true });
  if (!Array.isArray(topRaw)) return null;
  const top10 = competitionRanks(topRaw as ScoredMember[]);

  const myRaw = await client.zScore(key, viewerId);
  if (typeof myRaw !== 'number' || !Number.isFinite(myRaw)) {
    return { total, top10, viewerOutside: null };
  }

  // Inside the top 10? Their row there carries isViewer — no extra reads.
  if (top10.some((e) => e.member === viewerId)) {
    return { total, top10, viewerOutside: null };
  }

  const edgeRaw = await client.zRange(key, String(myRaw), '-inf', {
    by: 'score',
    reverse: true,
    limit: { offset: 0, count: 1 },
  });
  if (!Array.isArray(edgeRaw) || edgeRaw.length === 0) {
    return { total, top10, viewerOutside: null }; // read hiccup — omit the row, never fake it
  }
  const edgeRankRaw = await client.zRank(key, edgeRaw[0]!.member);
  if (typeof edgeRankRaw !== 'number') {
    return { total, top10, viewerOutside: null };
  }
  return {
    total,
    top10,
    viewerOutside: { rank: viewerCompetitionRank(total, edgeRankRaw), score: myRaw },
  };
}

/**
 * PURE — resolve stored Reddit user IDs to PUBLIC usernames. The resolver is
 * injected (production wires reddit.getUserById); any failure — throw,
 * undefined (suspended/deleted account), missing username — degrades to null
 * for that player only and never rejects: one unresolvable account must not
 * fail the board.
 */
export async function resolveNames(
  members: string[],
  getUserById: (id: string) => Promise<{ username?: string | undefined } | undefined>
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  await Promise.all(
    members.map(async (id) => {
      try {
        const user = await getUserById(id);
        const name = typeof user?.username === 'string' && user.username.length > 0 ? user.username : null;
        out.set(id, name);
      } catch {
        out.set(id, null);
      }
    })
  );
  return out;
}

/**
 * PURE — build the client payload. Raw member IDs never leave this function:
 * each row is {rank, name, score, isViewer} + a neutral fallbackLabel
 * ('Player #<rank>' — position-derived, stable for a given board snapshot,
 * and NOT a user ID or a derivation of one). The viewer's own fallback is
 * simply 'You'.
 */
export function shapeLeaderboard(
  data: LeaderboardData,
  viewerId: string | null,
  names: Map<string, string | null>
): {
  total: number;
  entries: {
    rank: number;
    name: string | null;
    fallbackLabel: string;
    score: number;
    isViewer: boolean;
  }[];
  viewer: { rank: number; name: string | null; fallbackLabel: string; score: number; isViewer: true } | null;
} {
  const row = (m: RankedMember): { rank: number; name: string | null; fallbackLabel: string; score: number; isViewer: boolean } => ({
    rank: m.rank,
    name: names.get(m.member) ?? null,
    fallbackLabel: m.member === viewerId ? 'You' : `Player #${m.rank}`,
    score: m.score,
    isViewer: m.member === viewerId,
  });
  const viewerRow = data.viewerOutside
    ? {
        rank: data.viewerOutside.rank,
        name: names.get(viewerId ?? '') ?? null,
        fallbackLabel: 'You',
        score: data.viewerOutside.score,
        isViewer: true as const,
      }
    : null;
  return { total: data.total, entries: data.top10.map(row), viewer: viewerRow };
}
