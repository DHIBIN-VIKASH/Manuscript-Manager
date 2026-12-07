/**
 * Runs the card-by-card inbox search FOR this tracker, from another one.
 *
 * Dr Sathish's Gmail token lives in the sister tracker
 * (ORG-Karur-DataCenter/manuscript-manager), and asking him to sign in again
 * for this one is not an option. So that tracker runs this script, with its
 * own secrets, against a checkout of this repository:
 *
 *   node tracker/scripts/search-for-linked.mjs <out.json>
 *
 * It reads this tracker's cards (tracker/data/manuscripts.json), searches his
 * inbox for every active one (scripts/lib/inbox-search.mjs), and writes what
 * it found to <out.json>, which that tracker commits and publishes. This
 * tracker's linked-check reads it back (config/linked-trackers.json,
 * "searchUrl") and files it. Nothing here writes to this repository.
 *
 * <out.json> keeps the ids already read (so nothing is classified twice) and
 * each card's finds for 120 days, so a run this tracker misses loses nothing.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { searchInbox, collectSearchResults } from "./lib/inbox-search.mjs";
import { ourAddresses } from "./lib/ourselves.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.argv[2];
if (!OUT) { console.error("Usage: node scripts/search-for-linked.mjs <out.json>"); process.exit(1); }
const load = async (f, fallback) => { try { return JSON.parse(await readFile(f, "utf8")); } catch { return fallback; } };

const db = await load(path.join(ROOT, "data", "manuscripts.json"), null);
const { trackers = [] } = await load(path.join(ROOT, "config", "linked-trackers.json"), {});
const { accounts = [] } = await load(path.join(ROOT, "config", "accounts.json"), {});
const policy = await load(path.join(ROOT, "config", "deadlines.json"), { defaultDays: 7, journalDays: {} });
const account = trackers.find((t) => t.email === (process.env.SEARCH_INBOX || "drsathishmuthu@gmail.com"));
if (!db || !account) { console.error("No tracker data, or no such inbox in config/linked-trackers.json."); process.exit(1); }

const prev = await load(OUT, { cards: {}, seenIds: [] });
const known = new Set(db.manuscripts.flatMap((m) => (m.timeline || []).map((t) => t.source?.messageId)).filter(Boolean));
const state = { seenIds: prev.seenIds || [] };
const ours = ourAddresses([...accounts, ...trackers], ["dhibinvikash@outlook.com"]);

const { ran, report } = await searchInbox(db, { account, state, ours, policy, label: account.label });
if (!ran) process.exit(1);

const out = collectSearchResults(db, { known, prev, account, seenIds: state.seenIds });
await writeFile(OUT, JSON.stringify(out, null, 2) + "\n");
const found = report.filter((r) => r.added.length);
console.log(`Wrote ${OUT}: ${found.length} card(s) with news.`);
for (const r of found) console.log(`  ${r.title.slice(0, 70)}\n    + ${r.added.join("\n    + ")}`);
