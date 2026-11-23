#!/usr/bin/env node
/**
 * The mail fetch, against a Gmail that refuses.
 *
 * WHY THIS EXISTS. On 31 October 2026 the sync stopped and stayed stopped for
 * twenty-three days. Not a credential, not a bug in the registry: Gmail
 * answered one `messages.get` with
 *
 *   403 ... limit 'Units per minute per user' ... reason: rateLimitExceeded
 *
 * and the throw escaped the per-account loop before anything was classified.
 * Nothing committed, so the watermark never moved, so the next run asked for
 * the same window plus a day. The backlog grew, the burst grew with it, and a
 * limit that clears every sixty seconds became permanent.
 *
 * What makes that expensive is that it was SILENT to the only people who
 * would have cared: the dashboard simply showed no new papers, which is
 * indistinguishable from a quiet month. So the properties below are not
 * really about retrying. They are about a run that cannot finish still
 * leaving the mailbox closer to caught up than it found it, and never
 * claiming to be caught up when it is not.
 *
 * No network, no credentials, no clock: the Gmail client is a stub and sleep
 * is counted rather than waited.
 *
 *   node scripts/check-fetch.mjs
 */
import { fetchNewMessages, retryableGmailError } from "./lib/gmail.mjs";
import { nextWatermark, clampWatermark } from "./lib/watermark.mjs";

let failures = 0;
const fail = (msg) => { failures++; console.log(`FAIL  ${msg}`); };
const pass = (msg) => console.log(`PASS  ${msg}`);
const ok = (cond, msg) => (cond ? pass(msg) : fail(msg));

/** A Gmail error shaped the way googleapis actually delivers one. */
function gaxios(status, reason, { retryAfter } = {}) {
  const err = new Error(reason || `HTTP ${status}`);
  err.status = status;
  err.code = status;
  if (reason) err.errors = [{ message: reason, domain: "usageLimits", reason }];
  err.response = { status, headers: retryAfter ? { "retry-after": String(retryAfter) } : {} };
  return err;
}

/**
 * A stub Gmail. `failures` maps a zero-based get index to an error to throw;
 * "always" throws from that index onwards.
 */
function stubGmail({ ids, getFails = {}, alwaysFailFrom = Infinity, listFails = 0 }) {
  const state = { gets: 0, lists: 0 };
  return {
    state,
    users: {
      messages: {
        async list() {
          if (state.lists < listFails) { state.lists++; throw gaxios(403, "rateLimitExceeded"); }
          state.lists++;
          return { data: { messages: ids.map((id) => ({ id })) } };
        },
        async get({ id }) {
          const i = state.gets++;
          if (i >= alwaysFailFrom) throw gaxios(403, "rateLimitExceeded");
          if (getFails[i]) throw getFails[i];
          return {
            data: {
              id,
              threadId: `t-${id}`,
              internalDate: String(Date.UTC(2026, 10, 1)),
              payload: {
                headers: [
                  { name: "Subject", value: `Subject ${id}` },
                  { name: "From", value: "editor@journal.example" },
                  { name: "Date", value: "Sun, 01 Nov 2026 10:00:00 +0000" },
                ],
                mimeType: "text/plain",
                body: { data: Buffer.from(`body ${id}`).toString("base64url") },
              },
            },
          };
        },
      },
    },
  };
}

const run = (gmail, opts = {}) => {
  const waits = [];
  let clock = 0;
  return fetchNewMessages(gmail, {
    query: "q",
    seenIds: new Set(),
    maxResults: 100,
    pacingMs: 0,
    wait: async (ms) => { waits.push(ms); clock += ms; },
    now: () => clock,
    log: () => {},
    ...opts,
  }).then((r) => ({ ...r, waits }));
};

console.log("=== what counts as transient ===\n");

// Only the quota reasons. A 403 is also how Gmail reports a dead grant or a
// switched-off API, and waiting does not fix either.
ok(retryableGmailError(gaxios(403, "rateLimitExceeded")).retryable,
  "403 rateLimitExceeded is waited out");
ok(retryableGmailError(gaxios(403, "userRateLimitExceeded")).retryable,
  "403 userRateLimitExceeded is waited out");
ok(retryableGmailError(gaxios(429, "tooManyRequests")).retryable,
  "429 is waited out");
ok(retryableGmailError(gaxios(503, null)).retryable,
  "503 is waited out");
ok(!retryableGmailError(gaxios(403, "accessNotConfigured")).retryable,
  "403 accessNotConfigured is NOT waited out — the Gmail API is off, and that must stay loud");
ok(!retryableGmailError(gaxios(401, "invalid_grant")).retryable,
  "401 invalid_grant is NOT waited out — the token is dead, and that must stay loud");
ok(!retryableGmailError(gaxios(404, "notFound")).retryable,
  "404 is NOT waited out");

ok(retryableGmailError(gaxios(429, "x", { retryAfter: 30 })).retryAfterMs === 30000,
  "Retry-After is read in seconds and used as the wait");

console.log("\n=== a transient refusal is waited out, not fatal ===\n");

{
  // One refusal on the third message, then it recovers.
  const gmail = stubGmail({
    ids: ["a", "b", "c", "d"],
    getFails: { 2: gaxios(403, "rateLimitExceeded") },
  });
  const { messages, truncated, waits } = await run(gmail);
  ok(messages.length === 4, `all 4 messages arrive despite one refusal (got ${messages.length})`);
  ok(truncated === false, "a run that recovered is not marked truncated");
  ok(waits.length === 1, `it waited exactly once (waited ${waits.length} time(s))`);
}

{
  const gmail = stubGmail({ ids: ["a"], getFails: { 0: gaxios(429, "x", { retryAfter: 7 }) } });
  const { waits } = await run(gmail);
  ok(waits[0] >= 7000 && waits[0] < 7300, `Retry-After is honoured (waited ${waits[0]}ms)`);
}

{
  // Backoff grows rather than hammering a limit that is already exceeded.
  const gmail = stubGmail({ ids: ["a"], getFails: {
    0: gaxios(403, "rateLimitExceeded"),
    1: gaxios(403, "rateLimitExceeded"),
    2: gaxios(403, "rateLimitExceeded"),
  } });
  const { waits } = await run(gmail);
  ok(waits.length === 3 && waits[1] > waits[0] && waits[2] > waits[1],
    `backoff increases (${waits.map((w) => Math.round(w / 1000) + "s").join(", ")})`);
}

console.log("\n=== the part that broke the deadlock ===\n");

{
  // Gmail refuses from the third message onwards and never relents. The old
  // code threw here and the whole run was lost.
  const gmail = stubGmail({ ids: ["a", "b", "c", "d", "e"], alwaysFailFrom: 2 });
  const { messages, truncated, reason } = await run(gmail);
  ok(messages.length === 2,
    `the 2 messages fetched before the wall are kept, not discarded (got ${messages.length})`);
  ok(truncated === true, "the caller is told the window is incomplete");
  ok(/rate limited/.test(reason || ""), `the reason says why: "${reason}"`);
}

{
  // The property the whole fix rests on: a capped run must never look like a
  // quiet one. maxResults is 100 and only 2 messages come back, so judging
  // "caught up" by length alone would march the window past unread mail.
  const gmail = stubGmail({ ids: ["a", "b", "c", "d", "e"], alwaysFailFrom: 2 });
  const { messages, truncated } = await run(gmail);
  const wouldLookCaughtUp = messages.length < 100 && !truncated;
  ok(!wouldLookCaughtUp,
    "a short rate-limited fetch does NOT read as 'all caught up' — this is the silent-hole guard");
}

{
  // Successive runs must converge. Each run takes what it can and remembers
  // it; the backlog shrinks every hour instead of growing.
  const all = ["a", "b", "c", "d", "e", "f"];
  const seen = new Set();
  let runs = 0;
  while (seen.size < all.length && runs < 10) {
    runs++;
    const remaining = all.filter((id) => !seen.has(id));
    const gmail = stubGmail({ ids: all, alwaysFailFrom: 2 });
    // The real client lists only unseen ids; mirror that by filtering here.
    gmail.users.messages.list = async () => ({ data: { messages: remaining.map((id) => ({ id })) } });
    const { messages } = await run(gmail, { seenIds: seen });
    if (!messages.length) break;
    for (const m of messages) seen.add(m.id);
  }
  ok(seen.size === all.length,
    `a permanently throttled mailbox still drains: ${all.length} messages in ${runs} runs`);
}

console.log("\n=== a dead credential still stops the run ===\n");

{
  const gmail = stubGmail({ ids: ["a", "b"], getFails: { 0: gaxios(403, "accessNotConfigured") } });
  let threw = null;
  try { await run(gmail); } catch (err) { threw = err; }
  ok(threw !== null,
    "a non-quota 403 throws — truncating on a dead credential would restore the silence");
}

{
  // Nothing listed means nothing to go on, so there is no partial result to
  // salvage and the run should fail rather than report an empty inbox.
  const gmail = stubGmail({ ids: [], listFails: 99 });
  let threw = null;
  try { await run(gmail, { attempts: 2 }); } catch (err) { threw = err; }
  ok(threw !== null, "a mailbox that cannot even be listed throws rather than reporting 'no mail'");
}

console.log("\n=== the time budget ===\n");

{
  // Waiting out a limit must not let one mailbox eat the whole schedule.
  const gmail = stubGmail({ ids: ["a", "b", "c", "d", "e"], alwaysFailFrom: 1 });
  const { messages, truncated, reason } = await run(gmail, { budgetMs: 2000, attempts: 99 });
  ok(truncated === true, "the run gives up on time rather than retrying for ever");
  ok(messages.length >= 1, `and keeps what it got (${messages.length})`);
  ok(reason !== null, `with a reason: "${reason}"`);
}

{
  // Pacing is what stops an ordinary run reaching the limit at all.
  const gmail = stubGmail({ ids: ["a", "b", "c", "d"] });
  const { waits } = await run(gmail, { pacingMs: 120 });
  ok(waits.length === 3 && waits.every((w) => w === 120),
    `reads are paced: ${waits.length} gaps of ${waits[0]}ms between 4 messages`);
}

console.log("\n=== where the window lands ===\n");

/*
 * The incident these encode. Recovering from the October outage, a run
 * fetched the newest 20 of several hundred backlogged messages and deferred
 * two of them. The watermark moved from 30 October to 23 November, and three
 * weeks of mail that had never been fetched stopped being listed.
 */
const land = (args) => {
  const d = nextWatermark(args);
  return clampWatermark(d.at, { current: args.current, oldestUnprocessed: args.oldestUnprocessed });
};

const OCT30 = "2026-10-30T23:36:25.000Z";
const NOV23 = "2026-11-23T09:50:02.000Z";
const NOW = "2026-11-23T13:30:00.000Z";

{
  // The exact shape of the incident: cap reached AND something deferred.
  const at = land({ current: OCT30, hitFetchCap: true, oldestUnprocessed: NOV23, now: NOW });
  ok(at === OCT30,
    `a capped fetch never advances the window past unfetched mail (stayed at ${at.slice(0, 10)})`);
}

{
  const d = nextWatermark({ current: OCT30, hitFetchCap: true, oldestUnprocessed: NOV23, now: NOW });
  ok(d.holding === true, "and it records that the window is held");
}

{
  // Cap reached, nothing deferred: still more behind, still must not move.
  const at = land({ current: OCT30, hitFetchCap: true, oldestUnprocessed: null, now: NOW });
  ok(at === OCT30, "a capped fetch with everything decided still holds the window");
}

{
  // Everything fetched, something deferred: rewind to it. This is the case
  // the old ordering got right, and it must keep working.
  const at = land({ current: OCT30, hitFetchCap: false, oldestUnprocessed: NOV23, now: NOW });
  ok(at === NOV23, "an uncapped fetch rewinds to the oldest undecided message");
}

{
  // Everything fetched, everything decided: caught up.
  const at = land({ current: OCT30, hitFetchCap: false, oldestUnprocessed: null, now: NOW });
  ok(at === NOW, "a clean run moves the window to now");
}

{
  // The clamp is a second line of defence: even if a future edit proposed
  // "now", an undecided message must pull it back.
  const at = clampWatermark(NOW, { current: OCT30, oldestUnprocessed: NOV23 });
  ok(at === NOV23, "the clamp refuses to step past an undecided message");
}

{
  // A window that walks backwards re-reads the same mail for ever -- the bug
  // the overlap logic was written to stop. Guard it from the other side too.
  const at = clampWatermark("2026-10-01T00:00:00.000Z", { current: OCT30, oldestUnprocessed: null });
  ok(at === OCT30, "with nothing undecided, the window does not walk backwards");
}

console.log(
  failures ? `\n${failures} fetch check(s) failed.` : "\n✓ all fetch checks passed"
);
process.exit(failures ? 1 : 0);
