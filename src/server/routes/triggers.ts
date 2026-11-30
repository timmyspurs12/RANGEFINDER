// Install trigger (Stage 3.7 daily posting — audit revision).
// Routes app installation through the SHARED idempotent
// ensureDailyPostForUtcDay(), so the install-day post is the day's scheduled
// challenge and can never collide with the scheduled task or a moderator.
//
// AUDIT FIX (ordering): the request body is parsed — tolerantly — BEFORE the
// side effect. The previous order ran ensureDailyPostForUtcDay() first and
// parsed afterwards, so a malformed/missing body threw INSIDE the catch and
// answered "Failed to create challenge post" AFTER the post had already been
// created (or the day's claim resolved). The SDK contract is
// OnAppInstallRequest = AppInstall & { type: 'AppInstall' }
// (@devvit/shared/types/triggers.d.ts), a typed JSON body; parsing is still
// guarded because a truthful response must never depend on the body being
// well-formed, and the trigger type is used for LOGGING only.
import { Hono } from 'hono';
import type { OnAppInstallRequest, TriggerResponse } from '@devvit/web/shared';
import { context } from '@devvit/web/server';
import { utcDayKey } from '../../shared/dayKey.ts';
import { ensureDailyPostForUtcDay } from '../core/dailyPost.ts';
import type { DailyPostResult } from '../core/dailyPost.ts';

export const triggers = new Hono();

/**
 * The install flow, factored for deterministic unit tests: parse FIRST, then
 * the idempotent side effect, then a truthful response. `parseBody` returns
 * the parsed trigger type, or null when the body is absent/unparseable —
 * a parse failure must NOT reach the side effect and must NOT be reported
 * as a failed post creation when nothing was attempted.
 */
export type InstallFlowInput = {
  utcDay: string;
  subredditName: string;
  parseBody: () => Promise<{ type?: string } | null>;
  ensure: (
    utcDay: string,
    opts?: { reason?: 'install' }
  ) => Promise<DailyPostResult>;
};

export async function runInstallFlow(
  input: InstallFlowInput
): Promise<{ status: number; body: TriggerResponse }> {
  // 1. Parse the request body FIRST — before any side effect. Tolerant:
  // OnAppInstallRequest's `type` is logging-only, so a malformed body never
  // fails the flow here; it simply carries no type.
  const parsed = await input.parseBody().catch(() => null);
  const typeSuffix =
    parsed && typeof parsed.type === 'string' ? `, trigger: ${parsed.type}` : '';

  // 2. Side effect (shared, idempotent, owner-fenced).
  const result = await input.ensure(input.utcDay, { reason: 'install' });

  // 3. Truthful response.
  if (result.postId) {
    return {
      status: 200,
      body: {
        status: 'success',
        message: `Rangefinder challenge post ${result.status === 'created' ? 'created' : 'already present'} in r/${input.subredditName} (id ${result.postId}, challenge ${result.challengeId}${typeSuffix})`,
      },
    };
  }
  if (result.status === 'uncertain') {
    return {
      status: 400,
      body: {
        status: 'error',
        message: `Install-day post outcome UNCERTAIN for ${input.utcDay} (${result.message}). Use the moderator menu item to recover — no automatic retry will run.`,
      },
    };
  }
  return {
    status: 400,
    body: {
      status: 'error',
      message: `Challenge post not created for ${input.utcDay}: ${result.message ?? result.status}`,
    },
  };
}

triggers.post('/on-app-install', async (c) => {
  try {
    const outcome = await runInstallFlow({
      utcDay: utcDayKey(),
      subredditName: context.subredditName,
      // Tolerant parse: absent/invalid body → null (never throws upward).
      parseBody: async () => {
        try {
          const body = await c.req.json<OnAppInstallRequest>();
          return body && typeof body === 'object' ? { type: body.type } : null;
        } catch {
          return null;
        }
      },
      ensure: ensureDailyPostForUtcDay,
    });
    return c.json<TriggerResponse>(outcome.body, outcome.status as 200 | 400);
  } catch (error) {
    // Safety net for failures OUTSIDE the flow (e.g. response serialization).
    // With parse-first ordering this can no longer misreport a completed
    // creation: ensure() itself surfaces its outcome through the flow.
    console.error(`Error creating post on install: ${error}`);
    return c.json<TriggerResponse>(
      { status: 'error', message: 'Failed to create challenge post' },
      400
    );
  }
});
