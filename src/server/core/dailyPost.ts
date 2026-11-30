// Daily-post idempotency (Stage 3.7 daily posting — OWNER-FENCED revision).
//
// One post maximum per subreddit installation and UTC day. BOTH the
// devvit.json-scheduled task (/internal/scheduler/daily-post) and the
// moderator menu fallback (/internal/menu/post-create) call the SAME function:
// ensureDailyPostForUtcDay(). The on-app-install trigger also routes through
// it so an installation never ends up with two different day-X posts.
//
// ============================ CLAIM STATE MACHINE ============================
// Redis key `rf:dailypost:{subredditId}:{utcDay}`, atomic SET(NX) + TTL 48h:
//   1. {phase:'pre-submit', owner}  — claimed; NO submission has been attempted.
//   2. {phase:'submitting', owner}  — written IMMEDIATELY BEFORE the Reddit
//      call via an OWNER-FENCED transaction; from here on the outcome is
//      UNKNOWABLE to any later run (Reddit may have accepted).
//   3. {phase:'done', owner, postId} — resolved; later calls return/verify it.
//
// =========================== OWNER FENCING (audit fix) =======================
// Every execution generates a unique owner token (crypto.randomUUID()). The
// token is stored in the claim at claim time, and EVERY subsequent write to
// the claim — the pre-submit→submitting transition, completion (→done),
// adoption writes, uncertain-state TTL renewal (which additionally requires
// the pre-reconciliation raw snapshot to match exactly when one was
// captured), stale-claim release, and the
// moderator override clear — is executed as a WATCH/MULTI/EXEC transaction
// that re-reads the claim and verifies the OBSERVED owner token and phase
// still match before writing (guarded compare-and-set). Fence verification
// uses the same mechanism the player-result store uses on its per-user string
// keys; verified against the installed typings:
//   • RedisClient.watch(...keys): Promise<TxClientLike>   (types/redis.d.ts:724)
//   • TxClientLike: multi(), set(k, v, {expiration}), del(), expire(), exec(),
//     unwatch() — so verify + write + TTL ride ONE atomic transaction.
//   • Reads happen through the PLAIN client between watch() and multi():
//     the SDK rejects pre-multi reads on the transaction client (verified
//     against @devvit/test v0.15.4 in store.ts — same pattern reused here).
//   • exec() resolves an array (or throws); null/undefined/non-array/EMPTY
//     array = WATCH abort (key changed) — store.ts-verified semantics.
// A fenced writer that loses (claim changed under it) NEVER overwrites,
// NEVER releases, and NEVER submits — it re-reads the current claim and
// responds to that state instead.
//
// RECOVERY RULES (review directives 3–5, first revision):
// • A 'pre-submit' claim older than STALE_MS means the holder died BETWEEN the
//   claim write and the submitting write — no Reddit call was ever made — so
//   this is the ONLY claim state that is automatically released (confirmed
//   pre-submission failure), and even that release is fenced: if the claim
//   changed under the releaser, nothing is deleted.
// • A 'submitting' claim is AMBIGUOUS FOREVER: it is never released
//   automatically and never auto-recreated, regardless of age. Recovery is
//   reconciliation only: the installation's own subreddit is enumerated via
//   reddit.getNewPosts({subredditName}) (identity = context.subredditName,
//   verified from the server context — NOT an app-username convention, which
//   the installed SDK does not expose) and a post whose postData matches BOTH
//   the UTC day and the challenge id is adopted.
// • Reconciliation is BOUNDED: getNewPosts honors ListingFetchOptions
//   {limit, pageSize} and returns at most `limit` NEWEST posts. A post missing
//   from that window is NOT proof Reddit did not create it — a "no match"
//   result therefore RETAINS the uncertain claim; it never triggers creation.
// • If reconciliation cannot establish whether the post exists (enumeration
//   unavailable, failed, truncated without a match), the claim is RETAINED
//   ('uncertain'): the caller gets explicit instructions and the day is
//   blocked for automatic creation. Correctness (never duplicate) over
//   availability; the moderator override (below) is the availability lever.
// • A thrown error from submitCustomPost is NOT treated as a confirmed
//   pre-submission failure (the call may have been accepted and the response
//   lost) — the claim stays 'submitting' and the flow above applies.
//
// ====================== MODERATOR RECOVERY (override) =======================
// The existing menu item runs a two-click confirm (no new menu items):
//   click 1 on an uncertain day: arms an override key
//        rf:dailypost:{subredditId}:{utcDay}:override (TTL 2 min) bound to
//        the clicking moderator's identity, and shows instructions INCLUDING
//        THE DUPLICATE WARNING ("if the original request was in fact
//        accepted later, the replacement can duplicate it — verify r/<sub>
//        first").
//   click 2 (override armed FOR THE SAME MODERATOR):
//        ensureDailyPostForUtcDay(…, moderatorOverride)
//        makes ONE final reconciliation attempt (adopting a found post), and
//        only if that fails clears the retained claim — via a fenced delete —
//        and creates a replacement AS AN EXPLICIT HUMAN DECISION. Logged
//        loudly. Because an in-flight Reddit request can still be accepted
//        AFTER the override, a duplicate remains possible in that window;
//        the moderator confirms this before the second click.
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
// ======================= TTL RETENTION DERIVATION (audit) ====================
// No route can target a past UTC day: scheduler.ts, menu.ts and triggers.ts
// all derive the day from the SERVER CLOCK (utcDayKey() of Date.now()), so a
// delayed scheduler redelivery or a late moderator action still resolves to
// the CURRENT day. Day D's claim can therefore only be read/targeted while
// the clock reads day D — at most ~24h (plus the 00:05 cron offset and any
// clock skew; a skew >5 min would be required to straddle midnight, which is
// a platform fault, not a scheduling guarantee we rely on). The claim TTL of
// 48h strictly exceeds that targeting window, so a claim cannot expire before
// the last possible targeting of its day: expiry can never produce a
// duplicate through any route-reachable path. Uncertain claims are refreshed
// (TTL re-armed) on every encounter, so retention only ever extends.
//
// Legacy note: claims written by earlier revisions ({challengeId, postId, at}
// without phase/owner) are honoured — with a postId they are treated as
// 'done', without one as 'submitting' (conservative). Their owner token is
// undefined; fencing still works because every guard compares the OBSERVED
// owner+phase pair, whatever it is.

import { context, redis, reddit } from '@devvit/web/server';
import { scheduledChallengeIdFor } from '../challenge.ts';
import { createPost } from './post.ts';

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
/** Reconciliation window: the newest N posts of the installation's subreddit. */
export const DAILY_POST_RECONCILE_LIMIT = 50;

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

/** The WATCH/transaction surface of the installed SDK (TxClientLike). */
export interface TxLike {
  multi(): Promise<unknown>;
  set(key: string, value: string, options?: { expiration?: Date }): Promise<unknown>;
  del(key: string): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
  exec(): Promise<unknown>;
  unwatch(): Promise<unknown>;
}

export interface DailyPostDeps {
  redis: {
    get(key: string): Promise<string | undefined>;
    set(
      key: string,
      value: string,
      options?: { nx?: boolean; expiration?: Date }
    ): Promise<unknown>;
    del(key: string): Promise<unknown>;
    /** WATCH — verified: RedisClient.watch(...keys) → TxClientLike. */
    watch(key: string): Promise<TxLike>;
  };
  reddit: {
    submitCustomPost(opts: {
      title: string;
      postData: { challengeId: string; day: string; v: number };
    }): Promise<{ id: string }>;
    getPostById(id: string): Promise<DailyPostLike>;
    /**
     * Subreddit-scoped newest-first listing — verified against the installed
     * SDK (RedditClient.getNewPosts → Listing<Post>, Post.getPostData();
     * ListingFetchOptions {limit, pageSize}). Optional so mocks/harnesses
     * without it degrade to 'uncertain'.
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
  /** Unique token of the execution that (last) wrote this claim version. */
  owner?: string;
};

/**
 * Parses a claim. Returns null for unrecognised shapes. Legacy claims from
 * earlier revisions ({challengeId, postId, at}, no phase/owner) are mapped:
 * with a postId → 'done'; without → 'submitting' (conservative).
 */
function parseClaim(raw: string, day: string): Claim | null {
  try {
    const p = JSON.parse(raw) as Partial<Claim>;
    const at = typeof p.at === 'number' ? p.at : NaN;
    const ch = typeof p.challengeId === 'string' ? p.challengeId : null;
    if (ch === null || Number.isNaN(at)) return null;
    const owner = typeof p.owner === 'string' ? p.owner : undefined;
    if (typeof p.phase === 'string' && ['pre-submit', 'submitting', 'done'].includes(p.phase)) {
      const postId = p.phase === 'done' && typeof p.postId === 'string' ? p.postId : null;
      return { phase: p.phase as ClaimPhase, challengeId: ch, day, postId, at, owner };
    }
    // Legacy shape.
    const legacyPostId = typeof p.postId === 'string' ? p.postId : null;
    return {
      phase: legacyPostId ? 'done' : 'submitting',
      challengeId: ch,
      day,
      postId: legacyPostId,
      at,
      owner: undefined,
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

function newOwnerToken(): string {
  return crypto.randomUUID();
}

/**
 * OWNER-FENCED compare-and-set on the claim key. WATCH the key, re-read it
 * through the plain client (store.ts-verified pattern), and only if the
 * claim still shows the EXPECTED owner token AND phase, run MULTI +
 * write(+TTL) + EXEC atomically. Outcomes:
 *   'committed' — the guarded write applied.
 *   'fenced'    — the claim no longer matches (changed under us): nothing
 *                 was written; the caller must re-read and respond to the
 *                 CURRENT state. Never overwrite, never release.
 *   'aborted'   — WATCH abort (key changed between watch and exec): same
 *                 handling as 'fenced'.
 */
async function fencedClaimWrite(
  deps: DailyPostDeps,
  key: string,
  expect: { owner: string | undefined; phase: ClaimPhase },
  next: Claim | 'DELETE',
  ttlSeconds: number,
  now: number
): Promise<'committed' | 'fenced' | 'aborted'> {
  const tx = await deps.redis.watch(key);
  // Plain-client read between watch() and multi(): the SDK rejects pre-multi
  // reads on the transaction client (store.ts-verified against 0.15.4).
  const raw = await deps.redis.get(key);
  // Day-agnostic parse: the fence compares owner+phase, and the caller
  // already validated challengeId/day before invoking the fence.
  const claim = raw ? parseClaim(raw, '') : null;
  if (!claim || claim.owner !== expect.owner || claim.phase !== expect.phase) {
    await tx.unwatch().catch(() => undefined);
    return 'fenced';
  }
  await tx.multi();
  if (next === 'DELETE') {
    await tx.del(key);
  } else {
    await tx.set(key, JSON.stringify(next), {
      expiration: new Date(now + ttlSeconds * 1000),
    });
  }
  let execResult: unknown;
  try {
    execResult = await tx.exec();
  } catch {
    execResult = null; // SDK may surface abort as a rejection — treat as abort
  }
  if (execResult === null || execResult === undefined || !Array.isArray(execResult) || execResult.length === 0) {
    return 'aborted';
  }
  return 'committed';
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
  'A previous run may or may not have created the post. VERIFY r/{sub} has no Rangefinder post for {day}, then tap “Create Rangefinder challenge post” again within 2 minutes to create a replacement. WARNING: if the original request was in fact accepted later, the replacement CAN duplicate it — verify before confirming.';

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

  for (let attempt = 0; attempt < 3; attempt++) {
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
      const outcome = await resolveExistingClaim(
        deps,
        key,
        claim,
        raw,
        now,
        reason,
        opts.moderatorOverride === true
      );
      if (outcome !== null) return outcome;
      // null = a fenced release succeeded (confirmed pre-submit failure) or
      // the moderator override cleared the claim — loop to claim/create.
      continue;
    }

    // No claim: atomic single-step claim — only ONE concurrent caller wins.
    const owner = newOwnerToken();
    const claim: Claim = {
      phase: 'pre-submit',
      challengeId,
      day: utcDay,
      postId: null,
      at: now,
      owner,
    };
    const setResponse = await deps.redis.set(key, JSON.stringify(claim), {
      nx: true,
      expiration: new Date(now + DAILY_POST_CLAIM_TTL_SECONDS * 1000),
    });
    if (!claimSucceeded(setResponse)) {
      continue; // lost the race — re-read the winner's claim
    }

    // Fenced transition pre-submit → submitting, BEFORE the Reddit call. If
    // the claim changed under us (e.g. this process paused past STALE_MS and
    // another worker released + re-claimed), we must NOT submit.
    const transition = await fencedClaimWrite(
      deps,
      key,
      { owner, phase: 'pre-submit' },
      { ...claim, phase: 'submitting' },
      DAILY_POST_CLAIM_TTL_SECONDS,
      now
    );
    if (transition !== 'committed') {
      console.warn(
        `[rangefinder:dailypost] ${reason}: claim lost before submission (fence ${transition}) — re-reading current state, NOT submitting`
      );
      const current = await resolveCurrentState(deps, key, utcDay, challengeId, now, reason, opts.moderatorOverride === true);
      if (current) return current;
      continue;
    }

    try {
      const post = await createPost(
        { challengeId, day: utcDay },
        deps.reddit.submitCustomPost.bind(deps.reddit)
      );
      // Fenced completion submitting → done. If the claim changed while the
      // Reddit call was in flight (only the moderator override can clear a
      // 'submitting' claim), do NOT overwrite the new state.
      const completion = await fencedClaimWrite(
        deps,
        key,
        { owner, phase: 'submitting' },
        { phase: 'done', challengeId, day: utcDay, postId: post.id, at: now, owner },
        DAILY_POST_CLAIM_TTL_SECONDS,
        now
      );
      if (completion === 'committed') {
        console.log(
          `[rangefinder:dailypost] ${reason} created post ${post.id} for ${utcDay} (challenge ${challengeId}) in ${deps.namespace}`
        );
        return { status: 'created', postId: post.id, challengeId };
      }
      console.warn(
        `[rangefinder:dailypost] ${reason}: claim changed while Reddit accepted post ${post.id} (fence ${completion}) — re-reading; NOTE a moderator override may create a duplicate of ${post.id} (documented)`
      );
      // Try to re-record the outcome only if the key vanished entirely (NX).
      const reRecord = await deps.redis.set(
        key,
        JSON.stringify({ phase: 'done', challengeId, day: utcDay, postId: post.id, at: now, owner }),
        { nx: true, expiration: new Date(now + DAILY_POST_CLAIM_TTL_SECONDS * 1000) }
      );
      if (claimSucceeded(reRecord)) {
        return {
          status: 'created',
          postId: post.id,
          challengeId,
          message: 'claim was cleared mid-flight (moderator override?) — outcome re-recorded',
        };
      }
      const current = await resolveCurrentState(deps, key, utcDay, challengeId, now, reason, opts.moderatorOverride === true);
      if (current) return current;
      return {
        status: 'created',
        postId: post.id,
        challengeId,
        message:
          'created, but the claim changed mid-flight — a moderator override may create a duplicate of this post (documented)',
      };
    } catch (error) {
      // NOT a confirmed pre-submission failure: Reddit may have accepted.
      // The claim STAYS in 'submitting' — never released automatically.
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `[rangefinder:dailypost] ${reason} post creation threw for ${utcDay} (${challengeId}): ${message} — claim RETAINED as uncertain`
      );
      const found = await reconcileDay(deps, utcDay, challengeId, reason);
      if (found.ok && found.postId) {
        const adopt = await fencedClaimWrite(
          deps,
          key,
          { owner, phase: 'submitting' },
          { phase: 'done', challengeId, day: utcDay, postId: found.postId, at: now, owner },
          DAILY_POST_CLAIM_TTL_SECONDS,
          now
        );
        if (adopt === 'committed') {
          return {
            status: 'exists',
            postId: found.postId,
            challengeId,
            message: 'adopted after a failed creation attempt',
          };
        }
        // Fence failed — someone else resolved the claim; report current state.
        const current = await resolveCurrentState(deps, key, utcDay, challengeId, now, reason, false);
        if (current) return current;
      }
      await refreshRetainedClaim(deps, key, utcDay, owner, now);
      return uncertainResult(challengeId, utcDay, deps, `creation failed: ${message}`);
    }
  }

  // All attempts lost the race to a fresh claim.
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
    message: `${detail}. No automatic retry will run. ${help}`,
  };
}

/**
 * One pass of claim handling. Returns a result, or null when a FENCED
 * release/clear succeeded and the caller should loop (claim → create).
 */
async function resolveExistingClaim(
  deps: DailyPostDeps,
  key: string,
  claim: Claim,
  raw: string,
  now: number,
  reason: EnsureOptions['reason'],
  moderatorOverride: boolean
): Promise<DailyPostResult | null> {
  const { challengeId, day, owner } = claim;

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
    // only claim state we release automatically — and even this release is
    // FENCED: if the claim changed under us, nothing is deleted.
    const release = await fencedClaimWrite(
      deps,
      key,
      { owner, phase: 'pre-submit' },
      'DELETE',
      0,
      now
    );
    if (release === 'committed') {
      console.warn(
        `[rangefinder:dailypost] ${reason}: stale pre-submit claim for ${day} (age ${Math.round(age / 1000)}s) — confirmed no submission was attempted; released for retry`
      );
      return null; // loop: fresh claim + create
    }
    console.warn(
      `[rangefinder:dailypost] ${reason}: stale pre-submit release FENCED (${release}) — claim changed under us, re-reading`
    );
    return null; // loop: the next read sees the CURRENT claim and handles it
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
    // Fenced adoption: only if the claim is still this exact submitting
    // claim (same owner token). Never overwrite a claim that changed.
    const adopt = await fencedClaimWrite(
      deps,
      key,
      { owner, phase: 'submitting' },
      { phase: 'done', challengeId, day, postId: found.postId, at: claim.at, owner },
      DAILY_POST_CLAIM_TTL_SECONDS,
      now
    );
    if (adopt === 'committed') {
      return {
        status: 'exists',
        postId: found.postId,
        challengeId,
        message: 'adopted after a crashed creation attempt',
      };
    }
    console.warn(
      `[rangefinder:dailypost] ${reason}: adoption FENCED (${adopt}) — claim changed under us, re-reading`
    );
    return null; // loop: handle the current state
  }
  if (moderatorOverride) {
    // Explicit human decision (two-click confirm): one last reconciliation
    // already failed — clear the retained claim via a FENCED delete and
    // create a replacement. See MODERATOR_HELP for the duplicate warning.
    const clear = await fencedClaimWrite(deps, key, { owner, phase: 'submitting' }, 'DELETE', 0, now);
    if (clear === 'committed') {
      console.warn(
        `[rangefinder:dailypost] ${reason}: MODERATOR OVERRIDE for ${day} (${challengeId}) — uncertain claim cleared, replacement will be created`
      );
      return null; // loop: fresh claim + create
    }
    console.warn(
      `[rangefinder:dailypost] ${reason}: moderator override FENCED (${clear}) — claim changed under us, re-reading`
    );
    return null;
  }
  console.error(
    `[rangefinder:dailypost] ${reason}: uncertain outcome for ${day} (${challengeId}) — reconciliation ${found.detail}; claim RETAINED, no automatic retry`
  );
  await refreshRetainedClaim(deps, key, day, owner, now, raw);
  return uncertainResult(challengeId, day, deps, found.detail);
}

/**
 * Re-read the claim once and respond to its CURRENT state (used after a
 * fenced abort). Returns null when the key is gone.
 */
async function resolveCurrentState(
  deps: DailyPostDeps,
  key: string,
  utcDay: string,
  challengeId: string,
  now: number,
  reason: EnsureOptions['reason'],
  moderatorOverride: boolean
): Promise<DailyPostResult | null> {
  const raw = await deps.redis.get(key);
  if (!raw) return null;
  const claim = parseClaim(raw, utcDay);
  if (!claim || claim.challengeId !== challengeId || claim.day !== utcDay) {
    return uncertainResult(challengeId, utcDay, deps, 'unrecognised claim retained');
  }
  const outcome = await resolveExistingClaim(
    deps,
    key,
    claim,
    raw,
    now,
    reason,
    moderatorOverride
  );
  if (outcome) return outcome;
  // Released by this pass (stale pre-submit) — report in-progress-like state;
  // the NEXT caller will claim and create.
  return {
    status: 'in-progress',
    postId: null,
    challengeId,
    message: 'Previous claim was released during this call; retry to create.',
  };
}

/**
 * Reconcile the day against the installation's subreddit via the verified
 * SDK surface (getNewPosts → Post.getPostData). BOUNDED: the listing returns
 * at most DAILY_POST_RECONCILE_LIMIT newest posts (ListingFetchOptions
 * {limit, pageSize}); a post beyond that window — or lagging the index — is
 * invisible here, so "no match" is NOT proof of non-existence and never
 * triggers creation. A match requires BOTH the UTC day and the challenge id
 * (challenge ids recur every 34 days).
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
      limit: DAILY_POST_RECONCILE_LIMIT,
      pageSize: DAILY_POST_RECONCILE_LIMIT,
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
    // Worked, no match within the LIMITED window — still NOT proof of
    // non-existence; callers retain the uncertain claim regardless.
    return {
      ok: true,
      postId: null,
      detail: `enumerated ${posts.length} newest posts (limit ${DAILY_POST_RECONCILE_LIMIT}), no match — absence is not proof`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, postId: null, detail: `enumeration failed: ${message}` };
  }
}

/**
 * Re-arm the TTL on a retained uncertain claim — an ATOMIC WATCH/MULTI/EXEC
 * compare-and-set. (Audit fix: this previously used an ordinary SET, which
 * had two unsafe paths — restoring a pre-reconciliation `expectedRaw` snapshot
 * after another worker replaced the claim during the async reconciliation,
 * and a GET→SET TOCTOU window in the no-snapshot creation-failure path.)
 *
 * Sequence (all-or-nothing; NO ordinary-SET fallback anywhere):
 *   1. WATCH the claim key.
 *   2. Read the current value through the PLAIN client (store-verified
 *      pattern: the SDK rejects pre-multi reads on the transaction client).
 *   3. Key missing → nothing to refresh; return without writing.
 *   4. When `expectedRaw` is provided, the current raw value must equal it
 *      EXACTLY — a stale snapshot is never restored over a newer claim.
 *   5. Parse the current value: require phase === 'submitting' AND
 *      owner === expectedOwner — a resolved/adopted/foreign claim is never
 *      clobbered.
 *   6. MULTI, then SET the SAME current raw value with expiration
 *      now + DAILY_POST_CLAIM_TTL_SECONDS (byte-identical write: legacy
 *      claims keep their shape; only the TTL changes).
 *   7. EXEC.
 *   8. null | undefined | non-array | empty EXEC result = aborted WATCH —
 *      the claim changed between WATCH and EXEC; return without writing.
 *   9. Mismatch paths and teardown use best-effort UNWATCH; the whole body
 *      stays inside the existing best-effort try/catch — a refresh failure
 *      must never overwrite a claim (worst case: retention is simply not
 *      extended, and the 48h TTL still bounds it).
 */
async function refreshRetainedClaim(
  deps: DailyPostDeps,
  key: string,
  utcDay: string,
  expectedOwner: string | undefined,
  now: number,
  expectedRaw?: string
): Promise<void> {
  try {
    const tx = await deps.redis.watch(key);
    // Plain-client read between WATCH and MULTI (verified dailyPost/store
    // pattern; also the value EXEC's snapshot check is measured against).
    const raw = await deps.redis.get(key);
    if (raw === undefined || raw.length === 0) {
      await tx.unwatch().catch(() => undefined); // best-effort teardown
      return; // gone (TTL) — nothing to refresh
    }
    if (expectedRaw !== undefined && raw !== expectedRaw) {
      // The claim was replaced (e.g. during the async reconciliation that
      // produced this uncertain outcome) — never restore the stale snapshot.
      await tx.unwatch().catch(() => undefined);
      return;
    }
    const claim = parseClaim(raw, utcDay);
    if (!claim || claim.phase !== 'submitting' || claim.owner !== expectedOwner) {
      // Resolved (done/unreachable), adopted, or a foreign owner's claim —
      // do not clobber.
      await tx.unwatch().catch(() => undefined);
      return;
    }
    await tx.multi();
    await tx.set(key, raw, {
      expiration: new Date(now + DAILY_POST_CLAIM_TTL_SECONDS * 1000),
    });
    let execResult: unknown;
    try {
      execResult = await tx.exec();
    } catch {
      execResult = null; // SDK may surface abort as a rejection — treat as abort
    }
    if (
      execResult === null ||
      execResult === undefined ||
      !Array.isArray(execResult) ||
      execResult.length === 0
    ) {
      // WATCH abort: the claim changed between WATCH and EXEC. No fallback
      // write of any kind — the current claim stands untouched.
      return;
    }
    // Committed: the same raw value now carries the refreshed TTL.
  } catch {
    // Refresh is best-effort (unchanged behaviour): a failure here never
    // overwrites a claim; the 48h TTL still bounds retention.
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

/**
 * Arms the two-click moderator override for a SPECIFIC moderator (menu
 * recovery path). AUDIT FIX: the override is identity-bound — the stored
 * value is the arming moderator's identity — so a concurrent moderator's
 * first click can never be consumed as another moderator's confirming
 * second click (previously the flag was installation-wide and ANY click
 * while armed executed the human-confirmed recovery). NX: a second arming
 * attempt while one is live cannot steal the window.
 */
export async function armDailyPostOverride(
  utcDay: string,
  opts: { deps?: DailyPostDeps; now?: number; moderator: string }
): Promise<void> {
  const deps = opts.deps ?? defaultDeps();
  const now = opts.now ?? Date.now();
  await deps.redis.set(dailyPostOverrideKey(deps.namespace, utcDay), opts.moderator, {
    nx: true,
    expiration: new Date(now + DAILY_POST_OVERRIDE_TTL_SECONDS * 1000),
  });
}

/**
 * True when the override for the day is armed FOR THIS MODERATOR (their own
 * first click). A different moderator sees the warning again instead of
 * unknowingly triggering the override.
 */
export async function isDailyPostOverrideArmed(
  utcDay: string,
  opts: { deps?: DailyPostDeps; moderator: string }
): Promise<boolean> {
  const deps = opts.deps ?? defaultDeps();
  const raw = await deps.redis.get(dailyPostOverrideKey(deps.namespace, utcDay));
  return raw === opts.moderator;
}

export { createPost };
