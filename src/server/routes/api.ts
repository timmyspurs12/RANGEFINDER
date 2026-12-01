import { Hono } from 'hono';
import { context, reddit, redis } from '@devvit/web/server';
import type {
  DraftRequest,
  DraftResponse,
  ErrorResponse,
  LeaderboardResponse,
  ScoreRecord,
  StateResponse,
  SubmitRequest,
  SubmitResponse,
} from '../../shared/api';
import { activeChallenge, challengeIdSource, resolveChallengeDay, toPublic } from '../challenge';
import type { ChallengeDef } from '../challenge';
import { utcDayKey } from '../../shared/dayKey';
import { validateInterval } from '../scoring';
import { buildRecord } from '../record';
import { fetchDailyLeaderboard, resolveNames, shapeLeaderboard } from '../leaderboard';
import {
  getDailyStats,
  getDraft,
  getSubmission,
  saveDraft,
  submitEstimate,
  eraseUser,
} from '../store';

type Env = Record<string, never>;

export const api = new Hono<Env>();

/**
 * Pure request validation shared by /draft and /submit. Returns the numeric
 * bounds on success or an HTTP status + message on failure. The client-supplied
 * challenge id must match the challenge embedded in the post's postData
 * (altered or stale ids are rejected), and identity always comes from the
 * authenticated server context — never from the request body.
 */
export function validateSubmitInput(
  body: unknown,
  challenge: ChallengeDef
): { ok: true; l: number; u: number } | { ok: false; status: 400 | 401 | 409; message: string } {
  const b = body as Partial<SubmitRequest> | undefined;
  if (!b || typeof b !== 'object') {
    return { ok: false, status: 400, message: 'request body required' };
  }
  if (b.challengeId !== challenge.id) {
    return { ok: false, status: 409, message: 'challenge id does not match this post' };
  }
  const v = validateInterval(b.l, b.u, challenge.domain);
  if (!v.ok) {
    return { ok: false, status: 400, message: v.reason };
  }
  return { ok: true, l: b.l as number, u: b.u as number };
}

api.get('/state', async (c) => {
  const { postId, userId } = context;
  if (!postId) {
    return c.json<ErrorResponse>(
      { status: 'error', message: 'postId is required but missing from context' },
      400
    );
  }
  const challenge = activeChallenge();
  const loggedIn = typeof userId === 'string' && userId.length > 0;

  // PLAYTEST DIAGNOSTIC (2026-11-30 stale-session report): one line that says
  // exactly which challenge this post serves, where the id came from, and
  // which day it belongs to. source=fallback on a freshly created post would
  // mean postData is not round-tripping at runtime (platform issue);
  // source=postData with an old day simply means a previous day's post was
  // opened (its own session legitimately replays).
  const todayIso = utcDayKey();
  const source = challengeIdSource(context.postData);
  const challengeDay = resolveChallengeDay(context.postData, challenge.id, todayIso);
  console.log(
    `[rangefinder:state] post=${postId} challenge=${challenge.id} source=${source} day=${challengeDay ?? 'unknown'} today=${todayIso}`
  );

  let result: ScoreRecord | null = null;
  let draft: { l: number; u: number } | null = null;
  if (loggedIn) {
    try {
      result = await getSubmission(redis, challenge.id, userId as string);
      if (!result) {
        draft = await getDraft(redis, challenge.id, userId as string);
      }
    } catch (error) {
      console.error(`State read failed for post ${postId}:`, error);
      // Read failures degrade to a fresh session rather than fake data — the
      // player can still play; nothing is fabricated (SPEC AC-24).
      result = null;
      draft = null;
    }
  }

  // Stage 3.7 — real community stats only; a stats read failure must never
  // break the state endpoint, so the field is simply omitted on failure.
  let daily: StateResponse['daily'];
  if (loggedIn && userId) {
    try {
      daily = await getDailyStats(redis, challenge.id, userId);
    } catch (error) {
      console.warn(`Daily stats read failed for post ${postId}:`, error);
    }
  }

  // Phase D — the signed-in viewer's own PUBLIC username for the identity
  // header, via the documented Devvit API (resolves undefined for logged-out
  // renders). ADDITIVE optional contract field (like `daily` before it): the
  // client treats absence/null as "unresolved" and renders a generic player
  // glyph — nothing breaks when the field is missing. Read failure degrades
  // to null; only the public username is ever exposed, never the user ID.
  let viewerName: string | null = null;
  if (loggedIn) {
    try {
      const name = await reddit.getCurrentUsername();
      viewerName = typeof name === 'string' && name.length > 0 ? name : null;
    } catch (error) {
      console.warn(`Viewer name read failed for post ${postId}:`, error);
      viewerName = null;
    }
  }

  return c.json<StateResponse>({
    type: 'state',
    challenge: toPublic(challenge),
    loggedIn,
    submitted: result !== null,
    result,
    draft,
    day: challengeDay,
    today: todayIso,
    daily,
    viewerName,
  });
});

api.post('/draft', async (c) => {
  const { postId, userId } = context;
  if (!postId) {
    return c.json<ErrorResponse>({ status: 'error', message: 'postId is required' }, 400);
  }
  if (!userId) {
    return c.json<ErrorResponse>(
      { status: 'error', message: 'sign in to Reddit to save progress' },
      401
    );
  }
  const challenge = activeChallenge();
  let body: unknown;
  try {
    body = await c.req.json<DraftRequest>();
  } catch {
    return c.json<ErrorResponse>({ status: 'error', message: 'invalid JSON body' }, 400);
  }
  const v = validateSubmitInput(body, challenge);
  if (!v.ok) {
    return c.json<ErrorResponse>({ status: 'error', message: v.message }, v.status);
  }
  try {
    await saveDraft(redis, challenge.id, userId, v.l, v.u);
    return c.json<DraftResponse>({ type: 'draft', saved: true });
  } catch (error) {
    console.error(`Draft save failed for post ${postId}:`, error);
    return c.json<ErrorResponse>(
      { status: 'error', message: 'progress could not be saved right now' },
      503
    );
  }
});

/**
 * Daily stats for submit responses — best effort only; a stats failure never
 * fails the submission itself (field is omitted instead).
 */
async function dailyStatsSafe(
  challengeId: string,
  userId: string
): Promise<{ players: number; percentile: number | null } | undefined> {
  try {
    return await getDailyStats(redis, challengeId, userId);
  } catch (error) {
    console.warn('Daily stats read failed after submit:', error);
    return undefined;
  }
}

api.post('/submit', async (c) => {
  const { postId, userId } = context;
  if (!postId) {
    return c.json<ErrorResponse>({ status: 'error', message: 'postId is required' }, 400);
  }
  if (!userId) {
    return c.json<ErrorResponse>(
      { status: 'error', message: 'sign in to Reddit to lock an estimate' },
      401
    );
  }
  const challenge = activeChallenge();
  let body: unknown;
  try {
    body = await c.req.json<SubmitRequest>();
  } catch {
    return c.json<ErrorResponse>({ status: 'error', message: 'invalid JSON body' }, 400);
  }
  const v = validateSubmitInput(body, challenge);
  if (!v.ok) {
    return c.json<ErrorResponse>({ status: 'error', message: v.message }, v.status);
  }

  // Idempotency fast path: if this user already finalized, return the stored
  // authoritative record — never score again (SPEC AC-6/7).
  //
  // Phase C: the exact UTC challenge day comes from the post's own postData
  // (the same server-derived stamp /api/state serves) — never from the
  // client. It scopes the leaderboard entry written inside the finalize
  // transaction and is stamped onto the persisted record for exact erasure.
  const challengeDay = resolveChallengeDay(context.postData, challenge.id, utcDayKey());
  try {
    const prior = await getSubmission(redis, challenge.id, userId);
    if (prior) {
      return c.json<SubmitResponse>({
        type: 'submit',
        result: prior,
        alreadySubmitted: true,
        daily: await dailyStatsSafe(challenge.id, userId),
      });
    }

    const record = buildRecord(challenge, v.l, v.u, Date.now());
    const outcome = await submitEstimate(redis, challenge.id, userId, record, challengeDay);
    if (outcome.status === 'duplicate') {
      return c.json<SubmitResponse>({
        type: 'submit',
        result: outcome.record,
        alreadySubmitted: true,
        daily: await dailyStatsSafe(challenge.id, userId),
      });
    }
    if (outcome.status === 'aborted') {
      return c.json<ErrorResponse>(
        { status: 'error', message: 'too much contention — please try again' },
        503
      );
    }
    return c.json<SubmitResponse>({
      type: 'submit',
      result: outcome.record,
      alreadySubmitted: false,
      daily: await dailyStatsSafe(challenge.id, userId),
    });
  } catch (error) {
    console.error(`Submit failed for post ${postId}:`, error);
    return c.json<ErrorResponse>(
      {
        status: 'error',
        message:
          'Rangefinder could not reach its data store. Your estimate was NOT recorded — nothing was scored. Please try again shortly.',
      },
      503
    );
  }
});

/**
 * Self-service deletion (SPEC §4.8): remove every identity-linked key this
 * slice holds for the caller. Identity comes only from the authenticated
 * context; the request body is ignored entirely.
 */
api.post('/erase', async (c) => {
  const { postId, userId } = context;
  if (!postId) {
    return c.json<ErrorResponse>({ status: 'error', message: 'postId is required' }, 400);
  }
  if (!userId) {
    return c.json<ErrorResponse>(
      { status: 'error', message: 'sign in to Reddit to erase your data' },
      401
    );
  }
  const challenge = activeChallenge();
  // Phase C — the board day is resolved from the post (and the stored
  // record's own day stamp, inside eraseUser) so the caller's leaderboard
  // entries are removed together with the rest of their data.
  const challengeDay = resolveChallengeDay(context.postData, challenge.id, utcDayKey());
  try {
    await eraseUser(redis, challenge.id, userId, challengeDay);
    return c.json({ status: 'ok', erased: true });
  } catch (error) {
    console.error(`Erase failed for post ${postId}:`, error);
    return c.json<ErrorResponse>(
      { status: 'error', message: 'erase failed — your data was NOT removed. Please try again.' },
      503
    );
  }
});

/**
 * Phase C — the DAILY COMMUNITY LEADERBOARD for this post's exact challenge
 * day. Identity, challenge and day all come from the authenticated server
 * context (never the query string — a client-supplied day or id would let a
 * request probe arbitrary boards). Every ranking decision happens here: the
 * client receives ranks, resolved public usernames (or neutral fallback
 * labels) and scores only — Reddit user IDs and answer values never appear in
 * the payload. A leaderboard read failure degrades to a structured error the
 * client renders as its error state.
 */
api.get('/leaderboard', async (c) => {
  const { postId, userId } = context;
  if (!postId) {
    return c.json<ErrorResponse>({ status: 'error', message: 'postId is required' }, 400);
  }
  if (!userId) {
    return c.json<ErrorResponse>(
      { status: 'error', message: 'sign in to Reddit to see the standings' },
      401
    );
  }
  const challenge = activeChallenge();
  const challengeDay = resolveChallengeDay(context.postData, challenge.id, utcDayKey());
  if (!challengeDay) {
    // Legacy post whose challenge sits outside the rotation — there is no
    // honest board to show, so none is invented.
    return c.json<ErrorResponse>(
      { status: 'error', message: 'no standings for this challenge' },
      409
    );
  }
  try {
    const data = await fetchDailyLeaderboard(redis, challenge.id, challengeDay, userId);
    if (!data) {
      return c.json<ErrorResponse>(
        { status: 'error', message: 'standings are unavailable right now' },
        503
      );
    }
    const memberIds = new Set<string>([...data.top10.map((e) => e.member)]);
    if (data.viewerOutside) memberIds.add(userId);
    // Board members are stored Reddit user IDs (t2_…); getUserById takes the
    // T2 template-literal type, so non-t2 members (which the finalize path
    // never writes) resolve to null and render as the neutral fallback.
    const names = await resolveNames([...memberIds], (id) =>
      id.startsWith('t2_') ? reddit.getUserById(id as `t2_${string}`) : Promise.resolve(undefined)
    );
    const shaped = shapeLeaderboard(data, userId, names);
    console.log(
      `[rangefinder:leaderboard] post=${postId} challenge=${challenge.id} day=${challengeDay} players=${shaped.total} viewerInTop10=${shaped.entries.some((e) => e.isViewer)}`
    );
    return c.json<LeaderboardResponse>({
      type: 'leaderboard',
      day: challengeDay,
      total: shaped.total,
      entries: shaped.entries,
      viewer: shaped.viewer,
    });
  } catch (error) {
    console.error(`Leaderboard read failed for post ${postId}:`, error);
    return c.json<ErrorResponse>(
      { status: 'error', message: 'standings are unavailable right now' },
      503
    );
  }
});
