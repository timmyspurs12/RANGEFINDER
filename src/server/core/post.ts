import { reddit } from '@devvit/web/server';
import { DEFAULT_CHALLENGE_ID } from '../challenge.ts';

/** Narrow submit surface — the ambient client satisfies it; tests inject mocks. */
export type SubmitCustomPostLike = (opts: {
  title: string;
  postData: { challengeId: string; v: number };
}) => Promise<{ id: string }>;

/**
 * Creates the daily interactive post carrying ONLY the challenge id and a
 * version tag in postData — never the answer or anything answer-derived.
 */
export const createPost = async (
  challengeId: string = DEFAULT_CHALLENGE_ID,
  submit: SubmitCustomPostLike = reddit as unknown as SubmitCustomPostLike
) => {
  return await submit({
    title: 'Rangefinder — can you estimate reality?',
    postData: {
      challengeId,
      v: 1,
    },
  });
};
