/**
 * Where a mailbox is caught up to, and the one rule that must never break.
 *
 * THE RULE: the watermark may never move forward past a message that has not
 * been decided. Everything older than it is, by definition, never listed
 * again -- the next query starts there -- so moving it past unread mail does
 * not postpone that mail, it discards it, permanently and without a trace.
 *
 * WHY THIS IS A FILE OF ITS OWN. It was three branches inline, and the order
 * of them was wrong in a way that took a real incident to see. On 23 November
 * 2026, recovering from a three-week outage, a run fetched 20 of several
 * hundred backlogged messages and deferred two of them. The code asked "is
 * anything undecided?" before it asked "was there more than I fetched?", so
 * it rewound the window to the oldest DEFERRED message -- and Gmail lists
 * newest first, so the twenty it fetched were the newest twenty and the
 * oldest deferred one was from that same morning. The watermark leapt from 30
 * October to 23 November and three weeks of unread mail fell off the back.
 *
 * The lesson in the ordering: `oldestUnprocessed` only knows about messages
 * that were FETCHED. When the fetch was capped or cut short, the oldest
 * undecided message is one we never saw and cannot name, and it is older than
 * anything we can name. So "there is more behind this" has to be answered
 * first, and the only safe answer to it is to stay exactly where we are.
 */

/**
 * The watermark a run should leave behind.
 *
 * @param current           where the window was when the run started
 * @param hitFetchCap       more mail exists older than what was fetched
 *                          (the per-run cap was reached, or the fetch was cut
 *                          short by a rate limit)
 * @param oldestUnprocessed delivery time of the oldest FETCHED message that
 *                          did not reach a decision, or null
 * @param now               ISO timestamp standing for "caught up to here"
 * @returns { at, holding, reason }
 */
export function nextWatermark({ current, hitFetchCap, oldestUnprocessed, now }) {
  // There is older mail we never fetched. We cannot name it, so we cannot
  // move past it: stay put and let the next run work from the same place.
  if (hitFetchCap) {
    return {
      at: current,
      holding: true,
      reason: "more mail exists older than this run fetched",
    };
  }

  // Everything was fetched, but something fetched was left undecided. Rewind
  // to it so the next run sees it again.
  if (oldestUnprocessed) {
    return {
      at: oldestUnprocessed,
      holding: true,
      reason: "work remains on mail already fetched",
    };
  }

  return { at: now, holding: false, reason: "caught up" };
}

/**
 * A belt-and-braces check for the caller: a watermark must never travel
 * forward past an undecided message, however the branches above are later
 * rearranged. Returns the safe value.
 */
export function clampWatermark(proposed, { current, oldestUnprocessed }) {
  let at = proposed;
  if (oldestUnprocessed && at > oldestUnprocessed) at = oldestUnprocessed;
  // Never go backwards before where we already were unless something
  // undecided genuinely sits there; a window that walks backwards re-reads
  // the same mail for ever.
  if (!oldestUnprocessed && current && at < current) at = current;
  return at;
}
