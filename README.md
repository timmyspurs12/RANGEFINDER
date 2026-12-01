# Rangefinder

**Can your subreddit estimate reality?** A daily Reddit-native estimation game
with a proper scoring rule, built on Reddit's Developer Platform (Devvit Web).
One verified real-world question a day. You don't guess the number — you net
it: set a range on a log scale, and the tighter your net (as long as it
actually catches the truth), the higher you score.

> *Estimate everything. Show your work. Miss honestly.*

## The concept

Every challenge asks for a real, verifiable quantity — a height, a year, a
population, a distance, a price — drawn from a named public source (NASA, a
national census office, the UN, Britannica, a company's own newsroom). You
answer by placing **two handles on a logarithmic slider** spanning the
question's plausible domain. A narrow range scores high **if it catches the
truth**; a wide range is safe but scores little; missing the truth entirely
scores negative. Overconfidence has a cost. Underconfidence has a different
cost. You can't win by hedging to full scale — that's exactly par (0).

The reveal drops the truth onto your slider like a surveyor's pin: where your
window sat, how far the truth fell outside if it did, and the exact score —
computed on the server, always. A spoiler-free share card lets you post your
verdict without leaking the answer to late players. And every locked reading
enters a **daily subreddit leaderboard**: one honest range a day, ranked for
everyone to see.

## How to play

1. **Open a Rangefinder challenge post.** The splash shows today's question,
   the permitted log-scale domain, and how many players are already surveying.
   A link opens the **field manual** — the calibration rules and payoff
   table — any time you want it.
2. **Measure.** Move the two brass handles (drag, nudge ±5%, or arrow keys)
   to net the answer. The live readout shows your interval width in powers of
   ten, your precision tier, and the exact payoff: "+63.9 if you catch it,
   −2.7 if you just miss". A shift window lets you slide the whole range
   without widening it.
3. **Hold to lock in.** The button needs a deliberate ~half-second hold —
   release early and it asks you to tap again, so a slippery thumb can never
   submit by accident. One reading per day: the server scores your range the
   moment it locks.
4. **The reveal.** The truth pin drops onto your slider, your verdict stamps
   in (CAUGHT / MISSED), the score counts up — negative if you missed — and
   the sourced explanation tells you *why* the answer is what it is. If enough
   players have locked in, you also see what percentage of today's field you
   beat.
5. **Leaderboard.** Every locked reading is ranked on the daily board: the
   top three get a podium, your own row is always pinned and highlighted, and
   if you're outside the top ten you get your exact rank anyway. Come back
   tomorrow — a UTC countdown shows when the next challenge drops.

Your estimate is stored server-side: refresh the post and your result is
restored; double-submitting returns your original result, never a new score.

## The scoring, in plain language

Rangefinder scores your interval with a **Winkler-style interval score** —
the same family of proper scoring rules used to evaluate prediction
tournaments and forecasters. Each day's question has a "full scale" R: the
width of the whole permitted slider, measured in powers of ten. Your score is
`S = 100 × (1 − W/R)`, where W is your range's width **plus a penalty** for
every power of ten the truth falls outside your window (×20 per decade of
overshoot on either side). Catch the truth with a window 1/10th the full
scale and you score ~90; use the whole slider and you get exactly 0; miss
badly and W exceeds R, so the score goes negative — uncapped, because a
wrong confident range deserves to cost. It is "proper" in the technical
sense that the score is built so your best strategy is to state your honest
belief: inflating your range to guarantee a catch drives W up, and the
expected score of shading that range is never better than reporting it
truthfully. That's the whole game: an honest range is the optimal play, and
every number shown at the reveal is computed by the server, never the client.

The exact rule, its properness analysis (including why clipping was rejected),
and every golden test vector live in [`SPECIFICATION.md`](./SPECIFICATION.md)
and [`spec/golden_vectors.json`](./spec/golden_vectors.json).

## The daily leaderboard

One reading per player per day, ranked by the approved score of that reading.
The board is deliberately honest by construction:

- **Daily total = the approved score of your locked reading** — no streaks,
  no accumulation, nothing to farm. Equal scores share a rank; negative
  scores are valid and ranked where they land.
- **Top-three podium** with crown/medal treatment, followed by the rest of
  the top ten; **your own row is always pinned and highlighted**, and if
  you're outside the top ten you see your exact rank in the board's tail
  view instead.
- **Names resolve from Reddit** (u/ accounts); accounts that can't be
  resolved render as "Player #N" rather than a fabricated handle. A badge
  shows how many players have locked readings today, and the footer states
  the ranking rules in plain language.
- The percentile on your result card ("Better than 34% of today's players")
  is **hidden until ≥10 real submissions exist** — small-sample statistics
  are never shown.

## Security design: the server is the only authority

- **The answer never ships to the client.** Challenge content lives in
  `src/server/challenge.ts`, a server-only module the bundle cannot import.
  Pre-submission, `/api/state` carries only a public projection (prompt,
  unit, domain, source). The verified answer, the explanation, and the score
  exist solely in the post-submission record. A bundle audit
  (`npm run audit:bundle`) fails the build if any of the 34 answers ever
  appears in `dist/client` — a leak-proofing gate, not a promise we intend to
  test by accident.
- **The client never computes its score.** All scoring runs through one pure
  module (`src/shared/scoring.ts`) invoked **server-side** at submission; the
  browser only ever displays the server's numbers. (The same module powers
  the pre-submission "+X pts" live preview — computed with the truth absent:
  width-only math, identical for every possible answer, and property-tested
  to equal the server's score exactly when there is a catch.)
- **The leaderboard is server-built.** `/api/leaderboard` reads the day's
  scores from the Redis sorted set and resolves display names server-side;
  the client renders what it receives and can't inject ranks, scores, or
  names.
- **Identity comes only from the authenticated Devvit server context**
  (`context.userId`) — never from the request body.
- **One submission per player, atomically.** Finalization runs in a Redis
  `WATCH`/`MULTI`/`EXEC` transaction on a per-user done key: concurrent
  double-submits race, exactly one commits, the loser gets the winner's
  stored result. Retries and replays can never double-score, double-count in
  the daily stats, or vote yourself up the leaderboard twice.
- **Real data or no data.** Community numbers (players today, percentile,
  leaderboard) come from a Redis sorted set written inside that same atomic
  transaction. The percentile is hidden until ≥10 real submissions exist
  ("Be among the first today"), ties count only strictly-lower scores, and
  failed stats reads omit the numbers rather than fabricate them.

## What was tested

All green on the shipped commit; commands in [Development](#development).

| Layer | Test | Status |
| --- | --- | --- |
| Scoring math | 18 golden-vector cases incl. the historical ≈53.4 case, uncapped negatives, boundary rounds (`spec/scoring.test.cjs`) | 18/18 |
| Scoring model proofs | executable reference model reproduces every spec number (`spec/scoring_model.cjs`) | pass |
| Unit suite | server + shared + client: store transactions (abort surfaces, duplicate replays, contention interleavings), record building, daily ZSET atomicity — incl. **aborted finalize applies no stats write**, **duplicate never double counts**, **tie-strict percentile**, **negative-score percentiles** — challenge rotation & content invariants, **leaderboard store**, **preview-equality property test** (500 random intervals: live preview ≡ server score for any catch, \|Δ\| < 1e-12), tiers, slider geometry, daily-post claim lifecycle | 142/142 |
| Redis harness | official `@devvit/test` transactional harness against the live API routes | 8/8 |
| Interaction checks | headless Chromium end-to-end: splash → measuring → hold-to-lock → reveal settles on the **exact** server score (negatives included) → leaderboard overlay renders top-10 + pinned viewer row; **reload-after-submit restores the result with a live countdown, never a fresh game**; **reduced-motion lands instantly with no shake** | 24/24 |
| Bundle audit | 34-answer leak scan of the built client (value + assignment-shape matching) | pass |
| Type/lint | TypeScript strict project build; eslint flat config, zero warnings | 0 errors |
| Compact fit | slider, readouts, and hold-to-lock measured to fit phone-height viewports (360×640-class) with margin, three consecutive instrumented rounds | pass |
| Screenshots | 400px + desktop sets: splash, measuring, caught result, missed result, leaderboard (top-10 and outside) — committed under [`docs/screenshots/`](./docs/screenshots) | committed |

### Verification honesty (read before trusting any claim here)

- The automated tests above exercise **in-memory mocks and the official
  `@devvit/test` harness**. They prove the logic, not the platform: they do
  **not** constitute proof of live Redis behaviour.
- Live Redis verification is performed manually, following
  [`docs/PLAYTEST-RUNBOOK.md`](./docs/PLAYTEST-RUNBOOK.md) — including the
  `[rangefinder:stats]` log lines that make the daily ZSET writes visible and
  the `[rangefinder:dailypost]` lines that make daily posting visible.
- **Live Redis verification is pending maintainer confirmation until the
  playtest has actually been completed.** Nothing in this README claims live
  Redis has been verified, and no claim of live verification should be read
  into any statement above.

## Development

Requires Node ≥ 22.12 (the Devvit backend runtime is Node 22); the current
official quickstart recommends Node 24.18+. The pinned CLI (`@devvit/cli`
0.15.4) itself requires Node ≥ 20.

```bash
npm install
npm run build         # vite client build (dist/client)
npm run test:unit     # 142 unit tests (server + shared + client)
npm run test:spec     # 18 golden-vector scoring cases
npm run test:harness  # 8 @devvit/test harness cases
npm run audit:bundle  # answer-leak scan of dist/client (build first!)
npm test              # all of the above in sequence
npm run lint          # eslint
npm run typecheck     # tsc --build
node tools/ui-interaction-check.mjs   # 24 headless-browser interaction checks (build first!)
```

Webfonts (Instrument Serif, Geist, Geist Mono) are self-hosted via
`@fontsource` npm packages — no runtime CDN requests.

### Playtesting on Reddit

The app is on Reddit's Developer Platform as **`rangefinder-daily`**
(`devvit.json`). For the hackathon it runs in playtest mode — a private
install on a dedicated test subreddit, `r/rangefinder_daily_dev` (under 200
members, the platform's playtest ceiling), where judges and playtesters can
play the real thing end-to-end: challenge post → lock in → reveal →
leaderboard.

```bash
npx devvit upload    # once: registers the app + first version
npx devvit playtest r/rangefinder_daily_dev
```

The full step-by-step, the debug-log checklist, and the results record
template are in [`docs/PLAYTEST-RUNBOOK.md`](./docs/PLAYTEST-RUNBOOK.md).

### Daily posting: duplicate safety over availability

Daily posts are created by one idempotent function shared by the 00:05 UTC
cron, the moderator menu, and app install. A Redis claim tracks each day
through `pre-submit` → `submitting` → `done`, and **every execution carries a
unique owner token**: each claim transition is a WATCH/MULTI/EXEC transaction
that re-verifies the token before writing (the same mechanism the
player-result store uses), so a paused or crashed worker can never overwrite
or release another worker's claim. Once a Reddit submission has been
*attempted*, the outcome is unknowable to any later run, so that state is
**never released automatically** — the system reconciles against the
installation's subreddit (newest-50 listing; a post missing from that limited
window is never treated as proof of non-existence) and adopts a matching post
if one exists. When reconciliation cannot establish the outcome, the day
reports `uncertain`, stays blocked for automatic creation, and a moderator
resolves it with a two-click confirm on the existing menu item (final
reconciliation, then — only if verified absent — a human-authorized
replacement; **the confirm must come from the same moderator who armed the
override**, so concurrent moderators can never trigger a recovery
accidentally). **That override carries a stated risk: if the original Reddit
request was accepted later, the replacement can duplicate it** — the
moderator sees this warning before the second click. This is deliberately
**at-most-once, not exactly-once**: a rare missing daily post recoverable in
seconds is preferred over any automatic duplicate. Even a duplicate post
could not double-count anything: player results and daily stats are keyed by
challenge, not by post. Claim records live 48 hours — strictly longer than
any window in which a route (all of which derive the day from the server
clock) can target that day — so record expiry can never produce a duplicate.

### Daily challenges

There is **no runtime scheduler**. Each challenge post embeds its own
`challengeId` in `postData`; a post's identity never changes after creation
and never disagrees with its client (Stage-2 integrity rule: challenge
identity is independent of publication time). A deterministic UTC-day
rotation (`scheduledChallengeIdFor` in `src/server/challenge.ts`) maps each
UTC day to the next of **34 challenges** — a 34-day cycle with varied
magnitudes: heights (Everest, Burj Khalifa, Angel Falls), years (Apollo 11,
Magna Carta, the iPhone), populations (Australia, Canada, Nigeria, the US
censuses), distances (the Thames, the Great Wall, the marathon), and pinned
historical prices (Model T, original PlayStation, original iPhone). Every
answer is a fixed public figure with a named source; volatile quantities are
deliberately excluded. Each challenge also carries a sourced context line —
the story behind the number — shown only after you've locked in.

## Architecture

- `src/shared/scoring.ts` — the approved formula `S = 100·(1 − W/R)`, pure
  and golden-tested against `spec/golden_vectors.json` (single source for
  server scoring and the width-only preview; also re-exported by the server).
- `src/shared/{preview,dayKey,tiers,shareText,community}.ts` — pure client/
  server-safe logic: answer-independent preview, UTC-day stamps, tier config,
  spoiler-free share text, percentile rule.
- `src/server/challenge.ts` — server-only content (34 challenges + rotation);
  answers never reach the client before a valid submission.
- `src/server/store.ts` — Redis persistence; per-user watched transaction for
  the one-submission guarantee; idempotent finalization; 48 h drafts; daily
  scores ZSET written in the same atomic commit.
- `src/server/leaderboard.ts` — daily leaderboard store: top-10 with shared
  ranks, viewer-row placement, Reddit name resolution with "Player #N"
  fallback, exact-rank tail view.
- `src/server/routes/api.ts` — `/api/state`, `/api/draft`, `/api/submit`,
  `/api/leaderboard`, `/api/erase` (authenticated via Devvit server context;
  identity never accepted from the client).
- `src/server/dailyPost.ts` — idempotent daily-post claim lifecycle shared by
  cron, moderator menu, and install (see above).
- `src/client` — React 19 + Vite; log-scale dual-handle slider; splash →
  measuring → reveal flow with the hold-to-lock confirmation; bottom-tab
  navigation (Play / Result / Leaderboard) after submission; on-demand field
  manual; result screen with server-authoritative numbers only.

### Your data

`POST /api/erase` (Devvit has no user-account-deletion trigger; this is the
documented self-service path) removes your draft, your lock marker, your
submission record, **and your entry in the daily community stats — including
the leaderboard —** for the current challenge. Other participants' records
are unaffected. After erasing you may play again as a fresh participant.

### Roadmap

The leaderboard shipped; the rest of the community layer (streaks, crowd
calibration, score distributions across players) stays specified as
contracts-only proposals in [`docs/community-proposal.md`](./docs/community-proposal.md)
until it can be built with real data or not at all.

## License

Derived from Reddit's official `devvit-template-react` (BSD-3-Clause); see
`.LICENSE-template`.
