import { reddit } from '@devvit/web/server';

export const DAILY_POST_TITLE = 'Rangefinder — can you estimate reality?';

/** Narrow submit surface — the ambient client satisfies it; tests inject mocks. */
export type SubmitCustomPostLike = (opts: {
  title: string;
  postData: { challengeId: string; day: string; v: number };
}) => Promise<{ id: string }>;

/**
 * Creates the daily interactive post. postData carries ONLY public,
 * answer-independent values: the challenge id, the UTC day (used by
 * crash-window reconciliation to disambiguate recurring challenge ids across
 * the 34-day rotation) and a version tag — never the answer or anything
 * answer-derived.
 */
export const createPost = async (
  opts: { challengeId: string; day: string },
  submit: SubmitCustomPostLike = reddit as unknown as SubmitCustomPostLike
) => {
  return await submit({
    title: DAILY_POST_TITLE,
    postData: {
      challengeId: opts.challengeId,
      day: opts.day,
      v: 1,
    },
  });
};
