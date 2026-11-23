import { google } from "googleapis";
import { stripHtml, eventTimestamp } from "./text.mjs";

export function buildGmailClient({ clientId, clientSecret, refreshToken }) {
  const oauth2Client = new google.auth.OAuth2(clientId, clientSecret);
  oauth2Client.setCredentials({ refresh_token: refreshToken });
  return google.gmail({ version: "v1", auth: oauth2Client });
}

/*
 * SURVIVING GMAIL'S RATE LIMIT.
 *
 * On 31 October 2026 this tracker stopped, and every hourly run for the next
 * three weeks failed eleven seconds in with
 *
 *   403  Quota exceeded for quota metric 'Total Query Cost' and limit
 *        'Units per minute per user' of service 'gmail.googleapis.com'
 *
 * Nobody noticed for twenty-three days, because a reminder that stops
 * arriving looks exactly like a week with no deadlines.
 *
 * The fetch loop below asked for up to 150 full message bodies back to back
 * with no pause and no retry, so the first refusal threw, and the throw
 * escaped the whole per-account loop before a single message was classified.
 * Nothing was committed, so the watermark never advanced -- and the next run
 * re-fetched the same window, now a day longer. The backlog grew, the burst
 * got bigger, and the failure fed itself. Three weeks of mail went unread
 * because of a limit that clears every sixty seconds.
 *
 * Three changes, in increasing order of how much they matter:
 *
 *   1. PACE the per-message reads, so an ordinary run never approaches the
 *      limit.
 *   2. RETRY what is transient, backing off and honouring Retry-After. A
 *      per-minute bucket refills within a minute, so waiting is the whole fix.
 *   3. TRUNCATE rather than throw once the retries or the time budget are
 *      spent, and tell the caller. This is the one that actually breaks the
 *      deadlock, and it is the one that does not depend on my having guessed
 *      the quota correctly. However little a run gets through, those messages
 *      are classified, their ids are remembered, and the window holds at the
 *      first message not reached -- so the backlog shrinks every hour instead
 *      of growing. Progress no longer has to be all-or-nothing.
 *
 * Note what is deliberately NOT retried. A 403 is also how Gmail reports a
 * disabled API or a revoked grant, and those do not heal by waiting: only the
 * quota reasons below are treated as transient, and every other failure still
 * throws and turns the run red. Quietly truncating forever on a dead
 * credential would recreate the exact silence this is meant to end.
 */

const PACING_MS = Number(process.env.GMAIL_PACING_MS || 120);
const MAX_ATTEMPTS = Number(process.env.GMAIL_MAX_ATTEMPTS || 5);
const FETCH_BUDGET_MS = Number(process.env.GMAIL_FETCH_BUDGET_MS || 6 * 60 * 1000);
const MAX_BACKOFF_MS = 60 * 1000; // a per-minute bucket; waiting longer buys nothing

/** The 403 reasons that mean "too fast", as opposed to "not allowed". */
const QUOTA_REASONS = new Set([
  "ratelimitexceeded",
  "userratelimitexceeded",
  "quotaexceeded",
  "dailylimitexceeded",
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Whether an error is worth waiting out, and how long Gmail asked us to wait.
 *
 * Exported so the behaviour can be tested against real error shapes rather
 * than inferred from a live 403.
 */
export function retryableGmailError(err) {
  const status = err?.status ?? err?.code ?? err?.response?.status;
  const reasons = (err?.errors || []).map((e) => String(e?.reason || "").toLowerCase());

  const header = err?.response?.headers?.["retry-after"];
  const seconds = Number(header);
  const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;

  const code = typeof status === "number" ? status : Number(status);
  if (code === 429) return { retryable: true, retryAfterMs };
  if (code >= 500 && code <= 599) return { retryable: true, retryAfterMs };
  if (code === 403 && reasons.some((r) => QUOTA_REASONS.has(r))) {
    return { retryable: true, retryAfterMs };
  }
  return { retryable: false, retryAfterMs: null };
}

/**
 * Runs `call`, waiting out transient refusals.
 *
 * Throws the original error when it is not transient, or when the attempts
 * are spent -- the caller decides whether that ends the run or merely ends
 * this batch.
 */
async function withRetry(call, { attempts = MAX_ATTEMPTS, wait = sleep, log } = {}) {
  let backoff = 1000;
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      const { retryable, retryAfterMs } = retryableGmailError(err);
      if (!retryable || attempt >= attempts) throw err;
      // Jitter so two mailboxes backing off together do not resynchronise.
      const delay = Math.min(retryAfterMs ?? backoff, MAX_BACKOFF_MS) +
        Math.floor(Math.random() * 250);
      log?.(`  Gmail asked us to slow down; waiting ${Math.round(delay / 1000)}s (attempt ${attempt}/${attempts}).`);
      await wait(delay);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    }
  }
}

function decodeBase64Url(data) {
  if (!data) return "";
  return Buffer.from(data, "base64url").toString("utf-8");
}

function extractBody(payload) {
  let plain = "";
  let html = "";

  function walk(part) {
    if (!part) return;
    const mime = part.mimeType || "";
    if (mime === "text/plain" && part.body?.data) {
      plain += decodeBase64Url(part.body.data);
    } else if (mime === "text/html" && part.body?.data) {
      html += decodeBase64Url(part.body.data);
    } else if (part.parts) {
      for (const child of part.parts) walk(child);
    }
  }
  walk(payload);

  if (plain.trim()) return plain.trim();
  if (html.trim()) return stripHtml(html);
  return "";
}

function getHeader(headers, name) {
  const h = (headers || []).find(
    (x) => x.name.toLowerCase() === name.toLowerCase()
  );
  return h ? h.value : "";
}

function shape(data) {
  const headers = data.payload?.headers || [];
  return {
    id: data.id,
    threadId: data.threadId,
    subject: getHeader(headers, "Subject"),
    from: getHeader(headers, "From"),
    to: getHeader(headers, "To"),
    date: getHeader(headers, "Date"),
    // Not simply data.internalDate: mail imported from another account is
    // delivered today but happened months ago. See eventTimestamp.
    internalDate: eventTimestamp(data.internalDate, getHeader(headers, "Date")),
    // Delivery time, kept separate from the event time above. The sync
    // window is a position in this mailbox's delivery order, so an imported
    // five-month-old message must not drag it five months backwards.
    receivedAt: data.internalDate
      ? new Date(Number(data.internalDate)).toISOString()
      : new Date().toISOString(),
    text: extractBody(data.payload).slice(0, 12000),
  };
}

/**
 * Lists candidate message IDs in the window, then fetches full content
 * only for IDs not already in `seenIds`.
 *
 * Returns `{ messages, truncated, reason }`. `truncated` means there was more
 * to fetch than this run could get, so the caller must hold the sync window
 * rather than declaring the mailbox caught up. Treating a short list as a
 * finished one would skip the remainder for good, which is worse than the
 * failure this replaces: a loud stall beats a silent hole.
 */
export async function fetchNewMessages(
  gmail,
  {
    query,
    seenIds,
    maxResults = 150,
    pacingMs = PACING_MS,
    attempts = MAX_ATTEMPTS,
    budgetMs = FETCH_BUDGET_MS,
    now = () => Date.now(),
    wait = sleep,
    log = console.log,
  }
) {
  const startedAt = now();
  const outOfTime = () => now() - startedAt > budgetMs;

  const ids = [];
  let pageToken;
  let truncated = false;
  let reason = null;

  do {
    let data;
    try {
      ({ data } = await withRetry(
        () => gmail.users.messages.list({ userId: "me", q: query, maxResults: 100, pageToken }),
        { attempts, wait, log }
      ));
    } catch (err) {
      const { retryable } = retryableGmailError(err);
      // Nothing listed at all means nothing to go on: fail loudly as before.
      if (!retryable || ids.length === 0) throw err;
      truncated = true;
      reason = "rate limited while listing messages";
      break;
    }
    for (const m of data.messages || []) {
      if (!seenIds.has(m.id)) ids.push(m.id);
    }
    pageToken = data.nextPageToken;
    if (outOfTime()) {
      truncated = Boolean(pageToken);
      if (truncated) reason = "ran out of time while listing messages";
      break;
    }
  } while (pageToken && ids.length < maxResults);

  const wanted = ids.slice(0, maxResults);
  // More candidates than this run will fetch is the ordinary "cap reached"
  // case the caller already understands; it is not a rate-limit truncation.
  const messages = [];

  for (const [i, id] of wanted.entries()) {
    if (outOfTime()) {
      truncated = true;
      reason = `ran out of time after ${messages.length} of ${wanted.length} messages`;
      break;
    }
    // Pace the reads. The limit is a moving average, so spacing the calls
    // keeps an ordinary run from ever reaching it.
    if (i > 0 && pacingMs > 0) await wait(pacingMs);

    let data;
    try {
      ({ data } = await withRetry(
        () => gmail.users.messages.get({ userId: "me", id, format: "full" }),
        { attempts, wait, log }
      ));
    } catch (err) {
      const { retryable } = retryableGmailError(err);
      // A dead credential or a disabled API must still turn the run red.
      if (!retryable) throw err;
      truncated = true;
      reason = `rate limited after ${messages.length} of ${wanted.length} messages`;
      break;
    }
    messages.push(shape(data));
  }

  if (truncated) {
    log(
      `  Fetched ${messages.length} message(s) before stopping — ${reason}. ` +
      `The sync window will be held so the rest are read next run.`
    );
  }

  return { messages, truncated, reason };
}
