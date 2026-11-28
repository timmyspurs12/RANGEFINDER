// Moderator menu fallback (Stage 3.7 phase B refactor).
// The devvit.json menu item "Create Rangefinder challenge post" (unchanged)
// routes here; the handler now delegates to the SHARED idempotent
// ensureDailyPostForUtcDay() — the exact function the scheduled task calls —
// so a moderator action can never create a second post for a day that the
// scheduler (or another moderator) already covered.
import { Hono } from 'hono';
import type { UiResponse } from '@devvit/web/shared';
import { context } from '@devvit/web/server';
import { utcDayKey } from '../../shared/dayKey';
import { ensureDailyPostForUtcDay } from '../core/dailyPost';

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
