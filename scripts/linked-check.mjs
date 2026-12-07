/**
 * Looks in co-authors' inboxes for news on the cards waiting on us.
 *
 * Runs after every sync. For each tracker in config/linked-trackers.json it
 * reads that tracker's published data and files, onto each waiting card, what
 * arrived there after the card started waiting (see scripts/lib/linked.mjs).
 * A tracker that cannot be reached is reported and skipped: this check must
 * never cost a sync its own work.
 *
 * LINKED_FILE=<path> reads a local copy instead of the URL (for testing).
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crossCheck } from "./lib/linked.mjs";
import { settleResemblanceFlags } from "./lib/registry.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILE = path.join(ROOT, "data", "manuscripts.json");
const { trackers = [] } = JSON.parse(await readFile(path.join(ROOT, "config", "linked-trackers.json"), "utf8"));
const db = JSON.parse(await readFile(FILE, "utf8"));
let changed = 0;

for (const tracker of trackers) {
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
  console.log(`[${tracker.label}] ${report.length} waiting card(s); ${report.filter((r) => r.matched).length} found in that tracker; ${found.length} had news.`);
  for (const r of found) console.log(`  ${r.title.slice(0, 70)} -> ${r.bucket} (${r.status})\n    + ${r.added.join("\n    + ")}`);
  for (const r of report.filter((x) => !x.matched)) console.log(`  not in that tracker: ${r.title.slice(0, 80)}`);
}

settleResemblanceFlags(db);
db.manuscripts.sort((a, b) => a.id.localeCompare(b.id));
// generatedAt is left alone unless something moved: a check that found
// nothing is not a new version of the data.
if (changed) db.generatedAt = new Date().toISOString();
await writeFile(FILE, JSON.stringify(db, null, 2) + "\n");
