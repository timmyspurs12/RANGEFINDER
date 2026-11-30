// Moderator menu fallback (Stage 3.7 daily posting — REVISED per review).
// The devvit.json menu item "Create Rangefinder challenge post" (unchanged)
// routes here; the handler delegates to the SHARED idempotent
// ensureDailyPostForUtcDay() — the exact function the scheduled task calls.
//
// UNCERTAIN-DAY RECOVERY (no new menu items — two-click confirm on the same
// item): when a previous run's outcome cannot be established ('uncertain'),
// the FIRST click arms a 2-minute override and shows instructions; the SECOND
// click (override armed) performs one final reconciliation attempt and, only
// if that fails, clears the retained claim and creates a replacement AS AN
// EXPLICIT HUMAN DECISION. Automatic duplicate creation never happens.
import { Hono } from 'hono';
import type { UiResponse } from '@devvit/web/shared';
import { context } from '@devvit/web/server';
import { utcDayKey } from '../../shared/dayKey';
import {
  armDailyPostOverride,
  ensureDailyPostForUtcDay,
  isDailyPostOverrideArmed,
} from '../core/dailyPost';

export const menu = new Hono();

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

menu.post('/post-create', async (c) => {
  try {
    const utcDay = utcDayKey();
    let result = await ensureDailyPostForUtcDay(utcDay, { reason: 'menu' });
    // If the scheduled run holds a fresh claim, poll briefly for its postId so
    // the moderator is navigated to the post instead of a "wait" toast.
    for (let i = 0; i < 3 && result.status === 'in-progress'; i++) {
      await sleep(1000);
      result = await ensureDailyPostForUtcDay(utcDay, { reason: 'menu' });
    }

    if (result.postId) {
      const suffix =
        result.status === 'created'
          ? ''
          : result.message
            ? ` (already created — navigating to it: ${result.message})`
            : ' (already created — navigating to it)';
      return c.json<UiResponse>(
        {
          navigateTo: `https://reddit.com/r/${context.subredditName}/comments/${result.postId}`,
          showToast: `Rangefinder post for ${utcDay} ready${suffix}`,
        },
        200
      );
    }
    if (result.status === 'in-progress') {
      return c.json<UiResponse>(
        { showToast: 'Post creation is already in progress — open the post in a moment.' },
        200
      );
    }
    if (result.status === 'uncertain') {
      // Identity-bound two-click confirm (audit fix): the confirming click
      // must come from the SAME moderator who armed the override — a
      // concurrent moderator's first click re-shows the warning instead of
      // executing a human-confirmed recovery they never authorised.
      const moderator = context.userId ?? context.username ?? 'unknown';
      const armed = await isDailyPostOverrideArmed(utcDay, { moderator });
      if (!armed) {
        await armDailyPostOverride(utcDay, { moderator });
        // The moderator MUST see the duplicate warning BEFORE the second
        // click (review directive 3): overriding an ambiguous IN-FLIGHT
        // submission can still create a duplicate if the original Reddit
        // request is accepted later.
        return c.json<UiResponse>(
          {
            showToast:
              `Outcome uncertain — a previous run may or may not have created today's post. ` +
              `VERIFY r/${context.subredditName} has no Rangefinder post for ${utcDay}. ` +
              `Tap again within 2 minutes to confirm a replacement. ` +
              `WARNING: if the original request was accepted later, the replacement CAN duplicate it.`,
          },
          200
        );
      }
      // Second click while armed: human-confirmed recovery.
      const resolved = await ensureDailyPostForUtcDay(utcDay, {
        reason: 'menu',
        moderatorOverride: true,
      });
      if (resolved.postId) {
        return c.json<UiResponse>(
          {
            navigateTo: `https://reddit.com/r/${context.subredditName}/comments/${resolved.postId}`,
            showToast:
              resolved.status === 'created'
                ? `Replacement post for ${utcDay} created (moderator-confirmed — if the original appears later, remove one)`
                : `Existing post for ${utcDay} found — navigating to it`,
          },
          200
        );
      }
      return c.json<UiResponse>(
        { showToast: `Recovery did not complete: ${resolved.message ?? resolved.status}` },
        400
      );
    }
    if (result.status === 'unreachable') {
      return c.json<UiResponse>(
        { showToast: `Today’s post record exists but the post is unreachable: ${result.message}` },
        200
      );
    }
    return c.json<UiResponse>(
      { showToast: `Failed to create post: ${result.message ?? result.status}` },
      400
    );
  } catch (error) {
    console.error(`Error creating post: ${error}`);
    return c.json<UiResponse>({ showToast: 'Failed to create post' }, 400);
  }
});
