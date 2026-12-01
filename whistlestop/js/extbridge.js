// What the page accepts from the Whistlestop browser extension.
//
// The extension reads a points price off an airline page YOU are looking at, you confirm it, and it hands it
// to this page. Everything it sends is untrusted text that came from some website, so each item is run
// through the same checks as a price you type (parseAward) and anything that fails is dropped - never
// "fixed up".

import { parseAward } from "./points.js";

export const MAX_FROM_EXTENSION = 60;

/** The valid award prices in a message from the extension, and how many items were refused. */
export function acceptAwards(list) {
  const ok = [];
  let skipped = 0;
  for (const item of Array.isArray(list) ? list.slice(0, MAX_FROM_EXTENSION) : []) {
    try {
      const a = parseAward(item);
      if (!ok.some((x) => x.id === a.id)) ok.push({ program: a.program, from: a.from, to: a.to, date: a.date, points: a.points, fees: a.fees, note: a.note, id: a.id });
    } catch {
      skipped++;
    }
  }
  return { ok, skipped };
}

/** True for a message the extension's bridge sent to this very page. */
export function isFromExtension(event, win = globalThis) {
  const d = event?.data;
  return !!d && typeof d === "object" && d.source === "whistlestop-ext" && event.source === win && event.origin === win.location?.origin;
}
