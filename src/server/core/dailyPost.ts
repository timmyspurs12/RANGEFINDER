// Daily-post idempotency (Stage 3.7 daily posting — REVISED per review).
//
// One post maximum per subreddit installation and UTC day. BOTH the
// devvit.json-scheduled task (/internal/scheduler/daily-post) and the
// moderator menu fallback (/internal/menu/post-create) call the SAME function:
// ensureDailyPostForUtcDay(). The on-app-install trigger also routes through
// it so an installation never ends up with two different day-X posts.
//
// ============================ CLAIM STATE MACHINE ============================
// Redis key `rf:dailypost:{subredditId}:{utcDay}`, atomic SET(NX) + TTL 48h:
//   1. {phase:'pre-submit', …}  — claimed; NO submission has been attempted.
//   2. {phase:'submitting', …}  — written IMMEDIATELY BEFORE the Reddit call;
//                                 from here on the outcome is UNKNOWABLE to
//                                 any later run (Reddit may have accepted).
//   3. {phase:'done', postId}   — resolved; later calls return/verify it.
//
// RECOVERY RULES (review directives 3–5):
// • A 'pre-submit' claim older than STALE_MS means the holder died BETWEEN the
//   claim write and the submitting write — no Reddit call was ever made — so
//   this is the ONLY claim state that is automatically released (confirmed
//   pre-submission failure). Releasing it is safe and keeps the day available.
// • A 'submitting' claim is AMBIGUOUS FOREVER: it is never released
//   automatically and never auto-recreated, regardless of age. Recovery is
//   reconciliation only: the installation's own subreddit is enumerated via
//   reddit.getNewPosts({subredditName}) (identity = context.subredditName,
//   verified from the server context — NOT an app-username convention, which
//   the installed SDK does not expose) and a post whose postData matches BOTH
//   the UTC day and the challenge id is adopted.
// • If reconciliation cannot establish whether the post exists (enumeration
//   unavailable, failed, or found no match — absence in a listing is NOT
//   proof of non-existence), the claim is RETAINED ('uncertain'): the caller
//   gets explicit instructions and the day is blocked for automatic creation.
//   This is deliberate: correctness (never duplicate) over availability.
//   The moderator override (below) is the availability lever.
// • A thrown error from submitCustomPost is NOT treated as a confirmed
//   pre-submission failure (the call may have been accepted and the response
//   lost) — the claim stays 'submitting' and the flow above applies.
//
// ====================== MODERATOR RECOVERY (override) =======================
// The existing menu item runs a two-click confirm (no new menu items):
//   click 1 on an uncertain day: arms an override key
//        rf:dailypost:{subredditId}:{utcDay}:override (TTL 2 min) and shows
//        instructions ("verify r/<sub> has no post for <date>, then tap
//        again within 2 minutes").
//   click 2 (override armed): ensureDailyPostForUtcDay(…, moderatorOverride)
//        makes ONE final reconciliation attempt (adopting a found post), and
//        only if that fails clears the retained claim and creates a
//        replacement AS AN EXPLICIT HUMAN DECISION. Logged loudly.
//
// ================= AT-MOST-ONCE vs AVAILABILITY TRADE-OFF ====================
// Without adoption success, this system is AT-MOST-ONCE: after an ambiguous
// crash the day stays blocked (uncertain) until a moderator override or the
// day rolls over. We consider a missing daily post recoverable by a human in
// seconds, while a duplicate post would be visible, confusing, and would
// split the day's community — hence the asymmetry. The blocked state is
// always loudly logged and surfaced in the moderator menu with instructions.
// Even in the worst case (a duplicate somehow appears), player results are
// keyed by challenge:{id} — NOT by post — so scores, the daily ZSET, and
// idempotency can never double-count across duplicate posts.
//
// Legacy note: claims written by the previous revision
// ({challengeId, postId, at} without a phase) are honoured — with a postId
// they are treated as 'done', without one as 'submitting' (conservative).

import { context, redis, reddit } from '@devvit/web/server';
import { scheduledChallengeIdFor } from '../challenge.ts';
import { createPost } from './post.ts';

export { DAILY_POST_TITLE } from './post.ts';

/** Claim TTL: covers the day plus a manual retry window (2 days). */
export const DAILY_POST_CLAIM_TTL_SECONDS = 48 * 3600;
/** Override (second-click confirm) window for the moderator recovery. */
export const DAILY_POST_OVERRIDE_TTL_SECONDS = 120;
/**
 * Age after which a 'pre-submit' claim is treated as a confirmed
 * pre-submission failure (holder died before any Reddit call). Long enough
 * that a merely slow run is never interrupted.
 */
export const DAILY_POST_STALE_MS = 15 * 60 * 1000;

export type DailyPostStatus =
  | 'created' // this call submitted the post
  | 'exists' // a post for the day already exists (created earlier)
  | 'in-progress' // another run holds a fresh claim; no postId yet
  | 'uncertain' // a previous run may or may not have created the post; retained
  | 'unreachable' // a recorded postId exists but Reddit cannot serve it
  | 'invalid-day'; // utcDay argument malformed

export type DailyPostResult = {
  status: DailyPostStatus;
  /** The day's post id when known (null while in-progress/uncertain). */
  postId: string | null;
  /** The challenge scheduled for the day (empty for invalid-day). */
  challengeId: string;
  message?: string;
};

export type DailyPostLike = {
  id: string;
  getPostData(): Promise<{ challengeId?: unknown; day?: unknown } | undefined>;
};

export interface DailyPostDeps {
  redis: {
    get(key: string): Promise<string | undefined>;
    set(
      key: string,
      value: string,
      options?: { nx?: boolean; expiration?: Date }
    ): Promise<unknown>;
    del(key: string): Promise<unknown>;
  };
  reddit: {
    submitCustomPost(opts: {
      title: string;
      postData: { challengeId: string; day: string; v: number };
    }): Promise<{ id: string }>;
    getPostById(id: string): Promise<DailyPostLike>;
    /**
     * Subreddit-scoped newest-first listing — verified against the installed
     * SDK (RedditClient.getNewPosts → Listing<Post>, Post.getPostData()).
     * Optional so mocks/harnesses without it degrade to 'uncertain'.
     */
    getNewPosts?(opts: {
      subredditName?: string;
      limit?: number;
      pageSize?: number;
    }): { all(): Promise<DailyPostLike[]> };
  };
  /** Installation namespace for the claim key (subreddit id preferred). */
  namespace: string;
  /** Verified identity for reconciliation: the installation's subreddit. */
  subredditName: string;
}

/** Production deps from the ambient Devvit server clients. */
function defaultDeps(): DailyPostDeps {
  return {
    redis,
    reddit: reddit as unknown as DailyPostDeps['reddit'],
    namespace: context.subredditId || context.subredditName || 'unknown',
    subredditName: context.subredditName,
  };
}

type ClaimPhase = 'pre-submit' | 'submitting' | 'done';
type Claim = {
  phase: ClaimPhase;
  challengeId: string;
  day: string;
  postId: string | null;
  at: number;
};

/**
 * Parses a claim. Returns null for unrecognised shapes. Legacy claims from
 * the previous revision ({challengeId, postId, at}, no phase) are mapped:
 * with a postId → 'done'; without → 'submitting' (conservative).
 */
function parseClaim(raw: string, day: string): Claim | null {
  try {
    const p = JSON.parse(raw) as Partial<Claim> & { postId?: unknown };
    const at = typeof p.at === 'number' ? p.at : NaN;
    const ch = typeof p.challengeId === 'string' ? p.challengeId : null;
    if (ch === null || Number.isNaN(at)) return null;
    if (typeof p.phase === 'string' && ['pre-submit', 'submitting', 'done'].includes(p.phase)) {
      const postId =
        p.phase === 'done' && typeof p.postId === 'string' ? p.postId : null;
      return { phase: p.phase as ClaimPhase, challengeId: ch, day, postId, at };
    }
    // Legacy shape.
    const legacyPostId = typeof p.postId === 'string' ? p.postId : null;
    return {
      phase: legacyPostId ? 'done' : 'submitting',
      challengeId: ch,
      day,
      postId: legacyPostId,
      at,
    };
  } catch {
    return null;
  }
}

export function dailyPostClaimKey(namespace: string, utcDay: string): string {
  return `rf:dailypost:${namespace}:${utcDay}`;
}

export function dailyPostOverrideKey(namespace: string, utcDay: string): string {
  return `rf:dailypost:${namespace}:${utcDay}:override`;
}

/** The production Redis client resolves SET NX to 'OK' or an empty result. */
function claimSucceeded(setResponse: unknown): boolean {
  return setResponse === 'OK' || setResponse === true || setResponse === 1;
}

export type EnsureOptions = {
  /** Why the call was made — logging only; never affects the outcome. */
  reason?: 'scheduler' | 'menu' | 'install';
  now?: number;
  deps?: DailyPostDeps;
  /**
   * Moderator-authorized override (armed via the two-click confirm in
   * menu.ts): allows clearing a RETAINED uncertain claim after one final
   * reconciliation attempt. Never set by the scheduler path.
   */
  moderatorOverride?: boolean;
};

const MODERATOR_HELP =
  'Verify r/{sub} has no Rangefinder post for {day}, then tap “Create Rangefinder challenge post” again within 2 minutes to create a replacement.';

/**
 * Ensure exactly one Rangefinder challenge post exists for `utcDay`
 * (format YYYY-MM-DD, UTC). Returns the existing post when one is recorded;
 * creates one only when no live claim or recorded post stands in the way;
 * reports 'uncertain' (and creates NOTHING) when a previous run's outcome
 * cannot be established.
 */
export async function ensureDailyPostForUtcDay(
  utcDay: string,
  opts: EnsureOptions = {}
): Promise<DailyPostResult> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(utcDay)) {
    return {
      status: 'invalid-day',
      postId: null,
      challengeId: '',
      message: `utcDay must be YYYY-MM-DD (UTC), got ${JSON.stringify(utcDay)}`,
    };
  }
  const deps = opts.deps ?? defaultDeps();
  const now = opts.now ?? Date.now();
  const challengeId = scheduledChallengeIdFor(utcDay);
  const key = dailyPostClaimKey(deps.namespace, utcDay);
  const reason = opts.reason ?? 'scheduler';

  for (let attempt = 0; attempt < 2; attempt++) {
    const raw = await deps.redis.get(key);
    if (typeof raw === 'string' && raw.length > 0) {
      const claim = parseClaim(raw, utcDay);
      if (!claim || claim.challengeId !== challengeId || claim.day !== utcDay) {
        // Unrecognised or mismatched claim: it MIGHT be an ambiguous claim
        // from a crashed/older writer — never released automatically.
        console.warn(
          `[rangefinder:dailypost] ${reason}: unrecognised claim at ${key} (${raw.slice(0, 120)}) — retained`
        );
        return uncertainResult(challengeId, utcDay, deps, 'unrecognised claim retained');
      }
      const outcome = await handleExistingClaim(
        deps,
        key,
        claim,
        now,
        reason,
        opts.moderatorOverride === true
      );
      if (outcome !== null) return outcome;
      // null = a confirmed pre-submission claim was released (or the
      // moderator override cleared an uncertain one) — loop to claim/create.
      continue;
    }

    // No claim: atomic single-step claim — only ONE concurrent caller wins.
    const claim: Claim = {
      phase: 'pre-submit',
      challengeId,
      day: utcDay,
      postId: null,
      at: now,
    };
    const setResponse = await deps.redis.set(key, JSON.stringify(claim), {
      nx: true,
      expiration: new Date(now + DAILY_POST_CLAIM_TTL_SECONDS * 1000),
    });
    if (!claimSucceeded(setResponse)) {
      continue; // lost the race — re-read the winner's claim once
    }

    // Mark the ambiguous phase BEFORE the Reddit call: from here the outcome
    // is unknowable to later runs (crash = 'submitting' claim retained).
    await deps.redis.set(
      key,
      JSON.stringify({ ...claim, phase: 'submitting' } satisfies Claim),
      { expiration: new Date(now + DAILY_POST_CLAIM_TTL_SECONDS * 1000) }
    );
    try {
      const post = await createPost({ challengeId, day: utcDay }, deps.reddit.submitCustomPost.bind(deps.reddit));
      await deps.redis.set(
        key,
        JSON.stringify({
          phase: 'done',
          challengeId,
          day: utcDay,
          postId: post.id,
          at: now,
        } satisfies Claim),
        { expiration: new Date(now + DAILY_POST_CLAIM_TTL_SECONDS * 1000) }
      );
      console.log(
        `[rangefinder:dailypost] ${reason} created post ${post.id} for ${utcDay} (challenge ${challengeId}) in ${deps.namespace}`
      );
      return { status: 'created', postId: post.id, challengeId };
    } catch (error) {
      // NOT a confirmed pre-submission failure: Reddit may have accepted.
      // The claim STAYS in 'submitting' — never released automatically.
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `[rangefinder:dailypost] ${reason} post creation threw for ${utcDay} (${challengeId}): ${message} — claim RETAINED as uncertain`
      );
      const found = await reconcileDay(deps, utcDay, challengeId, reason);
      if (found.ok && found.postId) {
        await deps.redis.set(
          key,
          JSON.stringify({
            phase: 'done',
            challengeId,
            day: utcDay,
            postId: found.postId,
            at: now,
          } satisfies Claim),
          { expiration: new Date(now + DAILY_POST_CLAIM_TTL_SECONDS * 1000) }
        );
        return {
          status: 'exists',
          postId: found.postId,
          challengeId,
          message: 'adopted after a failed creation attempt',
        };
      }
      await refreshRetainedClaim(deps, key, utcDay, now);
      return uncertainResult(challengeId, utcDay, deps, `creation failed: ${message}`);
    }
  }

  // Both attempts lost the race to a fresh claim.
  return {
    status: 'in-progress',
    postId: null,
    challengeId,
    message: 'Another run is creating today’s post; retry shortly to retrieve it.',
  };
}

function uncertainResult(
  challengeId: string,
  utcDay: string,
  deps: DailyPostDeps,
  detail: string
): DailyPostResult {
  const help = MODERATOR_HELP.replace('{sub}', deps.subredditName).replace('{day}', utcDay);
  return {
    status: 'uncertain',
    postId: null,
    challengeId,
    message: `${detail}. A previous run may or may not have created the post — no automatic retry will run. ${help}`,
  };
}

/** Returns a result, or null when the caller should loop (claim released). */
async function handleExistingClaim(
  deps: DailyPostDeps,
  key: string,
  claim: Claim,
  now: number,
  reason: EnsureOptions['reason'],
  moderatorOverride: boolean
): Promise<DailyPostResult | null> {
  const { challengeId, day } = claim;

  if (claim.phase === 'done' || claim.postId) {
    return verifyRecordedPost(deps, claim.postId!, challengeId);
  }

  if (claim.phase === 'pre-submit') {
    const age = now - claim.at;
    if (age < DAILY_POST_STALE_MS) {
      return {
        status: 'in-progress',
        postId: null,
        challengeId,
        message: 'Post creation is already in progress.',
      };
    }
    // CONFIRMED pre-submission failure: the holder died between the claim
    // write and the submitting write — no Reddit call was ever made. The
    // only claim state we release automatically.
    console.warn(
      `[rangefinder:dailypost] ${reason}: stale pre-submit claim for ${day} (age ${Math.round(age / 1000)}s) — confirmed no submission was attempted; releasing for retry`
    );
    await deps.redis.del(key).catch(() => undefined);
    return null;
  }

  // phase === 'submitting': AMBIGUOUS at any age — Reddit may have accepted.
  const age = now - claim.at;
  if (age < DAILY_POST_STALE_MS) {
    // Holder may still be awaiting Reddit; do not reconcile yet.
    return {
      status: 'in-progress',
      postId: null,
      challengeId,
      message: 'Post creation is already in progress.',
    };
  }
  const found = await reconcileDay(deps, day, challengeId, reason);
  if (found.ok && found.postId) {
    await deps.redis.set(
      key,
      JSON.stringify({
        phase: 'done',
        challengeId,
        day,
        postId: found.postId,
        at: claim.at,
      } satisfies Claim),
      { expiration: new Date(now + DAILY_POST_CLAIM_TTL_SECONDS * 1000) }
    );
    return {
      status: 'exists',
      postId: found.postId,
      challengeId,
      message: 'adopted after a crashed creation attempt',
    };
  }
  if (moderatorOverride) {
    // Explicit human decision (two-click confirm): one last reconciliation
    // already failed — clear the retained claim and create a replacement.
    console.warn(
      `[rangefinder:dailypost] ${reason}: MODERATOR OVERRIDE for ${day} (${challengeId}) — uncertain claim cleared, replacement will be created`
    );
    await deps.redis.del(key).catch(() => undefined);
    return null;
  }
  console.error(
    `[rangefinder:dailypost] ${reason}: uncertain outcome for ${day} (${challengeId}) — reconciliation ${found.detail}; claim RETAINED, no automatic retry`
  );
  await refreshRetainedClaim(deps, key, day, now);
  return uncertainResult(challengeId, day, deps, found.detail);
}

/**
 * Reconcile the day against the installation's subreddit via the verified
 * SDK surface (getNewPosts → Post.getPostData). A match requires BOTH the
 * UTC day and the challenge id (challenge ids recur every 34 days).
 */
type ReconcileOutcome = { ok: boolean; postId: string | null; detail: string };

async function reconcileDay(
  deps: DailyPostDeps,
  utcDay: string,
  challengeId: string,
  reason: EnsureOptions['reason']
): Promise<ReconcileOutcome> {
  if (!deps.reddit.getNewPosts) {
    return { ok: false, postId: null, detail: 'enumeration API unavailable in this client' };
  }
  try {
    const listing = await deps.reddit.getNewPosts({
      subredditName: deps.subredditName,
      limit: 50,
      pageSize: 50,
    });
    const posts = await listing.all();
    for (const post of posts) {
      const data = await post.getPostData().catch(() => undefined);
      if (data && data.day === utcDay && data.challengeId === challengeId) {
        console.log(
          `[rangefinder:dailypost] ${reason}: reconciled ${utcDay} to existing post ${post.id} (challenge ${challengeId})`
        );
        return { ok: true, postId: post.id, detail: 'found matching post' };
      }
    }
    // Worked, no match — still NOT proof of non-existence (listing lag,
    // page window); callers retain the uncertain claim regardless.
    return {
      ok: true,
      postId: null,
      detail: `enumerated ${posts.length} recent posts, no match`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, postId: null, detail: `enumeration failed: ${message}` };
  }
}

/** Re-arm the TTL on a retained uncertain claim (sliding 48h retention). */
async function refreshRetainedClaim(
  deps: DailyPostDeps,
  key: string,
  utcDay: string,
  now: number
): Promise<void> {
  try {
    const raw = await deps.redis.get(key);
    if (!raw) return; // gone (TTL) — nothing to refresh
    const claim = parseClaim(raw, utcDay);
    if (!claim || claim.phase !== 'submitting') return; // resolved meanwhile
    await deps.redis.set(key, raw, {
      expiration: new Date(now + DAILY_POST_CLAIM_TTL_SECONDS * 1000),
    });
  } catch {
    // Refresh is best-effort; the 48h TTL still bounds retention.
  }
}

/** Reconcile a recorded postId against Reddit (supported API: getPostById). */
async function verifyRecordedPost(
  deps: DailyPostDeps,
  postId: string,
  challengeId: string
): Promise<DailyPostResult> {
  try {
    const post = await deps.reddit.getPostById(postId);
    if (!post || typeof post.id !== 'string') throw new Error('malformed post response');
    return { status: 'exists', postId, challengeId };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[rangefinder:dailypost] recorded post ${postId} is unreachable (${message}) — NOT recreating automatically`
    );
    return {
      status: 'unreachable',
      postId,
      challengeId,
      message:
        'Today’s post record exists but the post is unreachable (deleted or removed). No replacement was created; investigate manually.',
    };
  }
}

/** Arms the two-click moderator override (menu recovery path). */
export async function armDailyPostOverride(
  utcDay: string,
  opts: { deps?: DailyPostDeps; now?: number } = {}
): Promise<void> {
  const deps = opts.deps ?? defaultDeps();
  const now = opts.now ?? Date.now();
  await deps.redis.set(dailyPostOverrideKey(deps.namespace, utcDay), '1', {
    nx: true,
    expiration: new Date(now + DAILY_POST_OVERRIDE_TTL_SECONDS * 1000),
  });
}

/** True when a moderator override is currently armed for the day. */
export async function isDailyPostOverrideArmed(
  utcDay: string,
  opts: { deps?: DailyPostDeps } = {}
): Promise<boolean> {
  const deps = opts.deps ?? defaultDeps();
  const raw = await deps.redis.get(dailyPostOverrideKey(deps.namespace, utcDay));
  return raw === '1';
}

export { createPost };
