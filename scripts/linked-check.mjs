/**
 * Looks in co-authors' inboxes for news on every active card.
 *
 * Runs after every sync. For each co-author in config/linked-trackers.json:
 *
 *   1. their Gmail itself, searched card by card (scripts/lib/inbox-search.mjs)
 *      when their token is set -- the reliable source;
 *   2. the sister tracker that already reads their inbox, via its published
 *      data file (scripts/lib/linked.mjs) -- the backup, and the only source
 *      until the token is set. The same email from both is filed once.
 *
 * Either source failing is reported and skipped: this check must never cost
 * a sync its own work.
 *
 * LINKED_FILE=<path> reads a local copy of the tracker data (for testing).
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crossCheck } from "./lib/linked.mjs";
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
};

for (const tracker of trackers) {
  // 1. Their inbox itself.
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

  // 2. The sister tracker's reading of it.
  if (!tracker.url) continue;
  let linked;
  try {
    if (process.env.LINKED_FILE) linked = JSON.parse(await readFile(process.env.LINKED_FILE, "utf8"));
    else {
      const res = await fetch(`${tracker.url}?_=${Date.now()}`, { headers: { "Cache-Control": "no-cache" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      linked = await res.json();
    }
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
