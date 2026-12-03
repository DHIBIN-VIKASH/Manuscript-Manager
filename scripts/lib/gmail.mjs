import { google } from "googleapis";
import { stripHtml, eventTimestamp } from "./text.mjs";

export function buildGmailClient({ clientId, clientSecret, refreshToken }) {
  const oauth2Client = new google.auth.OAuth2(clientId, clientSecret);
  oauth2Client.setCredentials({ refresh_token: refreshToken });
  return google.gmail({ version: "v1", auth: oauth2Client });
}

/*
 * PACING AND RETRY, so a big fetch stops tripping Gmail's rate limit.
 *
 * On 31 October 2026 this sync stopped and stayed stopped for three weeks.
 * Every run failed eleven seconds in with
 *
 *   403  Quota exceeded for quota metric 'Total Query Cost' and limit
 *        'Units per minute per user' of service 'gmail.googleapis.com'
 *
 * The loop below asked for up to 150 full message bodies back to back with no
 * pause and no retry, so the first refusal threw and the whole run was lost
 * before anything was classified. Nothing committed, the watermark never
 * advanced, and the next run re-fetched a window one day longer. The failure
 * fed itself.
 *
 * Two changes here, both narrow:
 *
 *   PACE the per-message reads. The limit is a moving average, so spacing the
 *   calls keeps an ordinary run from ever approaching it.
 *
 *   RETRY what is transient, backing off and honouring Retry-After. A
 *   per-minute bucket refills within a minute, so waiting is the whole fix.
 *
 * Deliberately NOT retried: a 403 is also how Gmail reports a disabled API or
 * a revoked grant, and neither heals by waiting. Only the quota reasons below
 * are treated as transient; everything else still throws and turns the run
 * red, which is what it should do.
 *
 * This keeps the original contract -- it still returns a plain array, and it
 * still throws once the retries are spent -- so it is a drop-in replacement
 * for this one file. The fuller fix (returning partial results instead of
 * throwing, and never advancing the sync window past mail that was never
 * fetched) lives in the patch this came from and touches four more files.
 */

const PACING_MS = Number(process.env.GMAIL_PACING_MS || 120);
const MAX_ATTEMPTS = Number(process.env.GMAIL_MAX_ATTEMPTS || 5);
const MAX_BACKOFF_MS = 60 * 1000; // a per-minute bucket; waiting longer buys nothing

/** The 403 reasons that mean "too fast", as opposed to "not allowed". */
const QUOTA_REASONS = new Set([
  "ratelimitexceeded",
  "userratelimitexceeded",
  "quotaexceeded",
  "dailylimitexceeded",
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Whether an error is worth waiting out, and how long Gmail asked us to wait. */
export function retryableGmailError(err) {
  const status = err?.status ?? err?.code ?? err?.response?.status;
  const reasons = (err?.errors || []).map((e) => String(e?.reason || "").toLowerCase());

  const seconds = Number(err?.response?.headers?.["retry-after"]);
  const retryAfterMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;

  const code = typeof status === "number" ? status : Number(status);
  if (code === 429) return { retryable: true, retryAfterMs };
  if (code >= 500 && code <= 599) return { retryable: true, retryAfterMs };
  if (code === 403 && reasons.some((r) => QUOTA_REASONS.has(r))) {
    return { retryable: true, retryAfterMs };
  }
  return { retryable: false, retryAfterMs: null };
}

async function withRetry(call, { attempts = MAX_ATTEMPTS, wait = sleep, log = console.log } = {}) {
  let backoff = 1000;
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      const { retryable, retryAfterMs } = retryableGmailError(err);
      if (!retryable || attempt >= attempts) throw err;
      // Jitter so two mailboxes backing off together do not resynchronise.
      const delay =
        Math.min(retryAfterMs ?? backoff, MAX_BACKOFF_MS) + Math.floor(Math.random() * 250);
      log(`  Gmail asked us to slow down; waiting ${Math.round(delay / 1000)}s (attempt ${attempt}/${attempts}).`);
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

/**
 * Lists candidate message IDs in the window, then fetches full content
 * only for IDs not already in `seenIds`.
 */
export async function fetchNewMessages(gmail, { query, seenIds, maxResults = 150 }) {
  const results = [];
  let pageToken;

  do {
    const { data } = await withRetry(() =>
      gmail.users.messages.list({
        userId: "me",
        q: query,
        maxResults: 100,
        pageToken,
      })
    );
    const ids = (data.messages || []).map((m) => m.id);
    for (const id of ids) {
      if (!seenIds.has(id)) results.push(id);
    }
    pageToken = data.nextPageToken;
  } while (pageToken && results.length < maxResults);

  const messages = [];
  const wanted = results.slice(0, maxResults);
  for (const [i, id] of wanted.entries()) {
    // Pace the reads. The limit is a moving average, so spacing the calls
    // keeps an ordinary run from ever reaching it.
    if (i > 0 && PACING_MS > 0) await sleep(PACING_MS);

    const { data } = await withRetry(() =>
      gmail.users.messages.get({
        userId: "me",
        id,
        format: "full",
      })
    );
    const headers = data.payload?.headers || [];
    messages.push({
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
    });
  }
  return messages;
}
