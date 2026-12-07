/**
 * Searches a co-author's Gmail directly, one card at a time.
 *
 * The sister tracker's reading of Dr Sathish's inbox (scripts/lib/linked.mjs)
 * is only as good as that tracker: it can misread an email, fall behind, or
 * never have filed a paper at all. This asks his mailbox itself, with a
 * narrow question per active card:
 *
 *   his mail received since the card's last event that names one of the
 *   card's manuscript numbers, or the opening words of its title.
 *
 * Only what that turns up is read and classified, so a run costs a handful
 * of emails rather than his whole inbox. An email is filed only onto the card
 * whose search found it, and only if it is plainly about that paper (its
 * number, or a title close to the card's) -- a search for "Obesity and
 * outcomes" must not file another obesity paper's decision here.
 *
 * Needs GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET and the token named by the
 * tracker's refreshTokenEnv (a read-only Gmail token for his account), plus
 * a classifier key. Without the token it does nothing and says so.
 */
import { buildClient, credentialsFor } from "./mailbox.mjs";
import { fetchNewMessages } from "./gmail.mjs";
import { classifyBatch, BATCH_SIZE } from "./classify.mjs";
import { PREFILTER } from "./prefilter.mjs";
import { classifyBySubject } from "./subject-rules.mjs";
import { isFromOurselves } from "./ourselves.mjs";
import { resolveDeadline } from "./deadline.mjs";
import { applyEvent, titleSimilarity, baseManuscriptNumber } from "./registry.mjs";
import { isActive, isPending, numbersOf, pendingSince, isEcho } from "./linked.mjs";

const ON_A_CLOCK = { sent_back: true, revision_requested: true };
const SLACK_MS = 86400000;
// A title close enough to the card's to be the same paper (journals reword).
const SAME_PAPER = 0.6;
const STOP = new Set(["a", "an", "the", "of", "in", "on", "and", "or", "for", "to", "with", "is", "are", "does", "do", "how", "what", "after", "versus", "vs"]);

const gmailDate = (ms) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${String(d.getUTCDate()).padStart(2, "0")}`;
};

/** The opening words of a title, as a Gmail phrase: enough to be specific. */
export function titlePhrase(title) {
  const words = (title || "")
    .replace(/^(letter to the editor|comment on|response to)[^a-z0-9]*/i, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  // Six words, of which at least four carry meaning.
  const out = [];
  let meaningful = 0;
  for (const w of words) {
    out.push(w);
    if (!STOP.has(w.toLowerCase())) meaningful++;
    if (out.length >= 6 && meaningful >= 4) break;
    if (out.length >= 10) break;
  }
  return meaningful >= 3 ? out.join(" ") : null;
}

/** The Gmail query for one card. */
export function queryFor(m, now = Date.now()) {
  const since = Math.max(pendingSince(m) - SLACK_MS, now - 400 * SLACK_MS);
  const terms = [...numbersOf(m)].map((n) => `"${n}"`);
  const phrase = titlePhrase(m.title);
  if (phrase) terms.push(`"${phrase}"`);
  if (!terms.length) return null;
  return { since, q: `-in:chats -in:drafts -in:spam -in:trash after:${gmailDate(since)} {${terms.join(" ")}}` };
}

/** Is this classified email about this card's paper? */
export function aboutCard(m, result, msg) {
  const mine = numbersOf(m);
  const theirs = [result.manuscript_number].filter(Boolean).map((n) => baseManuscriptNumber(n).toLowerCase());
  if (theirs.some((n) => mine.has(n))) return "number";
  const text = `${msg.subject} ${msg.text}`.toLowerCase();
  if ([...mine].some((n) => text.includes(n))) return "number";
  if (result.title && Math.max(...[m.title, ...(m.titleAliases || [])].map((t) => titleSimilarity(t, result.title))) >= SAME_PAPER) return "title";
  return null;
}

/**
 * Searches the inbox for every active card, waiting ones first and then the
 * ones searched longest ago, within the run's budgets. `state` keeps the ids
 * already read so nothing is classified twice.
 */
export async function searchInbox(registry, { account, state, ours, policy, label,
  maxFetch = Number(process.env.SEARCH_MAX_FETCH || 80),
  maxClassify = Number(process.env.SEARCH_MAX_CLASSIFY || 40),
  perCard = 8, checkedAt = new Date().toISOString(), log = console.log,
  // Injected in tests; the real Gmail client and classifier otherwise.
  fetch = null, classify = classifyBatch } = {}) {
  let fetchFor = fetch;
  if (!fetchFor) {
    const { missing } = credentialsFor(account);
    if (missing.length) {
      log(`[${label}] direct search off: ${missing.join(", ")} not set.`);
      return { ran: false, report: [] };
    }
    const { client } = buildClient(account);
    fetchFor = (opts) => fetchNewMessages(client, opts);
  }
  const seen = new Set(state.seenIds || []);
  const cards = registry.manuscripts
    .filter((m) => isActive(m) || isPending(m))
    .sort((a, b) => (isPending(b) - isPending(a)) ||
      (new Date(a.linkedSearch?.checkedAt || 0) - new Date(b.linkedSearch?.checkedAt || 0)));

  let fetched = 0;
  let classified = 0;
  let stopped = null;
  const report = [];
  for (const m of cards) {
    if (fetched >= maxFetch || classified >= maxClassify || stopped) break;
    const query = queryFor(m);
    if (!query) continue;
    const msgs = await fetchFor({ query: query.q, seenIds: seen, maxResults: Math.min(perCard, maxFetch - fetched) });
    fetched += msgs.length;

    // Not journal mail, or our own forwards: decided without asking anyone.
    const candidates = [];
    for (const msg of msgs) {
      if (!PREFILTER.test(`${msg.subject} ${msg.from} ${msg.text}`) || isFromOurselves(msg.from, ours)) seen.add(msg.id);
      else candidates.push(msg);
    }
    const ask = candidates.slice(0, Math.max(0, maxClassify - classified));
    const added = [];
    for (let i = 0; i < ask.length && !stopped; i += BATCH_SIZE) {
      const chunk = ask.slice(i, i + BATCH_SIZE);
      let results;
      try {
        results = await classify(chunk.map((x) => ({ subject: x.subject, from: x.from, date: x.date, text: x.text })));
      } catch (err) {
        // Out of classifier quota: leave these unread so the next run asks.
        stopped = err.message;
        break;
      }
      classified += chunk.length;
      chunk.forEach((msg, k) => {
        const r = results[k];
        if (r instanceof Error || !r) return; // left unseen: asked again next run
        seen.add(msg.id);
        if (!r.relevant || !r.event_type) return;
        if (!aboutCard(m, r, msg)) return;
        const journal = r.journal || (m.currentJournal || "").replace(/\s*\(journal not named yet\)$/, "");
        if (!journal) return;
        const ev = { eventType: r.event_type, journal, timestamp: msg.internalDate };
        if (isEcho(m, ev)) return;
        const bySubject = classifyBySubject(msg.subject);
        const disagree = bySubject && bySubject.eventType !== r.event_type;
        const before = m.timeline.length;
        applyEvent(registry, {
          manuscriptId: m.id,
          title: m.title,
          journal,
          manuscriptNumber: r.manuscript_number || null,
          eventType: r.event_type,
          revisionRound: r.revision_round || null,
          doi: r.doi || null,
          publicationLink: r.publication_link || null,
          deadline: ON_A_CLOCK[r.event_type]
            ? resolveDeadline({ eventTimestamp: msg.internalDate, statedDate: r.deadline_date, statedDays: r.deadline_days,
                journal, policy: r.event_type === "sent_back" ? policy : {} })
            : null,
          summary: r.summary || "",
          timestamp: msg.internalDate,
          authorAccount: label,
          needsReview: Boolean(r.needsReview || disagree),
          source: { threadId: msg.threadId, messageId: msg.id, subject: msg.subject, from: msg.from, linked: label, searched: true,
            doi: r.doi || null, publicationLink: r.publication_link || null },
        });
        if (m.timeline.length > before) added.push(`${msg.internalDate.slice(0, 10)} ${r.event_type} · ${journal}`);
      });
    }
    // Searched in full only if nothing was left over for lack of budget.
    if (ask.length === candidates.length && !stopped) {
      m.linkedSearch = { inbox: label, checkedAt, since: new Date(query.since).toISOString(), found: added.length,
        lastFoundAt: added.length ? checkedAt : m.linkedSearch?.lastFoundAt || null };
    }
    report.push({ id: m.id, title: m.title, hits: msgs.length, added, bucket: m.bucket, status: m.currentStatus });
  }
  state.seenIds = [...seen].slice(-8000);
  state.lastSearchedAt = checkedAt;
  if (stopped) log(`[${label}] classifier unavailable, stopped early: ${String(stopped).slice(0, 200)}`);
  log(`[${label}] searched ${report.length} card(s); read ${fetched} email(s), classified ${classified}.`);
  return { ran: true, report };
}

const KEEP_MS = 120 * 86400000;

/**
 * What a search run found, as the file the sister tracker publishes: each
 * card's search record and the events it filed that the main tracker did not
 * already have (`known` ids), kept for 120 days on top of `prev`.
 */
export function collectSearchResults(db, { known, prev = { cards: {} }, account, seenIds = [], now = Date.now() }) {
  const out = { generatedAt: new Date(now).toISOString(), inbox: account.email, label: account.label, seenIds, cards: prev.cards || {} };
  for (const m of db.manuscripts) {
    if (!m.linkedSearch && !out.cards[m.id]) continue;
    const card = (out.cards[m.id] ||= { events: [] });
    if (m.linkedSearch) card.search = m.linkedSearch;
    const have = new Set(card.events.map((e) => e.source?.messageId));
    for (const t of m.timeline || []) {
      const id = t.source?.messageId;
      if (t.source?.searched && id && !known.has(id) && !have.has(id)) card.events.push(t);
    }
    card.events = card.events.filter((e) => now - new Date(e.timestamp) < KEEP_MS);
  }
  return out;
}
