/**
 * Checks a co-author's inbox for news on the cards that are waiting on us.
 *
 * Mail about a paper submitted from Dr Sathish's account goes to his inbox
 * only, so a revision he submitted, or an amendment he answered, never reaches
 * this tracker -- and the card sits in "Needs action" for work already done.
 *
 * The first source is his inbox itself, searched card by card
 * (scripts/lib/inbox-search.mjs) when his Gmail token is set. This is the
 * second, and the backup: his inbox is also read and classified by a sister tracker (the
 * ORG-Karur-DataCenter fork of this app), which publishes its results as a
 * data file. So rather than hold a second set of his Gmail credentials and pay
 * to classify his mail twice, this reads that file -- but only for the cards
 * that are waiting on something, and only for what happened after the event
 * that put each one there. Whatever turns up is filed through applyEvent, so
 * it moves the card exactly as the same email in this inbox would have.
 */
import {
  applyEvent, normalizeTitle, titleSimilarity, baseManuscriptNumber, isPlausibleManuscriptNumber,
} from "./registry.mjs";

/** Waiting on us: looked at first. */
export function isPending(m) {
  return m.bucket === "needs_action" || m.bucket === "revisions_pending" || Boolean(m.actionFlag) || Boolean(m.needsReview);
}

/** Still in play: anything not yet published. */
export function isActive(m) {
  return m.bucket !== "published";
}

const SAME_TITLE = 0.9;

export function numbersOf(m) {
  const all = [
    m.currentManuscriptNumber,
    ...(m.submissions || []).map((s) => s.manuscriptNumber),
    ...(m.timeline || []).map((t) => t.manuscriptNumber),
  ];
  // Five characters at least: a bare "1234" is too common to prove anything.
  return new Set(all.filter((n) => n && n.trim().length >= 5 && isPlausibleManuscriptNumber(n)).map((n) => baseManuscriptNumber(n).toLowerCase()));
}

/**
 * The other tracker's cards for this paper.
 *
 * Plural on purpose: that tracker has not had this one's duplicate clean-up,
 * so one paper is often two cards there -- an old title and a new one under
 * the same manuscript number. Every card there that carries one of this
 * card's manuscript numbers, or its exact title, is the same paper. Only when
 * neither finds anything is a close title (one clear winner) accepted.
 */
export function findTwins(m, others) {
  const mine = numbersOf(m);
  const byNumber = mine.size ? others.filter((o) => [...numbersOf(o)].some((n) => mine.has(n))) : [];
  const key = new Set([m.title, ...(m.titleAliases || [])].map(normalizeTitle));
  const byTitle = others.filter((o) => [o.title, ...(o.titleAliases || [])].some((t) => key.has(normalizeTitle(t))));
  const twins = [...new Set([...byNumber, ...byTitle])];
  if (twins.length) return { twins, by: byNumber.length ? "manuscript number" : "title" };
  const close = others
    .map((o) => ({ o, s: Math.max(...[m.title, ...(m.titleAliases || [])].map((t) => titleSimilarity(t, o.title))) }))
    .filter((x) => x.s >= SAME_TITLE)
    .sort((a, b) => b.s - a.s);
  if (close.length === 1 || (close.length > 1 && close[0].s - close[1].s > 0.05)) {
    return { twins: [close[0].o], by: `similar title (${close[0].s.toFixed(2)})` };
  }
  return null;
}

/**
 * When the card started waiting: the newest event that speaks for where it
 * stands. Anything from the co-author's inbox before that is old news.
 */
export function pendingSince(m) {
  const real = (m.timeline || []).filter((t) => t.eventType !== "other");
  const last = real[real.length - 1] || (m.timeline || [])[m.timeline.length - 1];
  return last ? new Date(last.timestamp).getTime() : 0;
}

// A day's slack: the same notice reaches two inboxes minutes or hours apart.
const SLACK_MS = 86400000;
// The co-author's copy of a notice this card already has -- "Submitted to
// IJO" in his inbox on the 22nd, in this one on the 23rd -- is not news.
const ECHO_MS = 3 * 86400000;
export const isEcho = (m, t) =>
  (m.timeline || []).some((x) =>
    x.eventType === t.eventType &&
    (x.journal || "").trim().toLowerCase() === (t.journal || "").trim().toLowerCase() &&
    Math.abs(new Date(x.timestamp) - new Date(t.timestamp)) <= ECHO_MS);

const bareSubject = (x) => (x || "").replace(/^(?:\s*(?:re|fw|fwd)\s*:\s*)+/i, "").replace(/\s+/g, " ").trim().toLowerCase();

/** The same email in his inbox and this one, whatever each tracker made of it. */
export const isSameEmail = (m, t) => {
  const subject = bareSubject(t.source?.subject);
  return Boolean(subject) && (m.timeline || []).some((x) =>
    bareSubject(x.source?.subject) === subject && Math.abs(new Date(x.timestamp) - new Date(t.timestamp)) <= ECHO_MS);
};

/*
 * His tracker is a second opinion, not the inbox itself, and it misreads:
 * "Thank you - [EMID:...]" (thanks for approving the submission PDF) filed as
 * an acceptance a day after submission; "Thank you for placing your order"
 * (the open-access fee) filed as publication. A decision moves a card a long
 * way, so one from that tracker is filed only when the email's subject line
 * says it is one. Anything else is still filed if it is ordinary news.
 */
const DECISION_SUBJECT = {
  accepted: /accept|decision|next steps for your article|congratulat|your submission\b/i,
  rejected: /decision|reject|declin|regret|outcome|your submission\b|unable to (?:accept|publish)/i,
  published: /published|online first|now (?:available|online|live)|is live|in (?:an |the )?issue|article .*(?:available|online)/i,
  // "Need 2nd proof" was read as a revision request.
  revision_requested: /revis|decision|major|minor|comment|resubmi|modif|amend|correct|review/i,
};
export const subjectSupports = (t) => {
  const need = DECISION_SUBJECT[t.eventType];
  return !need || need.test(t.source?.subject || "");
};

/**
 * Files into `registry` what the linked tracker knows and this one does not,
 * for the waiting cards only. Returns one line per card looked at.
 */
export function crossCheck(registry, linked, { label, checkedAt = new Date().toISOString(), scope = "pending" } = {}) {
  const others = linked.manuscripts || [];
  const report = [];
  for (const m of registry.manuscripts) {
    if (!(scope === "pending" ? isPending(m) : isActive(m) || isPending(m))) continue;
    const found = findTwins(m, others);
    const since = pendingSince(m) - SLACK_MS;
    const added = [];
    const skipped = [];
    if (found) {
      const have = new Set((m.timeline || []).map((t) => t.source?.messageId).filter(Boolean));
      const seen = new Set();
      const fresh = found.twins.flatMap((o) => o.timeline || [])
        .filter((t) => !t.source?.messageId || (!seen.has(t.source.messageId) && seen.add(t.source.messageId)))
        .filter((t) => new Date(t.timestamp).getTime() > since)
        .filter((t) => !t.source?.manual && !(t.source?.messageId && have.has(t.source.messageId)))
        .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
      for (const t of fresh) {
        if (isEcho(m, t) || isSameEmail(m, t)) continue;
        if (!subjectSupports(t)) {
          skipped.push(`${t.timestamp.slice(0, 10)} ${t.eventType}? "${(t.source?.subject || "").slice(0, 60)}"`);
          continue;
        }
        const before = m.timeline.length;
        applyEvent(registry, {
          manuscriptId: m.id,
          title: m.title,
          journal: t.journal,
          manuscriptNumber: t.manuscriptNumber || null,
          eventType: t.eventType,
          revisionRound: t.revisionRound || null,
          deadline: t.deadline || null,
          summary: t.note || "",
          timestamp: t.timestamp,
          authorAccount: label,
          needsReview: Boolean(t.needsReview),
          source: {
            threadId: t.source?.threadId || null,
            messageId: t.source?.messageId || null,
            subject: t.source?.subject || "",
            from: t.source?.from || "",
            linked: label,
          },
        });
        // applyEvent drops what it already has under another id (the same
        // notice, same day): only count what was actually filed.
        if (m.timeline.length > before) added.push(`${t.timestamp.slice(0, 10)} ${t.eventType} · ${t.journal}`);
      }
    }
    m.linkedCheck = {
      inbox: label,
      checkedAt,
      matched: found ? found.by : null,
      since: new Date(Math.max(since, 0)).toISOString(),
      found: added.length,
      lastFoundAt: added.length ? checkedAt : m.linkedCheck?.lastFoundAt || null,
    };
    report.push({ id: m.id, title: m.title, matched: found?.by || null, added, skipped, bucket: m.bucket, status: m.currentStatus });
  }
  return report;
}

/**
 * Files the results of the inbox search the sister tracker runs for us
 * (scripts/search-for-linked.mjs). These come from his Gmail read in full by
 * this tracker's own classifier, so they are trusted as this inbox's own mail
 * would be: no subject test. The same email already on the card is skipped.
 */
export function applySearchResults(registry, published, { label } = {}) {
  const report = [];
  for (const [id, card] of Object.entries(published?.cards || {})) {
    const m = registry.manuscripts.find((x) => x.id === id);
    if (!m) continue;
    const have = new Set((m.timeline || []).map((t) => t.source?.messageId).filter(Boolean));
    const added = [];
    const skipped = [];
    for (const t of [...(card.events || [])].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp))) {
      if (!t.source?.messageId || have.has(t.source.messageId) || isEcho(m, t) || isSameEmail(m, t)) continue;
      // The search's own reading is no surer than the tracker's: "Promotion
      // Tips" came back as published.
      if (!subjectSupports(t)) {
        skipped.push(`${t.timestamp.slice(0, 10)} ${t.eventType}? "${(t.source?.subject || "").slice(0, 60)}"`);
        continue;
      }
      const before = m.timeline.length;
      applyEvent(registry, {
        manuscriptId: m.id,
        title: m.title,
        journal: t.journal,
        manuscriptNumber: t.manuscriptNumber || null,
        eventType: t.eventType,
        revisionRound: t.revisionRound || null,
        deadline: t.deadline || null,
        doi: t.source.doi || null,
        publicationLink: t.source.publicationLink || null,
        summary: t.note || "",
        timestamp: t.timestamp,
        authorAccount: label,
        needsReview: Boolean(t.needsReview),
        source: { ...t.source, linked: label, searched: true },
      });
      if (m.timeline.length > before) added.push(`${t.timestamp.slice(0, 10)} ${t.eventType} · ${t.journal}`);
    }
    if (card.search) m.linkedSearch = { ...card.search, found: added.length || card.search.found || 0 };
    if (added.length || skipped.length) report.push({ id, title: m.title, added, skipped, bucket: m.bucket, status: m.currentStatus });
  }
  return report;
}
