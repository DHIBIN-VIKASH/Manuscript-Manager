/**
 * Records one status change marked on the dashboard.
 *
 * Run by .github/workflows/manual-update.yml, which the dashboard's "Update
 * status" button starts. It exists for news that never reaches the tracked
 * inbox -- a revision submitted, or a paper accepted, through a co-author's
 * account -- so the card can move without waiting for an email that will not
 * come. The change is an ordinary event (see applyManualUpdate), stamped with
 * the moment the button was pressed.
 *
 * Inputs come from the environment: MANUSCRIPT_ID, ACTION, MARKED_AT, and
 * optionally JOURNAL, HAPPENED_ON, NOTE, DOI, LINK. ACTION "undo" takes back
 * the mark whose timeline id is ENTRY instead.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyManualUpdate, undoManualUpdate } from "./lib/registry.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILE = path.join(ROOT, "data", "manuscripts.json");
const env = (k) => (process.env[k] || "").trim() || undefined;

const db = JSON.parse(await readFile(FILE, "utf8"));
const m = env("ACTION") === "undo"
  ? undoManualUpdate(db, { id: env("MANUSCRIPT_ID"), entry: env("ENTRY") })
  : applyManualUpdate(db, {
  id: env("MANUSCRIPT_ID"),
  action: env("ACTION"),
  journal: env("JOURNAL"),
  at: env("MARKED_AT"),
  happenedOn: env("HAPPENED_ON"),
  note: env("NOTE"),
  doi: env("DOI"),
  publicationLink: env("LINK"),
});
db.generatedAt = new Date().toISOString();
db.manuscripts.sort((a, b) => a.id.localeCompare(b.id));
await writeFile(FILE, JSON.stringify(db, null, 2) + "\n");
console.log(`${m.title.slice(0, 70)} -> ${m.bucket} (${m.currentStatus}) at ${m.currentJournal}`);
