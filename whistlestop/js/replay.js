// Save and replay real prices, so the whole search can be tested on real data without spending live searches.
//
// RECORDING: every real flight quote and hotel rate the page gets from the price Worker is remembered for the visit
// and can be saved as one JSON file. REPLAY: a saved file answers the page's price lookups instead of the Worker, so
// no live search is ever made. A replayed search asks for whatever airport pairs its settings call for and gets back
// the saved quote for each pair it has (the others come back unpriced), so different settings can be tried against
// the same real prices.
export const FORMAT = "whistlestop-prices";
export const VERSION = 1;

const pairKey = (r) => `${r.from}-${r.to}`;

// Quotes are only comparable for the same day, class, bags, party size and minimum flight length.
export function groupKey(date, info = {}) {
  return [date, info.cabin > 1 ? info.cabin : 1, info.bags ? 1 : 0, info.travellers > 1 ? info.travellers : 1, info.minFlightHours > 0 ? info.minFlightHours : 0].join("|");
}

const cheaper = (a, b) => (!a || b.fare < a.fare ? b : a);

function emptyStore() {
  return { groups: new Map(), hotels: new Map() };
}

function addFlights(store, date, info, rows) {
  const k = groupKey(date, info);
  if (!store.groups.has(k)) store.groups.set(k, { date, cabin: info.cabin > 1 ? info.cabin : 1, bags: info.bags ? 1 : 0, travellers: info.travellers > 1 ? info.travellers : 1, minFlightHours: info.minFlightHours > 0 ? info.minFlightHours : 0, rows: new Map() });
  const g = store.groups.get(k);
  let n = 0;
  for (const r of rows || []) {
    if (!r || !Number.isFinite(r.fare) || !r.from || !r.to) continue;
    const before = g.rows.get(pairKey(r));
    g.rows.set(pairKey(r), cheaper(before, r));
    if (!before) n++;
  }
  return n;
}

export function createRecorder() {
  const store = emptyStore();
  return {
    flights: (date, info, rows) => addFlights(store, date, info || {}, rows),
    hotel(key, value) {
      if (key && value) store.hotels.set(key, value);
    },
    counts() {
      let pairs = 0;
      for (const g of store.groups.values()) pairs += g.rows.size;
      return { pairs, hotels: store.hotels.size };
    },
    toJSON(note = "") {
      return {
        format: FORMAT,
        version: VERSION,
        savedAt: new Date().toISOString(),
        note,
        flights: [...store.groups.values()].map((g) => ({ date: g.date, cabin: g.cabin, bags: g.bags, travellers: g.travellers, minFlightHours: g.minFlightHours, rows: [...g.rows.values()] })),
        hotels: [...store.hotels.entries()].map(([key, value]) => ({ key, value })),
      };
    },
  };
}

// A replay source built from one or more saved files (later files add to earlier ones).
export function createReplay(files) {
  const store = emptyStore();
  const saved = [];
  for (const data of [].concat(files)) {
    if (!data || data.format !== FORMAT) throw new Error("That file isn't saved Whistlestop prices.");
    if (data.version !== VERSION) throw new Error("That file was saved by a different version of Whistlestop.");
    for (const g of data.flights || []) addFlights(store, g.date, { cabin: g.cabin, bags: g.bags, travellers: g.travellers, minFlightHours: g.minFlightHours }, g.rows);
    for (const h of data.hotels || []) if (h?.key && h.value) store.hotels.set(h.key, h.value);
    if (data.savedAt) saved.push(data.savedAt);
  }
  return {
    // The saved quote for each requested pair that has one.
    flights(pairs, date, info = {}) {
      const g = store.groups.get(groupKey(date, info));
      if (!g) return [];
      return pairs.map((p) => g.rows.get(`${p.from}-${p.to}`)).filter(Boolean).map((r) => ({ ...r }));
    },
    hotel: (key) => store.hotels.get(key) ?? null,
    counts() {
      let pairs = 0;
      for (const g of store.groups.values()) pairs += g.rows.size;
      return { pairs, hotels: store.hotels.size, days: new Set([...store.groups.values()].map((g) => g.date)).size };
    },
    savedAt: saved.sort().pop() || "",
  };
}
