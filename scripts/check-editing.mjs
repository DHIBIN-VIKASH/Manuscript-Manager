#!/usr/bin/env node
/**
 * Drives the edit feature in a real browser, end to end.
 *
 * check-worker.mjs proves the Worker's half and check-registry.mjs proves the
 * sync's half, but neither touches the part a person actually uses: the lock
 * screen, the drawer, the form, and the four network hops between them. This
 * runs the genuine index.html against the genuine worker/src/index.js, with
 * only GitHub itself replaced by an in-memory file.
 *
 * The proxy is served from a second port on purpose, so the browser has to do
 * a real cross-origin preflight — a CORS mistake would otherwise only show up
 * once it was deployed.
 *
 *   node scripts/check-editing.mjs
 */
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../worker/src/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PASSWORD = "orgkarur2026";

let chromium;
try {
  ({ chromium } = await import("playwright"));
} catch {
  console.log("· playwright is not installed; skipping the browser checks");
  process.exit(0);
}

// --- the data the page will see --------------------------------------------

/*
 * Fixture freshness is measured from today, never written as a date.
 *
 * These three were pinned to August 2026, which read as "recently updated"
 * for as long as anyone looked at them and then quietly stopped. On 23
 * November 2026 the oldest crossed the ninety-day silence threshold, every
 * card in the fixture sprouted a Silent chip, and the test that exists to
 * prove the chip is not wallpaper failed -- on main, with nobody having
 * touched the code. A test whose result depends on the day it is run is a
 * test that will be wrong eventually and right until then, which is the worst
 * way to be wrong.
 *
 * The offsets keep the three in their original order and all of them well
 * inside the tightest threshold (needs_action, 45 days).
 */
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();

let registry = {
  generatedAt: new Date().toISOString(),
  manuscripts: [
    {
      id: "m-knees",
      title: "Origional Title As The Journal Typed It",
      titleNormalized: "origional title as the journal typed it",
      bucket: "in_review",
      currentJournal: "Journal of Experimental Orthopaedics",
      currentStatus: "Submitted",
      currentManuscriptNumber: "JEO-1234",
      authorAccounts: ["sathish@example.org"],
      createdAt: "2026-03-01T10:00:00.000Z",
      updatedAt: daysAgo(10),
      submissions: [
        { journal: "Journal of Experimental Orthopaedics", submittedDate: "2026-03-01T10:00:00.000Z", manuscriptNumber: "JEO-1234", outcome: "active" },
      ],
      timeline: [{ eventType: "new_submission", timestamp: "2026-03-01T10:00:00.000Z", journal: "Journal of Experimental Orthopaedics" }],
      events: [],
    },
    {
      id: "m-amend",
      title: "An Amendment The Editorial Office Wants Back",
      titleNormalized: "an amendment the editorial office wants back",
      bucket: "needs_action",
      needsActionReason: "pre_review_edits",
      actionFlag: true,
      actionLabel: "Amendments requested",
      currentJournal: "International Orthopaedics",
      // Four days out, estimated rather than stated -- the case that must never
      // read as though the journal set the date.
      deadline: new Date(Date.now() + 4 * 86400000).toISOString(),
      deadlineSource: "assumed",
      authorAccounts: ["sathish@example.org"],
      createdAt: "2026-08-01T10:00:00.000Z",
      updatedAt: daysAgo(5),
      submissions: [],
      timeline: [{
        eventType: "sent_back", timestamp: "2026-08-24T10:00:00.000Z",
        journal: "International Orthopaedics", note: "Returned after technical check.",
        source: {
          threadId: "thread-abc", messageId: "msg-abc",
          subject: "Re: International Orthopaedics-Amendment required",
          from: "Editorial Office <office@example.org>",
        },
      }],
      events: [],
    },
    {
      id: "m-hips",
      title: "A Second Paper, Left Alone",
      titleNormalized: "a second paper left alone",
      bucket: "in_review",
      currentJournal: "Bone & Joint",
      currentStatus: "Under review",
      authorAccounts: ["sathish@example.org"],
      createdAt: "2026-04-01T10:00:00.000Z",
      updatedAt: daysAgo(20),
      submissions: [],
      // A plain notification, with a source of its own. It must NOT offer the
      // email: there is nothing to act on, and a link on every event would
      // bury the two that matter.
      timeline: [{
        eventType: "new_submission", timestamp: "2026-04-01T10:00:00.000Z", journal: "Bone & Joint",
        source: { threadId: "t-sub", messageId: "m-sub", subject: "Bone & Joint-Submission Confirmation", from: "no-reply@example.org" },
      }],
      events: [],
    },
  ],
};

// --- GitHub, in memory ------------------------------------------------------

let blobSha = "sha-1";
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");

globalThis.fetch = async (url, options = {}) => {
  const { pathname } = new URL(url);
  if (pathname.endsWith("/contents/data/manuscripts.json")) {
    if ((options.method || "GET") === "GET") {
      return new Response(JSON.stringify({ content: b64(JSON.stringify(registry)), sha: blobSha }), { status: 200 });
    }
    const body = JSON.parse(options.body);
    if (body.sha !== blobSha) return new Response("{}", { status: 409 });
    registry = JSON.parse(Buffer.from(body.content, "base64").toString("utf8"));
    blobSha = `sha-${Number(blobSha.split("-")[1]) + 1}`;
    return new Response(JSON.stringify({ commit: { sha: "deadbeef" } }), { status: 200 });
  }
  return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
};

// --- the two servers --------------------------------------------------------

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };

/** Serves the site, with config.json answered from memory so nothing is written into the repo. */
function siteServer(proxyUrl) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    let rel = url.pathname === "/" ? "/index.html" : url.pathname;

    // The browser asks for one unprompted; a 404 would show up as a console
    // error and mask a real one.
    if (rel === "/favicon.ico") return res.writeHead(204).end();

    if (rel === "/assets/config.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ syncProxyUrl: proxyUrl }));
    }
    // The page reads its data from a file; serve the live in-memory copy so
    // a reload reflects what the Worker committed.
    if (rel === "/data/manuscripts.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(registry));
    }
    if (rel === "/data/review-queue.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ review: [] }));
    }
    try {
      const body = await fs.readFile(path.join(ROOT, rel));
      res.writeHead(200, { "Content-Type": TYPES[path.extname(rel)] || "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404).end("not found");
    }
  });
}

/** Bridges Node's http server to the Worker's fetch handler. */
function proxyServer(env) {
  return http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const request = new Request(`http://127.0.0.1${req.url}`, {
      method: req.method,
      headers: req.headers,
      ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
    });
    const out = await worker.fetch(request, env);
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  });
}

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

const proxy = proxyServer({
  GITHUB_TOKEN: "github_pat_TEST",
  APP_PASSWORD: PASSWORD,
  ALLOWED_ORIGIN: "*",
});
const proxyPort = await listen(proxy);
const site = siteServer(`http://127.0.0.1:${proxyPort}`);
const sitePort = await listen(site);
const BASE = `http://127.0.0.1:${sitePort}`;

// --- the checks -------------------------------------------------------------

let passed = 0;
const failures = [];
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

// This sandbox ships a Chromium at a fixed path; elsewhere (CI, a laptop)
// Playwright knows where its own download is.
const SANDBOX_CHROME = "/opt/pw-browsers/chromium";
const preinstalled = await fs.access(SANDBOX_CHROME).then(() => true, () => false);

let browser;
try {
  browser = await chromium.launch(preinstalled ? { executablePath: SANDBOX_CHROME } : {});
} catch (err) {
  console.log(`· no browser available (${err.message.split("\n")[0]}); skipping the browser checks`);
  site.close();
  proxy.close();
  process.exit(0);
}

/**
 * `expectErrors` marks the checks that deliberately provoke a failure. Every
 * other check asserts the page stayed quiet, which is how a broken import or a
 * typo in a selector gets caught rather than passing silently.
 */
async function check(name, fn, { expectErrors = false } = {}) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  /*
   * Fonts come from Google and a sandbox may have no route to them -- that is
   * the environment, not the app.
   *
   * ERR_CERT_AUTHORITY_INVALID belongs in the same list, and safely: both
   * servers in this file are plain http on 127.0.0.1, so nothing first-party
   * can produce a TLS error at all. One can only come from an external asset
   * fetched through whatever proxy the machine is behind. Without this, a
   * sandbox with an intercepting CA fails all twenty checks and says nothing
   * about the app.
   */
  const ours = (t) =>
    !/fonts\.(googleapis|gstatic)\.com|ERR_CONNECTION_RESET|ERR_CERT_AUTHORITY_INVALID|favicon/.test(t);
  page.on("console", (m) => { if (m.type() === "error" && ours(m.text())) errors.push(m.text()); });
  page.on("pageerror", (e) => { if (ours(String(e))) errors.push(String(e)); });
  try {
    await page.goto(BASE);
    await unlock(page);
    await fn(page);
    if (!expectErrors) assert(!errors.length, `the page logged errors: ${errors.join(" | ")}`);
    passed++;
  } catch (err) {
    failures.push(`${name}\n    ${err.message}`);
  } finally {
    await context.close();
  }
}

/** Tolerates an already-unlocked page: "stay signed in" survives a reload. */
async function unlock(page) {
  // The gate decides asynchronously whether to show itself; wait for whichever
  // answer it reaches rather than racing it.
  await page.waitForFunction(() =>
    !document.body.classList.contains("locked") ||
    !document.getElementById("lock-screen").hidden
  );
  if (await page.isVisible("#lock-screen")) {
    await page.fill("#lock-password", PASSWORD);
    await page.click(".lock-btn");
  }
  await page.waitForSelector("#cards .card");
}

const addDays = (yyyymmdd, n) =>
  new Date(Date.parse(`${yyyymmdd}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
/** End-of-day in +05:30 lands on the same UTC date; guard the boundary anyway. */
const nextDay = (yyyymmdd) => addDays(yyyymmdd, 1);

const openFirst = async (page) => {
  // Saving leaves the drawer open on the detail view, so a second edit in the
  // same check must not try to click a card the overlay is covering.
  if (await page.isHidden("#drawer")) await page.click('.card[data-id="m-knees"]');
  await page.waitForSelector("#drawer:not([hidden])");
};
const startEditing = async (page) => {
  await openFirst(page);
  await page.click("#drawer-edit");
  await page.waitForSelector("#edit-form");
};
const save = async (page) => {
  await page.click("#edit-save");
  await page.waitForSelector("#edit-form", { state: "detached" });
};

await check("an amendment shows how long is left, and says the date is an estimate", async (page) => {
  const chip = await page.textContent('.card[data-id="m-amend"] .deadline-chip');
  assert(/4 days left/.test(chip), `the card reads "${chip}"`);
  assert(/\*/.test(chip), "an estimated date is not marked as one on the card");

  const title = await page.getAttribute('.card[data-id="m-amend"] .deadline-chip', "title");
  assert(/Estimated/i.test(title), `the explanation does not admit it is a guess: ${title}`);

  await page.click('.card[data-id="m-amend"]');
  await page.waitForSelector("#drawer:not([hidden])");
  const drawer = await page.textContent("#drawer-body");
  assert(/Due back/.test(drawer), "the drawer does not show the deadline");
  assert(/did not give a date/.test(drawer), "the drawer passes an estimate off as the journal's");
});

await check("a deadline can be corrected by hand, and stops being an estimate", async (page) => {
  await page.click('.card[data-id="m-amend"]');
  await page.waitForSelector("#drawer:not([hidden])");
  await page.click("#drawer-edit");
  await page.waitForSelector("#edit-form");

  const box = await page.inputValue('[name="deadline"]');
  assert(/^\d{4}-\d{2}-\d{2}$/.test(box), `the date box holds "${box}"`);

  // Counted from the date the app itself is showing, not from a UTC clock:
  // the deadline on screen is already "4 days left", so five days later must
  // read as nine. Working from Date.now() here would drift by a day whenever
  // the run happens after 18:30 UTC, which is early evening in India.
  const target = addDays(box, 5);
  await page.fill('[name="deadline"]', target);
  await page.click("#edit-save");
  await page.waitForSelector("#edit-form", { state: "detached" });

  const saved = registry.manuscripts.find((m) => m.id === "m-amend");
  assert(saved.overrides.deadline, "the correction was not pinned, so the next email would undo it");
  // Stored as the last moment of that day: a deadline is not missed at 00:01.
  assert(saved.deadline.startsWith(target) || saved.deadline.startsWith(nextDay(target)),
    `stored as ${saved.deadline}, expected the end of ${target}`);

  const chip = await page.textContent('#drawer-body .deadline-chip');
  assert(/9 days left/.test(chip), `the drawer now reads "${chip}", expected 9 days left`);
  assert(!/\*/.test(chip), "a date set by hand is still being called an estimate");
});

await check("the edit button appears once a manuscript is open", async (page) => {
  assert(await page.isHidden("#drawer-edit"), "the edit button showed before a drawer was open");
  await openFirst(page);
  assert(await page.isVisible("#drawer-edit"), "the edit button did not appear");
});

await check("a correction is saved and shown straight away", async (page) => {
  await startEditing(page);
  await page.fill('[name="title"]', "Original Title As It Should Read");
  await save(page);

  assert(
    (await page.textContent(".d-title")).includes("Original Title As It Should Read"),
    "the drawer still shows the old title"
  );
  const saved = registry.manuscripts.find((m) => m.id === "m-knees");
  assert(saved.title === "Original Title As It Should Read", `the file has ${saved.title}`);
  assert(saved.overrides.title, "the correction was not pinned, so the next sync would undo it");
  assert(
    (saved.titleAliases || []).includes("Origional Title As The Journal Typed It"),
    "the journal's own wording was not kept, so later emails would open a second record"
  );
  assert(
    (await page.textContent(".d-title")).includes("set by hand"),
    "nothing tells the reader this field no longer follows the sync"
  );
});

await check("moving to another section updates the counts and the filter", async (page) => {
  const before = Number(await page.textContent('[data-count="published"]'));
  await startEditing(page);
  await page.click('.section-chip[data-bucket="published"]');
  await save(page);

  assert(
    Number(await page.textContent('[data-count="published"]')) === before + 1,
    "the Published count did not go up"
  );
  assert(registry.manuscripts.find((m) => m.id === "m-knees").bucket === "published", "the file was not updated");

  await page.click("#drawer-close");
  await page.click('.bucket-btn[data-bucket="published"]');
  await page.waitForSelector('.card[data-id="m-knees"]');
});

await check("a move can be handed back to the sync", async (page) => {
  await startEditing(page);
  await page.click('.section-chip[data-bucket="needs_action"]');
  await save(page);
  assert(registry.manuscripts.find((m) => m.id === "m-knees").overrides.bucket, "the move was not pinned");

  await startEditing(page);
  await page.click('[data-release="bucket"]');
  await save(page);
  const saved = registry.manuscripts.find((m) => m.id === "m-knees");
  assert(!("bucket" in (saved.overrides || {})), "the pin was not released");
  assert(saved.bucket === "needs_action", "releasing the pin should leave the value, not undo it");
});

await check("notes can be added for what the email trail does not carry", async (page) => {
  await startEditing(page);
  await page.fill('[name="notes"]', "Editor rang on the 14th — decision due in a fortnight.");
  await save(page);
  assert(
    (await page.textContent(".d-notes")).includes("Editor rang on the 14th"),
    "the note is not shown in the drawer"
  );
});

await check("a second manuscript is untouched by editing the first", async (page) => {
  const other = registry.manuscripts.find((m) => m.id === "m-hips");
  const before = JSON.stringify(other);
  await startEditing(page);
  await page.fill('[name="currentStatus"]', "With the editor");
  await save(page);
  assert(
    JSON.stringify(registry.manuscripts.find((m) => m.id === "m-hips")) === before,
    "editing one manuscript changed another"
  );
});

await check("closing mid-edit asks before throwing the work away", async (page) => {
  await startEditing(page);
  await page.fill('[name="currentStatus"]', "Something typed but not saved");

  page.once("dialog", (d) => d.dismiss());
  await page.click("#drawer-close");
  assert(await page.isVisible("#edit-form"), "the form was closed despite the refusal");

  page.once("dialog", (d) => d.accept());
  await page.click("#drawer-close");
  await page.waitForSelector("#edit-form", { state: "detached" });
});

await check("a failure is reported in the form, not swallowed", async (page) => {
  await startEditing(page);
  // Route the save into a 500 the way an unconfigured Worker would answer.
  await page.route("**/manuscripts/**", (r) =>
    r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "GitHub is unavailable." }) })
  );
  await page.fill('[name="currentJournal"]', "Somewhere Else");
  await page.click("#edit-save");
  await page.waitForSelector("#edit-error:not([hidden])");
  assert(
    (await page.textContent("#edit-error")).includes("GitHub is unavailable"),
    "the reason was not passed on to the person"
  );
  assert(await page.isEnabled("#edit-save"), "the save button stayed disabled, so there is no way to retry");
}, { expectErrors: true });

await check("a live-but-old sync service is told apart from a missing one", async (page) => {
  // A browser reports "not deployed", "DNS failed" and "CORS preflight
  // rejected" as the same thrown fetch. The difference matters: one needs a
  // redeploy, the other needs a deployment. /health is a simple GET, never
  // preflighted, so it answers that question -- and this asserts both readings
  // rather than only the happy one.
  // Rather than driving the whole form, assert the message the module builds.
  const messages = await page.evaluate(async () => {
    const mod = await import("./assets/sync.js");
    const out = {};
    for (const healthOk of [true, false]) {
      const real = window.fetch;
      window.fetch = (url) =>
        String(url).endsWith("/health") && healthOk
          ? Promise.resolve(new Response("{}", { status: 200 }))
          : Promise.reject(new TypeError("failed"));
      try {
        await mod.callProxy("/manuscripts/m-amend", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "x" }),
        });
      } catch (e) {
        out[healthOk ? "live" : "dead"] = e.message;
      }
      window.fetch = real;
    }
    return out;
  });

  assert(/redeploy/i.test(messages.live || ""), `live service did not say redeploy: ${messages.live}`);
  assert(/older build/i.test(messages.live || ""), `live service did not name the cause: ${messages.live}`);
  assert(/may not be\s+deployed/i.test(messages.dead || ""), `dead service message changed: ${messages.dead}`);
  assert(!/redeploy/i.test(messages.dead || ""), "a missing service was told to redeploy");
}, { expectErrors: true });

await check("an amendment offers the original email, and a notification does not", async (page) => {
  // The summary in the timeline is this app's reading of the mail. On an
  // amendment that is not enough -- what the editor actually asked for, and
  // the marked-up manuscript, are in the message itself.
  await page.click('[data-id="m-amend"]');
  await page.waitForSelector(".drawer .tl-item");

  const link = await page.getAttribute(".tl-mail-btn", "href");
  assert(link, "an amendment offered no way to reach the email");
  assert(link.includes("msg-abc"), `the link does not point at the message: ${link}`);
  assert(link.startsWith("https://mail.google.com/"), `unexpected destination: ${link}`);

  // The fallback matters: the id link assumes the first signed-in account.
  const alt = await page.getAttribute(".tl-mail-alt", "href");
  assert(alt && alt.includes("search"), `no subject-search fallback: ${alt}`);
  assert(!/Re%3A|Re:/.test(alt), `the reply prefix was left in the search: ${alt}`);

  // A notification has nothing to act on; a link on every event would bury
  // the two that matter.
  await page.click(".drawer-close, .d-close, [aria-label='Close']").catch(() => {});
  await page.keyboard.press("Escape");
  await page.click('[data-id="m-hips"]');
  await page.waitForSelector(".drawer .tl-item");
  assert(
    (await page.$$(".tl-mail")).length === 0,
    "a plain submission notification offered the email as though it were an amendment"
  );
});

await check("every section chip is labelled, and none of them says undefined", async (page) => {
  // The icon lived in a second list that adding "Revisions pending" missed, so
  // the chip rendered the string "undefined" in the circle, sitting on top of
  // the label. Nothing failed and nothing logged -- it could only be seen.
  await startEditing(page);
  const chips = await page.$$eval(".section-chip", (nodes) =>
    nodes.map((n) => ({
      bucket: n.dataset.bucket,
      text: n.textContent.trim(),
      icon: (n.querySelector(".bucket-icon")?.textContent || "").trim(),
    }))
  );
  // Four, since submitted and under review became one section.
  assert(chips.length === 4, `expected 4 section chips, got ${chips.length}`);
  assert(!chips.some((c) => c.bucket === "submissions"),
    "Submissions is still offered as a section to move a paper into");
  for (const c of chips) {
    assert(c.icon, `the ${c.bucket} chip has no icon`);
    assert(!/undefined|null/.test(c.text), `the ${c.bucket} chip reads "${c.text}"`);
  }
  // And the icon must stay inside its circle rather than run under the label.
  const overflowing = await page.$$eval(".section-chip", (nodes) =>
    nodes.filter((n) => {
      const i = n.querySelector(".bucket-icon");
      return i && i.scrollWidth > i.clientWidth + 1;
    }).map((n) => n.dataset.bucket)
  );
  assert(!overflowing.length, `icon overflows its circle on: ${overflowing.join(", ")}`);
});

await check("the buttons in the edit form line up", async (page) => {
  // Cancel and Save are borrowed from two other dialogs, each with its own
  // top margin. Side by side those margins became a visible stagger.
  await startEditing(page);
  const boxes = await page.$$eval(".edit-actions button", (nodes) =>
    nodes.map((n) => {
      const r = n.getBoundingClientRect();
      return { id: n.id, top: Math.round(r.top), height: Math.round(r.height) };
    })
  );
  assert(boxes.length === 3, `expected 3 buttons in the row, got ${boxes.length}`);
  const tops = boxes.map((b) => b.top);
  assert(Math.max(...tops) - Math.min(...tops) <= 1,
    `the buttons do not share a baseline: ${JSON.stringify(boxes)}`);
  const heights = boxes.map((b) => b.height);
  assert(Math.max(...heights) - Math.min(...heights) <= 1,
    `the buttons are different heights: ${JSON.stringify(boxes)}`);
});

await check("deleting asks first, and says what a delete does not undo", async (page) => {
  await startEditing(page);
  assert(await page.isHidden("#edit-delete-confirm"), "the confirmation was showing before it was asked for");
  await page.click("#edit-delete");
  await page.waitForSelector("#edit-delete-confirm:not([hidden])");

  // Read the title from the record rather than naming it here: an earlier
  // check corrects it, and this file's registry carries over between checks.
  const title = registry.manuscripts.find((m) => m.id === "m-knees").title;
  const text = await page.textContent("#edit-delete-confirm");
  assert(text.includes(title), `the panel does not name the paper: ${text.slice(0, 120)}`);
  assert(/new/i.test(text) && /file it again/i.test(text),
    "the panel does not say a later email will bring it back");

  // Save must not be reachable while a delete is being confirmed.
  assert(await page.isHidden("#edit-save"), "Save was still offered mid-confirmation");

  await page.click("#edit-delete-cancel");
  await page.waitForSelector("#edit-delete-confirm", { state: "hidden" });
  assert(registry.manuscripts.some((m) => m.id === "m-knees"), "backing out still deleted it");
  assert(await page.isVisible("#edit-save"), "Save did not come back after backing out");
});

await check("a confirmed delete removes the card, the record and nothing else", async (page) => {
  // The registry is shared by every check in this file, so put it back --
  // otherwise the checks after this one open a drawer on a paper that is gone.
  const snapshot = JSON.parse(JSON.stringify(registry));
  try {
    const others = registry.manuscripts.filter((m) => m.id !== "m-knees").map((m) => m.id);
    const bucket = registry.manuscripts.find((m) => m.id === "m-knees").bucket;
    const before = Number(await page.textContent(`[data-count="${bucket}"]`));

    await startEditing(page);
    await page.click("#edit-delete");
    await page.click("#edit-delete-go");
    await page.waitForSelector("#drawer", { state: "hidden" });

    assert(!(await page.$('.card[data-id="m-knees"]')), "the card is still on the page");
    assert(!registry.manuscripts.some((m) => m.id === "m-knees"), "the record is still in the file");
    assert(
      Number(await page.textContent(`[data-count="${bucket}"]`)) === before - 1,
      `the ${bucket} count did not go down`
    );
    for (const id of others) {
      assert(registry.manuscripts.some((m) => m.id === id), `deleting one manuscript took ${id} with it`);
    }
  } finally {
    registry = snapshot;
  }
});

await check("a paper nobody has heard about is marked silent", async (page) => {
  // Sixty-two of 128 real papers sit in Submissions, median 76 days quiet.
  // Without this the section cannot tell waiting from lost.
  const snapshot = JSON.parse(JSON.stringify(registry));
  try {
    const old = registry.manuscripts.find((m) => m.id === "m-knees");
    old.bucket = "in_review";
    old.updatedAt = new Date(Date.now() - 200 * 86400000).toISOString();
    await page.reload();
    await unlock(page);

    const chip = await page.$('.card[data-id="m-knees"] .silence-chip');
    assert(chip, "a paper silent for 200 days carries no signal at all");
    assert(/silent/i.test(await chip.textContent()), "the chip does not say what it means");

    // And it must stay a signal: a recent paper gets nothing.
    const fresh = await page.$$('.card:not([data-id="m-knees"]) .silence-chip');
    assert(!fresh.length, "every card is badged, which makes the badge wallpaper");
  } finally {
    registry = snapshot;
  }
});

await check("two records for one paper can be merged back together", async (page) => {
  const snapshot = JSON.parse(JSON.stringify(registry));
  try {
    // The way a paper really splits: a revision round the matcher did not
    // recognise as the same submission.
    registry.manuscripts.push({
      id: "m-knees-split",
      title: "Origional Title As The Journal Typed It",
      titleNormalized: "origional title as the journal typed it",
      bucket: "in_review",
      currentJournal: "Journal of Experimental Orthopaedics",
      currentStatus: "Under review",
      currentManuscriptNumber: "JEO-1234R2",
      authorAccounts: ["dhibin@example.org"],
      createdAt: "2026-08-25T10:00:00.000Z",
      updatedAt: "2026-08-25T10:00:00.000Z",
      submissions: [{
        journal: "Journal of Experimental Orthopaedics", manuscriptNumber: "JEO-1234R2",
        submittedDate: "2026-08-25T10:00:00.000Z", outcome: "active", status: "under_review", statusHistory: [],
      }],
      timeline: [{
        timestamp: "2026-08-25T10:00:00.000Z", journal: "Journal of Experimental Orthopaedics",
        eventType: "under_review", label: "Under review",
        source: { threadId: "t-split", messageId: "m-split", subject: "Revision received", from: "x@example.org" },
      }],
      events: [],
    });
    await page.reload();
    await unlock(page);

    const before = registry.manuscripts.find((m) => m.id === "m-knees").timeline.length;
    await startEditing(page);

    const option = await page.$('#merge-into option[value="m-knees-split"]');
    assert(option, "the duplicate was not offered as something to merge");

    await page.selectOption("#merge-into", "m-knees-split");
    page.once("dialog", (d) => d.accept());
    await page.click("#edit-merge");
    await page.waitForFunction(() => !document.querySelector('.card[data-id="m-knees-split"]'));

    const kept = registry.manuscripts.find((m) => m.id === "m-knees");
    assert(!registry.manuscripts.some((m) => m.id === "m-knees-split"), "the duplicate is still in the file");
    assert(kept.timeline.length === before + 1, `timeline is ${kept.timeline.length}, expected ${before + 1}`);
    assert(kept.submissions.some((x) => x.manuscriptNumber === "JEO-1234R2"), "the other half's submission was lost");
    assert(!(registry.tombstones || []).length, "a merge suppressed the paper as if it had been deleted");
  } finally {
    registry = snapshot;
  }
});

await check("journals are listed, opened, and left again", async (page) => {
  await page.click('[data-bucket="journals"]');
  await page.waitForSelector(".journal-card");

  const names = await page.$$eval(".journal-card .card-title", (n) => n.map((x) => x.textContent.trim()));
  assert(names.includes("Journal of Experimental Orthopaedics"),
    `the journals are ${JSON.stringify(names)}`);

  // Opening one shows its papers, not the whole board.
  await page.click('.journal-card[data-journal="Journal of Experimental Orthopaedics"]');
  await page.waitForSelector(".journal-paper");
  const heading = await page.textContent(".journal-heading");
  assert(heading.includes("Journal of Experimental Orthopaedics"), `heading reads "${heading}"`);
  const shown = await page.$$eval(".journal-paper .card-title", (n) => n.map((x) => x.textContent.trim()));
  assert(shown.length, "the journal opened onto nothing");

  // And each paper says where it stands WITH THIS JOURNAL.
  const stage = await page.textContent(".journal-paper .pill");
  assert(stage.trim().length, "a paper is listed with no stage against it");

  // A paper still opens its own drawer from here.
  await page.click(".journal-paper");
  await page.waitForSelector("#drawer:not([hidden])");
  await page.click("#drawer-close");

  await page.click("#journal-back");
  await page.waitForSelector(".journal-card");
  assert(!(await page.$(".journal-paper")), "backing out stayed inside the journal");
});

await check("a rejection still counts as that journal's history", async (page) => {
  // Grouped by submission, not by where the paper is now: a paper rejected
  // here and living elsewhere is the most useful thing this journal has said.
  const snapshot = JSON.parse(JSON.stringify(registry));
  try {
    const m = registry.manuscripts.find((x) => x.id === "m-knees");
    m.bucket = "in_review";
    m.currentJournal = "Somewhere Else Entirely";
    m.submissions = [{
      journal: "Journal of Experimental Orthopaedics", manuscriptNumber: "JEO-1234",
      submittedDate: "2026-03-01T10:00:00.000Z", outcome: "rejected", status: "rejected", statusHistory: [],
    }];
    await page.reload();
    await unlock(page);

    await page.click('[data-bucket="journals"]');
    await page.waitForSelector(".journal-card");
    await page.click('.journal-card[data-journal="Journal of Experimental Orthopaedics"]');
    await page.waitForSelector(".journal-paper");

    const stage = (await page.textContent(".journal-paper .pill")).trim();
    assert(/rejected/i.test(stage),
      `the paper reads "${stage}" under the journal that rejected it, not its outcome there`);
  } finally {
    registry = snapshot;
  }
});

await check("a section this build does not know does not blank the page", async (page) => {
  // Merging "Submissions" away left BUCKET_META without that key, and reading
  // it directly threw -- taking the whole card list with it. A browser holding
  // yesterday's data file would have shown an empty dashboard rather than a
  // card it could not label.
  const snapshot = JSON.parse(JSON.stringify(registry));
  try {
    registry.manuscripts.find((m) => m.id === "m-knees").bucket = "submissions";
    await page.reload();
    await unlock(page);

    const cards = await page.$$("#cards .card");
    assert(cards.length === registry.manuscripts.length,
      `${cards.length} of ${registry.manuscripts.length} cards rendered`);
    const pill = await page.textContent('.card[data-id="m-knees"] .pill');
    assert(pill.trim().length, "the card rendered with no section label at all");
  } finally {
    registry = snapshot;
  }
});

await check("any card can be merged, not only the ones that look alike", async (page) => {
  // The pair this exists for: "…as Safe as Three-Level ACDF" and "…as Safe as
  // Anterior Cervical Discectomy and Fusion" are one paper whose title a
  // journal truncated. They score 0.70 against each other -- well under the
  // matcher's 0.82 -- so a picker limited to suggestions could not reach them,
  // which is the one case a person needs a manual merge for.
  const snapshot = JSON.parse(JSON.stringify(registry));
  try {
    registry.manuscripts.push({
      id: "m-unlike",
      title: "Bone Cement Leakage After Vertebroplasty: An Entirely Different Paper",
      titleNormalized: "bone cement leakage after vertebroplasty an entirely different paper",
      bucket: "in_review", currentJournal: "Journal of Spine", currentStatus: "Submitted",
      authorAccounts: [], createdAt: "2026-04-01T00:00:00.000Z", updatedAt: "2026-04-01T00:00:00.000Z",
      submissions: [], timeline: [{
        timestamp: "2026-04-01T00:00:00.000Z", journal: "Journal of Spine",
        eventType: "new_submission", label: "Submitted",
        source: { threadId: "t-u", messageId: "m-u", subject: "Received", from: "x@example.org" },
      }], events: [],
    });
    await page.reload();
    await unlock(page);
    await startEditing(page);

    const option = await page.$('#merge-into option[value="m-unlike"]');
    assert(option, "a dissimilar card was not offered at all, so it could never be merged by hand");

    const groups = await page.$$eval("#merge-into optgroup", (n) => n.map((x) => x.label));
    assert(groups.length >= 1, "the options are not grouped, so suggestions do not stand out");

    // Every other manuscript must be reachable, not just a shortlist.
    const offered = await page.$$eval("#merge-into option[value]", (n) =>
      n.map((x) => x.value).filter(Boolean));
    const others = registry.manuscripts.filter((x) => x.id !== "m-knees").map((x) => x.id);
    for (const id of others) {
      assert(offered.includes(id), `${id} cannot be chosen, so it can never be merged`);
    }
    assert(!offered.includes("m-knees"), "a card is offered to merge into itself");
  } finally {
    registry = snapshot;
  }
});

await check("a journal's papers are listed in date order", async (page) => {
  const snapshot = JSON.parse(JSON.stringify(registry));
  try {
    const at = (id, title, when) => ({
      id, title, titleNormalized: title.toLowerCase(), bucket: "in_review",
      currentJournal: "Journal of Order", currentStatus: "Submitted",
      authorAccounts: [], createdAt: when, updatedAt: "2026-09-01T00:00:00.000Z",
      submissions: [{
        journal: "Journal of Order", manuscriptNumber: id, submittedDate: when,
        outcome: "active", status: "new_submission", statusHistory: [],
      }],
      timeline: [{
        timestamp: when, journal: "Journal of Order", eventType: "new_submission", label: "Submitted",
        source: { threadId: "t-" + id, messageId: "m-" + id, subject: "Received", from: "x@example.org" },
      }], events: [],
    });
    // Deliberately out of order, and with identical updatedAt -- the old sort
    // used updatedAt, so any unrelated email could shuffle a journal's history.
    registry.manuscripts.push(at("ord-b", "Middle Paper", "2026-05-01T00:00:00.000Z"));
    registry.manuscripts.push(at("ord-c", "Newest Paper", "2026-08-01T00:00:00.000Z"));
    registry.manuscripts.push(at("ord-a", "Oldest Paper", "2026-01-01T00:00:00.000Z"));
    await page.reload();
    await unlock(page);

    await page.click('[data-bucket="journals"]');
    await page.waitForSelector(".journal-card");
    await page.click('.journal-card[data-journal="Journal of Order"]');
    await page.waitForSelector(".journal-paper");

    const order = await page.$$eval(".journal-paper", (n) => n.map((x) => x.dataset.id));
    assert(order.join() === "ord-c,ord-b,ord-a", `listed as ${order.join()}, not newest-first by date`);

    const when = await page.textContent(".journal-paper .card-when");
    assert(/submitted/i.test(when), `the row does not show its date: "${when}"`);
  } finally {
    registry = snapshot;
  }
});

await check("a resumed session is asked for the password before it can save", async (page) => {
  // What "stay signed in" leaves behind: the session flag is durable, the
  // password deliberately is not. Clearing it is what a new browser session
  // looks like the next morning.
  await page.evaluate(() => sessionStorage.removeItem("orgkarur.passphrase"));
  await startEditing(page);
  await page.fill('[name="currentStatus"]', "Accepted");
  await page.click("#edit-save");
  await page.waitForSelector("#token-modal:not([hidden])");

  await page.fill("#token-input", PASSWORD);
  await page.click(".token-save");
  await page.waitForSelector("#edit-form", { state: "detached" });
  assert(
    registry.manuscripts.find((m) => m.id === "m-knees").currentStatus === "Accepted",
    "the edit was lost after confirming the password"
  );
});

await check("nothing is offered when there is no sync service to save to", async (page) => {
  // A deployment with no Worker cannot write anywhere. An edit button that
  // always fails at the last step would be worse than not having one.
  await page.route("**/assets/config.json*", (r) =>
    r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ syncProxyUrl: "" }) })
  );
  await page.reload();
  await unlock(page);
  await openFirst(page);
  assert(await page.isHidden("#drawer-edit"), "an edit button was offered with nowhere to save to");
});

await browser.close();
site.close();
proxy.close();

if (failures.length) {
  console.error(`\n${failures.length} of ${passed + failures.length} editing checks failed:\n`);
  for (const f of failures) console.error(`  ✗ ${f}\n`);
  process.exit(1);
}
console.log(`✓ all ${passed} editing checks passed`);
