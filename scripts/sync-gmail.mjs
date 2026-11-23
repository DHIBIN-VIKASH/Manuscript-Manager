import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { buildClient, fetchNewMessages, credentialsFor, providerOf } from "./lib/mailbox.mjs";
import { nextWatermark, clampWatermark } from "./lib/watermark.mjs";
import { classifyEmail } from "./lib/classify.mjs";
import { applyEvent } from "./lib/registry.mjs";
import { PREFILTER } from "./lib/prefilter.mjs";
import { classifyBySubject } from "./lib/subject-rules.mjs";
import { ourAddresses, isFromOurselves } from "./lib/ourselves.mjs";
import { resolveDeadline } from "./lib/deadline.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const P = {
  accounts: path.join(ROOT, "config/accounts.json"),
  manuscripts: path.join(ROOT, "data/manuscripts.json"),
  state: path.join(ROOT, "data/sync-state.json"),
  excluded: path.join(ROOT, "data/excluded-log.json"),
  review: path.join(ROOT, "data/review-queue.json"),
  deadlines: path.join(ROOT, "config/deadlines.json"),
};

// The events that put the author on a clock. An amendment returned by the
// editorial office is the sharp one: five to fourteen days, and a missed
// window usually withdraws the submission outright.
const ON_A_CLOCK = { sent_back: true, revision_requested: true };

/**
 * A one-off sweep of an explicit date range, for filling a hole rather than
 * keeping up.
 *
 * WHY THIS IS SEPARATE FROM THE NORMAL RUN. The sync is incremental: it keeps a
 * watermark per mailbox and only looks at mail newer than it. That is right for
 * keeping up and useless for going back -- and a gap did open, between where
 * the historical backfill stopped and where the live sync's first window began,
 * losing a Clinical Spine Surgery amendment with a fourteen-day deadline.
 *
 * So a sweep takes its window from the environment and, crucially, does NOT
 * move the watermark afterwards. Moving it would declare everything up to the
 * sweep's end date as caught up, which for a backwards sweep is a lie that
 * would skip everything between the sweep and today.
 *
 *   SYNC_SINCE=2026-07-24 SYNC_UNTIL=2026-08-06 npm run sync
 *
 * Mail already decided on stays decided: seenIds is still respected, so a
 * sweep costs classifications only on what was genuinely never seen. Set
 * SYNC_RESCAN=1 to reconsider those too -- the registry dedupes by message id,
 * so re-filing is safe, but it spends the LLM budget again.
 */
/**
 * A sweep window, validated here rather than where it is used.
 *
 * `new Date("whatever")` does not throw -- it returns an Invalid Date that
 * behaves normally until something calls toISOString() on it, which then
 * throws a bare "RangeError: Invalid time value" from inside a log line. One
 * mistyped date in the workflow's dispatch box cost a whole run that way, and
 * the stack trace pointed at the logging rather than at the input.
 *
 * Checking at the edge means a bad value is named, with the format it wanted,
 * before any mailbox is opened.
 */
function sweepDate(raw, which) {
  if (!raw || !raw.trim()) return null;
  const at = new Date(raw.trim());
  if (Number.isNaN(at.getTime())) {
    console.error(
      `${which} is not a date I can read: "${raw}".\n` +
      "Use YYYY-MM-DD (for example 2026-08-01), or leave it blank for an " +
      "ordinary incremental run."
    );
    process.exit(1);
  }
  return at;
}

const SWEEP = {
  since: sweepDate(process.env.SYNC_SINCE, "SYNC_SINCE"),
  until: sweepDate(process.env.SYNC_UNTIL, "SYNC_UNTIL"),
  rescan: process.env.SYNC_RESCAN === "1",
};

if (SWEEP.since && SWEEP.until && SWEEP.until <= SWEEP.since) {
  console.error(
    `SYNC_UNTIL (${SWEEP.until.toISOString().slice(0, 10)}) is not after ` +
    `SYNC_SINCE (${SWEEP.since.toISOString().slice(0, 10)}), so the window is empty.`
  );
  process.exit(1);
}
const sweeping = Boolean(SWEEP.since || SWEEP.until);

const DEFAULT_LOOKBACK_DAYS = 30; // first run per account
const OVERLAP_DAYS = 2; // re-scan a small window each run so nothing is missed at the boundary
const MAX_SEEN_IDS_PER_ACCOUNT = 8000;
const MAX_EXCLUDED_LOG = 300;
const MAX_REVIEW_QUEUE = 200;
// Gmail fetches per account per run. Raisable for a sweep, where the window is
// weeks wide rather than three hours and the default would truncate it.
const MAX_MESSAGES_PER_RUN = Number(process.env.MAX_MESSAGES_PER_RUN || 150);

// Free-tier daily quotas are finite, so cap LLM work per run. Anything left over
// is picked up by the next run rather than dropped — see the resumability logic
// around `oldestUnprocessed` below.
const MAX_CLASSIFICATIONS_PER_RUN = Number(
  process.env.MAX_CLASSIFICATIONS_PER_RUN || 100
);

// A message that fails classification every single time (a permanent safety block,
// an unparseable body) would otherwise pin the sync window to itself forever and
// stall the account. After this many attempts it is set aside for a human instead.
const MAX_CLASSIFY_ATTEMPTS = 3;

// After this many rate limits in a row, treat the daily quota as spent and defer
// the rest of the account's mail to the next run.
//
// Two, not five. A rate-limited message is not cheap to give up on: every
// provider in the chain is tried twice, and each retry waits out the backoff
// the provider asked for, capped at 30 seconds. That is about 100 seconds of
// sleeping per message, so five confirmations cost roughly eight minutes PER
// MAILBOX to establish what the second one already had. Profiling a real run
// showed 16 of its 16.4 minutes spent this way.
//
// The cost of being wrong is small and self-correcting: if the quota had in
// fact just recovered, the deferred mail is picked up by the next run with no
// penalty and nothing is lost.
const RATE_LIMIT_GIVE_UP = Number(process.env.RATE_LIMIT_GIVE_UP || 2);


async function loadJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf-8"));
  } catch {
    return fallback;
  }
}

async function saveJson(file, data) {
  await writeFile(file, JSON.stringify(data, null, 2) + "\n", "utf-8");
}

function hasClassifierKey() {
  return Boolean(
    process.env.GEMINI_API_KEY ||
      process.env.CEREBRAS_API_KEY ||
      process.env.GROQ_API_KEY
  );
}

async function main() {
  const { accounts } = await loadJson(P.accounts, { accounts: [] });

  /*
   * Everyone whose own mail is the group talking to itself.
   *
   * Built from the polled accounts, plus OUR_OTHER_ADDRESSES for anything that
   * forwards into one of them -- dhibinvikash@outlook.com is not polled
   * directly but its mail lands in the Gmail account, so a forward from it is
   * still internal.
   */
  const ours = ourAddresses(
    accounts,
    (process.env.OUR_OTHER_ADDRESSES || "dhibinvikash@outlook.com")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)
  );
  const manuscriptsDb = await loadJson(P.manuscripts, { generatedAt: null, manuscripts: [] });
  const state = await loadJson(P.state, { accounts: {} });
  const excludedLog = await loadJson(P.excluded, { excluded: [] });
  const reviewQueue = await loadJson(P.review, { review: [] });
  const deadlinePolicy = await loadJson(P.deadlines, { defaultDays: 7, journalDays: {} });

  // Credentials are checked per account rather than up front: a missing Gmail
  // secret should skip the Gmail inboxes, not abort a run that could still
  // have synced Outlook.
  if (!hasClassifierKey()) {
    throw new Error(
      "No classifier API key set. Provide at least one of GEMINI_API_KEY, CEREBRAS_API_KEY, GROQ_API_KEY."
    );
  }

  let totalFetched = 0;
  let totalSuppressed = 0;
  let totalRelevant = 0;
  let totalExcluded = 0;
  let totalReview = 0;
  let totalDeferred = 0;
  let totalClassified = 0;
  let rateLimitedThisRun = 0;
  let totalTruncated = 0;
  let deferralReasonLogged = false;
  const activeAccounts =
    accounts.filter((a) => credentialsFor(a).missing.length === 0).length || 1;

  for (const account of accounts) {
    const { missing } = credentialsFor(account);
    if (missing.length) {
      console.warn(
        `Skipping ${account.label} (${providerOf(account)}): ${missing.join(", ")} not set.`
      );
      continue;
    }

    state.accounts[account.email] ||= { lastSyncedAt: null, seenIds: [] };
    const acctState = state.accounts[account.email];
    acctState.failedAttempts ||= {};
    const seenIds = new Set(acctState.seenIds);

    // Share the run's LLM budget across inboxes so the first account in the list
    // can't starve the rest during a backlog.
    let accountBudget = Math.max(1, Math.floor(MAX_CLASSIFICATIONS_PER_RUN / activeAccounts));

    /*
     * The overlap applies to a window that finished, never to one being held.
     *
     * A clean run leaves the watermark at "now", and re-scanning the last two
     * days catches anything that landed at the boundary. But a run with work
     * remaining rewinds the watermark to the oldest message it did not decide
     * -- and that message can sit inside the overlap it just scanned. Taking
     * another two days off THAT walks the window backwards, every run, without
     * bound: this mailbox went from 8 August to 5 August in a day, and moving
     * from a three-hourly schedule to an hourly one tripled the rate of it.
     *
     * So the overlap is a safety margin on a completed window only. While the
     * window is held, `since` is the watermark itself: the held position is
     * already the oldest thing outstanding, and there is nothing before it
     * this run has not seen.
     */
    const holding = Boolean(acctState.holding);
    const overlapMs = holding ? 0 : OVERLAP_DAYS * 86400000;
    const since = SWEEP.since
      ? SWEEP.since
      : acctState.lastSyncedAt
      ? new Date(new Date(acctState.lastSyncedAt).getTime() - overlapMs)
      : new Date(Date.now() - DEFAULT_LOOKBACK_DAYS * 86400000);

    const mailbox = buildClient(account);

    console.log(
      `[${account.label}] ${sweeping ? "SWEEPING" : "fetching"} ${providerOf(account)} ` +
      `since ${since.toISOString()}` +
      (SWEEP.until ? ` until ${SWEEP.until.toISOString()}` : "") +
      (SWEEP.rescan ? " (reconsidering mail already decided on)" : "") + " ..."
    );
    const { messages, truncated: fetchTruncated, reason: truncationReason } =
      await fetchNewMessages(mailbox, {
        since,
        until: SWEEP.until || undefined,
        seenIds: SWEEP.rescan ? new Set() : seenIds,
        maxResults: MAX_MESSAGES_PER_RUN,
        log: (line) => console.log(`[${account.label}]${line}`),
      });
    console.log(`[${account.label}] ${messages.length} new message(s) to inspect.`);
    totalFetched += messages.length;
    if (fetchTruncated) totalTruncated++;

    /*
     * Reasons the mailbox may hold more than this run took.
     *
     * The cap is the ordinary one: more candidates than MAX_MESSAGES_PER_RUN.
     * Truncation is the rate-limited one, and it matters more than it looks:
     * a rate-limited fetch returns FEWER messages than the cap, so judging by
     * length alone would read as "a quiet hour, all caught up" and march the
     * window past mail nobody ever read. Either way the window must hold.
     */
    const hitFetchCap = messages.length >= MAX_MESSAGES_PER_RUN || fetchTruncated;

    // Timestamp of the oldest message we did NOT reach a decision on this run.
    // The window is held back to it so the next run sees it again.
    let oldestUnprocessed = null;
    let consecutiveRateLimits = 0;
    const defer = (msg) => {
      totalDeferred++;
      // Delivery time, not event time: the window is a position in this
      // mailbox's delivery order.
      const received = msg.receivedAt || msg.internalDate;
      if (!oldestUnprocessed || received < oldestUnprocessed) {
        oldestUnprocessed = received;
      }
    };

    for (const msg of messages) {
      const candidateText = `${msg.subject} ${msg.from} ${msg.text}`;
      if (!PREFILTER.test(candidateText)) {
        seenIds.add(msg.id); // a decision: not journal correspondence, never revisit
        continue;
      }

      /*
       * One of us forwarding a journal's letter to another of us.
       *
       * The forward carries today's date, not the journal's, and the registry
       * reads the newest event as the present -- so a rejection forwarded
       * weeks later drags a paper back to "rejected" after it has already been
       * submitted somewhere else. It also carries nothing new: if the journal
       * wrote to a mailbox we poll, the original is filed already, correctly
       * dated. Settled here rather than at the classifier, so it costs nothing.
       */
      if (isFromOurselves(msg.from, ours)) {
        seenIds.add(msg.id);
        totalExcluded++;
        excludedLog.excluded.unshift({
          timestamp: msg.internalDate,
          reason: "forwarded_between_us",
          subject: msg.subject,
          from: msg.from,
          account: account.email,
        });
        continue;
      }

      if (accountBudget <= 0) {
        defer(msg); // out of budget for this run; next run picks it up
        continue;
      }

      // Consecutive rate limits mean the daily window is spent. Burning the rest
      // of the run on calls that will also 429 just wastes the job's time.
      if (consecutiveRateLimits >= RATE_LIMIT_GIVE_UP) {
        defer(msg);
        continue;
      }

      let result;
      try {
        accountBudget--;
        totalClassified++;
        result = await classifyEmail({
          subject: msg.subject,
          from: msg.from,
          date: msg.date,
          text: msg.text,
        });
      } catch (err) {
        // Rate limit, outage, malformed response — usually transient. Leaving the
        // id out of seenIds is what makes the email retryable instead of lost.
        // A quota ceiling says nothing about this email — it will classify fine
        // once the window reopens. Defer it without spending an attempt, or a
        // day of 429s would push perfectly good mail into the review queue.
        // `deferrable` covers a quota ceiling AND a busy model: both say come
        // back later, neither says anything about this email. Testing only
        // rateLimited meant one 503 mixed in with the 429s turned a temporary
        // outage into a strike against the message.
        if (err.deferrable ?? err.rateLimited) {
          if (err.rateLimited) {
            rateLimitedThisRun++;
            consecutiveRateLimits++;
          }
          /*
           * Say WHY, once.
           *
           * This branch used to print only "Providers unavailable", throwing
           * away err.message -- which is the chain's own account of what each
           * provider said ("all providers failed -- groq: HTTP 429 ... |
           * gemini: HTTP 401 ..."). That is the one fact needed to tell a
           * quota that will clear by morning from a key that has been
           * revoked, and it was discarded at exactly the moment it mattered.
           *
           * Note that a 401 counts as deferrable, deliberately: a dead key
           * says nothing about the email, so it must not spend the message's
           * three-strike budget. The cost is that a dead key defers for ever
           * and looks like a quiet inbox, so the reason has to reach the log.
           * Printed once per run rather than per message, because twenty
           * copies of the same paragraph is how a log stops being read.
           */
          if (!deferralReasonLogged) {
            console.error(`Deferring: ${err.message}`);
            deferralReasonLogged = true;
          }
          console.error(
            `Providers unavailable for message ${msg.id}; deferring without penalty.`
          );
          defer(msg);
          continue;
        }

        const attempts = (acctState.failedAttempts[msg.id] || 0) + 1;
        console.error(
          `Classification failed for message ${msg.id} (attempt ${attempts}): ${err.message}`
        );

        if (attempts >= MAX_CLASSIFY_ATTEMPTS) {
          // Stop retrying, but never drop it silently — hand it to a human.
          delete acctState.failedAttempts[msg.id];
          seenIds.add(msg.id);
          totalReview++;
          reviewQueue.review.unshift({
            timestamp: msg.internalDate,
            // Recorded so a retired message can be found and reconsidered
            // later. Without it the entry names a subject and nothing the
            // sync can act on, and 28 of them became unrecoverable that way.
            messageId: msg.id,
            reason: `classification failed ${attempts} times — last error: ${err.message}`,
            relevant: null,
            eventType: null,
            title: null,
            journal: null,
            subject: msg.subject,
            from: msg.from,
            account: account.email,
            meta: null,
          });
        } else {
          acctState.failedAttempts[msg.id] = attempts;
          defer(msg);
        }
        continue;
      }

      // From here the email has an answer, so it is settled either way.
      consecutiveRateLimits = 0;
      seenIds.add(msg.id);
      delete acctState.failedAttempts[msg.id];

      const source = {
        threadId: msg.threadId,
        messageId: msg.id,
        subject: msg.subject,
        from: msg.from,
      };

      /*
       * A second opinion that costs nothing.
       *
       * Some subject lines have meant exactly one thing across every email
       * this tracker has read -- "...-Amendment required" has never been
       * anything but sent back. check-subject-rules.mjs proves that against
       * the whole registry and refuses any rule that has ever been two things.
       * So when the model reads one of those and answers something else, one
       * of them is wrong and a person should look.
       *
       * It flags rather than overrules: the rule sees a subject, the model saw
       * the body, and the body is usually the better witness. But this is how
       * the mislabelled ones get found instead of sitting there.
       */
      const bySubject = classifyBySubject(msg.subject);
      if (bySubject && result.relevant && result.event_type &&
          bySubject.eventType !== result.event_type) {
        result.needsReview = true;
        result.reviewReason =
          `The subject says "${bySubject.why}" (${bySubject.eventType}), ` +
          `but it was read as ${result.event_type}. One of the two is wrong.`;
      }

      if (result.needsReview) {
        totalReview++;
        reviewQueue.review.unshift({
          timestamp: msg.internalDate,
          reason: result.reviewReason,
          relevant: result.relevant,
          eventType: result.event_type,
          title: result.title,
          journal: result.journal,
          subject: msg.subject,
          from: msg.from,
          account: account.email,
          meta: result.meta,
        });
      }

      if (!result.relevant) {
        totalExcluded++;
        excludedLog.excluded.unshift({
          timestamp: msg.internalDate,
          reason: result.exclude_reason,
          subject: msg.subject,
          from: msg.from,
          account: account.email,
        });
        continue;
      }

      if (!result.title || !result.journal) {
        continue; // not enough to file — err on the side of not creating junk records
      }

      const filed = applyEvent(manuscriptsDb, {
        title: result.title,
        journal: result.journal,
        manuscriptNumber: result.manuscript_number || null,
        eventType: result.event_type,
        revisionRound: result.revision_round || null,
        doi: result.doi || null,
        publicationLink: result.publication_link || null,
        // Only the events that put the author on a clock carry one. Working it
        // out for, say, an acceptance would produce a date nobody asked for.
        deadline: ON_A_CLOCK[result.event_type]
          ? resolveDeadline({
              eventTimestamp: msg.internalDate,
              statedDate: result.deadline_date,
              statedDays: result.deadline_days,
              journal: result.journal,
              // The per-journal table describes amendment windows. A revision
              // runs on a much longer one, so it gets a deadline only when the
              // journal actually states it.
              policy: result.event_type === "sent_back" ? deadlinePolicy : {},
            })
          : null,
        summary: result.summary || "",
        timestamp: msg.internalDate,
        authorAccount: account.label,
        source,
        needsReview: result.needsReview || false,
      });

      // A tombstoned paper is refused, on purpose: somebody deleted it and a
      // later email must not rebuild it. Counted separately so a run that files
      // nothing because everything was deleted does not read as a run that
      // found nothing.
      if (filed) totalRelevant++;
      else totalSuppressed++;
    }

    if (sweeping) {
      // The whole point: a backwards sweep must not touch the watermark. Moving
      // it to the sweep's end date would declare everything up to then caught
      // up, skipping every message between the sweep and today.
      console.log(
        `[${account.label}] sweep complete; sync window left at ${acctState.lastSyncedAt}.`
      );
    } else {
      /*
       * Where the window lands, and why the order of the questions matters.
       *
       * This used to ask "is anything undecided?" before "was there more than
       * I fetched?", and rewound to the oldest DEFERRED message. Gmail lists
       * newest first, so on a backlog the messages fetched are the NEWEST
       * ones and the oldest deferred one is recent -- which moved the
       * watermark FORWARD, past hundreds of older messages never fetched.
       * Recovering from the October outage, one 20-message run advanced this
       * mailbox from 30 October to 23 November and silently dropped three
       * weeks of mail. See scripts/lib/watermark.mjs.
       */
      const decided = nextWatermark({
        current: acctState.lastSyncedAt,
        hitFetchCap,
        oldestUnprocessed,
        now: new Date().toISOString(),
      });
      acctState.lastSyncedAt = clampWatermark(decided.at, {
        current: acctState.lastSyncedAt,
        oldestUnprocessed,
      });
      acctState.holding = decided.holding;
      if (decided.holding) {
        console.log(
          `[${account.label}] holding sync window at ${acctState.lastSyncedAt} — ` +
          (fetchTruncated ? `fetch cut short (${truncationReason}).` : `${decided.reason}.`)
        );
      }
    }

    acctState.seenIds = Array.from(seenIds).slice(-MAX_SEEN_IDS_PER_ACCOUNT);

    // Don't let the retry ledger grow without bound as ids age out of seenIds.
    for (const id of Object.keys(acctState.failedAttempts)) {
      if (seenIds.has(id)) delete acctState.failedAttempts[id];
    }
  }

  excludedLog.excluded = excludedLog.excluded.slice(0, MAX_EXCLUDED_LOG);
  reviewQueue.review = reviewQueue.review.slice(0, MAX_REVIEW_QUEUE);
  manuscriptsDb.generatedAt = new Date().toISOString();
  /*
   * Stored in a fixed order, not the order it is read in.
   *
   * This used to sort by updatedAt, so the two papers that moved in a run were
   * lifted to the top and every line below them shifted: a run that changed two
   * records of 128 produced a 5,912-line diff. The repository is this tracker's
   * only audit trail -- the sole record of what it believed and when, and the
   * only way back from a bad classification -- and every commit read as a total
   * rewrite, so none of it could be reviewed.
   *
   * Sorting by id makes a commit show the papers that actually changed. The
   * dashboard sorts for reading, which is where that belongs.
   */
  manuscriptsDb.manuscripts.sort((a, b) => a.id.localeCompare(b.id));

  await saveJson(P.manuscripts, manuscriptsDb);
  await saveJson(P.state, state);
  await saveJson(P.excluded, excludedLog);
  await saveJson(P.review, reviewQueue);

  console.log(
    `Done. Inspected ${totalFetched}, classified ${totalClassified}, ` +
      `filed ${totalRelevant} manuscript event(s), excluded ${totalExcluded}, ` +
      `flagged ${totalReview} for review, ` +
      (totalSuppressed ? `suppressed ${totalSuppressed} about deleted paper(s), ` : "") +
      `deferred ${totalDeferred} to the next run` +
      (rateLimitedThisRun ? ` (${rateLimitedThisRun} of them rate limited).` : ".")
  );

  // A mailbox whose fetch was cut short is the loudest thing in this summary:
  // it is the difference between "a quiet hour" and "mail nobody has read".
  if (totalTruncated) {
    console.log(
      `${totalTruncated} mailbox fetch(es) were cut short by Gmail's rate limit. ` +
      `Their sync windows are held, so the next run continues where this one stopped.`
    );
  }

  /*
   * A caller that cannot come back for the deferred mail needs to know there
   * is any.
   *
   * A scheduled run defers freely: the window holds, and the next run an hour
   * later picks the mail up. A backfill has no next run -- it advances its
   * cursor to the following month and never looks back -- so a deferral there
   * is mail dropped, not mail postponed.
   *
   * The January-to-August backfill deferred 4,590 messages and filed nothing
   * at all, because the classifier's daily quota was already spent before it
   * began. It exited 0 for every month and reported "Swept 7 month(s); 0
   * failed". Seven months of history looked imported and none of it was, and
   * that stood for three days.
   */
  if (process.env.SYNC_SUMMARY_FILE) {
    await saveJson(process.env.SYNC_SUMMARY_FILE, {
      since: SWEEP.since ? SWEEP.since.toISOString() : null,
      until: SWEEP.until ? SWEEP.until.toISOString() : null,
      fetched: totalFetched,
      classified: totalClassified,
      filed: totalRelevant,
      excluded: totalExcluded,
      review: totalReview,
      suppressed: totalSuppressed,
      deferred: totalDeferred,
      rateLimited: rateLimitedThisRun,
      truncatedFetches: totalTruncated,
    });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
