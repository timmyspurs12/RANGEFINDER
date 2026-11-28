import { Hono } from 'hono';
import type { OnAppInstallRequest, TriggerResponse } from '@devvit/web/shared';
import { context } from '@devvit/web/server';
import { utcDayKey } from '../../shared/dayKey';
import { ensureDailyPostForUtcDay } from '../core/dailyPost';

export const triggers = new Hono();

// Stage 3.7 phase B: installation also routes through the SHARED idempotent
// ensureDailyPostForUtcDay(), so the install-day post is the day's scheduled
// challenge and can never collide with the scheduled task or a moderator.
triggers.post('/on-app-install', async (c) => {
  try {
    const utcDay = utcDayKey();
    const result = await ensureDailyPostForUtcDay(utcDay, { reason: 'install' });
    const input = await c.req.json<OnAppInstallRequest>();
    if (result.postId) {
      return c.json<TriggerResponse>(
        {
          status: 'success',
          message: `Rangefinder challenge post ${result.status === 'created' ? 'created' : 'already present'} in r/${context.subredditName} (id ${result.postId}, challenge ${result.challengeId}, trigger: ${input.type})`,
        },
        200
      );
    }
    if (result.status === 'uncertain') {
      return c.json<TriggerResponse>(
        {
          status: 'error',
          message: `Install-day post outcome UNCERTAIN for ${utcDay} (${result.message}). Use the moderator menu item to recover — no automatic retry will run.`,
        },
        400
      );
    }
    return c.json<TriggerResponse>(
      {
        status: 'error',
        message: `Challenge post not created for ${utcDay}: ${result.message ?? result.status}`,
      },
      400
    );
  } catch (error) {
    console.error(`Error creating post on install: ${error}`);
    return c.json<TriggerResponse>(
      { status: 'error', message: 'Failed to create challenge post' },
      400
    );
  }
});
