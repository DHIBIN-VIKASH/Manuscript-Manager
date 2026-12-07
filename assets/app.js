import { requireUnlock, signOut } from "./auth.js";
import { runSync, waitForFreshData, hasToken, hasOwnToken, setToken, usingProxy, rememberPassphrase, dispatchManualUpdate } from "./sync.js";
import { loadConfig } from "./config.js";
import { FIELDS, SECTIONS, KINDS, isPinned, editingAvailable, saveEdit, deleteManuscript, mergeManuscripts, diff } from "./edit.js";

"use strict";

/*
 * One entry per section, icon included.
 *
 * The icon used to live in its own object further down the file, and adding
 * "Revisions pending" updated this list but not that one -- so the section
 * picker rendered the string "undefined" inside the icon circle, on top of the
 * label. Same shape of mistake as the section counts, which read zero for the
 * same reason. Anything per-section belongs here, where adding a section means
 * filling in the row rather than remembering the other places.
 */
const BUCKET_META = {
  in_review: { label: "With the journal", pill: "in_review", icon: "◷" },
  needs_action: { label: "Needs action", pill: "needs_action", icon: "!" },
  revisions_pending: { label: "Revisions pending", pill: "revisions_pending", icon: "↻" },
  published: { label: "Published", pill: "published", icon: "✓" },
};

/*
 * A section this build does not know must not blank the page.
 *
 * Reading BUCKET_META directly threw on any unrecognised bucket, and the
 * whole card list went with it -- one stale record, or a browser holding the
 * previous data file after "Submissions" was merged away, and the dashboard
 * renders nothing at all. A card for an unknown section is still a card worth
 * showing; it just says what it does not recognise.
 */
function bucketMeta(bucket) {
  return BUCKET_META[bucket] || {
    label: bucket ? String(bucket).replace(/_/g, " ") : "Unfiled",
    pill: "in_review",
    icon: "·",
  };
}

const BUCKET_HINTS = {
  all: "Every manuscript being tracked. Anything on a deadline comes first, most urgent at the top; the rest follow by newest activity.",

  needs_action: "Needs you: rejected papers to resubmit elsewhere, or manuscripts returned for edits before peer review.",
  revisions_pending: "Reviewed, and coming back to you: the journal has asked for revisions and is waiting on the revised manuscript.",
  in_review: "With the journal — submitted or under peer review. Accepted papers count as published and live in Published. Submissions and review are one section: not every journal acknowledges a submission, and none writes to say a paper reached an editor, so separating them sorted papers by their journal's mail habits rather than by where they stood.",
  published: "Published, with DOI and article link where available.",
  review: "Emails the classifier would not guess at. Nothing here has been filed on a guess — check each one and correct the record.",
  journals: "Every journal I have submitted to, and what happened at each. Open one to see its papers and where each stands with that journal — not where the paper is now, which may be somewhere else entirely.",
};

const NEEDS_ACTION_REASON = {
  rejected_needs_resubmission: "Rejected — resubmit to another journal",
  pre_review_edits: "Returned for edits before peer review",
};

const EVENT_LABELS = {
  new_submission: "Submitted",
  under_review: "Under review",
  revision_requested: "Revision requested",
  sent_back: "Sent back for edits",
  accepted: "Accepted",
  rejected: "Rejected",
  published: "Published",
  transferred: "Transferred",
  other: "Update",
};

// `review` holds the entries the classifier declined to guess at. Some
// correspond to a filed manuscript (flagged on its card); the rest were never
// filable at all and would otherwise be invisible.
let state = { manuscripts: [], all: [], review: [], bucket: "all", query: "", generatedAt: null, journal: null };

/*
 * Two pages, one script. index.html shows research papers; letters.html (built
 * from index.html by scripts/stamp-assets.mjs) shows letters to the editor,
 * comments, matters arising and replies. They are kept apart because they live
 * on different clocks -- a letter is decided in days, a paper in months -- and
 * mixed together the letters crowded the papers out of every section.
 * Everything else (sections, search, journals, editing, merging) is the same
 * code on the same records, only filtered.
 */
const VIEW = document.body.dataset.view === "letters" ? "letter" : "paper";
const kindOf = (m) => (m.kind === "letter" ? "letter" : "paper");
const VIEW_TEXT = {
  paper: { noun: "Manuscripts", all: "All manuscripts" },
  letter: { noun: "Letters", all: "All letters" },
}[VIEW];

function applyViewText() {
  if (VIEW !== "letter") return;
  document.title = "Letters · My Manuscript Manager · Dr. Dhibin Vikash K P";
  const set = (sel, html) => { const el = document.querySelector(sel); if (el) el.innerHTML = html; };
  set(".hero-eyebrow", "Letters to the Editor · Comments · Replies");
  set(".hero-title", 'My <span class="grad">Letters</span><br />to the Editor');
  set(".hero-expand", "Every letter to the editor, comment, matters-arising piece and reply to a letter, " +
    "kept apart from the research papers so a two-week correspondence clock never hides behind a six-month review.");
  set(".hero-stat:first-child span", VIEW_TEXT.noun);
  set('[data-bucket="all"] .bucket-name', VIEW_TEXT.all);
  set(".journal-switch-sub", "Every journal I have written to, and where each letter stands with it");
}

/**
 * How long is left on an amendment. Counted in whole calendar days in the
 * group's own timezone, matching scripts/lib/deadline.mjs — a deadline is a
 * day, not an instant, and it must read the same on the phone as in the
 * WhatsApp message that announced it.
 */
const ZONE_MS = 330 * 60000; // Asia/Kolkata, which has no daylight saving
const dayIndex = (ms) => Math.floor((ms + ZONE_MS) / 86400000);

function daysLeft(due) {
  const at = new Date(due).getTime();
  if (!Number.isFinite(at)) return null;
  return dayIndex(at) - dayIndex(Date.now());
}

function deadlineText(due) {
  const left = daysLeft(due);
  if (left === null) return "";
  if (left < 0) return left === -1 ? "1 day overdue" : `${-left} days overdue`;
  if (left === 0) return "due today";
  if (left === 1) return "due tomorrow";
  return `${left} days left`;
}

/** Urgent, close, or merely pending — drives the colour, nothing else. */
function deadlineLevel(due) {
  const left = daysLeft(due);
  if (left === null) return "";
  return left < 0 ? "overdue" : left <= 1 ? "urgent" : left <= 3 ? "soon" : "open";
}

/** A date nobody stated and nobody chose — worked out from the journal's habits. */
const isEstimated = (m) => m.deadlineSource === "assumed" && !isPinned(m, "deadline");

function deadlineChip(m) {
  // Only while the work is actually outstanding: a date left over from a
  // finished amendment is a false alarm, and the most alarming kind. A date
  // set by hand counts, though -- typing one in is itself the claim that this
  // is outstanding, whatever the classifier made of it.
  if (!m.deadline || !(m.actionFlag || isPinned(m, "deadline"))) return "";
  const exact = new Date(m.deadline).toLocaleDateString(undefined, {
    weekday: "short", day: "numeric", month: "short",
  });
  // An estimated date must never pass itself off as the journal's own. Someone
  // rearranging a clinic around a date deserves to know who set it.
  const title = isEstimated(m)
    ? `Due ${exact}. Estimated from this journal's usual window — the email did not give a date.`
    : isPinned(m, "deadline")
    ? `Due ${exact}, set by hand.`
    : `Due ${exact}, as stated by the journal.`;
  return `<span class="deadline-chip ${deadlineLevel(m.deadline)}" title="${esc(title)}">⏳ ${esc(deadlineText(m.deadline))}${isEstimated(m) ? "*" : ""}</span>`;
}

/** "2026-09-12" -> the last instant of 12 September, where the group is. */
function endOfLocalDay(yyyymmdd) {
  const [y, mo, d] = yyyymmdd.split("-").map(Number);
  if (!y || !mo || !d) return "";
  return new Date(Date.UTC(y, mo - 1, d, 23, 59, 59, 999) - ZONE_MS).toISOString();
}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d)) return "—";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}
// The sync runs every three hours, so the card-level "today / 3d ago" scale is
// far too coarse to tell a healthy tracker from a stalled one. This one reads
// in minutes and hours.
const SYNC_EVERY_HOURS = 3;
function fmtAge(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (mins < 0) return "just now";           // clock skew between runner and viewer
  if (mins < 2) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return hrs === 1 ? "1 hour ago" : `${hrs} hours ago`;
  const days = Math.floor(hrs / 24);
  return days === 1 ? "1 day ago" : `${days} days ago`;
}

/**
 * Judge the age against the schedule rather than against a fixed clock: one
 * missed run is worth a warning, several means the sync has stopped -- most
 * likely an expired Gmail token, which is the failure this is here to catch.
 */
function syncHealth(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "unknown";
  const hrs = (Date.now() - d.getTime()) / 3600000;
  if (hrs <= SYNC_EVERY_HOURS + 1) return "fresh";
  if (hrs <= SYNC_EVERY_HOURS * 3) return "late";
  return "stale";
}

function fmtRelative(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const days = Math.floor((Date.now() - d.getTime()) / 86400000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 30) return `${days}d ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function initials(name) {
  return String(name || "?").split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
}
/*
 * A stable colour per inbox, dark enough to carry white initials.
 *
 * At 45% lightness the yellow-green end of the wheel landed around 3.3:1
 * against the white letters on top -- legible as a blob, not as initials, and
 * worse in the dark theme where the surrounding card is dark too. 34% holds
 * every hue above roughly 4.3:1 while keeping the accounts distinguishable
 * from each other, which is the whole point of colouring them.
 */
function avatarColor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return `hsl(${h}, 48%, 34%)`;
}

function renderSyncStatus(iso, failure) {
  const el = $("#generated-at");
  if (!el) return;
  const dot = el.querySelector(".sync-dot");
  const text = el.querySelector(".sync-text");
  el.classList.remove("fresh", "late", "stale");

  if (failure || !iso) {
    if (text) text.textContent = failure || "Not yet synced";
    el.title = failure ? "The dashboard could not read its data file." : "No sync has run yet.";
    return;
  }

  const health = syncHealth(iso);
  el.classList.add(health);
  const age = fmtAge(iso);
  if (text) text.textContent = `Last synced ${age}`;

  const exact = new Date(iso).toLocaleString(undefined, {
    weekday: "short", day: "numeric", month: "short",
    hour: "2-digit", minute: "2-digit",
  });
  const note =
    health === "fresh" ? `Checked ${exact}. Running on schedule, every ${SYNC_EVERY_HOURS} hours.`
    : health === "late" ? `Checked ${exact}. A scheduled run looks to have been missed.`
    : `Checked ${exact}. The sync appears to have stopped — check the Gmail token and the workflow runs.`;
  el.title = note;
  if (dot) dot.setAttribute("title", note);
}

// Kept ticking so a tab left open overnight does not keep claiming the data is
// minutes old.
let syncTicker = null;
function startSyncTicker(iso) {
  if (syncTicker) clearInterval(syncTicker);
  if (!iso) return;
  syncTicker = setInterval(() => renderSyncStatus(iso), 60000);
}

async function load() {
  try {
    const res = await fetch("data/manuscripts.json?_=" + Date.now());
    const data = await res.json();
    state.all = data.manuscripts || [];
    state.manuscripts = state.all.filter((m) => kindOf(m) === VIEW);
    state.generatedAt = data.generatedAt || null;
    renderSyncStatus(data.generatedAt);
    startSyncTicker(data.generatedAt);
  } catch (err) {
    renderSyncStatus(null, "Could not load data");
    console.error(err);
  }

  // A missing or empty review queue is normal, not an error.
  try {
    const res = await fetch("data/review-queue.json?_=" + Date.now());
    state.review = (await res.json()).review || [];
  } catch {
    state.review = [];
  }

  renderCounts();
  selectBucket(location.hash.replace("#", "") || "all");
}

/** Select a filter and sync the nav, so a bucket can be reached by URL hash too. */
function selectBucket(bucket) {
  if (!BUCKET_HINTS[bucket]) bucket = "all";
  // Leaving the journals view drops whichever journal was open, or coming back
  // to it later would land inside a journal nobody asked for.
  if (bucket !== "journals") state.journal = null;
  state.bucket = bucket;
  // Scoped to the nav rail: the edit form's section chips carry data-bucket
  // too, and an unscoped query would mark one of them active behind the
  // drawer every time a filter changed.
  $$("#board-nav [data-bucket]").forEach((b) => b.classList.toggle("active", b.dataset.bucket === bucket));
  render();
}

/** Review items that never became a manuscript, so have no card of their own. */
function unfiledReview() {
  // Never filed, so never sorted into papers or letters: shown with the papers.
  if (VIEW === "letter") return [];
  return state.review.filter((r) => r.relevant !== true);
}

/** Why a filed manuscript was flagged, matched back from the review queue. */
function reviewReasonFor(m) {
  // The record's own reason wins: it says why THIS record was flagged, where
  // the review queue is matched by title and can only ever offer a guess.
  if (m.reviewReason) return m.reviewReason;
  const hit = state.review.find(
    (r) => r.relevant === true && r.title && m.title && r.title.trim() === m.title.trim()
  );
  return hit?.reason || "Flagged during classification — verify this record.";
}

function counts() {
  // Seeded from BUCKET_META rather than a hand-written list, because the two
  // drifted the moment a section was added: the filter worked and its badge
  // sat at zero, which reads as "nothing here" on the one control meant to
  // tell you there is.
  const c = { all: state.manuscripts.length };
  for (const bucket of Object.keys(BUCKET_META)) c[bucket] = 0;
  for (const m of state.manuscripts) if (c[m.bucket] !== undefined) c[m.bucket]++;
  c.review = state.manuscripts.filter((m) => m.needsReview).length + unfiledReview().length;
  c.journals = journalGroups().length;
  c.papers = state.all.filter((m) => kindOf(m) === "paper").length;
  c.letters = state.all.filter((m) => kindOf(m) === "letter").length;
  return c;
}

function renderCounts() {
  const c = counts();
  $$("[data-count]").forEach((el) => { el.textContent = c[el.dataset.count] ?? 0; });

  /*
   * A bar under each tile showing that section's share of the board.
   *
   * The number alone says how many; it does not say how much. "In review: 62"
   * reads the same whether the board holds 70 papers or 700, and the one
   * question a glance at this rail should answer -- where is the weight right
   * now -- needed arithmetic. The bar answers it without any.
   *
   * Measured against the total, so the six bars are comparable with each
   * other. "All" is always full, being the total itself.
   */
  const total = c.all || 0;
  $$("[data-share]").forEach((el) => {
    const key = el.dataset.share;
    const share = key === "all" ? 1 : total ? (c[key] ?? 0) / total : 0;
    el.style.width = `${Math.round(share * 100)}%`;
  });
}

function matchesQuery(m, q) {
  if (!q) return true;
  const hay = [
    m.title,
    // Previous titles too. A paper retitled between submissions is still the
    // one you are looking for, and searching for the name you submitted under
    // is the most natural thing to try.
    ...(m.titleAliases || []),
    m.currentJournal,
    m.currentManuscriptNumber,
    ...(m.submissions || []).map((s) => `${s.journal} ${s.manuscriptNumber || ""}`),
    ...(m.authorAccounts || []),
  ].join(" ").toLowerCase();
  return hay.includes(q.toLowerCase());
}

/**
 * A card's place in the queue.
 *
 * Anything on a clock outranks everything else, most urgent first, because a
 * deadline is the only thing here that gets worse while you are not looking.
 * Sorting by activity buried a paper due in two days under one that had merely
 * received a newsletter that morning.
 *
 * Overdue sorts above due-soon: the number is negative and the comparison is
 * ascending, so sixteen days over leads two days left, which is the right way
 * round -- the later something has slipped, the louder it should be.
 */
function deadlineRank(m) {
  // Same test the chip uses, so what is sorted and what is shown never differ.
  if (!m.deadline || !(m.actionFlag || isPinned(m, "deadline"))) return null;
  const left = daysLeft(m.deadline);
  return Number.isFinite(left) ? left : null;
}

function filtered() {
  return state.manuscripts
    .filter((m) => {
      const inBucket =
        state.bucket === "all" ||
        (state.bucket === "review" ? m.needsReview : m.bucket === state.bucket);
      return inBucket && matchesQuery(m, state.query);
    })
    .sort((a, b) => {
      const ra = deadlineRank(a);
      const rb = deadlineRank(b);
      if (ra !== null && rb !== null) {
        // Two live deadlines: the nearer one wins, and a tie falls through to
        // recency rather than resolving arbitrarily.
        if (ra !== rb) return ra - rb;
      } else if (ra !== null || rb !== null) {
        return ra !== null ? -1 : 1;
      }
      return new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0);
    });
}

function matchesReviewQuery(r, q) {
  if (!q) return true;
  return [r.title, r.journal, r.subject, r.from, r.reason]
    .join(" ")
    .toLowerCase()
    .includes(q.toLowerCase());
}

/**
 * A review item with no manuscript behind it. Rendered plainly and marked
 * "not filed" so it can never be mistaken for a tracked submission.
 */
function reviewCardHtml(r) {
  return `
  <article class="card b-review review-card" tabindex="0">
    <div class="card-top">
      <span class="pill review">Not filed</span>
      <span class="action-flag">⚑ Needs review</span>
    </div>
    <h3 class="card-title">${esc(r.title || r.subject || "(no subject)")}</h3>
    <div class="card-meta">
      ${r.journal ? `<div class="row"><span class="lbl">Journal</span><span>${esc(r.journal)}</span></div>` : ""}
      <div class="row"><span class="lbl">From</span><span>${esc(r.from || "—")}</span></div>
      <div class="row"><span class="lbl">Why</span><span style="color:var(--needs)">${esc(r.reason || "")}</span></div>
    </div>
    <div class="card-foot">
      <span class="card-when">${esc(fmtDate(r.timestamp))}</span>
      <span class="card-accounts">${
        r.account
          ? `<span class="avatar" style="background:${avatarColor(r.account)}" title="${esc(r.account)}">${esc(initials(r.account))}</span>`
          : ""
      }</span>
    </div>
  </article>`;
}

/*
 * How long each section may go quiet before the silence is the news.
 *
 * Duplicated from STALE_AFTER_DAYS in scripts/lib/registry.mjs, which the
 * browser cannot import from. Keep the two in step.
 *
 * Sixty-two of the 128 papers here sit in Submissions, silent for a median of
 * 76 days and 29 of them for over 90 with one email to their name. Those were
 * not still under consideration -- the tracker never heard the answer. Without
 * this a section cannot tell waiting from lost, and the largest one on the
 * board is mostly lost.
 */
const STALE_AFTER_DAYS = {
  in_review: 90,
  revisions_pending: 30,
  needs_action: 45,
  published: Infinity,
};

function silence(m, now = Date.now()) {
  const last = m && m.updatedAt ? Date.parse(m.updatedAt) : NaN;
  if (!Number.isFinite(last)) return null;
  const days = Math.floor((now - last) / 86400000);
  return { days, stale: days > (STALE_AFTER_DAYS[m.bucket] ?? Infinity) };
}

/**
 * Shown only once the silence is longer than the section allows, so it stays
 * a signal. A badge on every card is wallpaper.
 */
function silenceChip(m) {
  const q = silence(m);
  if (!q || !q.stale) return "";
  const months = Math.floor(q.days / 30);
  const howLong = months >= 2 ? `${months} months` : `${q.days} days`;
  return `<span class="silence-chip" title="Nothing has been heard about this since ${esc(fmtDate(m.updatedAt))}. Chase the journal, or correct the record by hand.">◌ Silent ${esc(howLong)}</span>`;
}

/*
 * Every journal this group has dealt with, and what happened at each.
 *
 * Grouped by SUBMISSION, not by where the paper is now. A paper rejected by
 * Global Spine Journal and later published elsewhere still belongs in Global
 * Spine Journal's history -- that rejection is the most useful thing that
 * journal has told you, and grouping by current journal would hide it. So one
 * paper can appear under several journals, once per submission, which is what
 * "which journal has which papers" actually means when papers move.
 *
 * Journal names arrive as the journal types them, so "International
 * Orthopaedics" and "international orthopaedics" are one journal; the longest
 * spelling seen is used as the label, being the one most likely to be complete.
 */
function journalGroups() {
  const byKey = new Map();

  for (const m of state.manuscripts) {
    // A paper with no submission record still belongs somewhere, or it would
    // vanish from this view entirely.
    const entries = (m.submissions || []).length
      ? (m.submissions || []).map((sub) => ({ journal: sub.journal, sub }))
      : [{ journal: m.currentJournal, sub: null }];

    for (const { journal, sub } of entries) {
      const name = (journal || "").trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (!byKey.has(key)) byKey.set(key, { name, papers: [] });
      const group = byKey.get(key);
      if (name.length > group.name.length) group.name = name;
      group.papers.push({ m, sub, standing: standingAt(m, sub) });
    }
  }

  for (const g of byKey.values()) {
    g.live = g.papers.filter((p) => p.standing.live).length;
    /*
     * In date order, newest first, by when the paper went to THIS journal --
     * not by when the record last changed, which mixed a 2026 submission in
     * among 2025 ones because some unrelated email touched it yesterday.
     * Papers whose submission carries no date fall to the end rather than
     * being sorted as though they arrived in 1970.
     */
    g.papers.sort((a, b) => {
      const at = dateOfSubmission(a);
      const bt = dateOfSubmission(b);
      if (at === null || bt === null) return at === null ? (bt === null ? 0 : 1) : -1;
      return bt - at;
    });
  }

  return [...byKey.values()].sort(
    (a, b) => b.live - a.live || b.papers.length - a.papers.length || a.name.localeCompare(b.name)
  );
}

/**
 * Where a paper stands WITH THIS JOURNAL, which is not the same as where the
 * paper stands. A paper rejected here and now under review elsewhere reads
 * "Rejected" under this journal and "In review" on its own card, and both are
 * true.
 */
function standingAt(m, sub) {
  if (!sub) {
    const meta = bucketMeta(m.bucket);
    return { live: m.bucket !== "published", label: meta.label, tone: m.bucket };
  }
  const outcome = (sub.outcome || "").toLowerCase();
  if (outcome === "rejected") return { live: false, label: "Rejected", tone: "needs_action" };
  if (outcome === "transferred") return { live: false, label: "Transferred out", tone: "needs_action" };
  if (outcome === "published") return { live: false, label: "Published", tone: "published" };
  // Still open here: say which stage, taking it from the paper's own section
  // since that is what the last email about it established.
  const meta = bucketMeta(m.bucket);
  return { live: true, label: meta.label, tone: m.bucket };
}

/** When this paper went to this journal, or null when nothing says. */
function dateOfSubmission(p) {
  const raw = p.sub?.submittedDate || p.sub?.statusHistory?.[0]?.timestamp || p.m.createdAt;
  const at = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(at) ? at : null;
}

function journalMatches(g, q) {
  if (!q) return true;
  const needle = q.toLowerCase();
  if (g.name.toLowerCase().includes(needle)) return true;
  return g.papers.some((p) => matchesQuery(p.m, q));
}

function journalCardHtml(g) {
  const stages = {};
  for (const p of g.papers) stages[p.standing.label] = (stages[p.standing.label] || 0) + 1;
  const newest = g.papers.map((p) => p.m.updatedAt).filter(Boolean).sort().pop();

  return `
  <article class="card journal-card" data-journal="${esc(g.name)}" tabindex="0" role="button">
    <div class="card-top">
      <span class="pill ${g.live ? "in_review" : "published"}">${g.live ? `${g.live} open` : "None open"}</span>
      <span class="journal-total">${g.papers.length} paper${g.papers.length === 1 ? "" : "s"}</span>
    </div>
    <h3 class="card-title">${esc(g.name)}</h3>
    <div class="journal-stages">
      ${Object.entries(stages).map(([label, n]) => `<span class="journal-stage">${esc(label)} · ${n}</span>`).join("")}
    </div>
    <div class="card-foot">
      <span class="card-when">${newest ? "Last heard " + esc(fmtRelative(newest)) : "No dated activity"}</span>
    </div>
  </article>`;
}

function journalPaperRowHtml(p) {
  const ref = p.sub?.manuscriptNumber || p.m.currentManuscriptNumber;
  return `
  <article class="card journal-paper" data-id="${esc(p.m.id)}" tabindex="0" role="button">
    <div class="card-top">
      <span class="pill ${p.standing.tone}">${esc(p.standing.label)}</span>
      ${ref ? `<span class="journal-total">${esc(ref)}</span>` : ""}
      ${silenceChip(p.m)}
    </div>
    <h3 class="card-title">${esc(p.m.title)}</h3>
    <div class="card-foot">
      <span class="card-when">${dateOfSubmission(p) === null
        ? "No submission date"
        : "Submitted " + esc(fmtDate(new Date(dateOfSubmission(p)).toISOString()))}</span>
    </div>
  </article>`;
}

function cardHtml(m) {
  const pill = bucketMeta(m.bucket);
  const attnReason = m.needsActionReason ? NEEDS_ACTION_REASON[m.needsActionReason] : null;
  const chain = (m.submissions || []).length;
  const lastEvent = m.timeline?.[m.timeline.length - 1];
  const accounts = (m.authorAccounts || [])
    .map((a) => `<span class="avatar" style="background:${avatarColor(a)}" title="${esc(a)}">${esc(initials(a))}</span>`)
    .join("");

  // Badge order is deliberate: bucket, then deadline, then the action label.
  // The deadline is the only badge that changes on its own, so it reads before
  // the wordier label rather than being pushed onto a second line behind it.
  return `
  <article class="card b-${m.bucket}" data-id="${esc(m.id)}" tabindex="0" role="button">
    <div class="card-top">
      <span class="pill ${pill.pill}">${esc(pill.label)}</span>
      ${deadlineChip(m)}
      ${silenceChip(m)}
      ${m.actionFlag ? `<span class="action-flag">● ${esc(m.actionLabel || "Action")}</span>` : ""}
      ${m.needsReview ? `<span class="review-flag" title="${esc(reviewReasonFor(m))}">⚑ Check</span>` : ""}
    </div>
    <h3 class="card-title">${esc(m.title)}</h3>
    <div class="card-meta">
      <div class="row"><span class="lbl">Journal</span><span>${esc(m.currentJournal || "—")}</span></div>
      <div class="row"><span class="lbl">Status</span><span>${esc(m.currentStatus || "—")}</span></div>
      ${m.needsReview ? `<div class="row"><span class="lbl">Check</span><span style="color:var(--needs)">${esc(reviewReasonFor(m))}</span></div>` : ""}
      ${attnReason ? `<div class="row"><span class="lbl">Action</span><span style="color:var(--needs);font-weight:600">${esc(attnReason)}</span></div>` : ""}
    </div>
    <div class="card-foot">
      <span class="card-when">Updated ${esc(fmtRelative(m.updatedAt))}${lastEvent ? " · " + esc(fmtDate(lastEvent.timestamp)) : ""}</span>
      <span style="display:flex;align-items:center;gap:8px">
        ${chain > 1 ? `<span class="chain-badge" title="${chain} journal submissions in this thread">⇄ ${chain}</span>` : ""}
        <span class="card-accounts">${accounts}</span>
      </span>
    </div>
  </article>`;
}

function render() {
  const cards = $("#cards");
  const empty = $("#empty");
  $("#bucket-hint").textContent = BUCKET_HINTS[state.bucket] || "";

  if (state.bucket === "journals") return renderJournals(cards, empty);

  const list = filtered();

  // The review view also surfaces items that never became a manuscript.
  const extras =
    state.bucket === "review"
      ? unfiledReview().filter((r) => matchesReviewQuery(r, state.query))
      : [];

  if (!list.length && !extras.length) {
    cards.innerHTML = "";
    empty.hidden = false;
    empty.innerHTML = state.bucket === "review"
      ? `<h3>Nothing to review</h3><p>Every email was classified confidently. Anything the classifier is unsure about lands here instead of being guessed at.</p>`
      : state.manuscripts.length
      ? `<h3>Nothing here</h3><p>No manuscripts match this filter${state.query ? " and search" : ""}.</p>`
      : `<h3>No manuscripts yet</h3><p>Once the Gmail sync runs, your tracked manuscripts will appear here.</p>`;
    return;
  }
  empty.hidden = true;
  cards.innerHTML = list.map(cardHtml).join("") + extras.map(reviewCardHtml).join("");
}

/**
 * Two screens behind one button: the journals, and one journal's papers.
 *
 * Kept inside the ordinary card grid rather than given a page of its own, so
 * search, the detail drawer and the back button all go on working -- a second
 * page would have had to reimplement each of them.
 */
function renderJournals(cards, empty) {
  if (state.journal) {
    const group = journalGroups().find((g) => g.name === state.journal);
    if (!group) { state.journal = null; return renderJournals(cards, empty); }

    const papers = group.papers.filter((p) => matchesQuery(p.m, state.query));
    $("#bucket-hint").innerHTML =
      `<button type="button" id="journal-back" class="journal-back">← All journals</button>` +
      `<span class="journal-heading">${esc(group.name)} — ${papers.length} paper${papers.length === 1 ? "" : "s"}</span>`;

    if (!papers.length) {
      cards.innerHTML = "";
      empty.hidden = false;
      empty.innerHTML = `<h3>Nothing matches</h3><p>No paper at ${esc(group.name)} matches this search.</p>`;
      return;
    }
    empty.hidden = true;
    cards.innerHTML = papers.map(journalPaperRowHtml).join("");
    return;
  }

  const groups = journalGroups().filter((g) => journalMatches(g, state.query));
  if (!groups.length) {
    cards.innerHTML = "";
    empty.hidden = false;
    empty.innerHTML = state.manuscripts.length
      ? `<h3>No journals match</h3><p>Nothing here matches this search.</p>`
      : `<h3>No journals yet</h3><p>Once the sync files a submission, the journals appear here.</p>`;
    return;
  }
  empty.hidden = true;
  cards.innerHTML = groups.map(journalCardHtml).join("");
}

// A pinned field is one the sync is no longer allowed to touch. That is a
// real change in how the record behaves, so it is marked wherever the value is
// shown rather than only inside the edit form.
const PIN_TITLE = "Set by hand — the email sync will not change this";
const pinMark = (m, field) =>
  isPinned(m, field) ? ` <span class="pin-mark" title="${PIN_TITLE}">set by hand</span>` : "";

/*
 * THE ORIGINAL EMAIL, for the events where you have to act on it.
 *
 * Only amendments and revision requests get this. Every other event is a
 * notification -- submitted, accepted, published -- where the one-line summary
 * is the whole of the news. These two are the ones where the summary is not
 * enough: what the editor actually asked for is in the mail, usually with the
 * marked-up manuscript attached.
 *
 * WHY A LINK AND NOT THE TEXT. The obvious build is to store the body in
 * data/manuscripts.json and print it here. That file is served from a public
 * repository -- the password gate is front-end only, and the raw JSON is
 * readable by anyone -- so storing bodies publishes reviewer comments and
 * editorial correspondence, permanently and into git history. The link costs
 * nothing, publishes nothing, and is strictly more useful: it opens the real
 * message with its attachments and the rest of the thread.
 *
 * Two links, because neither is reliable alone. The id link is exact but
 * assumes the first signed-in Google account is the one holding the mail; the
 * subject search works in whichever account is signed in but may return more
 * than one thread. Between them one always lands.
 */
const MAIL_EVENTS = new Set(["sent_back", "revision_requested"]);

function sourceMailHtml(e) {
  const src = e.source || {};
  // Marked on the dashboard: there is no email, only the moment it was said.
  if (src.manual) {
    return `<div class="tl-manual">
        <span>Marked by you on the dashboard · ${esc(fmtStamp(src.markedAt))}</span>
        ${src.messageId ? `<button type="button" class="tl-undo" data-undo="${esc(src.messageId)}"
           title="Take this back: the card returns to where it was before">Undo</button>` : ""}
      </div>`;
  }
  // Found in a co-author's inbox: the message is in their mailbox, not this
  // one, so a Gmail link here would open nothing. Say where it came from.
  if (src.linked) {
    return `<div class="tl-linked">
        <span class="tl-linked-tag">From ${esc(src.linked)}'s inbox</span>
        ${src.subject ? `<span class="tl-mail-subject" title="${esc(src.subject)}">${esc(src.subject)}</span>` : ""}
      </div>`;
  }
  if (!MAIL_EVENTS.has(e.eventType)) return "";
  const id = src.messageId || src.threadId;
  const subject = src.subject || "";
  if (!id && !subject) return "";

  const byId = id ? `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(id)}` : "";
  const bySearch = subject
    ? `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(subject.replace(/^(?:Re|Fwd|FW):\s*/i, ""))}`
    : "";

  return `
      <div class="tl-mail">
        ${subject ? `<div class="tl-mail-subject" title="${esc(subject)}">${esc(subject)}</div>` : ""}
        ${src.from ? `<div class="tl-mail-from">${esc(src.from)}</div>` : ""}
        <div class="tl-mail-links">
          ${byId ? `<a class="tl-mail-btn" href="${esc(byId)}" target="_blank" rel="noopener"
             title="Opens this message in Gmail, in whichever account is signed in first">Open the full email</a>` : ""}
          ${bySearch ? `<a class="tl-mail-alt" href="${esc(bySearch)}" target="_blank" rel="noopener"
             title="Use this if the link above says the message cannot be found — it searches the signed-in account by subject instead">search by subject</a>` : ""}
        </div>
      </div>`;
}

/*
 * The co-author inbox check (scripts/linked-check.mjs), shown on the cards it
 * looks at, so "Needs action" can be read as "and his inbox has nothing
 * newer" rather than "nobody looked".
 */
function linkedCheckHtml(m) {
  const s = m.linkedSearch; // his Gmail, searched directly
  const c = m.linkedCheck; // his tracker's reading of it
  if (!s && !c) return "";
  const who = `${esc(((s || c).inbox || "Co-author").split(" ")[0])}'s inbox`;
  const found = (s?.found || 0) + (c?.found || 0);
  const lines = [];
  if (s) lines.push(`Searched directly ${esc(fmtStamp(s.checkedAt))}`);
  if (c) lines.push(c.matched ? `his tracker read ${esc(fmtStamp(c.checkedAt))}` : "not in his tracker");
  const what = found
    ? `<b>${found} update${found === 1 ? "" : "s"} found</b> and added to the timeline`
    : s || c?.matched
    ? `nothing newer since ${esc(fmtDate((s || c).since))}`
    : "this paper is not in his tracker, and his inbox is not searched yet";
  return `<dt>${who}</dt><dd>${what}<span class="d-estimated">${lines.join(" · ")}. Checked after every sync.</span></dd>`;
}

function drawerHtml(m) {
  const pill = bucketMeta(m.bucket);
  const attnReason = m.needsActionReason ? NEEDS_ACTION_REASON[m.needsActionReason] : null;
  const lastEdit = (m.edits || [])[m.edits?.length - 1];

  const chain = (m.submissions || [])
    .slice()
    .sort((a, b) => new Date(a.submittedDate) - new Date(b.submittedDate))
    .map((s) => {
      const outcome = s.outcome || "active";
      const link = s.publicationLink
        ? `<div class="chain-sub"><a href="${esc(s.publicationLink)}" target="_blank" rel="noopener">${esc(s.publicationLink)}</a></div>`
        : "";
      return `
      <div class="chain-item ${outcome === "rejected" ? "rejected" : ""}">
        <div class="chain-jrnl">
          <b>${esc(s.journal)}</b>
          <span class="chain-outcome ${outcome}">${esc(outcome)}</span>
        </div>
        <div class="chain-sub">
          ${s.manuscriptNumber ? `No. ${esc(s.manuscriptNumber)} · ` : ""}Submitted ${esc(fmtDate(s.submittedDate))}
          ${s.doi ? ` · DOI ${esc(s.doi)}` : ""}
        </div>
        ${link}
      </div>`;
    })
    .join("");

  const timeline = (m.timeline || [])
    .slice()
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
    .map((e) => `
      <div class="tl-item ev-${esc(e.eventType)}">
        <div class="tl-head">
          <span class="tl-label">${esc(e.label || EVENT_LABELS[e.eventType] || e.eventType)}${e.revisionRound ? ` (round ${esc(e.revisionRound)})` : ""}</span>
          <span class="tl-date">${esc(fmtDate(e.timestamp))}</span>
        </div>
        <div class="tl-journal">${esc(e.journal || "")}</div>
        ${e.note ? `<div class="tl-note">${esc(e.note)}</div>` : ""}
        ${sourceMailHtml(e)}
      </div>`)
    .join("");

  // Only a real publication gets the green box. A submission-portal link
  // filed as the "publication link" made unpublished papers look published.
  const doiBox = m.doi || (m.publicationLink && m.bucket === "published")
    ? `<div class="d-doi-box">
        <span class="doi-lab">Published</span>
        ${m.doi ? `<div><b>DOI:</b> <a href="https://doi.org/${esc(m.doi)}" target="_blank" rel="noopener">${esc(m.doi)}</a></div>` : ""}
        ${m.publicationLink && m.bucket === "published" ? `<div><a href="${esc(m.publicationLink)}" target="_blank" rel="noopener">${esc(m.publicationLink)}</a></div>` : ""}
      </div>`
    : "";

  const notes = m.notes
    ? `<div class="d-notes"><span class="d-notes-lab">Notes${pinMark(m, "notes")}</span><p>${esc(m.notes)}</p></div>`
    : "";

  return `
    <h2 class="d-title">${esc(m.title)}${pinMark(m, "title")}</h2>
    <div class="d-status-row">
      <span class="pill ${pill.pill}">${esc(pill.label)}</span>
      ${isPinned(m, "bucket") ? `<span class="pin-mark" title="${PIN_TITLE}">moved by hand</span>` : ""}
      ${deadlineChip(m)}
      ${m.actionFlag ? `<span class="action-flag">● ${esc(m.actionLabel || "Action")}</span>` : ""}
      ${attnReason ? `<span class="pill needs_action">${esc(attnReason)}</span>` : ""}
    </div>
    <div class="mark-cta">
      <button type="button" id="mark-open" class="mark-btn">
        <span class="mark-btn-icon" aria-hidden="true">↦</span><span>Update status</span>
      </button>
      <span class="mark-cta-help">For news that went to a co-author's inbox, not yours.</span>
    </div>
    ${doiBox}
    ${notes}
    <dl class="d-facts">
      <dt>Current journal</dt><dd>${esc(m.currentJournal || "—")}${pinMark(m, "currentJournal")}</dd>
      <dt>Current status</dt><dd>${esc(m.currentStatus || "—")}${pinMark(m, "currentStatus")}</dd>
      ${m.currentManuscriptNumber ? `<dt>Manuscript no.</dt><dd>${esc(m.currentManuscriptNumber)}${pinMark(m, "currentManuscriptNumber")}</dd>` : ""}
      ${m.deadline && (m.actionFlag || isPinned(m, "deadline")) ? `<dt>Due back</dt><dd class="d-deadline ${deadlineLevel(m.deadline)}">${esc(new Date(m.deadline).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" }))} · ${esc(deadlineText(m.deadline))}${pinMark(m, "deadline")}${isEstimated(m) ? `<span class="d-estimated">Estimated from this journal's usual window — the email did not give a date. Correct it with Edit if you know better.</span>` : ""}</dd>` : ""}
      <dt>Author inbox</dt><dd>${esc((m.authorAccounts || []).join(", ") || "—")}</dd>
      <dt>First tracked</dt><dd>${esc(fmtDate(m.createdAt))}</dd>
      <dt>Last update</dt><dd>${esc(fmtDate(m.updatedAt))}</dd>
      ${lastEdit ? `<dt>Edited by hand</dt><dd>${esc(fmtDate(lastEdit.at))}</dd>` : ""}
      ${linkedCheckHtml(m)}
    </dl>

    <div class="d-section-label">Submission thread (${(m.submissions || []).length})</div>
    <div class="chain">${chain}</div>

    <div class="d-section-label">Status timeline</div>
    <div class="timeline">${timeline}</div>
  `;
}

/**
 * Every other manuscript, with the likely duplicates lifted to the top.
 *
 * Grouped rather than filtered: the suggestions are a convenience, not a
 * gate. A person merging two cards can see something the similarity score
 * cannot, and the list must not argue with them.
 */
function mergeOptionsHtml(m) {
  const label = (x) =>
    `${x.title.slice(0, 70)}${x.currentJournal ? ` — ${x.currentJournal}` : ""}` +
    `${x.currentManuscriptNumber ? ` (${x.currentManuscriptNumber})` : ""}`;

  const suggested = mergeCandidates(m);
  const suggestedIds = new Set(suggested.map((c) => c.m.id));
  const rest = state.manuscripts
    .filter((x) => x.id !== m.id && !suggestedIds.has(x.id))
    .sort((a, b) => a.title.localeCompare(b.title));

  const group = (name, rows) =>
    rows.length
      ? `<optgroup label="${esc(name)}">` +
        rows.map((x) => `<option value="${esc(x.id)}">${esc(label(x))}</option>`).join("") +
        `</optgroup>`
      : "";

  return group("Likely the same paper", suggested.map((c) => c.m)) +
         group(suggested.length ? "Every other manuscript" : "All manuscripts", rest);
}

/**
 * Records that might be this same paper.
 *
 * Scored the way the matcher scores, so the list is exactly the population it
 * could have split: a shared manuscript number once the revision round is
 * stripped, or a title close enough that the old matcher would have merged
 * them. Ordered with the strongest first.
 */
function mergeCandidates(m) {
  const base = (n) => (n || "").trim().replace(/[._\s-]*R\d+$/i, "").toLowerCase();
  const mine = new Set((m.submissions || []).map((s) => base(s.manuscriptNumber)).filter(Boolean));
  const out = [];
  for (const other of state.manuscripts) {
    if (other.id === m.id) continue;
    const theirs = (other.submissions || []).map((s) => base(s.manuscriptNumber)).filter(Boolean);
    const sharesNumber = theirs.some((n) => mine.has(n));
    const score = titleCloseness(m.title, other.title);
    if (sharesNumber || score >= 0.82) out.push({ m: other, score: sharesNumber ? 2 : score });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 8);
}

/** The matcher's own measure: Dice over character bigrams. */
function titleCloseness(a, b) {
  const norm = (t) => (t || "").toLowerCase().replace(/&/g, " and ")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  const na = norm(a), nb = norm(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const grams = (x) => { const s = new Set(); for (let i = 0; i < x.length - 1; i++) s.add(x.slice(i, i + 2)); return s; };
  const ga = grams(na), gb = grams(nb);
  if (!ga.size || !gb.size) return 0;
  let hit = 0;
  for (const g of ga) if (gb.has(g)) hit++;
  return (2 * hit) / (ga.size + gb.size);
}

/**
 * The edit form.
 *
 * Two things here are worth more than they look. The first is the section
 * picker's "Automatic" chip: without it, one move by hand would freeze a
 * manuscript in that section forever, since the sync is then forbidden from
 * moving it. The second is the per-field "use automatic again" button, which
 * is the same escape hatch for everything else.
 */
function editFormHtml(m) {
  const releaseBtn = (field) =>
    isPinned(m, field)
      ? `<button type="button" class="edit-release" data-release="${field}">use automatic again</button>`
      : "";

  const sections = SECTIONS.map((s) => `
    <button type="button" class="section-chip ${m.bucket === s.bucket ? "active" : ""}"
            data-bucket="${s.bucket}" aria-pressed="${m.bucket === s.bucket}">
      <span class="bucket-icon ${s.bucket}">${BUCKET_META[s.bucket]?.icon || ""}</span>${esc(s.label)}
    </button>`).join("");

  const fields = FIELDS.map((f) => {
    // A date input speaks yyyy-mm-dd; the record holds the last moment of that
    // day as a real instant, so convert through the group's own calendar or
    // the box shows the day before for anything set in the evening.
    const raw = f.type === "date" && m[f.field]
      ? new Date(new Date(m[f.field]).getTime() + ZONE_MS).toISOString().slice(0, 10)
      : m[f.field] || "";
    const value = esc(raw);
    const input = f.type === "textarea"
      ? `<textarea name="${f.field}" rows="${f.field === "title" ? 3 : 4}" placeholder="${esc(f.placeholder || "")}">${value}</textarea>`
      : `<input name="${f.field}" type="${f.type}" value="${value}" placeholder="${esc(f.placeholder || "")}" />`;
    return `
      <div class="edit-field" data-field="${f.field}">
        <div class="edit-label-row">
          <label for="${f.field}">${esc(f.label)}</label>
          ${isPinned(m, f.field) ? `<span class="pin-mark" title="${PIN_TITLE}">set by hand</span>` : ""}
          ${releaseBtn(f.field)}
        </div>
        ${input}
        ${f.help ? `<p class="edit-help">${esc(f.help)}</p>` : ""}
      </div>`;
  }).join("");

  return `
    <form id="edit-form" class="edit-form">
      <h2 class="d-title">Edit this manuscript</h2>
      <p class="edit-intro">
        Anything you set here outranks the email sync: it will be left exactly as you
        put it, however the next email from the journal reads. Hand a field back with
        <b>use automatic again</b>.
      </p>

      <div class="edit-field" data-field="bucket">
        <div class="edit-label-row">
          <label>Section</label>
          ${isPinned(m, "bucket") ? `<span class="pin-mark" title="${PIN_TITLE}">moved by hand</span>` : ""}
          ${releaseBtn("bucket")}
        </div>
        <div class="section-picker">${sections}</div>
      </div>

      <div class="edit-field" data-field="kind">
        <div class="edit-label-row">
          <label>Kind</label>
          ${isPinned(m, "kind") ? `<span class="pin-mark" title="${PIN_TITLE}">set by hand</span>` : ""}
        </div>
        <div class="kind-picker">${KINDS.map((k) => `
          <button type="button" class="kind-chip ${kindOf(m) === k.kind ? "active" : ""}"
                  data-kind="${k.kind}" aria-pressed="${kindOf(m) === k.kind}">${esc(k.label)}</button>`).join("")}
        </div>
        <p class="edit-help">Letters to the editor, comments and replies live on the Letters page; everything else on Papers.</p>
      </div>

      ${fields}

      <p id="edit-error" class="lock-error" hidden role="alert"></p>

      <!--
        Any card, not only the ones that score as similar.
        
        This used to offer only records above the matcher's own similarity bar,
        which meant the merge could not reach the very cases a person can see
        and the machine cannot: "…as Safe as Three-Level ACDF" and "…as Safe as
        Anterior Cervical Discectomy and Fusion" are one paper whose title a
        journal truncated, and they score 0.70 -- well under the bar. A manual
        merge that only offers the automatic guesses is not a manual merge.
        
        The likely ones still come first, since they are usually right.
      -->
      <div class="edit-field" data-field="merge">
        <div class="edit-label-row"><label for="merge-into">Same paper as another card?</label></div>
        <div class="merge-row">
          <select id="merge-into">
            <option value="">Choose the duplicate to fold in…</option>
            ${mergeOptionsHtml(m)}
          </select>
          <button type="button" id="edit-merge" class="sync-close">Merge in</button>
        </div>
        <p class="edit-help">
          Its events, submissions and title all move onto this card, and this card's
          title is the one that stays. The other card goes. Type in the list to search
          it — every manuscript is there, not only the ones that look alike.
        </p>
      </div>

      <div class="edit-actions">
        <button type="button" id="edit-delete" class="edit-danger">Delete this manuscript</button>
        <button type="button" id="edit-cancel" class="sync-close">Cancel</button>
        <button type="submit" id="edit-save" class="lock-btn">Save changes</button>
      </div>

      <!--
        The confirmation is a panel rather than a browser prompt so it can show
        what is actually about to be lost -- this paper's own title and how
        much history goes with it -- and say the one thing a person cannot
        guess: that a later email will file the paper again.
      -->
      <div id="edit-delete-confirm" class="edit-confirm" hidden>
        <p class="edit-confirm-lead">Delete <b>${esc(m.title)}</b>?</p>
        <p class="edit-confirm-body">
          This removes the card and its ${(m.timeline || []).length} timeline
          ${(m.timeline || []).length === 1 ? "entry" : "entries"} from the tracker.
          The emails behind it are untouched, so a <b>new</b> message about this paper
          will file it again. The change is a commit, so it stays in the repository's
          history either way.
        </p>
        <div class="edit-confirm-actions">
          <button type="button" id="edit-delete-cancel" class="sync-close">Keep it</button>
          <button type="button" id="edit-delete-go" class="edit-danger-solid">Delete permanently</button>
        </div>
      </div>
    </form>`;
}


// The manuscript on screen, and which of its fields the person has asked to
// hand back to automation during this edit.
let drawerId = null;
let editing = null;
// The "Update status" form, open or not. Separate from editing: one corrects
// the record, the other says something new happened.
let marking = null;

function openDrawer(id) {
  const m = state.manuscripts.find((x) => x.id === id);
  if (!m) return;
  drawerId = id;
  editing = null;
  marking = null;
  renderDrawer();
  $("#drawer").hidden = false;
  $("#drawer-overlay").hidden = false;
  document.body.style.overflow = "hidden";
}

function renderDrawer() {
  const m = state.manuscripts.find((x) => x.id === drawerId);
  if (!m) return closeDrawer();
  const editBtn = $("#drawer-edit");
  if (marking) {
    $("#drawer-body").innerHTML = markFormHtml(m);
    editBtn.hidden = true;
    wireMarkForm(m);
    return;
  }
  if (editing) {
    $("#drawer-body").innerHTML = editFormHtml(m);
    editBtn.hidden = true;
    wireEditForm(m);
  } else {
    $("#drawer-body").innerHTML = drawerHtml(m);
    // Offered only where it can actually work. Somewhere with no sync service
    // has nowhere to save to, and a button that always fails is worse than none.
    const available = editingAvailable();
    editBtn.hidden = !available.ok;
    editBtn.title = available.ok ? "Correct a field or move this to another section" : available.reason;
    $("#mark-open")?.addEventListener("click", () => {
      marking = { action: null, dirty: false };
      renderDrawer();
    });
    $$(".tl-undo", $("#drawer-body")).forEach((btn) =>
      btn.addEventListener("click", () => void submitUndo(m, btn.dataset.undo, btn)));
  }
}

/*
 * "Update status": news the inbox will never see.
 *
 * Papers are often submitted or revised through a co-author's account, and the
 * journal writes only to them -- so the card sat in "Needs action" for work
 * already done. Here the person says what happened; the moment they press the
 * button is recorded with it and goes on the timeline. A GitHub Actions run
 * (manual-update.yml) writes it into the data, as the sync would an email.
 * Mirrors MANUAL_ACTIONS in scripts/lib/registry.mjs.
 */
const MARK_ACTIONS = [
  { action: "resubmitted", label: "Revision / amendment submitted", bucket: "in_review", status: "Under review", eventType: "under_review" },
  { action: "submitted", label: "Submitted to a journal", bucket: "in_review", status: "Submitted", eventType: "new_submission" },
  { action: "accepted", label: "Accepted", bucket: "published", status: "Accepted (awaiting publication)", eventType: "accepted" },
  { action: "published", label: "Published", bucket: "published", status: "Published", eventType: "published" },
  { action: "revision_requested", label: "Revision requested", bucket: "revisions_pending", status: "Revision requested", eventType: "revision_requested" },
  { action: "rejected", label: "Rejected", bucket: "needs_action", status: "Rejected", eventType: "rejected" },
];

function fmtStamp(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d)) return "—";
  return d.toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
}

function markFormHtml(m) {
  const journal = (m.currentJournal || "").replace(/\s*\(journal not named yet\)$/, "");
  const chips = MARK_ACTIONS.map((a) => {
    const meta = bucketMeta(a.bucket);
    return `
      <button type="button" class="mark-chip ${marking.action === a.action ? "active" : ""}" data-action="${a.action}"
              aria-pressed="${marking.action === a.action}">
        <span class="mark-chip-label">${esc(a.label)}</span>
        <span class="mark-chip-dest"><span class="bucket-icon ${meta.pill}">${meta.icon}</span>${esc(meta.label)}</span>
      </button>`;
  }).join("");
  return `
    <form id="mark-form" class="edit-form">
      <h2 class="d-title">Update status</h2>
      <p class="edit-intro">
        <b>${esc(m.title.length > 110 ? m.title.slice(0, 107) + "…" : m.title)}</b><br />
        Say what happened. The card moves to the section shown, and the moment you press
        <b>Record</b> is noted on its timeline. Use this for mail that went to a co-author.
      </p>

      <div class="edit-field">
        <div class="edit-label-row"><label>What happened</label></div>
        <div class="mark-picker">${chips}</div>
      </div>

      <div class="edit-field">
        <div class="edit-label-row"><label for="mark-journal">Journal</label></div>
        <input id="mark-journal" name="journal" type="text" value="${esc(journal)}" placeholder="Which journal" />
        <p class="edit-help">Change it if this happened at a different journal, e.g. a new submission elsewhere.</p>
      </div>

      <div class="edit-field">
        <div class="edit-label-row"><label for="mark-when">When it happened (optional)</label></div>
        <input id="mark-when" name="when" type="date" max="${new Date().toISOString().slice(0, 10)}" />
        <p class="edit-help">Leave blank and it is dated now. The time you press Record is kept either way.</p>
      </div>

      <div class="edit-field mark-published-only" hidden>
        <div class="edit-label-row"><label for="mark-doi">DOI or link (optional)</label></div>
        <input id="mark-doi" name="doi" type="text" placeholder="10.xxxx/… or https://…" />
      </div>

      <div class="edit-field">
        <div class="edit-label-row"><label for="mark-note">Note (optional)</label></div>
        <textarea id="mark-note" name="note" rows="2" placeholder="e.g. Submitted by Dr Satish from his account"></textarea>
      </div>

      <p id="mark-error" class="lock-error" hidden role="alert"></p>

      <div class="edit-actions">
        <button type="button" id="mark-cancel" class="sync-close">Cancel</button>
        <button type="submit" id="mark-save" class="lock-btn" disabled>Record</button>
      </div>
    </form>`;
}

function wireMarkForm(m) {
  const form = $("#mark-form");
  form.querySelector(".mark-picker").addEventListener("click", (e) => {
    const chip = e.target.closest(".mark-chip");
    if (!chip) return;
    marking.action = chip.dataset.action;
    marking.dirty = true;
    $$(".mark-chip", form).forEach((c) => {
      const on = c === chip;
      c.classList.toggle("active", on);
      c.setAttribute("aria-pressed", String(on));
    });
    form.querySelector(".mark-published-only").hidden = marking.action !== "published";
    $("#mark-save").disabled = false;
  });
  form.addEventListener("input", () => { marking.dirty = true; });
  $("#mark-cancel").addEventListener("click", () => {
    if (marking.dirty && !confirm("Discard this update?")) return;
    marking = null;
    renderDrawer();
  });
  form.addEventListener("submit", (e) => { e.preventDefault(); void submitMark(m); });
}

async function submitMark(m) {
  const spec = MARK_ACTIONS.find((a) => a.action === marking?.action);
  if (!spec) return;
  const error = $("#mark-error");
  const save = $("#mark-save");
  const journal = $("#mark-journal").value.trim();
  if (!journal) {
    error.textContent = "Say which journal this happened at.";
    error.hidden = false;
    return;
  }
  // The press itself, to the second: this is the time the record keeps.
  const markedAt = new Date().toISOString();
  const day = $("#mark-when").value;
  // A date alone means midday that day, so no time zone can tip it into the next.
  const happenedOn = day ? new Date(`${day}T12:00:00`).toISOString() : "";
  const ref = $("#mark-doi")?.value.trim() || "";
  const isLink = /^https?:\/\//i.test(ref);
  const inputs = {
    manuscript_id: m.id,
    action: spec.action,
    marked_at: markedAt,
    journal,
    happened_on: happenedOn,
    note: $("#mark-note").value.trim(),
    doi: spec.action === "published" && ref && !isLink ? ref.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "") : "",
    link: spec.action === "published" && isLink ? ref : "",
  };

  error.hidden = true;
  save.disabled = true;
  save.textContent = "Recording…";
  try {
    const { runUrl } = await dispatchManualUpdate(inputs);
    await applyMarkLocally(m, spec, inputs);
    marking = null;
    renderCounts();
    render();
    renderDrawer();
    const done = document.createElement("div");
    done.className = "mark-done";
    done.innerHTML = `Recorded at ${esc(fmtStamp(markedAt))}. Saved to the tracker in a minute or two` +
      (runUrl ? ` — <a href="${esc(runUrl)}" target="_blank" rel="noopener">watch it</a>.` : ".");
    $("#drawer-body").prepend(done);
  } catch (err) {
    save.disabled = false;
    save.textContent = "Record";
    if (err.code === "auth") {
      if (await askForToken({ forceToken: true })) void submitMark(m);
      return;
    }
    error.textContent = err.message || "This could not be recorded.";
    error.hidden = false;
    console.error(err);
  }
}

/*
 * The tracker's own rules, run in the browser so the card on screen changes
 * the way the saved one will. Loaded on demand and allowed to fail: if the
 * file cannot be had, the dashboard falls back to a simpler local guess rather
 * than failing to start.
 */
let registryModule;
const registry = () => (registryModule ||= import("../scripts/lib/registry.mjs").catch(() => null));

/** Swap in a card changed locally, on this page and in the full list. */
function replaceCard(next) {
  const i = state.manuscripts.findIndex((x) => x.id === next.id);
  if (i >= 0) state.manuscripts[i] = next;
  const j = state.all.findIndex((x) => x.id === next.id);
  if (j >= 0) state.all[j] = next;
}

async function submitUndo(m, entry, btn) {
  const mark = (m.timeline || []).find((t) => t.source?.messageId === entry);
  if (!mark) return;
  if (!confirm(`Undo "${(mark.label || "").replace(/ · marked by you$/, "")}" at ${mark.journal}, marked ${fmtStamp(mark.source.markedAt)}?\n\n` +
    "The entry leaves the timeline and the card goes back to where it was before.")) return;
  btn.disabled = true;
  btn.textContent = "Undoing…";
  try {
    const { runUrl } = await dispatchManualUpdate({
      manuscript_id: m.id, action: "undo", marked_at: new Date().toISOString(), entry,
    });
    const lib = await registry();
    if (lib?.undoManualUpdate) {
      const copy = structuredClone(m);
      lib.undoManualUpdate({ manuscripts: [copy] }, { id: m.id, entry });
      replaceCard(copy);
    } else {
      m.timeline = m.timeline.filter((t) => t !== mark);
      const before = mark.source.before;
      if (before) for (const [k, v] of Object.entries(before)) if (k !== "bucketPin") m[k] = v;
    }
    renderCounts();
    render();
    renderDrawer();
    const done = document.createElement("div");
    done.className = "mark-done";
    done.innerHTML = "Undone. Saved to the tracker in a minute or two" +
      (runUrl ? ` — <a href="${esc(runUrl)}" target="_blank" rel="noopener">watch it</a>.` : ".");
    $("#drawer-body").prepend(done);
  } catch (err) {
    btn.disabled = false;
    btn.textContent = "Undo";
    if (err.code === "auth") {
      if (await askForToken({ forceToken: true })) void submitUndo(m, entry, btn);
      return;
    }
    alert(err.message || "This could not be undone.");
    console.error(err);
  }
}

/** What the run will do, shown now rather than after the commit is served. */
async function applyMarkLocally(m, spec, inputs) {
  const lib = await registry();
  if (lib?.applyManualUpdate) {
    try {
      const copy = structuredClone(m);
      lib.applyManualUpdate({ manuscripts: [copy] }, {
        id: m.id, action: inputs.action, journal: inputs.journal, at: inputs.marked_at,
        happenedOn: inputs.happened_on || undefined, note: inputs.note || undefined,
        doi: inputs.doi || undefined, publicationLink: inputs.link || undefined,
      });
      replaceCard(copy);
      return;
    } catch (err) { console.error(err); }
  }
  const at = inputs.happened_on || inputs.marked_at;
  m.timeline = [...(m.timeline || []), {
    timestamp: at,
    journal: inputs.journal,
    eventType: spec.eventType,
    label: `${spec.status} · marked by you`,
    note: inputs.note ? `${spec.label}, marked by you. ${inputs.note}` : `${spec.label}, marked by you on the dashboard.`,
    source: { manual: true, markedAt: inputs.marked_at, messageId: `manual-${inputs.marked_at}` },
  }];
  m.bucket = spec.bucket;
  m.currentStatus = spec.status;
  m.currentJournal = inputs.journal;
  m.actionFlag = spec.eventType === "revision_requested";
  if (!m.actionFlag) m.deadline = null;
  m.needsActionReason = spec.eventType === "rejected" ? "rejected_needs_resubmission" : null;
  if (inputs.doi) m.doi = inputs.doi;
  if (inputs.link) m.publicationLink = inputs.link;
  if (m.overrides) delete m.overrides.bucket;
  m.updatedAt = at;
}

function wireEditForm(m) {
  const form = $("#edit-form");

  form.querySelector(".kind-picker").addEventListener("click", (e) => {
    const chip = e.target.closest(".kind-chip");
    if (!chip) return;
    form.querySelectorAll(".kind-chip").forEach((c) => {
      const on = c === chip;
      c.classList.toggle("active", on);
      c.setAttribute("aria-pressed", String(on));
    });
    editing.dirty = true;
  });

  form.querySelector(".section-picker").addEventListener("click", (e) => {
    const chip = e.target.closest(".section-chip");
    if (!chip) return;
    $$(".section-chip", form).forEach((c) => {
      const on = c === chip;
      c.classList.toggle("active", on);
      c.setAttribute("aria-pressed", String(on));
    });
    // Choosing a section is the opposite of handing it back.
    editing.dirty = true;
    editing.released.delete("bucket");
    form.querySelector('[data-field="bucket"]').classList.remove("released");
  });

  form.addEventListener("click", (e) => {
    const btn = e.target.closest(".edit-release");
    if (!btn) return;
    const field = btn.dataset.release;
    const wrap = form.querySelector(`[data-field="${field}"]`);
    const releasing = !editing.released.has(field);
    editing.dirty = true;
    if (releasing) editing.released.add(field);
    else editing.released.delete(field);
    wrap.classList.toggle("released", releasing);
    btn.textContent = releasing ? "keep it set by hand" : "use automatic again";
    const input = wrap.querySelector("input, textarea");
    if (input) input.disabled = releasing;
  });

  form.addEventListener("input", () => { editing.dirty = true; });
  $("#edit-cancel").addEventListener("click", () => {
    if (editing.dirty && !confirm("Discard the changes you have not saved?")) return;
    editing = null;
    renderDrawer();
  });

  // Deleting is two clicks with the consequences in between, and the panel
  // hides the save row while it is open -- there is no sensible reading of
  // "Save changes" pressed on a manuscript being deleted.
  const confirmPanel = $("#edit-delete-confirm");
  const actions = form.querySelector(".edit-actions");
  $("#edit-delete").addEventListener("click", () => {
    actions.hidden = true;
    confirmPanel.hidden = false;
    $("#edit-delete-go").focus();
  });
  $("#edit-delete-cancel").addEventListener("click", () => {
    confirmPanel.hidden = true;
    actions.hidden = false;
    $("#edit-delete").focus();
  });
  $("#edit-delete-go").addEventListener("click", () => { void submitDelete(m); });

  const mergeBtn = $("#edit-merge");
  if (mergeBtn) mergeBtn.addEventListener("click", () => {
    const from = $("#merge-into").value;
    if (!from) return;
    const other = state.manuscripts.find((x) => x.id === from);
    if (!other) return;
    if (!confirm(
      `Fold "${other.title.slice(0, 70)}" into this card?\n\n` +
      `Its ${(other.timeline || []).length} timeline entr${(other.timeline || []).length === 1 ? "y" : "ies"} ` +
      `and ${(other.submissions || []).length} submission(s) move here. That card then goes, and this card's title stays.`
    )) return;
    void submitMerge(m, from);
  });

  form.addEventListener("submit", (e) => { e.preventDefault(); void submitEdit(m); });
}

async function submitMerge(m, fromId) {
  const error = $("#edit-error");
  const btn = $("#edit-merge");
  error.hidden = true;
  btn.disabled = true;
  btn.textContent = "Merging…";
  try {
    const result = await mergeManuscripts(m.id, fromId);
    // Both halves change at once, so replace the survivor and drop the other
    // rather than re-reading the data file, which lags the commit by minutes.
    state.manuscripts = state.manuscripts.filter((x) => x.id !== fromId);
    const i = state.manuscripts.findIndex((x) => x.id === m.id);
    if (i >= 0 && result.manuscript) state.manuscripts[i] = result.manuscript;
    editing = null;
    renderCounts();
    render();
    renderDrawer();
  } catch (err) {
    if (err.code === "auth") {
      btn.disabled = false;
      btn.textContent = "Merge in";
      if (await askForToken()) void submitMerge(m, fromId);
      return;
    }
    error.textContent = err.message || "The records could not be merged.";
    error.hidden = false;
    btn.disabled = false;
    btn.textContent = "Merge in";
    console.error(err);
  }
}

async function submitDelete(m) {
  const error = $("#edit-error");
  const go = $("#edit-delete-go");

  error.hidden = true;
  go.disabled = true;
  go.textContent = "Deleting…";

  try {
    await deleteManuscript(m.id);
    // Drop it locally rather than re-reading the data file: the commit takes a
    // minute or two to reach the served copy, and re-reading now would show the
    // card come back before disappearing again.
    state.manuscripts = state.manuscripts.filter((x) => x.id !== m.id);
    editing = null;
    closeDrawer();
    renderCounts();
    render();
  } catch (err) {
    if (err.code === "auth") {
      go.disabled = false;
      go.textContent = "Delete permanently";
      if (await askForToken()) void submitDelete(m);
      return;
    }
    // Put the person back where they can decide again, rather than leaving a
    // dead confirm panel with an error under it.
    $("#edit-delete-confirm").hidden = true;
    $("#edit-form").querySelector(".edit-actions").hidden = false;
    error.textContent = err.message || "The manuscript could not be deleted.";
    error.hidden = false;
    go.disabled = false;
    go.textContent = "Delete permanently";
    console.error(err);
  }
}

async function submitEdit(m) {
  const form = $("#edit-form");
  const error = $("#edit-error");
  const save = $("#edit-save");

  const values = {
    bucket: form.querySelector(".section-chip.active")?.dataset.bucket || m.bucket,
    kind: form.querySelector(".kind-chip.active")?.dataset.kind || kindOf(m),
  };
  for (const f of FIELDS) {
    const typed = form.querySelector(`[name="${f.field}"]`).value;
    // A deadline is a day you have until the end of, so a date picked here
    // becomes that day's last moment rather than its first.
    values[f.field] = f.type === "date" && typed ? endOfLocalDay(typed) : typed;
  }

  const patch = diff(m, values, editing.released);
  if (!Object.keys(patch).length) { editing = null; renderDrawer(); return; }

  error.hidden = true;
  save.disabled = true;
  save.textContent = "Saving…";
  try {
    const result = await saveEdit(m.id, patch);
    // Show the saved record straight away. The commit takes a minute or two to
    // reach the served copy of data/manuscripts.json, and re-reading that file
    // in the meantime would show the edit vanishing and then reappearing.
    if (result.manuscript) {
      const i = state.manuscripts.findIndex((x) => x.id === m.id);
      if (i >= 0) state.manuscripts[i] = result.manuscript;
      const j = state.all.findIndex((x) => x.id === m.id);
      if (j >= 0) state.all[j] = result.manuscript;
      // Moved to the other page: it no longer belongs on this one.
      if (kindOf(result.manuscript) !== VIEW) {
        state.manuscripts = state.manuscripts.filter((x) => x.id !== m.id);
        editing = null;
        renderCounts();
        render();
        closeDrawer();
        return;
      }
    }
    editing = null;
    // A move changes what each section holds, so the counts and the current
    // filter both have to be redrawn, not just the card.
    renderCounts();
    render();
    renderDrawer();
  } catch (err) {
    if (err.code === "auth") {
      // The password was never typed this session, or the proxy rejected it.
      save.disabled = false;
      save.textContent = "Save changes";
      if (await askForToken()) void submitEdit(m);
      return;
    }
    error.textContent = err.message || "The change could not be saved.";
    error.hidden = false;
    save.disabled = false;
    save.textContent = "Save changes";
    console.error(err);
  }
}

function closeDrawer() {
  $("#drawer").hidden = true;
  $("#drawer-overlay").hidden = true;
  $("#drawer-edit").hidden = true;
  drawerId = null;
  editing = null;
  document.body.style.overflow = "";
}

function initTheme() {
  const saved = (() => { try { return localStorage.getItem("mt-theme"); } catch { return null; } })();
  if (saved) document.documentElement.setAttribute("data-theme", saved);
  else if (window.matchMedia?.("(prefers-color-scheme: dark)").matches)
    document.documentElement.setAttribute("data-theme", "dark");
}
function toggleTheme() {
  const cur = document.documentElement.getAttribute("data-theme");
  const next = cur === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  try { localStorage.setItem("mt-theme", next); } catch {}
}

function wire() {
  // The whole rail, since "By journal" sits outside the status nav now and
  // must still behave like one of the filters: same selection, same hash.
  $("#board-nav").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-bucket]");
    if (!btn) return;
    selectBucket(btn.dataset.bucket);
    if (history.replaceState) history.replaceState(null, "", `#${btn.dataset.bucket}`);
  });
  $("#search").addEventListener("input", (e) => { state.query = e.target.value.trim(); render(); });
  // A journal card opens its papers; everything else opens the drawer.
  const activate = (card) => {
    if (!card) return;
    if (card.dataset.journal) {
      state.journal = card.dataset.journal;
      render();
      return;
    }
    if (card.dataset.id) openDrawer(card.dataset.id);
  };
  $("#cards").addEventListener("click", (e) => activate(e.target.closest(".card")));
  $("#cards").addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && e.target.classList.contains("card")) {
      e.preventDefault();
      activate(e.target);
    }
  });
  // The hint strip carries the way back out of a journal.
  $("#bucket-hint").addEventListener("click", (e) => {
    if (!e.target.closest("#journal-back")) return;
    state.journal = null;
    render();
  });
  $("#drawer-edit").addEventListener("click", () => {
    editing = { released: new Set(), dirty: false };
    renderDrawer();
  });
  // Closing mid-edit would throw away what someone has typed, and the drawer
  // closes on a click anywhere outside it — far too easy to do by accident.
  const leaveDrawer = () => {
    if (editing?.dirty && !confirm("Discard the changes you have not saved?")) return;
    if (editing) { editing = null; renderDrawer(); return; }
    if (marking?.dirty && !confirm("Discard this update?")) return;
    if (marking) { marking = null; renderDrawer(); return; }
    closeDrawer();
  };
  $("#drawer-close").addEventListener("click", leaveDrawer);
  $("#drawer-overlay").addEventListener("click", leaveDrawer);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || $("#drawer").hidden) return;
    leaveDrawer();
  });
  $("#theme-btn").addEventListener("click", toggleTheme);
}

const fmtClock = (secs) => {
  const s = Math.max(0, Math.round(secs));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const RING_CIRCUMFERENCE = 2 * Math.PI * 52;

function setRing(fraction) {
  const fill = $("#sync-ring-fill");
  if (fill) fill.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - fraction));
}

function askForToken({ forceToken = false } = {}) {
  return new Promise((resolve) => {
    const modal = $("#token-modal");
    // forceToken is the fallback route: a proxy is configured but unreachable,
    // so this browser needs its own token after all.
    const proxyMode = usingProxy() && !forceToken;
    modal.classList.toggle("proxy-mode", proxyMode);
    const form = $("#token-form");
    const input = $("#token-input");
    const error = $("#token-error");
    modal.hidden = false;
    error.hidden = true;
    input.value = "";
    setTimeout(() => input.focus(), 60);

    const finish = (value) => {
      modal.hidden = true;
      form.onsubmit = null;
      $("#token-cancel").onclick = null;
      resolve(value);
    };
    form.onsubmit = (e) => {
      e.preventDefault();
      const value = input.value.trim();
      if (!value) {
        error.textContent = proxyMode ? "Enter the dashboard password." : "Paste the token to continue.";
        error.hidden = false;
        return;
      }
      if (proxyMode) rememberPassphrase(value);
      else setToken(value);
      finish(value);
    };
    $("#token-cancel").onclick = () => finish(null);
  });
}

let syncing = false;
async function onSyncNow({ forceOwnToken = false } = {}) {
  if (syncing) return;
  const needsToken = forceOwnToken || !usingProxy();
  if (needsToken && !hasOwnToken() && !(await askForToken({ forceToken: true }))) return;
  if (!needsToken && !hasToken() && !(await askForToken())) return;

  syncing = true;
  const btn = $("#sync-btn");
  const modal = $("#sync-modal");
  const panel = modal.querySelector(".sync-panel");
  const phase = $("#sync-phase");
  const detail = $("#sync-detail");
  const remaining = $("#sync-remaining");
  const link = $("#sync-run-link");
  const closeBtn = $("#sync-close");
  const forgetBtn = $("#sync-forget");

  btn.disabled = true;
  btn.classList.add("busy");
  panel.classList.remove("done", "failed");
  link.hidden = true;
  closeBtn.hidden = true;
  forgetBtn.hidden = true;
  forgetBtn.textContent = "Use a different GitHub token";
  forgetBtn.dataset.action = "";
  modal.hidden = false;
  setRing(0);
  remaining.textContent = "—";
  phase.textContent = "Syncing…";
  detail.textContent = "Asking GitHub to start the sync.";

  const previous = state.generatedAt;
  const finish = (ok, message) => {
    panel.classList.add(ok ? "done" : "failed");
    phase.textContent = ok ? "Sync complete" : "Sync did not finish";
    detail.textContent = message;
    closeBtn.hidden = false;
    // Meaningless when a proxy holds the token: there is nothing per-device
    // to replace.
    forgetBtn.hidden = usingProxy() || !hasToken();
    btn.disabled = false;
    btn.classList.remove("busy");
    syncing = false;
  };

  try {
    const result = await runSync(({ phase: p, elapsed, remaining: left, fraction }) => {
      setRing(fraction);
      remaining.textContent = fmtClock(left);
      if (p === "running") {
        phase.textContent = "Syncing…";
        detail.textContent = `Reading new email and filing what it finds · ${fmtClock(elapsed)} elapsed`;
      }
    }, { forceOwnToken });

    setRing(1);
    remaining.textContent = "0:00";
    phase.textContent = "Finishing up";
    detail.textContent = "The run finished. Waiting for the updated data to appear.";
    if (result.runUrl) { link.href = result.runUrl; link.hidden = false; }

    const fresh = await waitForFreshData(previous);
    if (fresh) {
      await load();
      finish(true, `Done in ${fmtClock(result.elapsed)}. The tracker is up to date.`);
    } else {
      // The run succeeded; only the published copy is lagging.
      finish(true, "The sync ran successfully. The updated data has not appeared yet — reload in a minute.");
    }
  } catch (err) {
    if (err.code === "proxy-unreachable") {
      finish(false, err.message);
      forgetBtn.hidden = false;
      forgetBtn.textContent = "Sync with my own GitHub token instead";
      forgetBtn.dataset.action = "own-token";
      console.error(err);
      return;
    }
    if (err.code === "auth") {
      if (usingProxy()) {
        modal.hidden = true;
        btn.disabled = false;
        btn.classList.remove("busy");
        syncing = false;
        if (await askForToken()) onSyncNow();
        return;
      }
      setToken(null);
      finish(false, err.message + " Press Sync now again to enter a new one.");
    } else {
      finish(false, err.message || "Something went wrong starting the sync.");
    }
    if (err.runUrl) { link.href = err.runUrl; link.hidden = false; }
    console.error(err);
  }
}

function wireSync() {
  $("#sync-btn")?.addEventListener("click", onSyncNow);
  $("#sync-close")?.addEventListener("click", () => { $("#sync-modal").hidden = true; });
  $("#sync-forget")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    $("#sync-modal").hidden = true;
    if (btn.dataset.action === "own-token") {
      btn.dataset.action = "";
      onSyncNow({ forceOwnToken: true });
      return;
    }
    setToken(null);
    if (await askForToken()) onSyncNow();
  });
}

// The theme comes first, ahead of the gate and ahead of the config fetch.
// It ran after requireUnlock resolved, which meant the lock screen -- the
// first and sometimes only thing anyone sees -- was painted in the light
// theme however the device was set, then flipped to dark the instant the
// password was accepted. It reads nothing but localStorage, so there is no
// reason for it to wait on either.
initTheme();
applyViewText();

// Nothing renders, and no data is fetched, until the gate is passed.
// Config first: whether a sync proxy is in use decides what the sync button
// asks for, so nothing may run before it is known.
loadConfig()
  .then(() => requireUnlock((password) => rememberPassphrase(password)))
  .then(() => {
    wire();
    wireSync();
    load();
  });
