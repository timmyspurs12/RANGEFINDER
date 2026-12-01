// Store integration tests against a faithful in-memory Redis mock.
//
// HONEST SCOPE NOTE: this suite exercises the store logic (per-user watched
// transactions, idempotent finalization, draft lifecycle) against a mock with
// Redis WATCH/MULTI/EXEC abort semantics. It is NOT a live-Redis test and does
// not substitute for the Reddit playtest milestone. @devvit/test (the official
// harness with real transactional Redis) was evaluated separately — see
// docs/milestone-3-report.md for its status in this environment.
//
// Run: npm run test:unit

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getDailyStats,
  getDraft,
  getSubmission,
  saveDraft,
  submitEstimate,
  eraseUser,
  draftKey,
  doneKey,
  leaderboardScoresKey,
  scoresKey,
  subsKey,
} from './store.ts';
import type { RfRedisClient, RfTx, SubmissionRecordJson } from './store.ts';

/** In-memory Redis with WATCH/MULTI/EXEC abort semantics. */
class MockRedis implements RfRedisClient {
  strings = new Map<string, string>();
  hashes = new Map<string, Map<string, string>>();
  expiries = new Map<string, number>();
  // ---- deterministic-interleaving test controls ---------------------------
  /** How a losing (aborted) exec surfaces, mirroring plausible SDK surfaces. */
  abortSurface: 'null' | 'emptyArray' | 'throw' = 'null';
  /** When true, exec throws unconditionally before applying anything. */
  failExec = false;
  /** Each exec shifts one gate off this queue and awaits it first (pausing a request mid-commit). */
  execGates: Array<Promise<void>> = [];
  /** Operation log for asserting interleavings (watch/get/exec markers). */
  log: string[] = [];
  /** The most recent transaction's queued ops (shared array object with exec). */
  protected lastTxQueue: Array<() => void> | null = null;

  async get(key: string): Promise<string | undefined> {
    this.log.push(`get ${key}`);
    return this.strings.get(key);
  }
  async set(key: string, value: string): Promise<unknown> {
    this.strings.set(key, value);
    return 'OK';
  }
  async del(key: string): Promise<unknown> {
    this.strings.delete(key);
    this.hashes.delete(key);
    return 1;
  }
  async expire(key: string, seconds: number): Promise<unknown> {
    this.expiries.set(key, seconds);
    return 1;
  }
  async hSet(key: string, value: Record<string, string>): Promise<unknown> {
    let h = this.hashes.get(key);
    if (!h) {
      h = new Map();
      this.hashes.set(key, h);
    }
    for (const [f, v] of Object.entries(value)) h.set(f, v);
    return h.size;
  }
  async hDel(key: string, fields: string[]): Promise<unknown> {
    const h = this.hashes.get(key);
    if (!h) return 0;
    let removed = 0;
    for (const f of fields) {
      if (h.delete(f)) removed++;
    }
    return removed;
  }
  async hGetAll(key: string): Promise<Record<string, string>> {
    const h = this.hashes.get(key);
    if (!h) return {};
    return Object.fromEntries(h.entries());
  }
  async watch(key: string): Promise<RfTx> {
    this.log.push(`watch ${key}`);
    const self = this; // eslint-disable-line @typescript-eslint/no-this-alias -- closure capture for exec abort check
    const snapshot = self.strings.get(key);
    const queue: Array<() => void> = [];
    this.lastTxQueue = queue;
    const tx: RfTx = {
      async get(k: string) {
        return self.strings.get(k);
      },
      async set(k: string, v: string) {
        queue.push(() => void self.strings.set(k, v));
        return tx;
      },
      async del(k: string) {
        queue.push(() => void self.strings.delete(k));
        return tx;
      },
      async expire(k: string, s: number) {
        queue.push(() => void self.expiries.set(k, s));
        return tx;
      },
      async hSet(k: string, v: Record<string, string>) {
        queue.push(() => {
          void self.hSet(k, v);
        });
        return tx;
      },
      async multi() {
        return undefined;
      },
      async exec(): Promise<unknown> {
        const gate = self.execGates.shift();
        if (gate) {
          self.log.push('exec GATED');
          await gate;
        }
        if (self.failExec) {
          self.log.push('exec ERROR');
          throw new Error('exec failed — simulated commit-time error');
        }
        // Abort if the watched key changed since WATCH: nothing queued applies.
        if (self.strings.get(key) !== snapshot) {
          self.log.push('exec ABORT');
          if (self.abortSurface === 'throw') {
            throw new Error('EXEC aborted: watched key changed');
          }
          return self.abortSurface === 'emptyArray' ? [] : null;
        }
        for (const op of queue) op();
        self.log.push('exec COMMIT');
        return queue.map(() => 'OK');
      },
      async unwatch() {
        return 'OK';
      },
    };
    return tx;
  }
}

const makeRecord = (at: number): SubmissionRecordJson => ({
  l: 4.0,
  u: 5.0,
  W: 1.0,
  S: 75,
  caught: true,
  answer: 40075,
  answerLabel: '40,075',
  unit: 'km',
  at,
});

const CH = 'earth-circumference-v1';
const USER = 't2_tester';

test('successful submission stores done marker, record, and clears the draft', async () => {
  const r = new MockRedis();
  await saveDraft(r, CH, USER, 3.5, 4.5);
  const rec = makeRecord(1000);
  const outcome = await submitEstimate(r, CH, USER, rec);
  assert.equal(outcome.status, 'stored');
  assert.ok(await r.get(doneKey(CH, USER)));
  const stored = await getSubmission(r, CH, USER);
  assert.deepEqual(stored, rec);
  assert.equal(await getDraft(r, CH, USER), null);
  assert.equal(r.expiries.get(doneKey(CH, USER)), 35 * 24 * 3600);
});

test('duplicate submission returns the stored record and writes nothing new', async () => {
  const r = new MockRedis();
  const rec = makeRecord(1000);
  await submitEstimate(r, CH, USER, rec);
  const before = JSON.stringify(await r.hGetAll(subsKey(CH)));
  const replay = makeRecord(9999); // different payload — must be ignored
  const outcome = await submitEstimate(r, CH, USER, replay);
  assert.equal(outcome.status, 'duplicate');
  if (outcome.status === 'duplicate') {
    assert.deepEqual(outcome.record, rec); // the ORIGINAL accepted record
  }
  const after = JSON.stringify(await r.hGetAll(subsKey(CH)));
  assert.equal(after, before);
});

test('simultaneous duplicate submissions: loser aborts, then idempotently returns the winner', async () => {
  const r = new MockRedis();
  const recA = makeRecord(1000);
  const recB = makeRecord(2000);

  // Deterministic interleaving of two concurrent requests from the SAME user:
  // A watches and reads (empty); B fully commits; A's exec must abort; A's
  // retry observes the done marker and returns B's record untouched.
  const txA = await r.watch(doneKey(CH, USER));
  const seenByA = await txA.get(doneKey(CH, USER));
  assert.equal(seenByA, undefined);

  const outcomeB = await submitEstimate(r, CH, USER, recB);
  assert.equal(outcomeB.status, 'stored');

  await txA.multi();
  await txA.set(doneKey(CH, USER), String(recA.at));
  await txA.hSet(subsKey(CH), { [USER]: JSON.stringify(recA) });
  const execA = await txA.exec();
  assert.equal(execA, null, 'A must abort — the watched key changed');

  const retryA = await submitEstimate(r, CH, USER, recA);
  assert.equal(retryA.status, 'duplicate');
  if (retryA.status === 'duplicate') {
    assert.equal(retryA.record.at, recB.at); // B's record is the accepted one
  }
  const subs = await r.hGetAll(subsKey(CH));
  assert.equal(Object.keys(subs).length, 1, 'exactly one aggregate record');
});

test('different users never contend: both submissions store independently', async () => {
  const r = new MockRedis();
  const o1 = await submitEstimate(r, CH, 't2_alice', makeRecord(1000));
  const o2 = await submitEstimate(r, CH, 't2_bob', makeRecord(2000));
  assert.equal(o1.status, 'stored');
  assert.equal(o2.status, 'stored');
  const subs = await r.hGetAll(subsKey(CH));
  assert.equal(Object.keys(subs).length, 2);
});

test('redis failure propagates — a failed write is never reported as success', async () => {
  const failing: RfRedisClient = {
    async get() {
      throw new Error('redis down');
    },
    async set() {
      throw new Error('redis down');
    },
    async del() {
      throw new Error('redis down');
    },
    async expire() {
      throw new Error('redis down');
    },
    async hSet() {
      throw new Error('redis down');
    },
    async hGetAll() {
      throw new Error('redis down');
    },
    async watch() {
      throw new Error('redis down');
    },
  };
  await assert.rejects(
    () => submitEstimate(failing, CH, USER, makeRecord(1000)),
    /redis down/
  );
  await assert.rejects(() => getSubmission(failing, CH, USER), /redis down/);
  // The route layer converts this into HTTP 503 — see routes/api.ts.
});

test('drafts: round-trip, corruption tolerance, and per-user isolation', async () => {
  const r = new MockRedis();
  await saveDraft(r, CH, 't2_a', 3.1, 4.2);
  await saveDraft(r, CH, 't2_b', 4.3, 5.4);
  assert.deepEqual(await getDraft(r, CH, 't2_a'), { l: 3.1, u: 4.2 });
  assert.deepEqual(await getDraft(r, CH, 't2_b'), { l: 4.3, u: 5.4 });
  assert.equal(r.expiries.get(draftKey(CH, 't2_a')), 48 * 3600);
  await r.set(draftKey(CH, 't2_c'), '{not json');
  assert.equal(await getDraft(r, CH, 't2_c'), null);
});

test('eraseUser removes every identity-linked key for the caller and touches nobody else', async () => {
  const db = new MockRedis();
  const rec1 = { l: 4.0, u: 5.0, W: 1.0, S: 75, caught: true, answer: 40075, answerLabel: '40,075', unit: 'km', explanation: 'x', at: 1 };
  const rec2 = { ...rec1, at: 2 };
  await submitEstimate(db, 'earth-circumference-v1', 't2_a', rec1);
  await submitEstimate(db, 'earth-circumference-v1', 't2_b', rec2);
  await saveDraft(db, 'earth-circumference-v1', 't2_a', 3.9, 4.4);

  await eraseUser(db, 'earth-circumference-v1', 't2_a');

  assert.equal(await getSubmission(db, 'earth-circumference-v1', 't2_a'), null);
  assert.equal(await getDraft(db, 'earth-circumference-v1', 't2_a'), null);
  assert.equal(await db.get(doneKey('earth-circumference-v1', 't2_a')), undefined);
  // other users untouched
  const subs = await db.hGetAll(subsKey('earth-circumference-v1'));
  assert.deepEqual(Object.keys(subs), ['t2_b']);
  assert.ok(await getSubmission(db, 'earth-circumference-v1', 't2_b'));

  // idempotent: erasing again is a no-op
  await eraseUser(db, 'earth-circumference-v1', 't2_a');
  assert.deepEqual(await db.hGetAll(subsKey('earth-circumference-v1')), { t2_b: JSON.stringify(rec2) });
});

// ---------------------------------------------------------------------------
// Stage 3.1 audit: deterministic concurrency regressions (docs/redis-transaction-audit.md).
// These tests run against the in-repo transactional mock — they prove the
// STORE LOGIC, not production Redis semantics. The official @devvit/test
// harness cannot exercise abort paths (its RedisMock never compares watched
// keys) and is therefore deliberately not used here.
// ---------------------------------------------------------------------------

const fullRecord = (at: number, l = 4.0, u = 5.0): SubmissionRecordJson => ({
  l,
  u,
  W: 1.0,
  S: 75,
  caught: true,
  answer: 40075,
  answerLabel: '40,075',
  unit: 'km',
  explanation: 'test',
  at,
});

/** Yields until the mock log contains the marker (bounded, test-only liveness). */
async function untilLog(db: MockRedis, marker: string): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (db.log.includes(marker)) return;
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error(`mock never reached "${marker}"; log=${JSON.stringify(db.log)}`);
}

test('audit: same-user concurrent requests — both pass the check, exactly one commits, loser returns the original', async () => {
  const db = new MockRedis();
  const recA = fullRecord(111, 4.0, 5.0);
  const recB = fullRecord(222, 4.2, 4.8);
  const done = doneKey(CH, 't2_race');

  // 1. Request A begins: parks inside its first exec (post-WATCH, post-check).
  let releaseA!: () => void;
  db.execGates.push(
    new Promise<void>((resolve) => {
      releaseA = resolve;
    })
  );
  const promiseA = submitEstimate(db, CH, 't2_race', recA);
  await untilLog(db, 'exec GATED');

  // 2. Request B begins BEFORE A finishes.
  // 3. Both reached the completion check and both saw "not submitted":
  const outcomeB = await submitEstimate(db, CH, 't2_race', recB);
  assert.equal(outcomeB.status, 'stored');
  const checkReads = db.log.filter((e) => e === `get ${done}`).length;
  assert.ok(checkReads >= 2, `both requests must read the done key (log: ${JSON.stringify(db.log)})`);
  assert.ok(db.log.indexOf('exec COMMIT') > db.log.lastIndexOf(`get ${done}`) - 1);

  // 4. Both attempted to submit; 5. B finished first — now let A finish:
  releaseA();
  const outcomeA = await promiseA;

  // A's first EXEC must abort (watched key changed), its retry must observe
  // B's committed state and return the ORIGINAL accepted record:
  assert.equal(outcomeA.status, 'duplicate');
  if (outcomeA.status === 'duplicate') {
    assert.deepEqual(outcomeA.record, recB);
    assert.equal(outcomeA.record.at, recB.at);
  }
  assert.ok(db.log.includes('exec ABORT'), `A must abort (log: ${JSON.stringify(db.log)})`);

  // The invariant: exactly one committed submission per user per challenge —
  // B's record preserved untouched, never overwritten by A:
  const subs = await db.hGetAll(subsKey(CH));
  assert.deepEqual(Object.keys(subs), ['t2_race']);
  assert.deepEqual(JSON.parse(subs['t2_race']), recB);
  assert.equal(await db.get(done), '222');
});

test('audit: abort surfaced as an EMPTY exec array is detected — loser is never told "stored"', async () => {
  // Regression for the Stage 3.1 defect: installed TxClient.exec can only
  // resolve an array (or throw) — the pre-audit code checked only
  // null/undefined, so an empty-array abort would have been misreported as a
  // successful store. The store always queues ≥1 command, so [] ⇒ did not run.
  const db = new MockRedis();
  db.abortSurface = 'emptyArray';
  const recA = fullRecord(111);
  const recB = fullRecord(222);

  let releaseA!: () => void;
  db.execGates.push(
    new Promise<void>((resolve) => {
      releaseA = resolve;
    })
  );
  const promiseA = submitEstimate(db, CH, 't2_arr', recA);
  await untilLog(db, 'exec GATED');

  const outcomeB = await submitEstimate(db, CH, 't2_arr', recB);
  assert.equal(outcomeB.status, 'stored');

  releaseA();
  const outcomeA = await promiseA;
  assert.equal(outcomeA.status, 'duplicate', 'empty-array abort must retry into the duplicate path');
  if (outcomeA.status === 'duplicate') assert.deepEqual(outcomeA.record, recB);

  const subs = await db.hGetAll(subsKey(CH));
  assert.deepEqual(JSON.parse(subs['t2_arr']), recB);
});

test('audit: error during commit — no partial state, outcome aborted (route would answer 503)', async () => {
  const db = new MockRedis();
  db.failExec = true;
  await saveDraft(db, CH, 't2_err', 4.0, 4.9);
  const outcome = await submitEstimate(db, CH, 't2_err', fullRecord(1000));
  assert.equal(outcome.status, 'aborted');
  // Nothing was applied — the failed commit must never leave a half-write:
  assert.equal(await db.get(doneKey(CH, 't2_err')), undefined);
  assert.deepEqual(await db.hGetAll(subsKey(CH)), {});
  assert.deepEqual(await getDraft(db, CH, 't2_err'), { l: 4.0, u: 4.9 });
});

test('audit: erase followed by a fresh submission works (user can play again)', async () => {
  const db = new MockRedis();
  const rec1 = fullRecord(1000);
  await submitEstimate(db, CH, 't2_fresh', rec1);
  assert.equal((await getSubmission(db, CH, 't2_fresh'))?.at, 1000);

  await eraseUser(db, CH, 't2_fresh');

  const rec2 = fullRecord(2000, 3.9, 4.7);
  const outcome = await submitEstimate(db, CH, 't2_fresh', rec2);
  assert.equal(outcome.status, 'stored');
  if (outcome.status === 'stored') assert.deepEqual(outcome.record, rec2);
  assert.deepEqual(await getSubmission(db, CH, 't2_fresh'), rec2);
  const subs = await db.hGetAll(subsKey(CH));
  assert.equal(Object.keys(subs).length, 1);
});

// ---- Stage 3.7 Round 2: daily-scores sorted set ---------------------------
// Same honest scope as above: mock semantics, not live Redis. The base
// MockRedis deliberately has NO zset support — every existing test passing
// against it is itself the proof that the store degrades gracefully when the
// client cannot write sorted sets (e.g. the @devvit/test RedisMock).

/** MockRedis + a faithful ZADD/ZREM/ZCARD/ZRANK with exec-abort semantics. */
class MockRedisWithZSets extends MockRedis {
  /** key → (member → score); ZADD overwrites, exactly like Redis. */
  zsets = new Map<string, Map<string, number>>();
  zAddCalls = 0;

  override async watch(key: string): Promise<RfTx> {
    const tx = await super.watch(key);
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- same closure capture as the base mock
    const self = this;
    const queue = this.lastTxQueue;
    if (!queue) throw new Error('mock wiring: transaction queue missing');
    return Object.assign(tx, {
      async zAdd(k: string, ...members: { member: string; score: number }[]) {
        self.zAddCalls += members.length;
        queue.push(() => {
          let z = self.zsets.get(k);
          if (!z) {
            z = new Map();
            self.zsets.set(k, z);
          }
          for (const m of members) z.set(m.member, m.score);
        });
        return tx;
      },
    });
  }

  async zRem(key: string, members: string[]): Promise<unknown> {
    const z = this.zsets.get(key);
    if (!z) return 0;
    let removed = 0;
    for (const m of members) if (z.delete(m)) removed++;
    return removed;
  }

  async zCard(key: string): Promise<number> {
    return this.zsets.get(key)?.size ?? 0;
  }

  async zScore(key: string, member: string): Promise<number | undefined> {
    return this.zsets.get(key)?.get(member);
  }

  /** Only `by: 'score'` supported — mirrors ZRANGE -inf '(<score>' semantics. */
  async zRange(
    key: string,
    start: number | string,
    stop: number | string,
    options?: { by: 'score' }
  ): Promise<{ member: string; score: number }[]> {
    if (!options || options.by !== 'score') {
      throw new Error('mock: only zRange byScore is implemented');
    }
    const lo = parseScoreBound(start, Number.NEGATIVE_INFINITY);
    const hi = parseScoreBound(stop, Number.POSITIVE_INFINITY);
    const z = this.zsets.get(key);
    if (!z) return [];
    return [...z.entries()]
      .filter(([m, sc]) => {
        void m;
        return (lo.exclusive ? sc > lo.value : sc >= lo.value) && (hi.exclusive ? sc < hi.value : sc <= hi.value);
      })
      .sort((a, b) => a[1] - b[1])
      .map(([member, score]) => ({ member, score }));
  }
}

function parseScoreBound(bound: number | string, infinite: number): { value: number; exclusive: boolean } {
  if (typeof bound === 'number') return { value: bound, exclusive: false };
  if (bound === '-inf') return { value: Number.NEGATIVE_INFINITY, exclusive: false };
  if (bound === '+inf') return { value: Number.POSITIVE_INFINITY, exclusive: false };
  if (bound.startsWith('(')) return { value: Number(bound.slice(1)), exclusive: true };
  return { value: Number(bound), exclusive: false };
}

const makeRec = (S: number, at: number): SubmissionRecordJson => ({ ...makeRecord(at), S });

test('daily ZSET: first accepted submission writes the score exactly once', async () => {
  const r = new MockRedisWithZSets();
  const outcome = await submitEstimate(r, CH, USER, makeRec(75, 1000));
  assert.equal(outcome.status, 'stored');
  assert.equal(r.zAddCalls, 1);
  const z = r.zsets.get(scoresKey(CH));
  assert.ok(z, 'scores key exists');
  assert.equal(z.get(USER), 75); // the exact server S, verbatim
  assert.equal(r.expiries.get(scoresKey(CH)), 35 * 24 * 3600);

  // A duplicate replay must never double count.
  const replay = await submitEstimate(r, CH, USER, makeRec(99, 9999));
  assert.equal(replay.status, 'duplicate');
  assert.equal(r.zAddCalls, 1);
  assert.equal(await r.zCard(scoresKey(CH)), 1);
  assert.equal(r.zsets.get(scoresKey(CH))!.get(USER), 75); // original score stands
});

test('daily ZSET: aborted finalize applies no zAdd — atomic with acceptance', async () => {
  const r = new MockRedisWithZSets();
  const tx = await r.watch(doneKey(CH, USER));
  assert.equal(await tx.get(doneKey(CH, USER)), undefined);
  // Another request for the SAME user fully commits first.
  const winner = await submitEstimate(r, CH, USER, makeRec(75, 1000));
  assert.equal(winner.status, 'stored');
  // The losing transaction queues a stale zAdd — exec must abort and drop it.
  await tx.multi();
  await tx.zAdd?.(scoresKey(CH), { member: USER, score: 1 });
  await tx.set(doneKey(CH, USER), '9999');
  await tx.exec();
  assert.ok(r.log.includes('exec ABORT'), 'loser aborted');
  assert.equal(await r.zCard(scoresKey(CH)), 1); // only the winner's write
  assert.equal(r.zsets.get(scoresKey(CH))!.get(USER), 75); // stale score 1 never applied
});

test('daily ZSET: different users land as separate members with their own scores', async () => {
  const r = new MockRedisWithZSets();
  await submitEstimate(r, CH, 't2_a', makeRec(40, 1000));
  await submitEstimate(r, CH, 't2_b', makeRec(92, 1001));
  const z = r.zsets.get(scoresKey(CH))!;
  assert.equal(z.size, 2);
  assert.equal(z.get('t2_a'), 40);
  assert.equal(z.get('t2_b'), 92);
});

test('store finalizes fine without zset support (degradation path)', async () => {
  const r = new MockRedis(); // base mock: no zAdd/zRem at all
  const outcome = await submitEstimate(r, CH, USER, makeRecord(1000));
  assert.equal(outcome.status, 'stored');
  assert.ok(await getSubmission(r, CH, USER));
});

test('getDailyStats: count always real; percentile only at ≥10 players', async () => {
  const r = new MockRedisWithZSets();
  assert.deepEqual(await getDailyStats(r, CH, USER), { players: 0, percentile: null });

  // Nine other players — below the threshold, percentile stays hidden.
  for (let i = 0; i < 9; i++) {
    await submitEstimate(r, CH, `t2_p${i}`, makeRec(10 + i * 10, 1000 + i));
  }
  assert.deepEqual(await getDailyStats(r, CH, 't2_p0'), { players: 9, percentile: null });

  // USER's 75 lands as the 10th submission — exactly at the threshold.
  await submitEstimate(r, CH, USER, makeRec(75, 2000));
  const stats = await getDailyStats(r, CH, USER);
  // strictly lower than 75: 10..90 minus 90? no — scores are 10,20,...,90 and 75;
  // lower than 75: 10,20,30,40,50,60,70 → 7 of 10
  assert.equal(stats.players, 10);
  assert.equal(stats.percentile, Math.round((7 / 10) * 100));

  // Erasing one player drops the count to 9 → hidden again for everyone.
  await eraseUser(r, CH, 't2_p0');
  assert.deepEqual(await getDailyStats(r, CH, USER), { players: 9, percentile: null });
});

test('getDailyStats: caller without a submission gets the count but no percentile', async () => {
  const r = new MockRedisWithZSets();
  for (let i = 0; i < 12; i++) {
    await submitEstimate(r, CH, `t2_q${i}`, makeRec(50 + i, 1000 + i));
  }
  const stats = await getDailyStats(r, CH, 't2_nobody');
  assert.equal(stats.players, 12);
  assert.equal(stats.percentile, null);
});

test('percentile ties: equal scores never count each other as beaten', async () => {
  const r = new MockRedisWithZSets();
  const scores: Array<[string, number]> = [
    ['t2_a', 40],
    ['t2_b', 50],
    ['t2_c', 70],
    ['t2_d', 70],
    ['t2_e', 70],
    ['t2_f', 45],
    ['t2_g', 55],
    ['t2_h', 60],
    ['t2_i', 65],
    ['t2_j', 90],
  ]; // 10 players — past the visibility threshold
  for (const [u, sc] of scores) await submitEstimate(r, CH, u, makeRec(sc, 1000));
  for (const u of ['t2_c', 't2_d', 't2_e'] as const) {
    const stats = await getDailyStats(r, CH, u);
    assert.equal(stats.players, 10);
    // strictly below 70: 40,45,50,55,60,65 → 6 of 10; the other 70s never count
    assert.equal(stats.percentile, 60, `${u} ties must never count as beaten`);
  }
  const top = await getDailyStats(r, CH, 't2_j');
  assert.equal(top.percentile, 90); // beat 9 of 10 (never themself)
  const bottom = await getDailyStats(r, CH, 't2_a');
  assert.equal(bottom.percentile, 0);
});

test('percentile works with negative scores (exclusive bound parsing)', async () => {
  const r = new MockRedisWithZSets();
  const scores: Array<[string, number]> = [
    ['t2_n1', -14.4],
    ['t2_n2', -3.2],
    ['t2_p', 53.4],
    ['t2_m1', -226],
    ['t2_m2', -100],
    ['t2_x1', 10],
    ['t2_x2', 20],
    ['t2_x3', 30],
    ['t2_x4', 85],
    ['t2_x5', 94],
  ];
  for (const [u, sc] of scores) await submitEstimate(r, CH, u, makeRec(sc, 1000));
  const good = await getDailyStats(r, CH, 't2_p');
  assert.equal(good.players, 10);
  // strictly below 53.4: -226,-100,-14.4,-3.2,10,20,30 → 7
  assert.equal(good.percentile, 70);
  const bad = await getDailyStats(r, CH, 't2_n1');
  // strictly below -14.4: -226, -100 → 2
  assert.equal(bad.percentile, 20);
  const worst = await getDailyStats(r, CH, 't2_m1');
  assert.equal(worst.percentile, 0);
});

// ---- Phase C: day-scoped leaderboard sorted set ----------------------------
// The leaderboard key adds the EXACT UTC challenge day to the existing
// challenge-id-scoped family: challenge ids recur every 34 rotation days and
// outlive 35-day TTLs, so a board keyed by challenge id alone would mix
// different days' scores. Written in the SAME atomic finalize transaction —
// duplicates, retries and aborted transactions can never create entries.

const DAY_A = '2026-11-30';
const DAY_B = '2027-01-03'; // DAY_A + 34 days — the same challenge id recurs

test('leaderboard ZSET: day-scoped entry written in the finalize transaction', async () => {
  const r = new MockRedisWithZSets();
  const outcome = await submitEstimate(r, CH, USER, makeRec(75, 1000), DAY_A);
  assert.equal(outcome.status, 'stored');
  const lb = r.zsets.get(leaderboardScoresKey(CH, DAY_A));
  assert.ok(lb, 'day-scoped leaderboard key exists');
  assert.equal(lb.get(USER), 75); // the exact server S, verbatim
  assert.equal(r.expiries.get(leaderboardScoresKey(CH, DAY_A)), 35 * 24 * 3600);
  // The approved stats ZSET is untouched and still written.
  assert.equal(r.zsets.get(scoresKey(CH))!.get(USER), 75);
  // The persisted record is stamped with the board day for exact erasure.
  const stored = await getSubmission(r, CH, USER);
  assert.equal(stored?.day, DAY_A);
});

test('leaderboard ZSET: no day resolved → no board write, submission still accepted', async () => {
  const r = new MockRedisWithZSets();
  const outcome = await submitEstimate(r, CH, USER, makeRec(75, 1000), null);
  assert.equal(outcome.status, 'stored');
  assert.equal(r.zsets.get(scoresKey(CH))!.get(USER), 75);
  assert.equal([...r.zsets.keys()].filter((k) => k.includes(':scores:')).length, 0);
  assert.equal((await getSubmission(r, CH, USER))?.day, undefined);
});

test('leaderboard ZSET: repeated finalization never creates a duplicate entry', async () => {
  const r = new MockRedisWithZSets();
  await submitEstimate(r, CH, USER, makeRec(75, 1000), DAY_A);
  assert.equal(r.zAddCalls, 2); // stats ZSET + leaderboard ZSET, once each
  const replay = await submitEstimate(r, CH, USER, makeRec(99, 9999), DAY_A);
  assert.equal(replay.status, 'duplicate');
  assert.equal(r.zAddCalls, 2); // one accepted submission → one ZADD per set
  const lb = r.zsets.get(leaderboardScoresKey(CH, DAY_A))!;
  assert.equal(lb.size, 1);
  assert.equal(lb.get(USER), 75); // original score stands
});

test('leaderboard ZSET: aborted finalize applies no entry — atomic with acceptance', async () => {
  const r = new MockRedisWithZSets();
  const tx = await r.watch(doneKey(CH, USER));
  await tx.get(doneKey(CH, USER));
  const winner = await submitEstimate(r, CH, USER, makeRec(75, 1000), DAY_A);
  assert.equal(winner.status, 'stored');
  // The losing transaction queues a stale leaderboard zAdd — exec aborts.
  await tx.multi();
  await tx.zAdd?.(leaderboardScoresKey(CH, DAY_A), { member: USER, score: 1 });
  await tx.set(doneKey(CH, USER), '9999');
  await tx.exec();
  assert.ok(r.log.includes('exec ABORT'), 'loser aborted');
  assert.equal(r.zsets.get(leaderboardScoresKey(CH, DAY_A))!.size, 1);
  assert.equal(r.zsets.get(leaderboardScoresKey(CH, DAY_A))!.get(USER), 75);
});

test('leaderboard ZSET: exact UTC-day isolation for the same challenge id', async () => {
  const r = new MockRedisWithZSets();
  await submitEstimate(r, CH, 't2_day_a', makeRec(80, 1000), DAY_A);
  await submitEstimate(r, CH, 't2_day_b', makeRec(60, 1001), DAY_B);
  const a = r.zsets.get(leaderboardScoresKey(CH, DAY_A))!;
  const b = r.zsets.get(leaderboardScoresKey(CH, DAY_B))!;
  assert.equal(a.size, 1);
  assert.equal(b.size, 1);
  assert.equal(a.get('t2_day_a'), 80);
  assert.equal(b.get('t2_day_b'), 60);
  assert.ok(!a.has('t2_day_b'));
});

test('leaderboard ZSET: repeated challenge ids across 34-day cycles never combine', async () => {
  // 'everest-height-v1' recurs every 34 rotation days (2026-11-30 → 2027-01-03).
  const r = new MockRedisWithZSets();
  const first = 'everest-height-v1';
  await submitEstimate(r, first, 't2_nov', makeRec(90, 1000), '2026-11-30');
  await submitEstimate(r, first, 't2_jan', makeRec(40, 2000), DAY_B);
  const nov = r.zsets.get(leaderboardScoresKey(first, '2026-11-30'))!;
  const jan = r.zsets.get(leaderboardScoresKey(first, DAY_B))!;
  assert.equal(nov.size, 1);
  assert.equal(jan.size, 1);
  assert.equal(nov.get('t2_nov'), 90);
  assert.equal(jan.get('t2_jan'), 40);
});

test('eraseUser removes the day-scoped leaderboard entry (post day + record stamp)', async () => {
  const r = new MockRedisWithZSets();
  await submitEstimate(r, CH, USER, makeRec(75, 1000), DAY_A);
  assert.equal(r.zsets.get(leaderboardScoresKey(CH, DAY_A))!.size, 1);
  // Erase resolves the day from the post context AND the record's stamp —
  // here they agree, so the single entry is removed.
  await eraseUser(r, CH, USER, DAY_A);
  assert.equal(r.zsets.get(leaderboardScoresKey(CH, DAY_A))!.has(USER), false);
  assert.equal(r.zsets.get(scoresKey(CH))!.has(USER), false); // stats ZSET too
});

test('eraseUser still removes the entry when only the record stamp knows the day', async () => {
  const r = new MockRedisWithZSets();
  await submitEstimate(r, CH, USER, makeRec(75, 1000), DAY_B);
  // A legacy replay context resolves a drifted day (DAY_A) — the record's
  // own stamp pins the real board. zRem on the wrong day is a harmless no-op.
  await eraseUser(r, CH, USER, DAY_A);
  assert.equal(r.zsets.get(leaderboardScoresKey(CH, DAY_B))!.has(USER), false);
});
