// Scheduled daily post (Stage 3.7 phase B). Registered in devvit.json:
//
//   "scheduler": {
//     "tasks": {
//       "daily-post": { "endpoint": "/internal/scheduler/daily-post", "cron": "5 0 * * *" }
//     }
//   }
//
// The platform POSTs a TaskRequest {name, data} (per @devvit/scheduler
// typings) to this endpoint at 00:05 UTC every day. The canonical UTC day is
// computed from the server clock at execution time — the request body is
// parsed for logging only and is NEVER trusted for the day or the challenge.
// Idempotency lives in ensureDailyPostForUtcDay(): repeated deliveries,
// crashes and racing moderator actions can never create a second post.
import { Hono } from 'hono';
import { utcDayKey } from '../../shared/dayKey';
import { ensureDailyPostForUtcDay } from '../core/dailyPost';

export const scheduler = new Hono();

scheduler.post('/daily-post', async (c) => {
  // Log-only parse of the TaskRequest body (never trusted for scheduling input).
  let bodyName = 'unknown';
  try {
    const body = await c.req.json<{ name?: string }>();
    bodyName = typeof body?.name === 'string' ? body.name : 'unknown';
  } catch {
    // no/invalid body — the scheduled task contract does not require one
  }

  const utcDay = utcDayKey();
  console.log(
    `[rangefinder:dailypost] scheduler task "${bodyName}" firing for UTC day ${utcDay}`
  );

  try {
    const result = await ensureDailyPostForUtcDay(utcDay, { reason: 'scheduler' });
    const logLine =
      `[rangefinder:dailypost] scheduler outcome for ${utcDay}: ${result.status}` +
      (result.postId ? ` post=${result.postId}` : '') +
      ` challenge=${result.challengeId}` +
      (result.message ? ` (${result.message})` : '');
    if (result.status === 'uncertain') {
      // Surface loudly: the day is blocked for automatic creation until a
      // moderator performs the two-click recovery (see runbook §D3).
      console.error(`[rangefinder:dailypost] UNCERTAIN DAY ${utcDay} — MODERATOR RECOVERY REQUIRED: ${logLine}`);
    } else {
      console.log(logLine);
    }
    // TaskResponse is currently an empty object per the typings.
    return c.json({}, 200);
  } catch (error) {
    console.error(`[rangefinder:dailypost] unexpected scheduler failure:`, error);
    // HTTP choice, audited 2026-11-28: the official Scheduler documentation
    // (developers.reddit.com/docs/capabilities/server/scheduler) documents the
    // cron format, the TaskRequest body and a 200 response, but NOT any retry
    // behaviour for failed tasks — so NO retry guarantee is relied upon here.
    // A 500 is safe under either semantics (with retries: this endpoint is
    // idempotent via the owner-fenced claim; without: recovery proceeds
    // through the claim state machine, the next day's cron run and the
    // moderator menu — none of which depend on a retry).
    return c.json({}, 500);
  }
});
