/**
 * Known-answer checks for the registry rules that were learned the hard way.
 * Needs no API keys and no network: run it before touching registry.mjs.
 *
 *   node scripts/check-registry.mjs
 */
import { applyEvent, applyEdit, applyManualUpdate, undoManualUpdate, settleResemblanceFlags, isPinned, titleSimilarity, baseManuscriptNumber,
  isPlausibleManuscriptNumber, tombstoneFor, silence, isPublisherName, looksLikeLetter, KINDS, foldPublisherSubmissions } from "./lib/registry.mjs";
import { crossCheck, subjectSupports, isSameEmail, applySearchResults } from "./lib/linked.mjs";
import { searchInbox, queryFor, collectSearchResults } from "./lib/inbox-search.mjs";
import { ourAddresses, isFromOurselves, addressOf } from "./lib/ourselves.mjs";

const reg = { manuscripts: [] };
const ev = (o) => ({ revisionRound: null, doi: null, publicationLink: null, summary: "", needsReview: false, ...o });

// A paper submitted to International Orthopaedics, then rejected there.
applyEvent(reg, ev({ title: "Orthobiologics in Regenerative Orthopedics: A Scoping Review", journal: "International Orthopaedics", manuscriptNumber: "INOR-1", eventType: "new_submission", timestamp: "2026-03-01T00:00:00Z", source: { messageId: "m1" } }));
applyEvent(reg, ev({ title: "Orthobiologics in Regenerative Orthopedics: A Scoping Review", journal: "International Orthopaedics", manuscriptNumber: "INOR-1", eventType: "rejected", timestamp: "2026-03-20T00:00:00Z", source: { messageId: "m2" } }));

const m = reg.manuscripts[0];
console.log("after rejection  -> bucket:", m.bucket, "| submissions:", m.submissions.length, "| outcomes:", m.submissions.map(s => s.outcome).join(","));

// The transfer OFFER that leaks through as relevant: an "other" event at the
// journal that just rejected it.
applyEvent(reg, ev({ title: "Orthobiologics in Regenerative Orthopedics: A Scoping Review", journal: "International Orthopaedics", manuscriptNumber: null, eventType: "other", timestamp: "2026-03-21T00:00:00Z", source: { messageId: "m3" } }));

console.log("after the offer  -> bucket:", m.bucket, "| submissions:", m.submissions.length, "| outcomes:", m.submissions.map(s => s.outcome).join(","));
console.log("timeline:", m.timeline.map(t => t.eventType).join(" -> "));

// And an "other" at a journal the paper was never at: timeline only, no submission.
applyEvent(reg, ev({ title: "Orthobiologics in Regenerative Orthopedics: A Scoping Review", journal: "Some Other Journal", manuscriptNumber: null, eventType: "other", timestamp: "2026-03-22T00:00:00Z", source: { messageId: "m4" } }));
console.log("after stray other-> submissions:", m.submissions.length, "| journals:", m.submissions.map(s => s.journal).join(","));

let failures = 0;
const check = (name, ok) => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}`); if (!ok) failures++; };

console.log("");
check("a transfer offer opens no phantom live submission",
  m.submissions.length === 1 && m.submissions[0].outcome === "rejected" && m.bucket === "needs_action");
check('an ambiguous "other" event does not overwrite a real status',
  m.currentStatus === "Rejected");

// A backfilled event landing after later ones must not speak for the present.
const reg2 = { manuscripts: [] };
applyEvent(reg2, ev({ title: "Late Arrival", journal: "Journal A", eventType: "rejected", timestamp: "2026-08-01T00:00:00Z", source: { messageId: "a1" } }));
applyEvent(reg2, ev({ title: "Late Arrival", journal: "Journal A", eventType: "under_review", timestamp: "2026-04-01T00:00:00Z", source: { messageId: "a2" } }));
const m2 = reg2.manuscripts[0];
check("a stale event joins the timeline without rewriting current status",
  m2.currentStatus === "Rejected" && m2.bucket === "needs_action" && m2.timeline.length === 2);
check("statusHistory is sorted however events arrive",
  m2.submissions[0].statusHistory.map((h) => h.timestamp).join() ===
    [...m2.submissions[0].statusHistory].map((h) => h.timestamp).sort().join());

// The sync window overlaps deliberately, so the same message will arrive twice.
const before = m2.timeline.length;
applyEvent(reg2, ev({ title: "Late Arrival", journal: "Journal A", eventType: "rejected", timestamp: "2026-08-01T00:00:00Z", source: { messageId: "a1" } }));
check("a replayed message is filed once", m2.timeline.length === before);

// The same notice arriving twice from two mailboxes, with different ids.
const reg3 = { manuscripts: [] };
applyEvent(reg3, ev({ title: "Forwarded Twice", journal: "Journal B", eventType: "new_submission", timestamp: "2026-08-24T09:00:00Z", source: { messageId: "gmail-1" } }));
applyEvent(reg3, ev({ title: "Forwarded Twice", journal: "Journal B", eventType: "new_submission", timestamp: "2026-08-24T09:04:00Z", source: { messageId: "outlook-1" } }));
const m3 = reg3.manuscripts[0];
check("the same notice from two mailboxes is filed once", m3.timeline.length === 1);

// A different outcome on the same day is still a real, separate event.
applyEvent(reg3, ev({ title: "Forwarded Twice", journal: "Journal B", eventType: "rejected", timestamp: "2026-08-24T18:00:00Z", source: { messageId: "gmail-2" } }));
check("a different outcome the same day still files", m3.timeline.length === 2 && m3.currentStatus === "Rejected");

// Two different papers at one journal on one day are not a duplicate. Real
// data had exactly this: World Journal of Orthopedics 116723 and 119301.
const reg4 = { manuscripts: [] };
applyEvent(reg4, ev({ title: "Two Papers One Day", journal: "World Journal of Orthopedics", manuscriptNumber: "116723", eventType: "new_submission", timestamp: "2026-04-28T03:22:00Z", source: { messageId: "w1" } }));
applyEvent(reg4, ev({ title: "Two Papers One Day", journal: "World Journal of Orthopedics", manuscriptNumber: "119301", eventType: "new_submission", timestamp: "2026-04-28T08:42:00Z", source: { messageId: "w2" } }));
check("distinct manuscript numbers are not merged", reg4.manuscripts[0].timeline.length === 2);

// A duplicate often carries the DOI; dropping it would lose a fact.
const reg5 = { manuscripts: [] };
applyEvent(reg5, ev({ title: "DOI On The Second Copy", journal: "Journal C", eventType: "accepted", timestamp: "2026-08-18T09:30:00Z", source: { messageId: "d1" } }));
applyEvent(reg5, ev({ title: "DOI On The Second Copy", journal: "Journal C", eventType: "accepted", timestamp: "2026-08-18T09:50:00Z", doi: "10.1000/xyz", source: { messageId: "d2" } }));
const m5 = reg5.manuscripts[0];
check("a merged duplicate still yields its DOI", m5.timeline.length === 1 && m5.doi === "10.1000/xyz");

// ---- Hand edits -------------------------------------------------------
// The whole point of an override is that automation cannot undo it. Each of
// these fails loudly if a later email reverts a person's correction.

const reg6 = { manuscripts: [] };
applyEvent(reg6, ev({ title: "Pinned Paper", journal: "Journal D", eventType: "new_submission", timestamp: "2026-08-01T00:00:00Z", source: { messageId: "p1" } }));
const m6 = reg6.manuscripts[0];

applyEdit(m6, { bucket: "in_review" });
check("an edit moves the card", m6.bucket === "in_review");
check("and records the previous value", m6.edits[0].changes[0].from === "in_review");

// The event that would have moved it back.
applyEvent(reg6, ev({ title: "Pinned Paper", journal: "Journal D", eventType: "rejected", timestamp: "2026-08-05T00:00:00Z", source: { messageId: "p2" } }));
check("a later email does not move a pinned card", m6.bucket === "in_review");
check("but the event still reaches the timeline", m6.timeline.length === 2);

applyEdit(m6, { title: "A Properly Corrected Title" });
applyEvent(reg6, ev({ title: "A Much Longer Automatically Extracted Title That Would Otherwise Win", journal: "Journal D", eventType: "under_review", timestamp: "2026-08-09T00:00:00Z", source: { messageId: "p3" } }));
check("a longer extracted title cannot overwrite a corrected one", m6.title === "A Properly Corrected Title");
check("a renamed manuscript stays findable", m6.titleNormalized === "a properly corrected title");

// Releasing hands the field back rather than trapping it forever.
applyEdit(m6, { bucket: null });
check("releasing a field unpins it", !isPinned(m6, "bucket"));
applyEvent(reg6, ev({ title: "Pinned Paper", journal: "Journal D", eventType: "rejected", timestamp: "2026-08-12T00:00:00Z", source: { messageId: "p4" } }));
check("and automation resumes control", m6.bucket === "needs_action");

// Journal and status pin independently of one another.
const reg7 = { manuscripts: [] };
applyEvent(reg7, ev({ title: "Split Pins", journal: "Journal E", eventType: "new_submission", timestamp: "2026-08-01T00:00:00Z", source: { messageId: "s1" } }));
const m7 = reg7.manuscripts[0];
applyEdit(m7, { currentJournal: "Corrected Journal Name" });
applyEvent(reg7, ev({ title: "Split Pins", journal: "Journal E", eventType: "accepted", timestamp: "2026-08-06T00:00:00Z", source: { messageId: "s2" } }));
check("a pinned journal survives", m7.currentJournal === "Corrected Journal Name");
check("an unpinned status still updates", m7.currentStatus === "Accepted (awaiting publication)");

// Renaming used to split a manuscript in two: the journal keeps sending the
// title it was given, which then matched nothing.
const reg8 = { manuscripts: [] };
applyEvent(reg8, ev({ title: "Original Journal Wording", journal: "Journal F", eventType: "new_submission", timestamp: "2026-08-01T00:00:00Z", source: { messageId: "r1" } }));
applyEdit(reg8.manuscripts[0], { title: "A Completely Different Corrected Title" });
applyEvent(reg8, ev({ title: "Original Journal Wording", journal: "Journal F", eventType: "rejected", timestamp: "2026-08-12T00:00:00Z", source: { messageId: "r2" } }));
check("a rename does not split the manuscript", reg8.manuscripts.length === 1);
check("and later email still lands on it", reg8.manuscripts[0].timeline.length === 2);

let rejected = false;
try { applyEdit(m7, { bucket: "in_review", somethingElse: "x" }); } catch { rejected = true; }
check("an unknown field is refused", rejected);

// A journal name the publisher styles in lower case. The name matcher demands
// an initial capital -- that is what stops an ordinary sentence word being read
// as a journal -- so Nature Portfolio's entire npj family failed it silently,
// and an amendment notice from npj Digital Medicine sat unfiled for months.
const { journalFromSubject } = await import("./backfill/extract.mjs");
check(
  "a lower-case publisher style is still read as a journal",
  journalFromSubject("Re: npj Digital Medicine-Amendment required") === "npj Digital Medicine"
);
check(
  "and so is a longer one",
  journalFromSubject("Re: npj Systems Biology and Applications-Amendment required") ===
    "npj Systems Biology and Applications"
);
check(
  "an ordinary capitalised name is unaffected",
  journalFromSubject("Re: European Spine Journal-Amendment required") === "European Spine Journal"
);
check(
  "and a person is still not a journal",
  journalFromSubject("Dear Dr Muthu-Amendment required") === null
);

// --- provider failures: which ones are the email's fault --------------------
//
// The distinction that stranded 28 messages. A run that hits 429s and a 503
// has hit nothing but temporary walls; counting that as a strike against the
// email retires perfectly classifiable mail into the review queue after three
// bad afternoons.
const { completeWithChain, buildProviderChain } = await import("./lib/providers.mjs");

const failing = (id, props) => ({
  id, model: id,
  async complete() { throw Object.assign(new Error(`${id} failed`), props); },
});

const chainError = async (providers) => {
  try {
    await completeWithChain(providers, { system: "s", user: "u", attemptsPerProvider: 1 });
    return null;
  } catch (err) {
    return err;
  }
};

{
  // Quota spent on one provider, busy model on the other: defer, do not blame.
  const err = await chainError([
    failing("groq", { retryable: true, rateLimited: true, status: 429 }),
    failing("gemini", { retryable: true, rateLimited: false, status: 503 }),
  ]);
  check("a 429 mixed with a 503 is still deferred without penalty", err?.deferrable === true);
  check("and it is not misreported as purely rate limited", err?.rateLimited === false);
}

{
  const err = await chainError([
    failing("groq", { retryable: true, rateLimited: true, status: 429 }),
    failing("gemini", { retryable: true, rateLimited: true, status: 429 }),
  ]);
  check("every provider rate limited still defers", err?.deferrable === true);
  check("and is reported as rate limited", err?.rateLimited === true);
}

{
  // The real case, from a live run: an account with no Cerebras quota answers
  // 402 on every message. 402 is neither 429 nor 5xx, so the earlier fix --
  // which keyed on `retryable` -- let it count as a strike against the email.
  // Billing status is a fact about the account, never about the message.
  const err = await chainError([
    failing("cerebras", { retryable: false, rateLimited: false, deferrable: true, status: 402 }),
    failing("groq", { retryable: true, rateLimited: true, deferrable: true, status: 429 }),
  ]);
  check("a payment-required provider does not blame the email", err?.deferrable === true);
}

{
  // A malformed answer IS about this email. It must spend an attempt, or a
  // genuinely unclassifiable message would be retried forever.
  const err = await chainError([
    failing("groq", { retryable: true, rateLimited: true, status: 429 }),
    failing("gemini", { retryable: false, rateLimited: false, status: 400 }),
  ]);
  check("a real failure among them is not deferred", err?.deferrable === false);
}

// --- the output budget escalates rather than returning truncated JSON -------
{
  const realFetch = globalThis.fetch;
  const reserved = [];
  globalThis.fetch = async (url, options = {}) => {
    const body = JSON.parse(options.body);
    reserved.push(body.max_completion_tokens);
    // Answer the first (small) request with a cutoff, the second with content.
    const truncated = reserved.length === 1;
    return new Response(JSON.stringify({
      choices: [{
        finish_reason: truncated ? "length" : "stop",
        message: { content: JSON.stringify({ relevant: false }) },
      }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const chain = buildProviderChain({ GROQ_API_KEY: "test-key" });
    const groq = chain.find((p) => p.id === "groq");
    check("a groq provider is built from a key alone", Boolean(groq));
    if (groq) {
      await groq.complete({ system: "s", user: "u" });
      check("the first request reserves the small budget", reserved[0] === 1024);
      check("a cutoff escalates rather than failing", reserved[1] === 4096);
      check("and it escalates only once", reserved.length === 2);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
}

// --- the second opinion, and what happens without it ------------------------
//
// Off must not mean credulous. The model's own doubt has to reach a human
// instead of another model, or switching this off to save quota would quietly
// start filing shaky answers as though they were certain.
{
  const { classifyEmail } = await import("./lib/classify.mjs");
  const realFetch = globalThis.fetch;
  let calls = 0;

  const answerWith = (confidence) => async () => {
    calls++;
    return new Response(JSON.stringify({
      choices: [{
        finish_reason: "stop",
        message: { content: JSON.stringify({
          relevant: true, event_type: "sent_back", confidence,
          title: "A Paper", journal: "A Journal",
        }) },
      }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  const email = { subject: "s", from: "f", date: "d", text: "t" };
  const prevVerify = process.env.CLASSIFY_VERIFY;
  const prevKeys = [process.env.GROQ_API_KEY, process.env.CEREBRAS_API_KEY, process.env.GEMINI_API_KEY];
  process.env.GROQ_API_KEY = "k1";
  process.env.CEREBRAS_API_KEY = "k2";
  delete process.env.GEMINI_API_KEY;

  try {
    // Off: one call only, and a low-confidence answer is flagged.
    delete process.env.CLASSIFY_VERIFY;
    globalThis.fetch = answerWith("low");
    calls = 0;
    let out = await classifyEmail(email);
    check("with verification off only one model is called", calls === 1);
    check("and a low-confidence answer is flagged for a human", out.needsReview === true);
    check("with a reason that says why it was unverified", /switched off/i.test(out.reviewReason || ""));

    // Off, but the model was certain: trusted, not flagged.
    globalThis.fetch = answerWith("high");
    calls = 0;
    out = await classifyEmail(email);
    check("a high-confidence answer is trusted without a second call", calls === 1 && out.needsReview === false);

    // On: the second model is actually consulted again.
    process.env.CLASSIFY_VERIFY = "1";
    globalThis.fetch = answerWith("high");
    calls = 0;
    out = await classifyEmail(email);
    check("CLASSIFY_VERIFY=1 restores the second opinion", calls === 2);
  } finally {
    globalThis.fetch = realFetch;
    if (prevVerify === undefined) delete process.env.CLASSIFY_VERIFY; else process.env.CLASSIFY_VERIFY = prevVerify;
    [["GROQ_API_KEY", prevKeys[0]], ["CEREBRAS_API_KEY", prevKeys[1]], ["GEMINI_API_KEY", prevKeys[2]]]
      .forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  }
}

// A provider named in the allowlist but never keyed is dropped silently by the
// filter. Silence is how the Outlook mailbox went unread for seven months.
{
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (msg) => warnings.push(String(msg));
  try {
    buildProviderChain({ GROQ_API_KEY: "k", CLASSIFIER_PROVIDERS: "cerebras,groq" });
  } finally {
    console.warn = realWarn;
  }
  check("an allowlisted provider with no key is named out loud", warnings.some((w) => /cerebras/.test(w)));
}

// The same thing through the real HTTP path, not a hand-made error object:
// the status-to-flags mapping is where the bug actually lived.
{
  const realFetch = globalThis.fetch;
  const statusOf = async (status, body) => {
    globalThis.fetch = async () =>
      new Response(body, { status, headers: { "content-type": "application/json" } });
    try {
      const chain = buildProviderChain({ GROQ_API_KEY: "k", CLASSIFIER_PROVIDERS: "groq" });
      await completeWithChain(chain, { system: "s", user: "u", attemptsPerProvider: 1 });
      return null;
    } catch (err) {
      return err;
    } finally {
      globalThis.fetch = realFetch;
    }
  };

  const paid = await statusOf(402, '{"message":"Payment required"}');
  check("402 from the wire is deferrable", paid?.deferrable === true);
  check("but not worth retrying", /402/.test(paid?.message || ""));

  const authed = await statusOf(401, '{"message":"bad key"}');
  check("401 from the wire is deferrable too", authed?.deferrable === true);

  const bad = await statusOf(400, '{"message":"malformed request"}');
  check("400 stays the email's problem", bad?.deferrable === false);
}

// --- the sync window must not walk backwards ---------------------------------
//
// The rule the sync applies, extracted so it can be exercised without Gmail:
// the overlap is a safety margin on a window that FINISHED. Applied to a
// window being held open because work remains, it compounds -- each run
// subtracts another two days from a point already rewound, and the mailbox
// slides into the past. One did: 8 August to 5 August in a day, three times
// faster once the schedule went hourly.
const OVERLAP_DAYS = 2, DAY = 86400000;
const sinceFor = (state) =>
  new Date(new Date(state.lastSyncedAt).getTime() - (state.holding ? 0 : OVERLAP_DAYS * DAY));

{
  // A finished window still gets its overlap: that is what catches an email
  // that landed at the boundary while the last run was mid-flight.
  const clean = { lastSyncedAt: "2026-08-20T00:00:00.000Z", holding: false };
  const back = (new Date(clean.lastSyncedAt) - sinceFor(clean)) / DAY;
  check("a completed window still re-scans the overlap", back === OVERLAP_DAYS);
}

{
  const held = { lastSyncedAt: "2026-08-20T00:00:00.000Z", holding: true };
  check(
    "a held window is not rewound again",
    sinceFor(held).toISOString() === held.lastSyncedAt
  );
}

{
  // The regression itself: hold the window ten runs in a row, each time at the
  // oldest thing still outstanding, and the start must not creep backwards.
  let state = { lastSyncedAt: "2026-08-20T00:00:00.000Z", holding: true };
  const first = sinceFor(state).getTime();
  for (let run = 0; run < 10; run++) {
    const since = sinceFor(state);
    // Worst case: the oldest undecided message sits right at the window start.
    state = { lastSyncedAt: since.toISOString(), holding: true };
  }
  check("ten held runs do not walk the window into the past", sinceFor(state).getTime() === first);
}

{
  // And the same loop under the old rule, to show the check has teeth.
  const oldRule = (st) => new Date(new Date(st.lastSyncedAt).getTime() - OVERLAP_DAYS * DAY);
  let st = { lastSyncedAt: "2026-08-20T00:00:00.000Z" };
  for (let run = 0; run < 10; run++) st = { lastSyncedAt: oldRule(st).toISOString() };
  const drift = (Date.parse("2026-08-20T00:00:00.000Z") - Date.parse(st.lastSyncedAt)) / DAY;
  check("the old rule really did drift, 2 days per run", drift === 20);
}

// --- revisions get their own section -----------------------------------------
//
// "In review" means the journal is working on it. A revision request means YOU
// are, and the two sat in one pile -- so a paper waiting on your revision read
// as a paper you could forget about.
{
  const reg = { manuscripts: [] };
  applyEvent(reg, ev({ title: "Needs A Revision", journal: "Journal R", eventType: "new_submission", timestamp: "2026-08-01T00:00:00Z", source: { messageId: "rv1" } }));
  applyEvent(reg, ev({ title: "Needs A Revision", journal: "Journal R", eventType: "revision_requested", timestamp: "2026-08-10T00:00:00Z", source: { messageId: "rv2" } }));
  check("a revision request lands in its own section", reg.manuscripts[0].bucket === "revisions_pending");

  // And the states around it must not have moved with it.
  const under = { manuscripts: [] };
  applyEvent(under, ev({ title: "Just Under Review", journal: "Journal S", eventType: "under_review", timestamp: "2026-08-10T00:00:00Z", source: { messageId: "ur1" } }));
  check("under review is still in review", under.manuscripts[0].bucket === "in_review");

  const acc = { manuscripts: [] };
  applyEvent(acc, ev({ title: "Accepted Paper", journal: "Journal T", eventType: "accepted", timestamp: "2026-08-10T00:00:00Z", source: { messageId: "ac1" } }));
  check("accepted counts as published", acc.manuscripts[0].bucket === "published");
  // Production paperwork after acceptance keeps it there; a rejection does not.
  applyEvent(acc, ev({ title: "Accepted Paper", journal: "Journal T", eventType: "sent_back", timestamp: "2026-08-20T00:00:00Z", source: { messageId: "ac2" } }));
  check("a post-acceptance form does not pull it out of Published", acc.manuscripts[0].bucket === "published");

  const back = { manuscripts: [] };
  applyEvent(back, ev({ title: "Sent Back Paper", journal: "Journal U", eventType: "sent_back", timestamp: "2026-08-10T00:00:00Z", source: { messageId: "sb1" } }));
  check("sent back is still needs action", back.manuscripts[0].bucket === "needs_action");

  // Moving on clears it again, so a finished revision does not linger.
  applyEvent(reg, ev({ title: "Needs A Revision", journal: "Journal R", eventType: "under_review", timestamp: "2026-08-20T00:00:00Z", source: { messageId: "rv3" } }));
  check("and it leaves the section once the journal takes it back", reg.manuscripts[0].bucket === "in_review");
}

// --- two papers that read alike stay two papers ------------------------------
//
// These are real titles, from two real studies. Character-bigram Dice scores
// them 0.835, over the 0.82 the matcher used to merge on, so one record
// swallowed the other's rejection and a rejected paper showed no sign of ever
// having been submitted. Nothing in the wording says they are the same work,
// so nothing in the code may decide that they are.
{
  const first =
    "How Does Pelvic Fixation Fail in Adult Spinal Deformity? A Construct-Stratified Systematic Review and Meta-Analysis";
  const second =
    "How Often Does Pelvic Fixation Fail After Adult Spinal Deformity Surgery? A Systematic Review and Proportional Meta-Analysis";
  check("the two titles really are close enough to have merged", titleSimilarity(first, second) >= 0.82);

  const reg = { manuscripts: [] };
  applyEvent(reg, ev({ title: first, journal: "Global Spine Journal", manuscriptNumber: "GSJ-26-1654", eventType: "new_submission", timestamp: "2026-08-16T00:00:00Z", source: { messageId: "pf1" } }));
  applyEvent(reg, ev({ title: second, journal: "Global Spine Journal", manuscriptNumber: "GSJ-26-1720", eventType: "new_submission", timestamp: "2026-08-25T00:00:00Z", source: { messageId: "pf2" } }));

  check("a near-identical title opens its own record", reg.manuscripts.length === 2);
  check("and each keeps its own manuscript number", reg.manuscripts.map((m) => m.currentManuscriptNumber).join() === "GSJ-26-1654,GSJ-26-1720");

  // Separating them is the safe default, not the certain answer, so the second
  // record has to say what it was nearly filed under.
  const opened = reg.manuscripts[1];
  check("and asks a human to confirm they differ", opened.needsReview === true);
  check("and names the paper it resembles", (opened.reviewReason || "").includes(first));

  // The rejection that went missing: it must land on the paper it names.
  applyEvent(reg, ev({ title: first, journal: "Global Spine Journal", manuscriptNumber: "GSJ-26-1654", eventType: "rejected", timestamp: "2026-08-21T00:00:00Z", source: { messageId: "pf3" } }));
  check("and a rejection files against its own paper", reg.manuscripts[0].bucket === "needs_action");
  check("and leaves the other alone", reg.manuscripts[1].bucket === "in_review");
}

// --- an exact title still matches, however it is punctuated ------------------
//
// The bar is an exact title, not an identical string: journals re-typeset what
// they were given. Normalisation absorbs that, so no alias is needed and none
// is invented -- a rename is something a person records, by hand.
{
  const reg = { manuscripts: [] };
  applyEvent(reg, ev({ title: "Sclerostin Inhibition & Bone Anabolism: A Review", journal: "Journal T", eventType: "new_submission", timestamp: "2026-08-16T00:00:00Z", source: { messageId: "tx1" } }));
  applyEvent(reg, ev({ title: "Sclerostin inhibition and bone anabolism - a review", journal: "Journal T", eventType: "under_review", timestamp: "2026-08-20T00:00:00Z", source: { messageId: "tx2" } }));

  check("punctuation and case do not split a record", reg.manuscripts.length === 1);
  check("and no alias is invented for it", (reg.manuscripts[0].titleAliases || []).length === 0);
  check("and the flag is not raised on an exact match", reg.manuscripts[0].needsReview === false);
}

// --- a title far from everything opens quietly -------------------------------
{
  const reg = { manuscripts: [] };
  applyEvent(reg, ev({ title: "Rotator Cuff Repair in Diabetics", journal: "Journal U", eventType: "new_submission", timestamp: "2026-08-16T00:00:00Z", source: { messageId: "fa1" } }));
  applyEvent(reg, ev({ title: "Bone Cement Leakage After Vertebroplasty", journal: "Journal U", eventType: "new_submission", timestamp: "2026-08-17T00:00:00Z", source: { messageId: "fa2" } }));

  check("an unrelated title opens a record without a flag", reg.manuscripts.length === 2 && reg.manuscripts[1].needsReview === false);
}

// --- a hand-set alias is still a matching key --------------------------------
//
// The one way a rename gets recorded now, so it has to keep working.
{
  const reg = { manuscripts: [] };
  applyEvent(reg, ev({ title: "Old Name For A Paper", journal: "Journal V", eventType: "new_submission", timestamp: "2026-08-16T00:00:00Z", source: { messageId: "al1" } }));
  applyEdit(reg.manuscripts[0], { title: "New Name For A Paper" });
  applyEvent(reg, ev({ title: "Old Name For A Paper", journal: "Journal V", eventType: "under_review", timestamp: "2026-08-20T00:00:00Z", source: { messageId: "al2" } }));

  check("an edit records the previous title", (reg.manuscripts[0].titleAliases || []).includes("Old Name For A Paper"));
  check("and the old title keeps matching", reg.manuscripts.length === 1);
}

// --- a revision round is the same paper --------------------------------------
//
// JOA-D-26-01135R1 and JOA-D-26-01135R4 are one submission on its first and
// fourth revision. Compared literally they were two, and the registry duly
// carried two records for one paper -- the revision emails, the ones bearing
// deadlines, landing on the half with no history.
{
  check("the round is not part of the number", baseManuscriptNumber("JOA-D-26-01135R4") === "joa-d-26-01135");
  check("however the journal punctuates it", baseManuscriptNumber("GSJ-26-0695.R1") === "gsj-26-0695");
  check("and a number without one is unchanged", baseManuscriptNumber("GSJ-26-1654") === "gsj-26-1654");

  const reg = { manuscripts: [] };
  applyEvent(reg, ev({ title: "A Paper Under Revision", journal: "The Journal of Arthroplasty", manuscriptNumber: "JOA-D-26-01135R1", eventType: "new_submission", timestamp: "2026-08-01T00:00:00Z", source: { messageId: "jr1" } }));
  applyEvent(reg, ev({ title: "A Completely Different Wording The Journal Used", journal: "The Journal of Arthroplasty", manuscriptNumber: "JOA-D-26-01135R4", eventType: "revision_requested", timestamp: "2026-09-01T00:00:00Z", source: { messageId: "jr2" } }));
  check("a later round lands on the same record", reg.manuscripts.length === 1);
  check("and brings its event with it", reg.manuscripts[0].timeline.length === 2);

  // But a different paper at the same journal must still be its own record.
  applyEvent(reg, ev({ title: "An Unrelated Paper Entirely", journal: "The Journal of Arthroplasty", manuscriptNumber: "JOA-D-26-09999", eventType: "new_submission", timestamp: "2026-09-02T00:00:00Z", source: { messageId: "jr3" } }));
  check("a different number is still a different paper", reg.manuscripts.length === 2);
}

// --- not everything shaped like an id is a manuscript number -----------------
//
// This registry has a paper whose number is "EMID:8291c19a770456c2", read out
// of a mail footer. A wrong number is worse than none: it is what the next
// email matches on.
{
  for (const good of ["JOA-D-26-01135R4", "GSJ-26-0695.R1", "127479", "JBJSOA-D-26-00274"]) {
    check(`"${good}" is a manuscript number`, isPlausibleManuscriptNumber(good));
  }
  for (const junk of ["EMID:8291c19a770456c2", "10.1007/978-1-0716-5614-3_10", "", "a b c", "no-digits-here"]) {
    check(`"${junk}" is not`, !isPlausibleManuscriptNumber(junk));
  }

  const reg = { manuscripts: [] };
  applyEvent(reg, ev({ title: "First Paper With A Junk Number", journal: "Journal X", manuscriptNumber: "EMID:8291c19a770456c2", eventType: "new_submission", timestamp: "2026-08-01T00:00:00Z", source: { messageId: "e1" } }));
  applyEvent(reg, ev({ title: "Second Paper With The Same Junk Number", journal: "Journal X", manuscriptNumber: "EMID:8291c19a770456c2", eventType: "new_submission", timestamp: "2026-08-02T00:00:00Z", source: { messageId: "e2" } }));
  check("a junk id does not merge two papers", reg.manuscripts.length === 2);
}

// --- a delete has to hold ----------------------------------------------------
//
// Deleting removed the record but not the mail, so the next email rebuilt it.
// One paper here was deleted on 10 September, returned, and deleted again on
// the 12th.
{
  const reg = { manuscripts: [] };
  applyEvent(reg, ev({ title: "A Paper Somebody Deleted", journal: "Journal Y", manuscriptNumber: "JY-26-001", eventType: "new_submission", timestamp: "2026-08-01T00:00:00Z", source: { messageId: "t1" } }));
  const doomed = reg.manuscripts[0];

  reg.tombstones = [tombstoneFor(doomed, "2026-09-01T00:00:00Z")];
  reg.manuscripts = [];

  const again = applyEvent(reg, ev({ title: "A Paper Somebody Deleted", journal: "Journal Y", manuscriptNumber: "JY-26-001", eventType: "rejected", timestamp: "2026-09-02T00:00:00Z", source: { messageId: "t2" } }));
  check("a later email does not rebuild a deleted paper", reg.manuscripts.length === 0);
  check("and the caller is told it was refused", again === null);

  // A revision of the deleted submission is the same paper, so also suppressed.
  applyEvent(reg, ev({ title: "Retitled By The Journal Meanwhile", journal: "Journal Y", manuscriptNumber: "JY-26-001R2", eventType: "revision_requested", timestamp: "2026-09-03T00:00:00Z", source: { messageId: "t3" } }));
  check("nor by a later round of the same submission", reg.manuscripts.length === 0);

  // But it is not a ban on the subject: a genuinely new submission files.
  applyEvent(reg, ev({ title: "A Brand New Paper About Something Else", journal: "Journal Y", manuscriptNumber: "JY-26-777", eventType: "new_submission", timestamp: "2026-09-04T00:00:00Z", source: { messageId: "t4" } }));
  check("a different paper still files normally", reg.manuscripts.length === 1);
}

// --- silence is itself information -------------------------------------------
{
  const now = Date.parse("2026-09-13T00:00:00Z");
  const at = (bucket, daysAgo) => ({ bucket, updatedAt: new Date(now - daysAgo * 86400000).toISOString() });

  check("a fresh submission is not stale", silence(at("in_review", 10), now).stale === false);
  check("a submission silent for six months is", silence(at("in_review", 180), now).stale === true);
  check("and it says how long", silence(at("in_review", 180), now).days === 180);
  check("a revision owed for six weeks is stale sooner", silence(at("revisions_pending", 45), now).stale === true);
  check("but not at a fortnight", silence(at("revisions_pending", 14), now).stale === false);
  check("a published paper is never stale", silence(at("published", 900), now).stale === false);
  check("a record with no date says nothing", silence({ bucket: "in_review" }, now) === null);
}

// --- a rejection closes a submission, not the paper -------------------------
//
// "Is Three-Level Hybrid Cervical Surgery as Safe as Three-Level ACDF" went to
// JBJS Open Access on 3 September and was rejected by Archives of Orthopaedic
// and Trauma Surgery on the 5th. The rejection, being newest, moved the card to
// "needs action" as though a new home were wanted. It was already in one.
{
  const reg = { manuscripts: [] };
  applyEvent(reg, ev({ title: "A Paper At Two Journals", journal: "Journal A", manuscriptNumber: "A-1", eventType: "new_submission", timestamp: "2026-08-01T00:00:00Z", source: { messageId: "x1" } }));
  applyEvent(reg, ev({ title: "A Paper At Two Journals", journal: "Journal B", manuscriptNumber: "B-1", eventType: "new_submission", timestamp: "2026-09-03T00:00:00Z", source: { messageId: "x2" } }));
  applyEvent(reg, ev({ title: "A Paper At Two Journals", journal: "Journal A", manuscriptNumber: "A-1", eventType: "rejected", timestamp: "2026-09-05T00:00:00Z", source: { messageId: "x3" } }));

  const m = reg.manuscripts[0];
  check("a rejection at one journal does not ask for action while another is live", m.bucket === "in_review");
  check("and the rejection is still on the record", m.timeline.some((t) => t.eventType === "rejected"));

  // But when nothing is left, it does need a new home.
  applyEvent(reg, ev({ title: "A Paper At Two Journals", journal: "Journal B", manuscriptNumber: "B-1", eventType: "rejected", timestamp: "2026-09-06T00:00:00Z", source: { messageId: "x4" } }));
  check("and once the last one goes, it asks", m.bucket === "needs_action");
}

// --- submitted and under review are one section -----------------------------
{
  const reg = { manuscripts: [] };
  applyEvent(reg, ev({ title: "Freshly Submitted Paper", journal: "Journal C", eventType: "new_submission", timestamp: "2026-09-01T00:00:00Z", source: { messageId: "s1" } }));
  check("a new submission sits with the journal", reg.manuscripts[0].bucket === "in_review");
  applyEvent(reg, ev({ title: "Freshly Submitted Paper", journal: "Journal C", eventType: "under_review", timestamp: "2026-09-02T00:00:00Z", source: { messageId: "s2" } }));
  check("and going under review does not move it", reg.manuscripts[0].bucket === "in_review");
}

// --- a publisher is not a journal -------------------------------------------
{
  check("Springer Nature is a publisher", isPublisherName("Springer Nature"));
  check("and so is Wolters Kluwer", isPublisherName("wolters kluwer"));
  // A named list, not a pattern: these are real journals named after houses.
  for (const journal of ["Frontiers in Surgery", "BMC Public Health", "Nature Medicine", "European Spine Journal"]) {
    check(`"${journal}" is a journal`, !isPublisherName(journal));
  }

  const reg = { manuscripts: [] };
  applyEvent(reg, ev({ title: "A Paper Springer Signed For", journal: "European Spine Journal", eventType: "new_submission", timestamp: "2026-08-01T00:00:00Z", source: { messageId: "p1" } }));
  applyEvent(reg, ev({ title: "A Paper Springer Signed For", journal: "Springer Nature", eventType: "under_review", timestamp: "2026-09-01T00:00:00Z", source: { messageId: "p2" } }));
  const m = reg.manuscripts[0];
  check("a publisher does not overwrite the journal a paper is with", m.currentJournal === "European Spine Journal");
  // It used to be flagged for a person to fix, on every sync, on thirty cards.
  // The update is about the open submission, so it now simply joins it.
  check("and the update joins that journal's submission, unflagged",
    !m.needsReview && m.submissions.length === 1 && m.submissions[0].journal === "European Spine Journal");
}

// --- the group forwarding to itself -----------------------------------------
//
// A forward arrives dated today, not when the journal wrote, so a rejection
// passed on weeks later becomes the newest thing known about a paper.
{
  const ours = ourAddresses(
    [{ email: "drsathishmuthu@gmail.com" }, { email: "dhibinvikash1@gmail.com" }],
    ["dhibinvikash@outlook.com"]
  );
  check("one of us forwarding is ours", isFromOurselves("Dr Colleague Muthu <drsathishmuthu@gmail.com>", ours));
  check("however the address is capitalised", isFromOurselves("<DHIbinvikash@outlook.com>", ours));

  // Narrow on purpose: journals and editors write from personal addresses too,
  // and this registry has real events from both.
  check("a journal on gmail still files", !isFromOurselves("journalofarthroplasty@gmail.com", ours));
  check("and an editor writing personally still files", !isFromOurselves("louie.philip@gmail.com", ours));
  check("and a journal's own system files", !isFromOurselves("Global Spine Journal <onbehalfof@manuscriptcentral.com>", ours));
  check("a From with no address is not ours", !isFromOurselves("Editorial Office", ours));
  check("an address is read out of a display name", addressOf("Dr Colleague Muthu <drsathishmuthu@gmail.com>") === "drsathishmuthu@gmail.com");
}

// Letters to the editor get a page of their own. The detector must catch the
// wordings correspondence uses and leave question-shaped research titles alone.
{
  const letters = [
    "Letter to the Editor Regarding \"Does the number of debridement procedures impact risk of infection?\"",
    "Response to the Letter to the Editor on \"Role of Prophylactic NPWT\"",
    "REBOA and mortality: confounding and the limits of causal language. Comment on Jia et al.",
    "Kinematic versus mechanical alignment: P values that cannot be reproduced. Matters arising from Neo et al.",
    "Regarding \"Primary Diagnosis, Higher Preoperative Baseline Function\"",
    "Comment on \"Robotic-assisted total knee arthroplasty demonstrates superior early outcomes\"",
  ];
  for (const t of letters) check(`a letter is recognised: ${t.slice(0, 40)}…`, looksLikeLetter(t));
  const papers = [
    "Does It Matter Whether C7 Is Preserved During Cervical Laminoplasty?",
    "Behind the operating room door: what do we know about burnout among spine surgeons?",
    "Diagnostic Accuracy of Intraoperative Neurophysiological Monitoring in Spine Surgery: An Umbrella Review",
    "Hidden clocks: a census of manuscript timeline disclosure in 5,188 MEDLINE journals",
  ];
  for (const t of papers) check(`a paper is not a letter: ${t.slice(0, 40)}…`, !looksLikeLetter(t));

  const r = { manuscripts: [] };
  applyEvent(r, ev({ title: letters[0], journal: "Injury", eventType: "new_submission", timestamp: "2026-11-01T00:00:00Z", source: { messageId: "l1" } }));
  applyEvent(r, ev({ title: papers[0], journal: "Spine", eventType: "new_submission", timestamp: "2026-11-01T00:00:00Z", source: { messageId: "p1" } }));
  check("a new letter is filed as a letter", r.manuscripts[0].kind === "letter");
  check("a new paper is filed as a paper", r.manuscripts[1].kind === "paper");
  applyEdit(r.manuscripts[1], { kind: "letter" });
  check("kind can be set by hand, and is pinned", r.manuscripts[1].kind === "letter" && isPinned(r.manuscripts[1], "kind"));
  let threw = false;
  try { applyEdit(r.manuscripts[1], { kind: "poem" }); } catch { threw = true; }
  check("an unknown kind is refused", threw && KINDS.length === 2);
}

// A publisher-signed ping ("Track the status of your manuscript") names no
// journal. It must join the journal it is about, never raise a flag, and never
// take a named journal away.
{
  const r = { manuscripts: [] };
  const T = "Publisher Ping Folding Test Paper";
  applyEvent(r, ev({ title: T, journal: "Springer Nature", eventType: "new_submission", timestamp: "2026-09-16T00:00:00Z", source: { messageId: "sp1" } }));
  const m = r.manuscripts[0];
  check("a lone publisher ping raises no review flag", !m.needsReview && !m.reviewReason);
  check("and says the journal is not named yet", m.currentJournal === "Springer Nature (journal not named yet)");
  applyEvent(r, ev({ title: T, journal: "European Spine Journal", eventType: "revision_requested", timestamp: "2026-11-07T00:00:00Z", source: { messageId: "esj1" } }));
  check("the journal's own email absorbs the ping", m.submissions.length === 1 && m.submissions[0].journal === "European Spine Journal");
  check("keeping its history", m.submissions[0].statusHistory.length === 2);
  check("and the timeline names the journal", m.timeline.every((t) => t.journal === "European Spine Journal"));
  check("and the card shows it", m.currentJournal === "European Spine Journal");

  const r2 = { manuscripts: [] };
  const T2 = "Publisher Ping After A Real Submission";
  applyEvent(r2, ev({ title: T2, journal: "Biochemia Medica", eventType: "new_submission", timestamp: "2026-11-23T00:00:00Z", source: { messageId: "bm1" } }));
  applyEvent(r2, ev({ title: T2, journal: "Springer Nature", eventType: "new_submission", timestamp: "2026-12-03T00:00:00Z", source: { messageId: "sp2" } }));
  check("a later 'submitted' ping is a new submission, not the old journal's",
    r2.manuscripts[0].submissions.some((s) => s.journal === "Springer Nature"));
  check("and the named journal is not overwritten", r2.manuscripts[0].currentJournal === "Biochemia Medica");
  check("and nothing is flagged", !r2.manuscripts[0].needsReview);

  const r3 = { manuscripts: [] };
  const T3 = "Publisher Update On An Open Submission";
  applyEvent(r3, ev({ title: T3, journal: "Journal of Orthopaedic Surgery and Research", eventType: "new_submission", timestamp: "2026-11-26T00:00:00Z", source: { messageId: "j1" } }));
  applyEvent(r3, ev({ title: T3, journal: "Springer Nature", eventType: "under_review", timestamp: "2026-11-27T00:00:00Z", source: { messageId: "sp3" } }));
  check("a status update joins the open submission before it",
    r3.manuscripts[0].submissions.length === 1 && r3.manuscripts[0].submissions[0].status === "under_review");
  check("folding is idempotent", foldPublisherSubmissions(r3.manuscripts[0]).submissions.length === 1);

  // Pings are placed one by one: a "submitted" ping after a rejection is a new
  // journal, not the one that just said no.
  const r4 = { manuscripts: [] };
  const T4 = "Pings Spanning Two Submissions";
  applyEvent(r4, ev({ title: T4, journal: "Springer Nature", eventType: "new_submission", timestamp: "2026-11-18T00:00:00Z", source: { messageId: "q1" } }));
  applyEvent(r4, ev({ title: T4, journal: "Patient Safety in Surgery", manuscriptNumber: "PSS-1", eventType: "rejected", timestamp: "2026-11-19T12:00:00Z", source: { messageId: "q2" } }));
  applyEvent(r4, ev({ title: T4, journal: "Springer Nature", eventType: "new_submission", timestamp: "2026-11-22T00:00:00Z", source: { messageId: "q3" } }));
  applyEvent(r4, ev({ title: T4, journal: "Springer Nature", eventType: "under_review", timestamp: "2026-11-26T00:00:00Z", source: { messageId: "q4" } }));
  const m4 = r4.manuscripts[0];
  const pss = m4.submissions.find((s) => s.journal === "Patient Safety in Surgery");
  check("the ping before the decision joins that journal", pss.statusHistory.some((h) => h.source.messageId === "q1"));
  check("the pings after the rejection do not", !pss.statusHistory.some((h) => ["q3", "q4"].includes(h.source.messageId)));
  check("and the card says the new journal is not named yet", m4.currentJournal === "Springer Nature (journal not named yet)");

  // A number in a publisher email ties it to that journal's submission.
  const r5 = { manuscripts: [] };
  const T5 = "Numbered Publisher Follow-up";
  applyEvent(r5, ev({ title: T5, journal: "Clinical Spine Surgery", manuscriptNumber: "CSS-26-300", eventType: "new_submission", timestamp: "2026-05-15T00:00:00Z", source: { messageId: "c1" } }));
  applyEvent(r5, ev({ title: T5, journal: "Wolters Kluwer", manuscriptNumber: "CSS-26-300", eventType: "under_review", timestamp: "2026-11-30T00:00:00Z", source: { messageId: "c2" } }));
  check("a publisher email carrying the journal's number joins it, months later",
    r5.manuscripts[0].submissions.length === 1 && r5.manuscripts[0].currentJournal === "Clinical Spine Surgery");
}

// Updates marked on the dashboard, for mail that went to a co-author.
{
  const r = { manuscripts: [] };
  const T = "Revision Submitted From A Co-author Account";
  applyEvent(r, ev({ title: T, journal: "Spine Journal X", manuscriptNumber: "SJX-26-1", eventType: "new_submission", timestamp: "2026-08-01T00:00:00Z", source: { messageId: "m1" } }));
  applyEvent(r, ev({ title: T, journal: "Spine Journal X", manuscriptNumber: "SJX-26-1", eventType: "revision_requested", timestamp: "2026-09-01T00:00:00Z", deadline: "2026-09-30T00:00:00Z", source: { messageId: "m2" } }));
  const m = r.manuscripts[0];
  m.overrides = { bucket: true };
  m.bucket = "needs_action";
  applyManualUpdate(r, { id: m.id, action: "resubmitted", at: "2026-12-06T05:00:00Z" });
  const last = m.timeline.at(-1);
  check("a marked resubmission moves the card back to the journal", m.bucket === "in_review" && m.currentStatus === "Under review");
  check("it clears the finished revision deadline", !m.actionFlag && !m.deadline);
  check("it releases an older hand placement", !m.overrides.bucket);
  check("the press time goes on the timeline", last.source.manual && last.source.markedAt === "2026-12-06T05:00:00.000Z" && last.timestamp === "2026-12-06T05:00:00.000Z");
  check("it joins the open submission and keeps its number",
    m.submissions.length === 1 && last.manuscriptNumber === "SJX-26-1");

  applyManualUpdate(r, { id: m.id, action: "published", journal: "Another Journal", at: "2026-12-06T06:00:00Z", happenedOn: "2026-10-01T12:00:00Z", doi: "10.1/x" });
  check("a known date is what the timeline sorts by, the press time is still kept",
    m.timeline.some((t) => t.timestamp === "2026-10-01T12:00:00.000Z" && t.source.markedAt === "2026-12-06T06:00:00.000Z"));
  check("a marked publication lands in Published with its DOI", m.bucket === "published" && m.doi === "10.1/x");
  let threw = false;
  try { applyManualUpdate(r, { id: m.id, action: "nonsense", at: "2026-12-06T07:00:00Z" }); } catch { threw = true; }
  check("an unknown action is refused", threw);
  threw = false;
  try { applyManualUpdate(r, { id: "no-such-card", action: "accepted" }); } catch { threw = true; }
  check("an unknown card is refused", threw);
}

// Undoing a dashboard mark.
{
  const r = { manuscripts: [] };
  const T = "Undo A Wrong Button Press";
  applyEvent(r, ev({ title: T, journal: "Journal U", manuscriptNumber: "U-1", eventType: "new_submission", timestamp: "2026-08-01T00:00:00Z", source: { messageId: "u1" } }));
  applyEvent(r, ev({ title: T, journal: "Journal U", manuscriptNumber: "U-1", eventType: "rejected", timestamp: "2026-10-06T00:00:00Z", source: { messageId: "u2" } }));
  const m = r.manuscripts[0];
  const was = JSON.stringify({ b: m.bucket, s: m.currentStatus, j: m.currentJournal, subs: m.submissions.length, t: m.timeline.length, doi: m.doi });
  applyManualUpdate(r, { id: m.id, action: "published", journal: "Journal U", at: "2026-12-06T05:00:00Z", doi: "10.9/u" });
  const entry = m.timeline.find((t) => t.source.manual).source.messageId;
  check("(set-up) the wrong mark moved the card", m.bucket === "published");
  undoManualUpdate(r, { id: m.id, entry });
  const now = JSON.stringify({ b: m.bucket, s: m.currentStatus, j: m.currentJournal, subs: m.submissions.length, t: m.timeline.length, doi: m.doi });
  check("undo puts the card back exactly as it was", now === was);
  check("and records that it was undone", m.undone.length === 1);
  let threw = false;
  try { undoManualUpdate(r, { id: m.id, entry: "u2" }); } catch { threw = true; }
  check("an email cannot be undone", threw);

  // A newer email after the mark: the card follows that email instead.
  applyManualUpdate(r, { id: m.id, action: "submitted", journal: "Journal V", at: "2026-12-06T06:00:00Z" });
  applyEvent(r, ev({ title: T, journal: "Journal W", manuscriptNumber: "W-1", eventType: "new_submission", timestamp: "2026-12-07T00:00:00Z", source: { messageId: "u3" } }));
  const e2 = m.timeline.find((t) => t.source.manual).source.messageId;
  undoManualUpdate(r, { id: m.id, entry: e2 });
  check("after a newer email, undo leaves the card where that email put it",
    m.bucket === "in_review" && m.currentJournal === "Journal W" && !m.submissions.some((s) => s.journal === "Journal V"));

  // An old pinned section comes back with the undo.
  m.overrides = { bucket: "needs_action" };
  m.bucket = "needs_action";
  applyManualUpdate(r, { id: m.id, action: "accepted", journal: "Journal W", at: "2026-12-08T00:00:00Z" });
  undoManualUpdate(r, { id: m.id, entry: m.timeline.find((t) => t.source.manual).source.messageId });
  check("a section pinned by hand is pinned again", m.overrides.bucket === "needs_action" && m.bucket === "needs_action");
}

// Resemblance flags that no longer ask anything.
{
  const r = { manuscripts: [] };
  const P = "Role of Prophylactic Negative Pressure Wound Therapy in Reducing Surgical-Site Infections in Spine Surgery";
  applyEvent(r, ev({ title: P, journal: "GSJ", eventType: "published", timestamp: "2026-05-01T00:00:00Z", source: { messageId: "f1" } }));
  applyEvent(r, ev({ title: `Response to the Letter to the Editor on "${P}"`, journal: "GSJ", eventType: "published", timestamp: "2026-11-01T00:00:00Z", source: { messageId: "f2" } }));
  const letter = r.manuscripts.find((m) => m.kind === "letter");
  check("a letter is not flagged as resembling the paper it is about", letter && !letter.needsReview);

  const self = { id: "s", title: "Same Title", kind: "letter", timeline: [], needsReview: true,
    reviewReason: 'Title closely resembles "Same Title" (0.96). Confirm these are different papers.' };
  const live = { id: "a", title: "Alpha study of things", kind: "paper", timeline: [], needsReview: true,
    reviewReason: 'Title closely resembles "Alpha study of thing" (0.97). Confirm these are different papers.' };
  const twin = { id: "b", title: "Alpha study of thing", kind: "paper", timeline: [] };
  const n = settleResemblanceFlags({ manuscripts: [self, live, twin] });
  check("a flag naming no other card (merged away) is cleared", !self.needsReview && n === 1);
  check("a flag whose other card still exists is kept", live.needsReview);
}

// News from a co-author's inbox, via the sister tracker.
{
  const T = "Paper Resubmitted From The Co-author Account";
  const ours = { manuscripts: [] };
  applyEvent(ours, ev({ title: T, journal: "Spine J", manuscriptNumber: "SPJ-26-0042", eventType: "sent_back", timestamp: "2026-10-01T00:00:00Z", source: { messageId: "o1" } }));
  applyEvent(ours, ev({ title: "Some Other Paper Entirely", journal: "Spine J", eventType: "new_submission", timestamp: "2026-10-01T00:00:00Z", source: { messageId: "o2" } }));
  const theirs = { manuscripts: [] };
  // Their copy is under an older title, as a duplicate pair; the number ties it.
  applyEvent(theirs, ev({ title: "An Older Title Of The Same Paper", journal: "Spine J", manuscriptNumber: "SPJ-26-0042", eventType: "new_submission", timestamp: "2026-09-01T00:00:00Z", source: { messageId: "t1" } }));
  applyEvent(theirs, ev({ title: "An Older Title Of The Same Paper", journal: "Spine J", manuscriptNumber: "SPJ-26-0042", eventType: "sent_back", timestamp: "2026-10-02T00:00:00Z", source: { messageId: "t2" } }));
  applyEvent(theirs, ev({ title: "An Older Title Of The Same Paper", journal: "Spine J", manuscriptNumber: "SPJ-26-0042R1", eventType: "under_review", timestamp: "2026-10-05T00:00:00Z", source: { messageId: "t3" } }));
  const m = ours.manuscripts.find((x) => x.title === T);
  const report = crossCheck(ours, theirs, { label: "Sathish Muthu", checkedAt: "2026-12-07T00:00:00Z" });
  check("only cards waiting on us are looked at", report.length === 1 && report[0].id === m.id);
  check("the co-author's resubmission moves the card out of Needs action", m.bucket === "in_review" && !m.actionFlag);
  check("news from before the card started waiting is not filed", !m.timeline.some((t) => t.source?.messageId === "t1"));
  check("his copy of a notice the card already has is not filed twice", !m.timeline.some((t) => t.source?.messageId === "t2"));
  check("what was filed says whose inbox it came from", m.timeline.find((t) => t.source?.messageId === "t3")?.source.linked === "Sathish Muthu");
  check("the card records the check", m.linkedCheck.found === 1 && m.linkedCheck.matched === "manuscript number");
  const again = crossCheck(ours, theirs, { label: "Sathish Muthu" });
  check("running it again files nothing new", again.every((r) => !r.added.length));
}

// Searching the co-author's Gmail directly, card by card.
{
  const r = { manuscripts: [] };
  const T = "Obesity and Outcomes After Minimally Invasive Lumbar Fusion";
  applyEvent(r, ev({ title: T, journal: "Spine J", manuscriptNumber: "SPJ-26-0777", eventType: "revision_requested", timestamp: "2026-10-01T00:00:00Z", source: { messageId: "d1" } }));
  const m = r.manuscripts[0];
  const q = queryFor(m, Date.parse("2026-12-07T00:00:00Z"));
  check("the search names the card's number and title, from its last event", /"spj-26-0777"/.test(q.q) && /"Obesity and Outcomes After Minimally Invasive"/.test(q.q) && /after:2026\/09\/30/.test(q.q));
  const mail = [
    { id: "g1", threadId: "g1", subject: "Revised manuscript received SPJ-26-0777R1", from: "Spine J <em@editorialmanager.com>", date: "", internalDate: "2026-10-20T00:00:00.000Z", text: "Your revised manuscript has been received. Manuscript number SPJ-26-0777R1." },
    { id: "g2", threadId: "g2", subject: "Decision on manuscript", from: "Other J <em@editorialmanager.com>", date: "", internalDate: "2026-10-21T00:00:00.000Z", text: "Your manuscript submission was rejected. Obesity and outcomes in cervical myelopathy." },
    { id: "g3", threadId: "g3", subject: "Fwd: revised manuscript", from: "Dhibin <dhibinvikash1@gmail.com>", date: "", internalDate: "2026-10-22T00:00:00.000Z", text: "manuscript revision submitted" },
  ];
  const asked = [];
  const classify = async (emails) => emails.map((e) => {
    asked.push(e.subject);
    return /SPJ/.test(e.subject)
      ? { relevant: true, event_type: "under_review", title: T, journal: "Spine J", manuscript_number: "SPJ-26-0777R1", summary: "Revision received." }
      : { relevant: true, event_type: "rejected", title: "Obesity and Outcomes in Cervical Myelopathy", journal: "Other J", manuscript_number: "OJ-1" };
  });
  const state = { seenIds: [] };
  await searchInbox(r, { account: { email: "co@x.org" }, state, ours: new Set(["dhibinvikash1@gmail.com"]), policy: {}, label: "Sathish Muthu",
    fetch: async ({ seenIds }) => mail.filter((x) => !seenIds.has(x.id)), classify, checkedAt: "2026-12-07T00:00:00Z", log: () => {} });
  check("his resubmission, found by search, moves the card", m.bucket === "in_review" && !m.actionFlag);
  check("another paper's decision that the search also hit is not filed here", !m.timeline.some((t) => t.source?.messageId === "g2"));
  check("our own forward is not even classified", !asked.some((s) => /^Fwd/.test(s)));
  check("the card records the search", m.linkedSearch?.found === 1);
  const n = asked.length;
  await searchInbox(r, { account: { email: "co@x.org" }, state, ours: new Set(), policy: {}, label: "Sathish Muthu",
    fetch: async ({ seenIds }) => mail.filter((x) => !seenIds.has(x.id)), classify, log: () => {} });
  check("nothing is classified twice", asked.length === n);
}

// His tracker is a second opinion: decisions need a subject that says so.
{
  check("a 'Thank you' email is not taken as an acceptance", !subjectSupports({ eventType: "accepted", source: { subject: "Thank you - [EMID:c6f1]" } }));
  check("a fee order is not taken as publication", !subjectSupports({ eventType: "published", source: { subject: "Thank you for placing your order." } }));
  check("a decision letter is", subjectSupports({ eventType: "rejected", source: { subject: "Editor's decision on SDEF-D-26-00741" } }));
  check("a proof request is not taken as a revision request", !subjectSupports({ eventType: "revision_requested", source: { subject: "Need 2nd proof [cimb-4664892]" } }));
  check("a promotion email is not taken as publication", !subjectSupports({ eventType: "published", source: { subject: "Promotion Tips" } }));
  check("a revision decision is a revision request", subjectSupports({ eventType: "revision_requested", source: { subject: "Decision on Manuscript ID SPJ-26-0042 - Major Revision" } }));
  check("ordinary news needs no such proof", subjectSupports({ eventType: "new_submission", source: { subject: "Track the status of your manuscript" } }));
  const m = { timeline: [{ timestamp: "2026-12-05T10:00:00Z", eventType: "accepted", source: { subject: "License chosen for your article in GSJ" } }] };
  check("his copy of an email the card has is the same email, however it was read",
    isSameEmail(m, { timestamp: "2026-12-05T11:00:00Z", eventType: "published", source: { subject: "RE: License chosen for your article in GSJ" } }));
}

// The search run by the sister tracker, carried back here through its file.
{
  const T = "Cervical Paper Revised From His Account";
  const mk = () => {
    const r = { manuscripts: [] };
    applyEvent(r, ev({ title: T, journal: "Spine J", manuscriptNumber: "SPJ-26-0909", eventType: "revision_requested", timestamp: "2026-10-01T00:00:00Z", source: { messageId: "h1" } }));
    return r;
  };
  const main = mk();
  const theirs = structuredClone(main); // what the sister tracker checks out
  const known = new Set(theirs.manuscripts.flatMap((m) => m.timeline.map((t) => t.source.messageId)));
  const mail = [{ id: "s1", threadId: "s1", subject: "Revised submission SPJ-26-0909R1 received", from: "Spine J <em@editorialmanager.com>", date: "", internalDate: "2026-10-15T00:00:00.000Z", text: "SPJ-26-0909R1 received" }];
  const state = { seenIds: [] };
  await searchInbox(theirs, { account: { email: "co@x.org" }, state, ours: new Set(), policy: {}, label: "Sathish Muthu", log: () => {},
    fetch: async ({ seenIds }) => mail.filter((x) => !seenIds.has(x.id)),
    classify: async (es) => es.map(() => ({ relevant: true, event_type: "under_review", title: T, journal: "Spine J", manuscript_number: "SPJ-26-0909R1" })) });
  const file = JSON.parse(JSON.stringify(collectSearchResults(theirs, { known, account: { email: "co@x.org", label: "Sathish Muthu" }, seenIds: state.seenIds })));
  check("the published file carries the find and the ids read", file.cards[theirs.manuscripts[0].id].events.length === 1 && file.seenIds.includes("s1"));
  applySearchResults(main, file, { label: "Sathish Muthu" });
  const m = main.manuscripts[0];
  check("read back here, it moves the card", m.bucket === "in_review" && m.timeline.some((t) => t.source.messageId === "s1"));
  check("and the card shows it was searched", Boolean(m.linkedSearch?.checkedAt));
  const n = m.timeline.length;
  applySearchResults(main, file, { label: "Sathish Muthu" });
  check("reading the same file again changes nothing", m.timeline.length === n);
}

console.log(failures ? `\n${failures} registry check(s) failed.` : "\nAll registry checks passed.");
process.exit(failures ? 1 : 0);
