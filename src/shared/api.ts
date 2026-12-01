// Shared request/response contracts between the Rangefinder client and server.

export type ChallengePublic = {
  id: string;
  prompt: string;
  unit: string;
  /** Permitted input domain in log10 decades — public, fixed, answer-independent (SPEC §2.8). */
  domain: { a: number; b: number };
  minLabel: string;
  maxLabel: string;
  source: { name: string; url: string };
};

/** Authoritative reveal record. Created server-side only, after a valid submission. */
export type ScoreRecord = {
  l: number;
  u: number;
  W: number;
  S: number;
  caught: boolean;
  answer: number;
  answerLabel: string;
  unit: string;
  /** Sourced explanation shown on the player's own reveal only. */
  explanation: string;
  at: number;
};

export type StateResponse = {
  type: 'state';
  challenge: ChallengePublic;
  loggedIn: boolean;
  submitted: boolean;
  result: ScoreRecord | null;
  draft: { l: number; u: number } | null;
  /**
   * The UTC day THIS post's challenge belongs to (postData.day when present
   * and consistent with the rotation; otherwise inferred for legacy posts;
   * null when unknown). A post is and remains its own day's challenge — the
   * client must stamp this day, never the live clock, so a previous day's
   * post can never masquerade as a fresh daily challenge.
   */
  day: string | null;
  /** The SERVER's current UTC day — the authority for "is this challenge today's". */
  today: string;
  /**
   * Stage 3.7 — REAL community stats only (daily accepted submissions and,
   * once ≥10 exist, the caller's percentile). Omitted on read failure;
   * percentile is null below the visibility threshold.
   */
  daily?: { players: number; percentile: number | null };
  /**
   * Phase D — the signed-in viewer's own PUBLIC username (no u/ prefix) for
   * the identity header, resolved server-side via the documented Devvit API.
   * ADDITIVE optional field: null/absent means unresolved (generic player
   * glyph in the header) — a Reddit user ID is NEVER sent to the client.
   */
  viewerName?: string | null;
};

/**
 * Client-side view of the challenge date, derived once from StateResponse.
 * `stale` = the opened post embeds a challenge that is NOT the server's
 * current day (viewing a previous day's post is legitimate — late players —
 * but the UI must say so).
 */
export type DateStamp = { label: string; stale: boolean };

export type DraftRequest = {
  challengeId: string;
  l: number;
  u: number;
};

export type DraftResponse = {
  type: 'draft';
  saved: boolean;
};

export type SubmitRequest = {
  challengeId: string;
  l: number;
  u: number;
};

export type SubmitResponse = {
  type: 'submit';
  result: ScoreRecord;
  alreadySubmitted: boolean;
  /** Real community stats, refreshed after this submission (may be absent). */
  daily?: { players: number; percentile: number | null };
};

export type ErrorResponse = {
  status: 'error';
  message: string;
};

/**
 * Phase C — daily community leaderboard (server-shaped; the client NEVER
 * receives Reddit user IDs, only resolved public usernames or a neutral
 * fallback label, and never any answer values).
 */
export type LeaderboardEntry = {
  /** Competition rank (equal scores share a rank; no invented tie-breaker). */
  rank: number;
  /**
   * Resolved public Reddit username; null when the account could not be
   * resolved this read (render the entry's fallbackLabel instead).
   */
  name: string | null;
  /** Neutral fallback label (e.g. 'Player #2') — stable per read, no IDs. */
  fallbackLabel: string;
  /** The exact server score (the approved daily total as implemented). */
  score: number;
  /** True when this row is the requesting player's own. */
  isViewer: boolean;
};

export type LeaderboardResponse = {
  type: 'leaderboard';
  /** The exact UTC challenge day this board is scoped to ('YYYY-MM-DD'). */
  day: string;
  /** Total eligible players = accepted submissions on this day's board. */
  total: number;
  /** Top 10, highest score first; equal scores share a rank. */
  entries: LeaderboardEntry[];
  /**
   * The requesting player's own row when they finalized on this board but sit
   * outside the top 10 (inside the top 10 their entry carries isViewer).
   */
  viewer: LeaderboardEntry | null;
};

/** Formats a positive quantity with ≤4 significant digits and thousands separators. */
export function formatQuantity(v: number): string {
  const magnitude = Math.floor(Math.log10(Math.abs(v)));
  const digits = Math.max(0, 4 - magnitude - 1);
  return v.toLocaleString('en-US', {
    maximumFractionDigits: digits,
    minimumFractionDigits: 0,
  });
}
