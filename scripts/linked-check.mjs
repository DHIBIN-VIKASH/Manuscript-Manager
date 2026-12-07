/**
 * Looks in co-authors' inboxes for news on cards waiting on us (Needs action, Revisions pending, Check).
 *
 * Runs after every sync. For each co-author in config/linked-trackers.json,
 * three sources, most reliable first:
 *
 *   1. their Gmail, searched card by card by the sister tracker FOR us
 *      (scripts/search-for-linked.mjs, run there with the token it holds),
 *      read back from the file it publishes ("searchUrl");
 *   2. their Gmail searched from here, if this repository has their token;
 *   3. the sister tracker's own reading of their inbox ("url"), as a backup,
 *      with safeguards against its misreadings.
 *
 * The same email from more than one source is filed once.
 *
 * Any source failing is reported and skipped: this check must never cost
 * a sync its own work.
 *
 * LINKED_FILE=<path> reads a local copy of the tracker data (for testing).
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crossCheck, applySearchResults } from "./lib/linked.mjs";
import { searchInbox } from "./lib/inbox-search.mjs";
import { settleResemblanceFlags } from "./lib/registry.mjs";
import { ourAddresses } from "./lib/ourselves.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const P = {
  manuscripts: path.join(ROOT, "data", "manuscripts.json"),
  state: path.join(ROOT, "data", "sync-state.json"),
  accounts: path.join(ROOT, "config", "accounts.json"),
  deadlines: path.join(ROOT, "config", "deadlines.json"),
  trackers: path.join(ROOT, "config", "linked-trackers.json"),
};
const load = async (f, fallback) => { try { return JSON.parse(await readFile(f, "utf8")); } catch { return fallback; } };

const { trackers = [] } = await load(P.trackers, {});
const db = await load(P.manuscripts, null);
const syncState = await load(P.state, { accounts: {} });
const { accounts = [] } = await load(P.accounts, {});
const policy = await load(P.deadlines, { defaultDays: 7, journalDays: {} });
const ours = ourAddresses([...accounts, ...trackers], ["dhibinvikash@outlook.com"]);
let changed = 0;

const show = (label, rows) => {
  for (const r of rows.filter((x) => x.added.length)) {
    console.log(`  ${r.title.slice(0, 70)} -> ${r.bucket} (${r.status})\n    + ${r.added.join("\n    + ")}`);
  }
  for (const r of rows.filter((x) => x.skipped?.length)) {
    console.log(`  ${r.title.slice(0, 70)}: not filed, subject does not say so\n    ? ${r.skipped.join("\n    ? ")}`);
  }
};

const fetchJson = async (url) => {
  const res = await fetch(`${url}?_=${Date.now()}`, { headers: { "Cache-Control": "no-cache" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

for (const tracker of trackers) {
  // 1. Their inbox, searched card by card by the sister tracker for us.
  if (tracker.searchUrl) {
    try {
      const published = process.env.SEARCH_FILE ? JSON.parse(await readFile(process.env.SEARCH_FILE, "utf8")) : await fetchJson(tracker.searchUrl);
      const report = applySearchResults(db, published, { label: tracker.label });
      changed += report.filter((r) => r.added.length).length;
      console.log(`[${tracker.label}] inbox search (run by the sister tracker, ${published.generatedAt}): ${report.length} card(s) had news.`);
      show(tracker.label, report);
    } catch (err) {
      console.error(`[${tracker.label}] no inbox search results at ${tracker.searchUrl}: ${err.message}.`);
    }
  }

  // 2. Their inbox searched from here, if this repository holds the token.
  try {
    syncState.searches ||= {};
    const state = (syncState.searches[tracker.email] ||= { seenIds: [] });
    const { ran, report } = await searchInbox(db, { account: tracker, state, ours, policy, label: tracker.label });
    if (ran) {
      const found = report.filter((r) => r.added.length);
      changed += found.length;
      console.log(`[${tracker.label}] direct search: ${found.length} card(s) had news.`);
      show(tracker.label, report);
    }
  } catch (err) {
    console.error(`[${tracker.label}] direct search failed: ${err.message}. Falling back to the tracker alone.`);
  }

  // 3. The sister tracker's own reading of their inbox: the backup.
  if (!tracker.url) continue;
  let linked;
  try {
    linked = process.env.LINKED_FILE ? JSON.parse(await readFile(process.env.LINKED_FILE, "utf8")) : await fetchJson(tracker.url);
  } catch (err) {
    console.error(`[${tracker.label}] could not read ${tracker.url}: ${err.message}. Skipped.`);
    continue;
  }
  const report = crossCheck(db, linked, { label: tracker.label });
  const found = report.filter((r) => r.added.length);
  changed += found.length;
  console.log(`[${tracker.label}] tracker: ${report.length} active card(s); ${report.filter((r) => r.matched).length} found there; ${found.length} had news.`);
  show(tracker.label, report);
  for (const r of report.filter((x) => x.skipped?.length)) {
    console.log(`  not filed, the subject does not bear it out: ${r.title.slice(0, 60)}\n    - ${r.skipped.join("\n    - ")}`);
  }
}

settleResemblanceFlags(db);
db.manuscripts.sort((a, b) => a.id.localeCompare(b.id));
if (changed) db.generatedAt = new Date().toISOString();
await writeFile(P.manuscripts, JSON.stringify(db, null, 2) + "\n");
await writeFile(P.state, JSON.stringify(syncState, null, 2) + "\n");
