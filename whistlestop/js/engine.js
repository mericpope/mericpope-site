// Whistlestop search engine.
//
// The idea: you're willing to TRAVEL up to X hours from where you start to reach
// a better departure point, and up to Y hours from where you land to your final
// destination. The cheapest way to get there is often not from your local airport.
//
// An itinerary is   PRE-CHAIN  ->  MAIN FLIGHT  ->  POST-CHAIN
//   pre-chain : origin -> the airport the main flight leaves from. Any mix of
//               taxi, train/bus/ferry rides (with changes) and ONE short
//               "positioning" flight to another hub (e.g. a budget flight London
//               -> Milan, then the long-haul from Milan).
//   main flight: the long flight (or a rail/bus/ferry route for non-air trips).
//   post-chain: the mirror image on arrival, within Y hours.
//
// Time limits count TIME SPENT TRAVELLING (vehicle time, getting to the airport,
// changes) - not time spent waiting around at airports, which is still shown in
// the total. With overnight allowed the limits double and anything beyond the
// plain limit gets a hotel night, shown on its own line.
//
// Two flights are two separate tickets: the engine inserts a long self-transfer
// gap, and flags it, because nobody protects you if the first one is late.
//
// The "direct" baseline is the best itinerary using only hubs close to you
// (<= 90 min) at both ends, so every option is measured against simply leaving
// from your local hub.
//
// Pure ESM - runs in the browser and under `node --test`.
import { borderCrossing, groundLeg, groundMinutes, haversineKm, maxStraightKm, round2 } from "./geo.js";
import { flightEstimate, linkEstimate, hotelEstimate } from "./pricing.js";
import { cleanRegion } from "./regions.js";

export const MODES = ["air", "rail", "bus", "ferry"];
export const LOCAL_MINUTES = 90;

const MAX_RIDES = 3;
const TRANSFER_KM = 15; // two stations this close count as "a change in the same city"
const FREE_STAY_KM = 70; // a night this close to your free place (London + Heathrow/Gatwick/Stansted) is free
const XFER_KM = 100; // a stopover's second flight may leave from another airport this close to where you land (LHR -> STN/LTN/LGW)
const XFER_MAX = 4; // at most this many alternative airports per landing airport
const MAX_POSITIONING_KM = 3000; // a positioning flight is a short/medium hop, not the long leg
const SELF_TRANSFER_MIN = 90; // collect bags + re-check in, on top of the normal airport time
const MAX_HOP_STARTS = 12; // origin-side airports a repositioning flight may start from (nearest first)
const MAX_HOP_CHAINS = 900; // cap on repositioning chains kept per side (each starting airport still gets its best few)
const MIN_PER_START = 60; // every hub within reach of a starting airport stays a candidate (real prices, not the estimate model, decide)
const METRO_KM = 50; // a commercial airport this close to the place you typed IS that place's airport
const MAX_EXTRA_GAP_MIN = 480; // a connection this much longer than the minimum is a wasted day, not a connection
const RIDE_BUFFER_MIN = 20; // timetables aren't known: allow a wait per train/bus/ferry when saying when to leave

// Local clock times from the price provider ("2026-12-10 11:05"). Only ever compared
// or shifted within one place's own clock, so no time zones are needed.
const parseClock = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(s || "");
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 60000 : null;
};
const fmtClock = (min) => new Date(min * 60000).toISOString().slice(0, 16).replace("T", " ");

// ---- layovers and sleeping in the air ---------------------------------------------------------
const NIGHT_START_MIN = 22 * 60; // the night, on the departure airport's clock
const NIGHT_END_MIN = 8 * 60;

// Minutes of a flight spent inside the night window (22:00 to 08:00), measured on the departure clock.
// `departs` is the local clock time "2026-12-10 21:30"; `minutes` the real flying time. 0 when unknown.
export function nightMinutes(departs, minutes) {
  const m = /(\d{2}):(\d{2})$/.exec(departs || "");
  if (!m || !(minutes > 0)) return 0;
  const start = +m[1] * 60 + +m[2];
  const end = start + minutes;
  let total = 0;
  for (let day = -1; day <= Math.ceil(end / 1440); day++) {
    const from = day * 1440 + NIGHT_START_MIN;
    const to = (day + 1) * 1440 + NIGHT_END_MIN;
    total += Math.max(0, Math.min(end, to) - Math.max(start, from));
  }
  return Math.round(total);
}

// The real single flights inside a ticket. A connection is several flights ("segments"), and what counts for a
// long flight or a night's sleep is ONE of them, never the whole journey (7h + 3h is not a 10-hour flight). A
// ticket with stops but no per-flight detail (an older price proxy) gives none: it cannot be confirmed.
export function singleFlights(f) {
  if (Array.isArray(f?.segments) && f.segments.length) return f.segments;
  return f && f.stops > 0 ? [] : f ? [f] : [];
}
// Length of the longest single flight, in minutes (0 when it can't be told).
export function longestFlightMinutes(f) {
  return singleFlights(f).reduce((m, s) => (Number.isFinite(s.minutes) ? Math.max(m, s.minutes) : m), 0);
}
// Night hours of the best single flight (the one you would sleep on), in minutes.
const bestNightMinutes = (f) => singleFlights(f).reduce((m, s) => Math.max(m, nightMinutes(s.departs, s.minutes)), 0);

// Does one flight let you sleep through the night? (needs real clock times, so estimates never qualify)
const sleepsIn = (f, opts) => !!opts.sleepValue && bestNightMinutes(f) >= opts.sleepHours * 60;

// Layovers in a trip: stops inside each flight, plus every flight you change onto. A stopover you asked for
// (the second flight of a stopover search) is a chosen stop, not a layover. Flights with no stop count
// (estimates) count as nonstop - the real number only exists once a live fare is chosen.
export function layoversOf(flightLegs, opts) {
  const inFlight = flightLegs.reduce((s, l) => s + (Number.isFinite(l.stops) ? l.stops : 0), 0);
  const hopSide = opts.stopoverSide === "start" ? "pre" : "post";
  const chosenStop = opts.positioningEnd && flightLegs.length > 1 && flightLegs.some((l) => l.side === hopSide) ? 1 : 0;
  const connections = Math.max(0, flightLegs.length - 1 - chosenStop);
  return { layovers: inFlight + connections, inFlight, connections, stopover: chosenStop === 1 };
}
const dayOf = (clock) => String(clock).slice(0, 10);

const clamp = (v, lo, hi, dflt) => (Number.isFinite(+v) && v !== "" && v !== null ? Math.min(hi, Math.max(lo, +v)) : dflt);

export const CABINS = { economy: 1, premium: 2, business: 3, first: 4 };
export const CABIN_NAMES = { 1: "Economy", 2: "Premium economy", 3: "Business", 4: "First" };

// What the traveller asked for in the cabin: a class (1-4, or its name) OR a seat feature. "lieflat" means a bed
// that lies flat, which airlines put in business on some aircraft and first on others - so both classes are
// priced and only flights Google itself describes as lie-flat count.
const LIE_FLAT = /lie[\s-]*flat|flat[\s-]*bed|fully[\s-]*flat/i;
export const hasLieFlat = (o) => Array.isArray(o?.features) && o.features.some((f) => LIE_FLAT.test(f));
function cabinSettings(input) {
  if (input.cabin === "lieflat" || input.seat === "lieflat") return { seat: "lieflat", cabins: [3, 4], cabin: 3 };
  const n = CABINS[input.cabin] ?? (Number.isInteger(+input.cabin) && +input.cabin >= 1 && +input.cabin <= 4 ? +input.cabin : 1);
  return { seat: "", cabins: [n], cabin: n };
}

// A place may stand for a whole area ("Europe", "Italy"): then it is any airport there, with no ground leg.
function placeWithRegion(p) {
  if (!p || !p.region) return p;
  const { region, ...rest } = p;
  const r = cleanRegion(region);
  return r ? { ...rest, region: r } : rest;
}

export function normalize(input) {
  return {
    origin: placeWithRegion(input.origin),
    destination: placeWithRegion(input.destination),
    date: input.date || "",
    beforeHours: clamp(input.beforeHours, 0.25, 12, 3),
    afterHours: clamp(input.afterHours, 0.25, 12, 1.5),
    modes: new Set((input.modes || MODES).filter((m) => MODES.includes(m))),
    positioning: input.positioning !== false, // a short flight BEFORE the long one (on unless switched off)
    // A STOPOVER: the long flight lands at a hub (e.g. London), then a second flight (separate
    // ticket) goes on to the destination. Opt-in, otherwise a train/bus/taxi covers the last leg.
    // (`positioningEnd` is the older name for the same switch.)
    positioningEnd: input.stopover === true || input.positioningEnd === true,
    stopoverHours: clamp(input.stopoverHours, 1, 8, 4), // longest second flight to consider
    stopoverSide: input.stopoverSide === "start" ? "start" : "end",
    // How many people travel together (same start). Live fares are priced for that many seats.
    travellers: Math.round(clamp(input.travellers, 1, 6, 1)),
    // Seats on the stopover's SECOND flight, when more people join it than flew the long leg (a friend who
    // lives at the stopover joins there). Defaults to the same party.
    hopTravellers: Math.round(clamp(input.hopTravellers ?? input.travellers, 1, 6, 1)),
    // Only consider stopovers inside this circle (the city a friend lives in): { lat, lon, km }
    stopoverNear: input.stopoverNear && Number.isFinite(input.stopoverNear.lat) && Number.isFinite(input.stopoverNear.lon) && input.stopoverNear.km > 0 ? { lat: input.stopoverNear.lat, lon: input.stopoverNear.lon, km: input.stopoverNear.km } : null,
    // Somewhere you can sleep for free (home, friends) - a night within FREE_STAY_KM of it costs nothing.
    freeStay: input.freeStay && Number.isFinite(input.freeStay.lat) && Number.isFinite(input.freeStay.lon) ? { name: String(input.freeStay.name || "your place"), lat: input.freeStay.lat, lon: input.freeStay.lon } : null, // "start" on a return trip: the hop is the FIRST flight
    // A hotel night may stretch the start limit and the finish limit separately: a night before the airport is one
    // thing, a night after landing another. The old single "overnight" switch sets both.
    overnightStart: !!(input.overnightStart ?? input.overnight),
    overnightEnd: !!(input.overnightEnd ?? input.overnight),
    overnight: !!(input.overnightStart ?? input.overnight) || !!(input.overnightEnd ?? input.overnight),
    ownCar: !!input.ownCar,
    // borderMode: "any" | "transit" (no taxi or lift across a border: use a train or bus) | "none" (stay on this side of every border on the ground)
    noRoadBorder: !!input.noRoadBorder || input.borderMode === "transit" || input.borderMode === "none",
    noBorder: !!input.noBorder || input.borderMode === "none",
    valuePerHour: clamp(input.valuePerHour, 0, 500, 0),
    // How much extra flying hassle you accept. maxLayovers counts every stop in a flight plus every extra
    // flight you change to (a deliberate stopover is not a layover); blank = no limit. layoverPenalty is what
    // each one "costs" you, in dollars, when ranking (it never changes the price shown).
    maxLayovers: Math.round(clamp(input.maxLayovers, 0, 6, Infinity)),
    layoverPenalty: clamp(input.layoverPenalty, 0, 1000, 0),
    // Sleeping through the night in the air: a flight that spends at least sleepHours of the night (22:00-08:00,
    // departure-airport clock) in the air earns sleepValue dollars off its ranking score, once per trip.
    sleepHours: clamp(input.sleepHours, 3, 10, 6),
    sleepValue: clamp(input.sleepValue, 0, 1000, 0),
    // Only fly the long flight if it is at least this many hours (0 = no minimum): "NYC to Europe, but only a
    // flight long enough to sleep through". Applies to the main flight, not to short hops.
    minFlightHours: clamp(input.minFlightHours, 0, 16, 0),
    // Travel class: 1 economy, 2 premium economy, 3 business, 4 first (a name works too). Only real fares exist for
    // the higher classes - our estimate model is economy-only and is never scaled up to guess them.
    ...cabinSettings(input),
    pointsCents: clamp(input.pointsCents, 0.1, 10, 1.4),
    rankBy: input.rankBy === "points" ? "points" : "cash",
    // Bags per traveller. "carryon" re-prices every flight WITH a cabin bag (real data from the
    // price provider). Checked bags: the provider has no setting or fee amounts for them, so
    // they are never guessed - trips are flagged instead (see itin.checkedBags).
    breadth: input.breadth === "standard" || input.breadth === "wide" ? input.breadth : "all",
    bags: ["personal", "carryon", "checked1", "checked2"].includes(input.bags) ? input.bags : "personal",
  };
}

function buildContext(data, opts) {
  const hubsById = new Map(data.hubs.map((h) => [h.id, h]));
  const adj = new Map();
  for (const link of data.links) {
    const a = hubsById.get(link.a);
    const b = hubsById.get(link.b);
    if (!a || !b) continue;
    if (!adj.has(a.id)) adj.set(a.id, []);
    if (!adj.has(b.id)) adj.set(b.id, []);
    adj.get(a.id).push({ other: b, link });
    adj.get(b.id).push({ other: a, link });
  }
  const airports = data.hubs.filter((h) => h.type === "air");
  return {
    hubs: data.hubs,
    hubsById,
    adj,
    airports,
    // intercontinental gateways: the hubs worth repositioning TO
    gateways: airports.filter((a) => a.tier === 1 || a.longHaul),
    transitModes: ["rail", "bus", "ferry"].filter((m) => opts.modes.has(m)),
    // (no short flight before or after an area: you can already land or leave from any airport in it)
    positioning: opts.positioning && opts.modes.has("air") && !opts.origin?.region,
    positioningEnd: opts.positioningEnd && opts.modes.has("air") && !opts.destination?.region && !opts.origin?.region,
    overnight: opts.overnight,
    overnightStart: opts.overnightStart,
    overnightEnd: opts.overnightEnd,
    stopoverOvernight: opts.stopoverSide === "start" ? opts.overnightStart : opts.overnightEnd, // the night in a stopover city is on the side the stopover is
    freeStay: opts.freeStay,
    stopoverNear: opts.stopoverNear,
    travellers: opts.travellers,
    date: opts.date,
    ownCar: opts.ownCar,
    noRoadBorder: opts.noRoadBorder,
    noBorder: opts.noBorder,
    value: opts.valuePerHour,
  };
}

// Flight estimates are pure and reused by thousands of itineraries - cache them.
function estimate(ctx, A, B) {
  ctx.estCache ??= new Map();
  const key = A.id + ">" + B.id;
  if (!ctx.estCache.has(key)) ctx.estCache.set(key, flightEstimate(A, B, ctx.date));
  return ctx.estCache.get(key);
}

// ---- legs ---------------------------------------------------------------------
const reverseLeg = (l) => ({
  ...l,
  from: l.to, to: l.from,
  fromId: l.toId, toId: l.fromId,
  fromCity: l.toCity, toCity: l.fromCity,
  fromCode: l.toCode, toCode: l.fromCode,
});

function rideLeg(link, from, to) {
  const est = linkEstimate(link, from, to);
  const border = borderCrossing(from, to);
  return {
    kind: link.mode,
    label: link.name,
    from: from.name,
    to: to.name,
    fromId: from.id,
    toId: to.id,
    fromCity: from.city,
    toCity: to.city,
    km: est.km,
    minutes: est.minutes + (border && link.mode === "bus" ? border.minutes : 0), // a coach stops for everyone at the border; train and ferry schedules already include it
    cost: est.fare,
    source: est.source,
    ...(border ? { border: link.mode === "bus" ? border : { ...border, minutes: 0 } } : {}),
  };
}

const waitLeg = (A, label, minutes, role) => ({ kind: "wait", label, from: A.name, to: A.name, minutes, cost: 0, source: "estimate", role });

// side: "pre" (a repositioning flight before the main one), "main", or "post".
function flightLeg(A, B, est, side) {
  return {
    kind: "flight",
    id: `${side}:${A.code}-${B.code}`,
    side,
    role: side === "main" ? "main" : "position",
    label: side === "main" ? "Flight" : "Short flight (separate ticket)",
    from: A.name, to: B.name,
    fromCode: A.code, toCode: B.code, fromCity: A.city, toCity: B.city,
    km: est.km, minutes: est.minutes, cost: est.fare, source: est.source,
    expected: est.minutes, // our own estimate, sent to the price provider as a sanity check
  };
}

const taxLeg = (A, est, flightId) => ({
  kind: "tax", label: `Departure taxes & fees (${A.cc})`, from: A.name, to: A.name, minutes: 0, cost: est.taxes, source: "estimate", forFlight: flightId,
});

// A rail/bus/ferry journey inside a chain only makes sense if, taken as a whole,
// it carries you meaningfully closer to the airport (otherwise you'd ride away
// and back).
export function makesProgress(S, S2, A) {
  return haversineKm(S2, A) <= 0.7 * haversineKm(S, A);
}

// ---- chains: a point <-> an airport ---------------------------------------------
// base = ground/rides; pos = optional repositioning flight { from, to, est }.
// `minutes` is time spent MOVING (what the X/Y-hour limits count); waiting at
// airports is in `waitMinutes` and still appears in the itinerary's total.
// A night at `end`: free if you have a place within reach (you live there / friends), else an estimate.
function hotelFor(end, ctx) {
  const fs = ctx.freeStay;
  if (fs && haversineKm(fs, end) <= FREE_STAY_KM) return { cost: 0, source: "free", label: `Stay at your place in ${fs.name}` };
  return hotelEstimate(end, ctx.date);
}

function makeChain(base, end, kind, ctx, noHotelMin, pos = null) {
  const baseMin = base.reduce((s, l) => s + l.minutes, 0);
  const baseCost = base.reduce((s, l) => s + l.cost, 0);
  const intl = pos ? pos.from.cc !== pos.to.cc : false;
  const waitMinutes = pos ? (intl ? 150 : 100) + SELF_TRANSFER_MIN : 0;
  const minutes = baseMin + (pos ? pos.est.minutes + (pos.xfer?.minutes || 0) : 0);
  const cost = baseCost + (pos ? pos.est.fare + pos.est.taxes + (pos.xfer?.cost || 0) : 0);
  const needsHotel = minutes > noHotelMin;
  const hotel = needsHotel ? hotelFor(end, ctx) : null;
  const score = cost + (hotel ? hotel.cost : 0) + ((minutes + waitMinutes) / 60) * ctx.value;
  const chain = { base, pos, end, kind, minutes, waitMinutes, cost, needsHotel, hotel, score };
  chain.legs = chainLegs(chain, "pre", ctx);
  return chain;
}

// The legs of a chain in travel order. "pre": origin -> ... -> the main flight's
// departure airport. "post": from the main flight's arrival airport -> ... -> the
// destination (a mirror image, built from the destination outwards).
function chainLegs(chain, side, ctx) {
  const base = side === "pre" ? [...chain.base] : [...chain.base].reverse().map(reverseLeg);
  if (!chain.pos) return base;
  const { from: A1, to: A2 } = chain.pos;
  const intl = A1.cc !== A2.cc;
  const between = (A) => waitLeg(A, "Between flights: collect bags & re-check in (separate tickets)", SELF_TRANSFER_MIN, "connect");
  if (side === "pre") {
    const est = chain.pos.est;
    const f = flightLeg(A1, A2, est, "pre");
    return [
      ...base,
      waitLeg(A1, "Airport time before the first flight", intl ? 150 : 100, "checkin"),
      f,
      ...(est.taxes > 0 ? [taxLeg(A1, est, f.id)] : []),
      between(A2),
      ...(chain.pos.xfer ? [reverseLeg(chain.pos.xfer)] : []), // landed at A2, coach on to where the long flight leaves
    ];
  }
  // post: the main flight has landed at A2; fly on to A1, near the destination
  const est = estimate(ctx, A2, A1) ?? chain.pos.est;
  const f = flightLeg(A2, A1, est, "post");
  return [between(chain.end), ...(chain.pos.xfer ? [chain.pos.xfer] : []), f, ...(est.taxes > 0 ? [taxLeg(A2, est, f.id)] : []), waitLeg(A1, "Arrival & baggage", intl ? 60 : 30, "arrive"), ...base];
}

// Best chain per (end airport, needs-hotel) so the cheap option isn't buried.
// Repositioning-flight chains are kept per STARTING airport too: our estimate model
// can't know that a budget airline from Stansted may be far cheaper than a flight
// from Heathrow, so we must not discard the Stansted version before real prices
// have had a chance to look at it.
function keepBest(map, chain) {
  const key = `${chain.end.id}|${chain.needsHotel}|${chain.pos ? `${chain.pos.from.id}>${chain.pos.to.id}` : ""}`;
  const cur = map.get(key);
  if (!cur || chain.score < cur.score) map.set(key, chain);
}

// ---- spatial prefilter ------------------------------------------------------------
// With ~4,000 airports, never test them all: a road transfer of N minutes can't
// cover more than ~0.9*N km in a straight line (70 km/h road speed / 1.3 detour),
// so only airports inside that box can possibly fit. Cached per hub.
const windowKm = (minutes) => Math.max(10, maxStraightKm(minutes));

function within(list, p, km) {
  const dLat = km / 111;
  const dLon = km / (111 * Math.max(0.15, Math.cos((p.lat * Math.PI) / 180)));
  return list.filter((a) => {
    const dl = Math.abs(a.lon - p.lon);
    return Math.abs(a.lat - p.lat) <= dLat && Math.min(dl, 360 - dl) <= dLon;
  });
}

function airportsNear(ctx, p, km) {
  const key = p.id ? `${p.id}|${Math.ceil(km / 25)}` : null; // plain points (the origin/destination) aren't cached
  ctx.airportCache ??= new Map();
  if (key && ctx.airportCache.has(key)) return ctx.airportCache.get(key);
  const out = within(ctx.airports, p, km);
  if (key) ctx.airportCache.set(key, out);
  return out;
}

// Airports a coach/train ride from `X` that a second, separate-ticket flight could leave from - the low-cost
// bases (Stansted, Luton, Beauvais, Bergamo...) are rarely where the long-haul flight lands.
function transferAirports(ctx, X) {
  ctx.xferCache ??= new Map();
  if (!ctx.xferCache.has(X.id)) {
    const list = within(ctx.airports, X, XFER_KM)
      .filter((Y) => Y.id !== X.id && Y.tier <= 2 && haversineKm(X, Y) <= XFER_KM)
      .sort((a, b) => haversineKm(X, a) - haversineKm(X, b))
      .slice(0, XFER_MAX);
    ctx.xferCache.set(X.id, list);
  }
  return ctx.xferCache.get(X.id);
}

// The ride between two airports (an estimate - there is no real-time source): a coach or train, not a taxi.
function airportTransfer(X, Y) {
  const g = groundLeg(X, Y);
  return {
    ...g,
    kind: "ground",
    label: "Coach / train between airports",
    from: X.name, to: Y.name, fromId: X.id, toId: Y.id, fromCity: X.city, toCity: Y.city, fromCode: X.code, toCode: Y.code,
    minutes: Math.round(g.minutes + 20), // + getting to the stop and waiting for the coach
    cost: Math.round(Math.max(12, g.km * 0.25)),
    xfer: true,
    source: "estimate",
  };
}

function gatewaysNear(ctx, p) {
  ctx.gatewayCache ??= new Map();
  if (!ctx.gatewayCache.has(p.id)) ctx.gatewayCache.set(p.id, within(ctx.gateways, p, MAX_POSITIONING_KM));
  return ctx.gatewayCache.get(p.id);
}

// ---- multi-ride helpers -------------------------------------------------------------
// Keep only non-dominated (minutes, cost) labels per hub.
function addLabel(map, hubId, label) {
  const list = map.get(hubId) || [];
  if (list.some((l) => l.minutes <= label.minutes && l.cost <= label.cost)) return;
  const kept = list.filter((l) => !(label.minutes <= l.minutes && label.cost <= l.cost));
  kept.push(label);
  map.set(hubId, kept);
}

function nearbyHubs(ctx, hub) {
  ctx.nearCache ??= new Map();
  if (!ctx.nearCache.has(hub.id)) {
    ctx.nearCache.set(hub.id, ctx.hubs.filter((h) => h.id === hub.id || (haversineKm(hub, h) <= TRANSFER_KM && !borderCrossing(hub, h))));
  }
  return ctx.nearCache.get(hub.id);
}

// A change between two hubs in the same city: same hub = change platforms;
// otherwise a metro/taxi blend.
function transferLeg(a, b) {
  if (a.id === b.id) return { kind: "ground", label: "Change trains", from: a.name, to: b.name, minutes: 12, cost: 0, source: "estimate" };
  const km = haversineKm(a, b);
  if (km < 0.3) return { kind: "ground", label: "Walk", from: a.name, to: b.name, km, minutes: 5, cost: 0, source: "estimate" };
  return {
    kind: "ground", label: "Local transfer (metro/taxi)", from: a.name, to: b.name, km,
    minutes: groundMinutes(km) + 8, cost: round2(3 + 0.9 * km), source: "estimate",
  };
}

// All the ways to get from a point to an airport within `windowMin` minutes of
// travelling: taxi; rides (up to MAX_RIDES) with changes; and - the key idea - ONE
// short flight to another hub.
// The airports an area stands for: the major and regional ones in its countries (plus any named extras).
function regionAirports(ctx, region) {
  const ccs = new Set(region.ccs);
  const extra = new Set(region.include || []);
  return ctx.airports.filter((A) => A.tier <= 2 && (ccs.has(A.cc) || extra.has(A.code)));
}

// A region is reached at any of its airports, with nothing to travel on the ground and no hotel night.
const regionChains = (region, ctx) => regionAirports(ctx, region).map((A) => makeChain([], A, "direct", ctx, Infinity));

// Pricing every airport of a continent would cost a lot of live searches. Keep the ones that are plausible
// against the airports on the other side - flights at least as long as the minimum (with slack, since our
// flight-time model is rough), cheapest by our estimate first.
const REGION_MAX_AIRPORTS = 24;
// The airports that carry most of the long-haul flights, by region. When only some of an area's
// airports can be priced, these go first: estimated fare alone would favour the ones nearest to the other side
// (Iceland, the Azores) over Amsterdam or Frankfurt, which is where many of the real nonstops are. Anywhere not
// listed is ranked by tier and estimated fare, as before.
const MAJOR_ORDER = ["LHR", "CDG", "AMS", "FRA", "DUB", "MUC", "ZRH", "FCO", "MAD", "LIS", "BCN", "CPH", "BRU", "KEF", "MAN", "EDI", "ARN", "OSL", "VIE", "MXP", "ATH", "IST", "WAW", "HEL", "LGW", "GVA", "BER", "DUS", "SNN", "OPO",
  // North America
  "JFK", "EWR", "ORD", "LAX", "ATL", "DFW", "YYZ", "IAD", "BOS", "SFO", "MIA", "SEA", "YVR", "DTW", "MSP", "IAH", "DEN", "PHL", "YUL", "MEX", "CLT", "LAS", "YYC",
  // Asia, the Gulf and the Middle East
  "DXB", "DOH", "AUH", "NRT", "HND", "ICN", "PEK", "PVG", "HKG", "SIN", "BKK", "DEL", "BOM", "KUL", "TPE", "MNL", "CGK", "CAN", "TLV",
  // Latin America, Africa, Oceania
  "GRU", "EZE", "BOG", "SCL", "LIM", "GIG", "PTY", "JNB", "CAI", "ADD", "NBO", "CMN", "LOS", "CPT", "SYD", "MEL", "AKL", "BNE", "PER"];
const MAJOR_GATEWAYS = new Set(MAJOR_ORDER);
const majorRank = (code) => { const i = MAJOR_ORDER.indexOf(code); return i < 0 ? 99 : i; };
const REGION_LIVE_TOP = 40; // trips priced live when an end of the trip is an area
function trimRegion(chains, others, regionIsDestination, opts, ctx) {
  const minMinutes = (opts.minFlightHours || 0) * 60 * 0.85;
  const scored = [];
  for (const c of chains) {
    let cheapest = null;
    for (const o of others) {
      if (o.end.id === c.end.id) continue;
      const est = regionIsDestination ? estimate(ctx, o.end, c.end) : estimate(ctx, c.end, o.end);
      if (!est || est.minutes < minMinutes) continue;
      if (cheapest === null || est.fare < cheapest) cheapest = est.fare;
    }
    if (cheapest !== null) scored.push({ c, fare: cheapest });
  }
  // The major gateways (tier 1: London, Dublin, Paris...) first - they are where the real long-haul fares
  // are, and the nearest small airports (say the Azores) would otherwise crowd them out on estimated price.
  // A small country with few gateways fills the rest from its regional airports.
  const major = (x) => (MAJOR_GATEWAYS.has(x.c.end.code) ? 0 : 1);
  return scored.sort((a, b) => a.c.end.tier - b.c.end.tier || major(a) - major(b) || a.fare - b.fare).slice(0, REGION_MAX_AIRPORTS).map((x) => x.c);
}

function chainsToAirports(point, windowMin, noHotelMin, ctx, allowHop, hopMin = 0) {
  if (point.region) return regionChains(point.region, ctx);
  const best = new Map();
  const groundCache = new Map();
  const ground = (from, to) => {
    const k = `${from.id || from.name}>${to.id}`;
    if (!groundCache.has(k)) groundCache.set(k, groundLeg(from, to, { ownCar: ctx.ownCar, noRoadBorder: ctx.noRoadBorder }));
    return groundCache.get(k);
  };

  // Direct: taxi/drive straight to an airport. The airports of the place you typed are
  // ALWAYS allowed, whatever the hour limit: flying to New York means flying to New York
  // (JFK, LaGuardia, Newark), not to Manhattan. The limit is for going BEYOND the city.
  // Reaching them is normal, not a "long trip", so it never triggers a hotel night.
  const isMetro = (A) => A.tier <= 2 && haversineKm(point, A) <= METRO_KM;
  for (const A of airportsNear(ctx, point, Math.max(windowKm(windowMin), METRO_KM + 10))) {
    const g = ground(point, A);
    if (g.minutes <= windowMin) keepBest(best, makeChain([g], A, "direct", ctx, noHotelMin));
    else if (isMetro(A) && Number.isFinite(g.minutes)) keepBest(best, makeChain([g], A, "direct", ctx, Math.max(noHotelMin, g.minutes)));
  }

  // Via one or more rail/bus/ferry rides, with a change between each, then onward
  // to an airport (e.g. Cardiff -> train -> Paddington -> Heathrow Express -> LHR).
  // Breadth-first by number of rides, keeping only non-dominated (cost, minutes)
  // labels at each hub so the work stays small.
  // Without taxis or lifts across a border, trains and buses are the way over, so they are on for the trip to the airport.
  const accessModes = ctx.noRoadBorder ? [...new Set([...ctx.transitModes, "rail", "bus"])] : ctx.transitModes;
  if (accessModes.length) {
    const allowed = new Set(accessModes);
    let ready = new Map(); // hubId -> labels: standing at a hub, able to board
    for (const S of ctx.hubs) {
      if (!allowed.has(S.type)) continue;
      const g1 = ground(point, S);
      if (g1.minutes > windowMin) continue;
      addLabel(ready, S.id, { minutes: g1.minutes, cost: g1.cost, legs: [g1], first: S });
    }

    for (let depth = 1; depth <= MAX_RIDES && ready.size; depth++) {
      const arrived = new Map(); // hubId -> labels: just got off a ride here
      for (const [hubId, labels] of ready) {
        const H = ctx.hubsById.get(hubId);
        for (const L of labels) {
          for (const { other: H2, link } of ctx.adj.get(hubId) || []) {
            if (!allowed.has(link.mode)) continue;
            if (ctx.noBorder && borderCrossing(H, H2)) continue;
            const ride = rideLeg(link, H, H2);
            const minutes = L.minutes + ride.minutes;
            if (minutes > windowMin) continue;
            addLabel(arrived, H2.id, { minutes, cost: L.cost + ride.cost, legs: [...L.legs, ride], first: L.first });
          }
        }
      }

      for (const [hubId, labels] of arrived) {
        const H2 = ctx.hubsById.get(hubId);
        for (const L of labels) {
          for (const A of airportsNear(ctx, H2, windowKm(windowMin - L.minutes))) {
            if (!makesProgress(L.first, H2, A)) continue;
            const g2 = ground(H2, A);
            if (L.minutes + g2.minutes > windowMin) continue;
            keepBest(best, makeChain([...L.legs, g2], A, "transit", ctx, noHotelMin));
          }
        }
      }

      if (depth === MAX_RIDES) break;
      const next = new Map();
      for (const [hubId, labels] of arrived) {
        const H2 = ctx.hubsById.get(hubId);
        for (const H3 of nearbyHubs(ctx, H2)) {
          if (!allowed.has(H3.type)) continue;
          const t = transferLeg(H2, H3);
          for (const L of labels) {
            const minutes = L.minutes + t.minutes;
            if (minutes > windowMin) continue;
            addLabel(next, H3.id, { minutes, cost: L.cost + t.cost, legs: [...L.legs, t], first: L.first });
          }
        }
      }
      ready = next;
    }
  }

  // One short flight to another hub: reach airport A1 within the limit, fly to a
  // gateway A2 (e.g. a budget airline to Milan), and the long flight leaves from A2.
  // The flight time counts toward your X hours; waiting around does not.
  if (allowHop) {
    // A STOPOVER (end side only) brings its own allowance for the second flight, so the
    // "hours to finish" limit does not rule out e.g. London -> Venice (2h): the flight is a
    // leg of the trip, not the last mile. A same-day connection needs no hotel; with
    // "overnight" on we also offer the same hop after a night in the stopover city.
    const stopover = hopMin > 0;
    const flightWindow = stopover ? Math.max(windowMin, hopMin) : windowMin;
    const sameDayMin = stopover ? Infinity : noHotelMin; // a same-day stopover never needs a hotel just because it is long
    const starts = [...best.values()]
      .filter((c) => !c.needsHotel && !c.pos)
      .sort((a, b) => a.minutes - b.minutes)
      .slice(0, MAX_HOP_STARTS);
    const hops = [];
    for (const C0 of starts) {
      const A1 = C0.end;
      for (const X of gatewaysNear(ctx, A1)) {
        if (X.id === A1.id) continue;
        if (stopover && ctx.stopoverNear && haversineKm(ctx.stopoverNear, X) > ctx.stopoverNear.km) continue;
        // a stopover's second flight may leave from the landing airport X or - the low-cost bases - from
        // another airport a coach ride away (land at Heathrow, coach to Stansted, Ryanair to Venice)
        for (const Y of stopover ? [X, ...transferAirports(ctx, X)] : [X]) {
          if (Y.id === A1.id) continue;
          if (stopover && ctx.stopoverNear && haversineKm(ctx.stopoverNear, Y) > ctx.stopoverNear.km) continue;
          const est = estimate(ctx, A1, Y);
          const xfer = Y.id === X.id ? null : airportTransfer(X, Y);
          if (!est || C0.minutes + est.minutes > flightWindow) continue; // the allowance is for the FLIGHT; the coach is capped by distance
          const pos = { from: A1, to: Y, est, xfer };
          hops.push(makeChain(C0.base, X, "flight", ctx, sameDayMin, pos));
          if (stopover && ctx.stopoverOvernight) hops.push(makeChain(C0.base, X, "flight", ctx, 0, pos));
        }
      }
    }
    for (const c of capHopped(hops)) keepBest(best, c);
  }
  return [...best.values()];
}

// Keep the best repositioning chains overall, but guarantee every starting airport
// its own best few - the estimate model can't tell which airport has the cheap
// budget service, so no starting airport may be crowded out entirely.
function capHopped(hops) {
  if (hops.length <= MAX_HOP_CHAINS) return hops;
  const sorted = [...hops].sort((a, b) => a.score - b.score);
  const keep = new Set();
  const perStart = new Map();
  for (const c of sorted) {
    const n = perStart.get(c.pos.from.id) || 0;
    if (n < MIN_PER_START) {
      keep.add(c);
      perStart.set(c.pos.from.id, n + 1);
    }
  }
  for (const c of sorted) {
    if (keep.size >= MAX_HOP_CHAINS) break;
    keep.add(c);
  }
  return [...keep];
}

function chainsToStations(point, mode, windowMin, noHotelMin, ctx) {
  const out = new Map();
  for (const S of ctx.hubs) {
    if (S.type !== mode) continue;
    const g = groundLeg(point, S, { ownCar: ctx.ownCar, noRoadBorder: ctx.noRoadBorder });
    if (g.minutes <= windowMin) out.set(S.id, makeChain([g], S, "direct", ctx, noHotelMin));
  }
  return out;
}

// ---- itinerary assembly ---------------------------------------------------------------
// The travel date shifted by n days, computed once (itineraries ask for it thousands of times).
function travelDay(ctx, n) {
  if (!ctx.date) return "";
  ctx.dayCache ??= new Map();
  if (!ctx.dayCache.has(n)) ctx.dayCache.set(n, n === 0 ? ctx.date : addDays(ctx.date, n));
  return ctx.dayCache.get(n);
}

function hotelLeg(chain, phase, ctx) {
  return {
    checkIn: travelDay(ctx, phase === "pre" ? -1 : 0),
    kind: "hotel",
    label: chain.hotel.label || `Hotel night near ${chain.end.name}`,
    from: chain.end.name,
    to: chain.end.name,
    city: chain.end.city,
    hubId: chain.end.id,
    phase, // "pre" = the night before departing, "post" = the night after landing
    minutes: 0,
    cost: chain.hotel.cost,
    source: chain.hotel.source,
  };
}

// Points are NOT estimated: award prices can't be read from the airlines, so a points price only exists
// when the user types one in (see points.js, applied in the page). Kept as a null field for callers.
function attachPoints(it) {
  it.points = null;
}

function finish(itin, opts) {
  const flights = itin.legs.filter((l) => l.kind === "flight");
  itin.totalCost = round2(itin.legs.reduce((s, l) => s + l.cost, 0));
  itin.travelMinutes = itin.legs.reduce((s, l) => s + l.minutes, 0);
  itin.hotelNights = itin.legs.filter((l) => l.kind === "hotel").length;
  // "I can stay overnight" doubles the start and finish limits when a hotel night is part of the trip. Say so
  // on any trip that uses the extra, so a 4 h limit never quietly turns into a 7 h drive.
  itin.stretched = [
    itin.pre?.hotel && itin.pre.minutes > opts.beforeHours * 60 ? { side: "start", minutes: Math.round(itin.pre.minutes), limit: Math.round(opts.beforeHours * 60) } : null,
    itin.post?.hotel && itin.post.minutes > opts.afterHours * 60 ? { side: "finish", minutes: Math.round(itin.post.minutes), limit: Math.round(opts.afterHours * 60) } : null,
  ].filter(Boolean);
  itin.hasEstimate = itin.legs.some((l) => l.cost > 0 && l.source !== "live");
  itin.flightCount = flights.length;
  itin.separateTickets = flights.length > 1; // two flights = two tickets, no protection if one is late
  itin.checkedBags = opts.bags === "checked1" ? 1 : opts.bags === "checked2" ? 2 : 0; // fees NOT included in totalCost
  itin.cabinBagIncluded = opts.bags !== "personal";
  const timeCost = (itin.travelMinutes / 60) * opts.valuePerHour;
  const lay = layoversOf(flights, opts);
  itin.layovers = lay.layovers;
  itin.layoverDetail = lay;
  // road legs that cross a border (passport control: time is already in the leg)
  itin.borderCrossings = itin.legs.filter((l) => l.border).map((l) => ({ from: l.from, to: l.to, ...l.border }));
  const sleeper = flights.find((f) => sleepsIn(f, opts));
  itin.sleepsOnPlane = !!sleeper;
  itin.nightFlyingMinutes = sleeper ? bestNightMinutes(sleeper) : 0;
  const penalty = lay.layovers * (opts.layoverPenalty || 0) - (sleeper ? opts.sleepValue : 0);
  itin.scoreCash = round2(itin.totalCost + timeCost + penalty);
  itin.score = itin.scoreCash;
  return itin;
}

const hoursMinutes = (min) => (Number.isFinite(min) ? `${Math.floor(min / 60)}h${min % 60 ? ` ${Math.round(min % 60)}m` : ""}` : "much longer");

function liveNote(q) {
  const base = q.taxesIncluded ? "Price includes taxes & fees" : "Taxes added separately";
  const s = q.slowerCheaper;
  if (!s) return base;
  const stops = s.stops ? `, ${s.stops} stop${s.stops > 1 ? "s" : ""}` : "";
  return `${base} · a cheaper $${s.fare} option exists but takes ${hoursMinutes(s.minutes)}${stops}`;
}

// The airports a trip visits, in flying order: e.g. ["STN", "MXP", "JFK"].
function routeCodes(pre, A, B, post) {
  const viaPre = pre.pos && pre.pos.to.id !== A.id ? pre.pos.to.code : null; // landed here, then a coach to A
  const viaPost = post.pos && post.pos.to.id !== B.id ? post.pos.to.code : null; // coach from B, then flew from here
  return [pre.pos?.from.code, viaPre, A.code, B.code, viaPost, post.pos?.from.code].filter(Boolean);
}

function airItinerary(pre, post, opts, ctx) {
  const A = pre.end;
  const B = post.end;
  const est = estimate(ctx, A, B);
  if (!est) return null;
  const intl = A.cc !== B.cc;
  const main = flightLeg(A, B, est, "main");

  // Which DAY each flight is on. The main flight is on your travel date. With a hotel night
  // between a repositioning flight and the main one, that flight is the day before (outbound)
  // or the day after (arrival). Chains are shared between itineraries, so copy before stamping.
  const day = (n) => travelDay(ctx, n);
  const stamp = (list, date) => list.map((l) => (l.kind === "flight" ? { ...l, date } : l));
  // a night in a hotel replaces the "collect bags and re-check" gap between two flights
  const unlessHotel = (list, hotel) => (hotel ? list.filter((l) => l.role !== "connect") : list);
  main.date = ctx.date;

  // (only chains with a repositioning flight contain a flight, so only they need copying)
  const legs = pre.pos ? stamp(unlessHotel(pre.legs, pre.hotel), pre.hotel ? day(-1) : day(0)) : [...pre.legs];
  if (pre.hotel) legs.push(hotelLeg(pre, "pre", ctx));
  legs.push(waitLeg(A, "Check-in & security", intl ? 150 : 100, "checkin"));
  legs.push(main);
  if (est.taxes > 0) legs.push(taxLeg(A, est, main.id));
  legs.push(waitLeg(B, "Arrival & baggage", intl ? 60 : 30, "arrive"));
  if (post.hotel) legs.push(hotelLeg(post, "post", ctx));
  const tail = chainLegs(post, "post", ctx);
  legs.push(...(post.pos ? stamp(unlessHotel(tail, post.hotel), post.hotel ? day(1) : day(0)) : tail));

  const it = { mode: "air", jumpOff: A, landing: B, pre, post, legs, points: null, route: routeCodes(pre, A, B, post) };
  attachPoints(it, ctx);
  return finish(it, opts);
}

function transitItinerary(link, S, S2, pre, post, opts, ctx) {
  const main = rideLeg(link, S, S2);
  const legs = [...pre.legs];
  if (pre.hotel) legs.push(hotelLeg(pre, "pre", ctx));
  legs.push(main);
  if (post.hotel) legs.push(hotelLeg(post, "post", ctx));
  legs.push(...chainLegs(post, "post", ctx));
  return finish({ mode: link.mode, jumpOff: S, landing: S2, pre, post, legs, points: null, route: [] }, opts);
}

// ---- public API ---------------------------------------------------------------------------
export async function search(rawInput, data, deps = {}) {
  const opts = normalize(rawInput);
  const ctx = buildContext(data, opts);
  const { origin, destination } = opts;

  const beforeMin = opts.beforeHours * 60;
  const afterMin = opts.afterHours * 60;
  const preWindow = opts.overnightStart ? beforeMin * 2 : beforeMin;
  const postWindow = opts.overnightEnd ? afterMin * 2 : afterMin;

  const itineraries = [];

  if (opts.modes.has("air")) {
    // A stopover brings its own allowance for the second flight: at the END of an outbound trip,
    // at the START of a return trip (see returnLeg).
    const stopMin = opts.stopoverHours * 60;
    let pres = chainsToAirports(origin, preWindow, beforeMin, ctx, ctx.positioning && !origin.region, opts.stopoverSide === "start" ? stopMin : 0);
    let posts = chainsToAirports(destination, postWindow, afterMin, ctx, ctx.positioningEnd && !destination.region, opts.stopoverSide === "start" ? 0 : stopMin);
    if (destination.region) posts = trimRegion(posts, pres, true, opts, ctx);
    if (origin.region) pres = trimRegion(pres, posts, false, opts, ctx);
    for (const pre of pres) {
      for (const post of posts) {
        if (pre.end.id === post.end.id) continue;
        if (pre.pos && post.pos) continue; // at most ONE repositioning flight per trip
        const it = airItinerary(pre, post, opts, ctx);
        if (it) itineraries.push(it);
      }
    }
  }

  for (const mode of origin.region || destination.region ? [] : ctx.transitModes) { // a region is reached by air only
    const pres = chainsToStations(origin, mode, preWindow, beforeMin, ctx);
    const posts = chainsToStations(destination, mode, postWindow, afterMin, ctx);
    for (const link of data.links) {
      if (link.mode !== mode) continue;
      const a = ctx.hubsById.get(link.a);
      const b = ctx.hubsById.get(link.b);
      if (!a || !b) continue;
      for (const [S, S2] of [[a, b], [b, a]]) {
        const pre = pres.get(S.id);
        const post = posts.get(S2.id);
        if (pre && post && !(ctx.noBorder && borderCrossing(S, S2))) itineraries.push(transitItinerary(link, S, S2, pre, post, opts, ctx));
      }
    }
  }

  // Live pricing (optional). Estimates pick the candidates; real quotes decide.
  const live = { active: false, calls: 0, requested: 0, priced: 0, hotelsPriced: 0, rejectedByTimetable: 0, droppedByStops: 0, droppedByLength: 0, droppedBySeat: 0, relaxedByStops: [], relaxed: false, longestMainMinutes: 0, error: null, unpriced: [], dropped: [] };
  const byScore = (x, y) => x.score - y.score || x.travelMinutes - y.travelMinutes;
  if (deps.livePrices) await refineFlights(itineraries, opts, ctx, deps, live);
  if (deps.liveHotel) await refineHotels(itineraries, opts, ctx, deps, live);
  if (opts.travellers > 1 || opts.hopTravellers > 1) for (const it of itineraries) partyScale(it, opts);

  // Your minimum flight length: a trip still on an ESTIMATED main flight shorter than that is removed (live
  // flights were already checked against their real length when they were chosen).
  if (opts.minFlightHours > 0) {
    const longEnough = (i) => {
      const m = i.legs.find((l) => l.kind === "flight" && l.role === "main");
      return !m || m.source === "live" || longestFlightMinutes(m) >= opts.minFlightHours * 60;
    };
    const within = itineraries.filter(longEnough);
    live.droppedByLength += itineraries.length - within.length;
    itineraries.splice(0, itineraries.length, ...within);
  }

  // Your stop limit: trips with more layovers than you accept are removed, not just ranked lower.
  if (Number.isFinite(opts.maxLayovers)) {
    const within = itineraries.filter((i) => (i.layovers ?? 0) <= opts.maxLayovers);
    live.droppedByStops += itineraries.length - within.length;
    itineraries.splice(0, itineraries.length, ...within);
  }

  // Your settings can contradict each other (nonstop only AND a flight of 8+ hours, to a city only 7 hours away).
  // When nothing at all survives the stop limit, show the real flights that meet the rest of your settings with
  // the stops you ruled out, and say so - an empty page helps no one.
  if (live.active && live.relaxedByStops.length && !itineraries.some(isVerified)) {
    live.relaxed = true;
    for (const it of live.relaxedByStops) {
      if (opts.travellers > 1 || opts.hopTravellers > 1) partyScale(it, opts);
      itineraries.push(it);
    }
  }
  itineraries.sort(byScore);

  // When live fares are on, only trips whose flights were ALL live-priced may win -
  // an unverified estimate must never beat a real quote. The rest are still shown,
  // clearly labelled, so nothing is hidden.
  const pool = live.active ? itineraries.filter(isVerified) : itineraries;
  const baseline = pickBaseline(pool, opts);
  const picked = dedupe(pool);
  const best = picked[0] || null;
  const baselineKey = baseline ? routeKey(baseline) : null;
  const others = picked.filter((i) => i !== best && routeKey(i) !== baselineKey);
  const unverified = live.active ? dedupe(itineraries.filter((i) => !isVerified(i))) : [];

  const warnings = warn(pool, opts, ctx, origin, destination, preWindow, postWindow, live);

  // Nothing found: don't just say so - find the smallest change that makes a
  // route appear (probing wider windows with the same estimate model).
  let hint = null;
  // The probe works from estimates alone, so it cannot see what real prices ruled out (a minimum flight length, a stop
  // limit, a seat class). With live prices in play the warnings above already say what removed the routes.
  if (!best && !deps._probe && !live.active && !origin.region && !destination.region) {
    hint = await findHint(rawInput, data, opts);
    if (hint) {
      // a concrete suggestion replaces the generic "none are linked" sentence
      for (let i = warnings.length - 1; i >= 0; i--) if (/none are linked/.test(warnings[i])) warnings.splice(i, 1);
      warnings.unshift(hintMessage(hint, opts));
    }
  }

  return {
    input: opts,
    best,
    baseline,
    alternatives: others.slice(0, 60),
    overnightOptions: opts.overnight ? picked.filter((i) => i.hotelNights > 0).slice(0, 6) : [],
    unverifiedOptions: unverified.slice(0, 20),
    savings: best && baseline ? round2(baseline.totalCost - best.totalCost) : null,
    minutesSaved: best && baseline ? baseline.travelMinutes - best.travelMinutes : null,
    live,
    hint,
    stats: {
      itineraries: itineraries.length,
      verified: pool.length,
      unverified: itineraries.length - pool.length,
      hubsNearOrigin: countHubs(origin, preWindow, opts, ctx),
      hubsNearDestination: countHubs(destination, postWindow, opts, ctx),
    },
    warnings,
  };
}

// ---- round trips ---------------------------------------------------------------------------
// A round trip is two one-way searches: out on `date`, back on `returnDate`. Each way is free to use
// different airports (fly out of Stansted, come home into Heathrow), which is the whole point of
// Whistlestop. Because the two ways are priced independently, the cheapest round trip is simply the
// cheapest way out plus the cheapest way back.
//
// The return trip is the mirror image of the outbound one:
//  - you start at the destination, so the "hours to finish" limit becomes the "hours to start";
//  - a STOPOVER (land in London, hop on to Venice) is mirrored: hop to London first, then fly home;
//  - a short flight at the start of the outbound trip becomes a short flight at the end of the return.
export function returnLeg(raw) {
  const o = normalize(raw);
  return {
    ...raw,
    origin: o.destination,
    destination: o.origin,
    date: raw.returnDate,
    beforeHours: o.afterHours,
    afterHours: o.beforeHours,
    overnightStart: o.overnightEnd, // the night after landing out is the night before leaving back
    overnightEnd: o.overnightStart,
    positioning: o.positioningEnd, // stopover out => hop first on the way back
    positioningEnd: o.positioning, // short flight at the start out => short flight at the end back
    stopover: false,
    stopoverSide: "start",
  };
}

export async function searchRoundTrip(raw, data, deps = {}) {
  const returnDate = raw.returnDate || "";
  if (!returnDate) throw new Error("A round trip needs a return date.");
  if (raw.date && returnDate < raw.date) throw new Error("The return date can't be before the outbound date.");
  const out = await search(raw, data, deps);
  // With live prices on but none returned for the way out (daily limit, outage) there is nothing to
  // combine, so don't spend a second set of paid searches finding out the same thing.
  const skipBack = !!deps.livePrices && !out.live?.active;
  const back = skipBack ? null : await search(returnLeg(raw), data, deps);
  const sum = (a, b) => (a && b ? round2(a.totalCost + b.totalCost) : null);
  const total = sum(out.best, back?.best);
  const directTotal = sum(out.baseline, back?.baseline);
  return {
    out,
    back,
    returnDate,
    total,
    directTotal,
    savings: total !== null && directTotal !== null ? round2(directTotal - total) : null,
    minutes: out.best && back?.best ? out.best.travelMinutes + back.best.travelMinutes : null,
  };
}

// ---- "nothing found" help -----------------------------------------------------------------
const shortName = (p) => String(p?.name || "").split(",")[0].trim() || "there";

// Smallest widening that yields a route: first the "before" window, then the
// "after" window, then both together.
async function findHint(rawInput, data, opts) {
  const probe = async (before, after) => (await search({ ...rawInput, beforeHours: before, afterHours: after }, data, { _probe: true })).best;
  for (let h = opts.beforeHours + 0.5; h <= 12; h += 0.5) {
    const b = await probe(h, opts.afterHours);
    if (b) return { side: "before", hours: h, best: b };
  }
  for (let h = opts.afterHours + 0.5; h <= 12; h += 0.5) {
    const b = await probe(opts.beforeHours, h);
    if (b) return { side: "after", hours: h, best: b };
  }
  for (let h = Math.max(opts.beforeHours, opts.afterHours) + 1; h <= 12; h += 1) {
    const b = await probe(h, h);
    if (b) return { side: "both", hours: h, best: b };
  }
  return null;
}

function hintMessage(hint, opts) {
  const b = hint.best;
  const onward = b.mode === "air" ? `fly to ${b.landing.name}` : `continue to ${b.landing.name}`;
  const h = `${hint.hours}h`;
  // This is about TRAVEL TIME to the airport, not about whether flights exist: the point you
  // typed is a spot (usually the city centre), and airports are further from it than the limit.
  if (hint.side === "before") return `No route fits within ${opts.beforeHours}h of travel from ${shortName(opts.origin)} to a departure point. Allow ${h} of travel and you could reach ${b.jumpOff.name} and ${onward}.`;
  if (hint.side === "after") return `No airport is within ${opts.afterHours * 60 < 60 ? `${Math.round(opts.afterHours * 60)}m` : `${opts.afterHours}h`} of travel from ${shortName(opts.destination)} (airports are a drive from the city centre, so this limit rules them all out, and it isn't that there are no flights). Allow ${h} to finish and you could land at ${b.landing.name}.`;
  return `No route fits with ${opts.beforeHours}h of travel at the start and ${opts.afterHours}h at the end. Allow about ${h} at both ends and ${b.jumpOff.name} → ${b.landing.name} becomes possible.`;
}

// ---- live pricing -------------------------------------------------------------------------------
// Every flight in a trip - the main one AND any short repositioning flights - must
// be live-priced for the trip to count as verified.
const isVerified = (it) => it.mode !== "air" || it.legs.filter((l) => l.kind === "flight").every((l) => l.source === "live");

function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Pairs of airports to price, per role. Providers charge per search, so each group
// goes in ONE batched request, capped (what a request can carry / what we can afford).
const GROUP_LIMITS = { main: { pairs: 40, airports: 8 }, hubmain: { pairs: 40, airports: 8 }, pre: { pairs: 40, airports: 8 }, post: { pairs: 16, airports: 8 } };
// Coverage. "all" (the default) leaves nothing out: every reachable airport and every hub with a real
// long-haul fare is priced, 8 airports per live search. The smaller settings exist for tests and
// for keeping a cost ceiling, and are not offered in the page.
// Stopover (the opt-in flight AFTER the long one): stopOrigins = origin airports the long flight is
// priced from, stopHubs = stopover hubs priced in round 1, stopHops = hubs whose short flight on to
// the destination is priced in round 2.
const COVERAGE = {
  standard: { hubs: 16, hopHubs: 5, hopStarts: 4, plain: 10, spill: false, stopOrigins: 2, stopHubs: 8, stopHops: 5 },
  wide: { hubs: 48, hopHubs: 5, hopStarts: 4, plain: 10, spill: false, stopOrigins: 3, stopHubs: 16, stopHops: 8 },
  all: { hubs: Infinity, hopHubs: 40, hopStarts: 8, plain: Infinity, spill: true, stopOrigins: 3, stopHubs: 30, stopHops: 20 },
};
// Most follow-up lookups (one per airport left unpriced by the first grid search) in one search.
const COVER_MAX_CALLS = 25;
const SMALL_AIRPORTS_PRICED = 8; // tier-3 fields: one batch's worth (they rarely have service)

// One request per (role, DAY): a repositioning flight before a hotel night flies the day before.
function newGroup(name, date, round = 1, batch = 0) {
  return { name, date, round, batch, limits: GROUP_LIMITS[name], pairs: new Map(), from: new Set(), to: new Set() };
}
function groupFits(g, f) {
  if (g.pairs.has(`${f.fromCode}-${f.toCode}`)) return true;
  return g.pairs.size < g.limits.pairs && (g.from.has(f.fromCode) || g.from.size < g.limits.airports) && (g.to.has(f.toCode) || g.to.size < g.limits.airports);
}
function groupAdd(g, f) {
  g.pairs.set(`${f.fromCode}-${f.toCode}`, { from: f.fromCode, to: f.toCode, expected: f.expected });
  g.from.add(f.fromCode);
  g.to.add(f.toCode);
}

const cabinBags = (opts) => (opts.bags === "personal" ? 0 : 1);

// When the chosen flight has stops, say what a nonstop would cost (if the provider sent one) - the trade-off
// the traveller is actually making.
function nonstopNote(q, full) {
  if (!(q.stops > 0) || !full) return "";
  const ns = quoteOptions(full).filter((o) => o.stops === 0 && Number.isFinite(o.fare)).sort((a, b) => a.fare - b.fare)[0];
  if (!ns) return "";
  const diff = ns.fare - q.fare;
  return ` · nonstop available for $${ns.fare}${diff > 0 ? ` (+$${diff})` : diff < 0 ? ` ($${-diff} less)` : ""}${Number.isFinite(ns.minutes) ? `, ${hoursMinutes(ns.minutes)}` : ""}`;
}

function liveFlightLeg(leg, q, opts, full) {
  const stops = q.stops === 0 ? "nonstop" : Number.isFinite(q.stops) ? `${q.stops} stop${q.stops > 1 ? "s" : ""}` : "";
  const head = leg.role === "main" ? "Flight" : "Short flight";
  return {
    ...leg,
    label: [head, q.airline, q.flightNumber, stops].filter(Boolean).join(" · ") + (leg.role === "main" ? "" : " (separate ticket)"),
    minutes: q.minutes ?? leg.minutes,
    cost: q.fare,
    source: "live",
    stops: q.stops,
    airline: q.airline,
    flightNumber: q.flightNumber,
    cabin: q.cabin ?? opts.cabin,
    ...(q.features?.length ? { features: q.features } : {}),
    ...(q.segments?.length ? { segments: q.segments } : {}),
    note: liveNote(q) + nonstopNote(q, full) + ((q.cabin ?? opts.cabin) > 1 ? ` · ${CABIN_NAMES[q.cabin ?? opts.cabin]} fare` : "") + (q.features?.length && (q.cabin ?? opts.cabin) > 1 ? ` · Google lists: ${q.features.join(", ")}` : "") + (cabinBags(opts) ? " · priced with 1 cabin bag" : ""),
    ...(q.departs && q.arrives ? { departs: q.departs, arrives: q.arrives } : {}),
    ...(q.bagNotes?.length ? { bagNotes: q.bagNotes } : {}),
  };
}

// A quote (and each real flight inside it) remembers which class it was priced in.
function tagCabin(q, cabin) {
  return { ...q, cabin, ...(Array.isArray(q.options) ? { options: q.options.map((o) => ({ ...o, cabin })) } : {}) };
}

// Two quotes for the same pair in different classes become one: every real flight from both, the cheapest as
// the headline. (The app then picks among them by the traveller's rules.)
function mergeQuotes(a, b) {
  const all = [...quoteOptions(a), ...quoteOptions(b)];
  const head = all.reduce((best, o) => (o.fare < best.fare ? o : best));
  const { from, to, taxesIncluded } = head;
  return { ...head, from, to, taxesIncluded, options: all.map(({ from: _f, to: _t, ...rest }) => rest) };
}

// The real flights we may choose among for one leg: the cheapest sensible one, plus a few
// alternatives at other times of day (when the provider sent them).
function quoteOptions(q) {
  const base = { taxesIncluded: q.taxesIncluded, from: q.from, to: q.to };
  if (!Array.isArray(q.options) || !q.options.length) return [q];
  return q.options
    .filter((o) => Number.isFinite(o?.fare))
    .map((o) => ({ ...base, ...o, ...(o.fare === q.fare && o.departs === q.departs ? { slowerCheaper: q.slowerCheaper } : {}) }));
}

// Pick the cheapest combination of real flights whose TIMES work together. Two flights on
// separate tickets must leave room for the airport time between them (that is the sum of
// the wait legs between them); across a hotel night the second must simply be on a later
// day. Flights without times can't be checked, so they don't constrain anything.
// Returns null when no combination connects.
function chooseFlights(it, quoted, valuePerHour = 0, pref = {}) {
  const idx = [];
  it.legs.forEach((l, i) => { if (l.kind === "flight" && quoted.has(l.id)) idx.push(i); });
  const minFlight = (pref.minFlightHours || 0) * 60;
  const lists = idx.map((i) => {
    const options = quoteOptions(quoted.get(it.legs[i].id));
    // ONE flight of the long journey must be long enough (a journey with no stated length can't be checked, so it
    // stays; a connection counts by its longest single flight, not by the sum of its flights)
    const main = it.legs[i].role === "main";
    let kept = main && minFlight > 0 ? options.filter((o) => !Number.isFinite(o.minutes) || longestFlightMinutes(o) >= minFlight) : options;
    // a seat feature must be one Google itself lists for the flight; a flight it says nothing about is not confirmed
    if (main && pref.seat === "lieflat") kept = kept.filter(hasLieFlat);
    return kept;
  });

  const link = (a, b, prev, next) => {
    // legs strictly between the two flights
    const between = it.legs.slice(a + 1, b);
    const hotel = between.some((l) => l.kind === "hotel");
    const t1 = parseClock(prev.arrives);
    const t2 = parseClock(next.departs);
    if (t1 === null || t2 === null) return { ok: true, extra: 0 };
    if (hotel) return { ok: dayOf(next.departs) > dayOf(prev.arrives), extra: 0 };
    const need = between.filter((l) => l.kind === "wait" || l.xfer).reduce((s, l) => s + l.minutes, 0);
    const gap = t2 - t1;
    return gap >= need && gap <= need + MAX_EXTRA_GAP_MIN ? { ok: true, extra: gap - need } : { ok: false };
  };

  // Flights in this trip that have no live quote keep their estimate; they still count as flights you change onto.
  const allFlights = it.legs.filter((l) => l.kind === "flight");
  const maxLayovers = pref.maxLayovers ?? Infinity;

  let best = null;
  const walk = (k, picked, fare, extras) => {
    if (k === lists.length) {
      // cheapest wins; with a value of time set, hours spent waiting between flights count against a choice
      const extra = extras.reduce((s, e) => s + e, 0);
      // stops and flying time of the chosen real flights stand in for the legs they replace
      const asLegs = allFlights.map((l) => {
        const at = idx.findIndex((i) => it.legs[i] === l);
        return at >= 0 ? { ...picked[at], side: l.side } : l;
      });
      const lay = layoversOf(asLegs, pref);
      if (lay.layovers > maxLayovers) return;
      const sleeps = asLegs.some((f) => sleepsIn(f, pref));
      const flying = picked.reduce((s, o) => s + (Number.isFinite(o.minutes) ? o.minutes : 0), 0);
      const score = fare + (extra / 60) * valuePerHour + (flying / 60) * valuePerHour + lay.layovers * (pref.layoverPenalty || 0) - (sleeps ? pref.sleepValue || 0 : 0);
      if (!best || score < best.score || (score === best.score && extra < best.extra)) best = { picked: [...picked], fare, score, extras: [...extras], extra };
      return;
    }
    for (const o of lists[k]) {
      let extra = null;
      if (k > 0) {
        const r = link(idx[k - 1], idx[k], picked[k - 1], o);
        if (!r.ok) continue;
        extra = r.extra;
      }
      picked.push(o);
      if (extra !== null) extras.push(extra);
      walk(k + 1, picked, fare + o.fare, extras);
      picked.pop();
      if (extra !== null) extras.pop();
    }
  };
  walk(0, [], 0, []);
  return best && { ...best, idx };
}

function applyQuotes(it, byKey, opts, ctx) {
  const quoted = new Map();
  for (const l of it.legs) {
    if (l.kind !== "flight") continue;
    const q = byKey.get(`${l.date || ""}|${l.fromCode}-${l.toCode}`);
    if (q) quoted.set(l.id, q);
  }
  if (!quoted.size) return it;

  const chosen = chooseFlights(it, quoted, opts.valuePerHour, opts);
  if (!chosen) {
    // real flights exist, but either none connect in time (null) or none keep to your stop limit ("stops")
    const works = (relax) => !!chooseFlights(it, quoted, opts.valuePerHour, { ...opts, ...relax });
    if (opts.seat) {
      // is it the seat's doing? (the flights connect without it, but none is confirmed to have it)
      if (!works({ seat: "", maxLayovers: Infinity, minFlightHours: 0 })) return null;
      if (!works({ maxLayovers: Infinity, minFlightHours: 0 })) return "seat";
    }
    // The minimum length is what the traveller is after, so when the two settings clash it is the stop limit
    // that gives way (flights of that length exist, they just have a stop).
    if (Number.isFinite(opts.maxLayovers) && works({ maxLayovers: Infinity })) return "stops";
    if (opts.minFlightHours > 0 && works({ minFlightHours: 0 })) return "length";
    return opts.minFlightHours > 0 && Number.isFinite(opts.maxLayovers) && works({ minFlightHours: 0, maxLayovers: Infinity }) ? "length" : null;
  }
  const pick = new Map(chosen.idx.map((i, k) => [it.legs[i].id, chosen.picked[k]]));
  // spare time beyond the minimum goes into the gap between the two tickets
  const spare = new Map();
  if (chosen.idx.length > 1) {
    chosen.idx.slice(1).forEach((i, k) => {
      const between = it.legs.slice(chosen.idx[k] + 1, i);
      const c = between.find((l) => l.role === "connect");
      if (c) spare.set(c, chosen.extras[k]);
    });
  }

  const legs = [];
  for (const l of it.legs) {
    if (l.kind === "flight" && pick.has(l.id)) legs.push(liveFlightLeg(l, pick.get(l.id), opts, quoted.get(l.id)));
    else if (l.kind === "tax" && pick.get(l.forFlight)?.taxesIncluded) continue; // live all-in fare already has the taxes
    else if (spare.get(l)) legs.push({ ...l, minutes: l.minutes + spare.get(l) });
    else legs.push(l);
  }
  const next = { ...it, legs };
  attachPoints(next, ctx);
  attachTimes(next);
  return finish(next, opts);
}

// Clock times for the trip, when the provider gave us flight times: when you must set off
// to make the first flight, and about when you reach the destination. Trains and buses have
// no timetables here, so each ride gets a waiting allowance. Not given when a hotel night
// sits on that side - the ground legs then happen the day before / after, at a time you choose.
function attachTimes(it) {
  const legs = it.legs;
  const fi = legs.map((l, i) => (l.kind === "flight" && l.departs ? i : -1)).filter((i) => i >= 0);
  if (!fi.length) return;
  const first = fi[0];
  const last = fi[fi.length - 1];
  const t = { known: fi.length === legs.filter((l) => l.kind === "flight").length };
  const hotelBefore = legs.slice(0, first).some((l) => l.kind === "hotel");
  if (!hotelBefore) {
    const before = legs.slice(0, first);
    const mins = before.reduce((s, l) => s + l.minutes, 0) + before.filter((l) => ["rail", "bus", "ferry"].includes(l.kind)).length * RIDE_BUFFER_MIN;
    t.leaveBy = fmtClock(parseClock(legs[first].departs) - mins);
  }
  const hotelAfter = legs.slice(last + 1).some((l) => l.kind === "hotel");
  if (!hotelAfter) {
    const mins = legs.slice(last + 1).reduce((s, l) => s + l.minutes, 0);
    t.arriveAt = fmtClock(parseClock(legs[last].arrives) + mins);
  }
  it.times = t;
  // a hotel after landing is booked for the night you actually land
  legs.forEach((l, i) => {
    if (l.kind === "hotel" && l.phase === "post") {
      const f = legs.slice(0, i).reverse().find((x) => x.kind === "flight" && x.arrives);
      if (f) l.checkIn = dayOf(f.arrives);
    }
  });
}

// More than one traveller: turn per-person estimates into the party's cost. Live flight fares were already
// priced for every seat by the provider. A taxi or a hotel room is shared (4 to a car, 2 to a room);
// coaches, trains, taxes and estimated flights are per person.
function partyScale(it, opts) {
  const n = opts.travellers; // seats on the long flight and everything before the second flight
  const m = opts.hopTravellers; // seats on the stopover's second flight and everything after it
  const lastFlight = it.legs.map((l, i) => (l.kind === "flight" ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
  const hopIdx = it.legs.findIndex((l) => l.kind === "flight" && l.side === "post");
  const factor = (l, i) => {
    const after = hopIdx >= 0 && i >= hopIdx; // from the second flight onwards the whole group travels
    const p = after ? m : n;
    if (l.kind === "flight") return l.source === "live" ? 1 : p;
    if (l.kind === "tax") return String(l.forFlight || "").startsWith("post:") ? m : n;
    if (l.kind === "hotel") return l.source === "free" ? 1 : Math.ceil(n / 2);
    if (l.kind === "rail" || l.kind === "bus" || l.kind === "ferry") return p;
    if (l.kind === "ground") return l.xfer ? n : Math.ceil(p / 4);
    return 1;
  };
  it.legs = it.legs.map((l, i) => {
    const k = factor(l, i);
    return k === 1 || !l.cost ? l : { ...l, cost: round2(l.cost * k) };
  });
  attachPoints(it, { date: opts.date });
  finish(it, opts);
}

async function refineFlights(itineraries, opts, ctx, deps, live) {
  // An area (Europe, Italy) has dozens of airports: price a bounded number of the most promising trips, not all,
  // and keep the sweeps of short side-trips narrow too (each hub looked at is another paid search).
  const regionSearch = !!(opts.origin?.region || opts.destination?.region);
  const fullCov = COVERAGE[opts.breadth] || COVERAGE.all;
  const cov = regionSearch ? { ...fullCov, hubs: Math.min(fullCov.hubs, 8), hopHubs: Math.min(fullCov.hopHubs, 4), hopStarts: Math.min(fullCov.hopStarts, 3) } : fullCov;
  const K = deps.liveTopK ?? (regionSearch ? REGION_LIVE_TOP : cov.plain);
  const air = itineraries.filter((i) => i.mode === "air").sort((x, y) => x.score - y.score);
  const groups = new Map(); // `${role}@${day}#${round}` -> group
  // With `spill`, a full group overflows into another request (8 airports per search) - used for
  // the hub sweep, where covering more airports is the point and the number of hubs is the budget.
  const groupOf = (f, round = 1, name = f.side, spill = false) => {
    const base = `${name}@${f.date}#${round}`;
    for (let n = 0; ; n++) {
      const k = n ? `${base}~${n}` : base;
      let g = groups.get(k);
      if (!g) {
        g = newGroup(name, f.date, round, n);
        groups.set(k, g);
        return g;
      }
      if (!spill || groupFits(g, f)) return g;
    }
  };
  const today = new Date().toISOString().slice(0, 10);
  const flightsOf = (it) => it.legs.filter((l) => l.kind === "flight");
  // Flights AFTER the long one wait for a second round: they are dated from when the long
  // flight really lands (an eastbound overnight flight lands the next day). Short flights
  // BEFORE the long one also wait: real fares, not our estimate model, decide which hubs get
  // one priced (below).
  const deferred = [];
  const tryAdd = (it, force) => {
    const flights = flightsOf(it);
    const now = flights.filter((f) => f.side !== "post" && f.side !== "pre");
    // a flight "the day before" can't be priced when that day is already past
    if (!force && now.some((f) => f.date && f.date < today)) return false;
    if (!force && !cov.spill && !now.every((f) => groupFits(groupOf(f), f))) return false;
    // with full coverage a full request simply overflows into another (8 airports per search)
    for (const f of now) groupAdd(groupOf(f, 1, f.side, cov.spill), f);
    for (const f of flights) if (f.side === "post") deferred.push(f);
    return true;
  };

  // 1. The direct baseline always goes first, so the comparison is apples to apples.
  let chosen = 0;
  const base = pickBaseline(air, opts);
  if (base && tryAdd(base, true)) chosen++;

  // 2. Plain trips (a taxi/train to one airport, one flight), best-estimate first.
  //    Small airports often have no service on a route, so they get at most 2 slots.
  let candidates = dedupe(air);
  if (regionSearch) {
    // every airport of the area gets looked at once (its best way there) before any gets a second look
    const areaEnd = (it) => (opts.destination?.region ? it.landing : it.jumpOff);
    // ...and so does every MAJOR airport on the other side (Chicago, Cincinnati, Toronto...): a long taxi to a
    // far gateway makes it rank low on estimated cost, but it is where many of the real flights are, and the
    // limited number of trips priced must not all go to the nearest few airports.
    const otherEnd = (it) => (opts.destination?.region ? it.jumpOff : it.landing);
    const seenEnds = new Set();
    const seenOther = new Set();
    const firstLook = [];
    const gateways = [];
    const secondLook = [];
    for (const it of candidates) {
      const id = areaEnd(it).id;
      const o = otherEnd(it);
      if (!seenEnds.has(id)) { seenEnds.add(id); firstLook.push(it); if (o.tier <= 1) seenOther.add(o.id); }
      else if (o.tier <= 1 && !seenOther.has(o.id)) { seenOther.add(o.id); gateways.push(it); }
      else secondLook.push(it);
    }
    candidates = [...firstLook, ...gateways, ...secondLook];
  }
  const isSmall = (it) => [it.jumpOff, it.landing, it.pre.pos?.from, it.post.pos?.from].some((h) => h && h.tier === 3);
  let smallPairs = 0;
  const smallAirports = new Set();
  for (const it of candidates) {
    if (chosen >= K + 1) break;
    if (it.pre.pos || it.post.pos) continue;
    if (cov.spill) {
      // every airport, except that tier-3 fields (rarely any service) share one batch's worth
      const smalls = [it.jumpOff, it.landing].filter((h) => h.tier === 3).map((h) => h.id);
      if (smalls.length && [...smalls, ...smallAirports].filter((v, i, a) => a.indexOf(v) === i).length > SMALL_AIRPORTS_PRICED) continue;
      smalls.forEach((s) => smallAirports.add(s));
    } else if (isSmall(it) && smallPairs >= 2) continue;
    if (tryAdd(it, false)) {
      chosen++;
      if (isSmall(it)) smallPairs++;
    }
  }

  // 3. Repositioning flights BEFORE the long one. The estimate model cannot know which hub has a
  //    cheap long-haul fare (or a budget airline to it), so it is only used to order a sweep:
  //      round 1: price the LONG flight from the hubs (8 hubs per search; 16 standard, 48 wide)
  //      round 2: price the short hop to the hubs whose real long-haul fare is lowest
  //    So an airport like Geneva is looked at because it is a gateway, not because a model liked it.
  const hopped = candidates.filter((i) => (i.pre.pos || i.post.pos) && !isSmall(i));
  const preHops = hopped.filter((i) => i.pre.pos);
  const hubScore = new Map(); // hubId -> best estimated score (only used to order the sweep)
  for (const it of preHops) {
    const id = it.pre.end.id;
    if (!hubScore.has(id) || it.score < hubScore.get(id)) hubScore.set(id, it.score);
  }
  const sweepHubs = new Set([...hubScore.entries()].sort((a, b) => a[1] - b[1]).slice(0, cov.hubs).map(([id]) => id));
  for (const it of preHops) {
    if (!sweepHubs.has(it.pre.end.id)) continue;
    const f = it.legs.find((l) => l.kind === "flight" && l.role === "main");
    groupAdd(groupOf(f, 1, "hubmain", true), f);
  }

  // 3b. STOPOVER: a flight AFTER the long one (opt-in). Same method as before the long flight:
  //      round 1: price the LONG flight to every gateway hub (London is looked at because it is a
  //               gateway, not because a model liked it)
  //      round 2: price the short flight on to the destination from the hubs whose real fare is lowest
  //    The long flight is priced from the few airports nearest the origin (JFK/LGA/EWR for New York);
  //    other airports further away still get their direct flight, they just don't get a stopover sweep.
  const postHops = hopped.filter((i) => i.post.pos);
  const originOrder = new Map(); // airport id -> ground minutes from the origin (nearest first)
  for (const it of candidates) {
    if (it.pre.pos || it.pre.end.tier === 3) continue;
    if (!originOrder.has(it.pre.end.id) || it.pre.minutes < originOrder.get(it.pre.end.id)) originOrder.set(it.pre.end.id, it.pre.minutes);
  }
  const stopOrigins = new Set([...originOrder.entries()].sort((a, b) => a[1] - b[1]).slice(0, cov.stopOrigins).map(([id]) => id));
  const stopHubScore = new Map(); // hub id -> best estimated score (only orders the sweep when it is capped)
  for (const it of postHops) {
    if (!stopOrigins.has(it.pre.end.id)) continue;
    const id = it.post.end.id;
    if (!stopHubScore.has(id) || it.score < stopHubScore.get(id)) stopHubScore.set(id, it.score);
  }
  const stopHubs = new Set([...stopHubScore.entries()].sort((a, b) => a[1] - b[1]).slice(0, cov.stopHubs).map(([id]) => id));
  for (const it of postHops) {
    if (!stopOrigins.has(it.pre.end.id) || !stopHubs.has(it.post.end.id)) continue;
    const f = it.legs.find((l) => l.kind === "flight" && l.role === "main");
    groupAdd(groupOf(f, 1, "hubmain", true), f);
  }

  const byKey = new Map();
  const done = new Set();
  let mainPriced = 0;
  const priceGroups = () =>
    Promise.all(
      [...groups.entries()]
        .filter(([k, g]) => g.pairs.size && !done.has(k))
        .map(async ([k, g]) => {
          done.add(k);
          live.requested += g.pairs.size;
          live.calls++;
          try {
            // `group` lets the caller tune cost: only the main flight is worth gap-fill lookups
            // One lookup per class asked for (a lie-flat seat prices business AND first), merged per pair.
            let rows = [];
            for (const cabin of opts.cabins) {
              const part = await deps.livePrices([...g.pairs.values()], g.date || ctx.date, { group: g.name, round: g.round, batch: g.batch, bags: cabinBags(opts), travellers: g.name === "post" ? opts.hopTravellers : opts.travellers, minFlightHours: g.name === "main" || g.name === "hubmain" ? opts.minFlightHours : 0, cabin });
              rows = rows.concat((part || []).map((r) => (r && Number.isFinite(r.fare) ? tagCabin(r, cabin) : r)));
            }
            const got = new Set((rows || []).filter((r) => Number.isFinite(r?.fare)).map((r) => `${r.from}-${r.to}`));
            for (const p of g.pairs.values()) if (!got.has(`${p.from}-${p.to}`)) live.unpriced.push(`${p.from}>${p.to}`);
            for (const r of rows || []) {
              if (!Number.isFinite(r?.fare)) continue;
              const key = `${g.date}|${r.from}-${r.to}`;
              byKey.set(key, byKey.has(key) ? mergeQuotes(byKey.get(key), r) : r);
              live.priced++;
              if (g.name === "main" || g.name === "hubmain") mainPriced++; // any real long-haul quote shows the provider is working
            }
          } catch (e) {
            live.error = live.error || e?.message || String(e);
          }
        })
    );

  await priceGroups(); // round 1: the long flights and anything BEFORE them
  if (!mainPriced) return; // nothing trustworthy: stay on estimates (and say so)
  live.active = true;

  // Round 1b: COVERAGE. One search over many airports on each side returns only the best itineraries Google
  // lists for the WHOLE grid, so airports that don't rank in that list come back empty - often the very
  // alternatives worth a look (Cincinnati, Toronto, Chicago when the first list is all Detroit). Every airport
  // of the long flight that got no real quote is asked about on its own, up to a cap, so none is skipped
  // silently. (One lookup per class asked for, so a lie-flat search covers fewer airports.)
  const coverCap = Math.floor((deps.coverMax ?? COVER_MAX_CALLS) / opts.cabins.length);
  const covered = new Set();
  let coverCalls = 0;
  let coverSkipped = 0; // airports still unpriced because the follow-up limit was reached
  // All the long-flight searches of one day, together (an area search splits its airports into several).
  const mainDays = new Map();
  for (const g of groups.values()) {
    if (g.name !== "main" || g.round !== 1 || !g.pairs.size) continue;
    const d = mainDays.get(g.date) || { g, pairs: new Map() };
    for (const [k, p] of g.pairs) d.pairs.set(k, p);
    mainDays.set(g.date, d);
  }
  const tierOf = new Map(ctx.airports.map((a) => [a.code, a.tier ?? 3]));
  const tier = (code) => tierOf.get(code) ?? 3;
  for (const { g, pairs: dayPairs } of mainDays.values()) {
    const date = g.date || ctx.date;
    const all = [...dayPairs.values()];
    const hasQuote = (p) => byKey.has(`${g.date}|${p.from}-${p.to}`);
    const expectedOf = (from, to) => dayPairs.get(`${from}-${to}`)?.expected;
    const uniq = (side) => [...new Set(all.map((p) => p[side]))];
    const lacks = (side) => uniq(side).filter((code) => !all.some((p) => p[side] === code && hasQuote(p)));
    // the best partners to ask an uncovered airport about: the major airports on the other side (8 at most)
    // (major airports first, and among those the ones that already showed real flights in this search)
    const proven = (side, code) => all.filter((p) => p[side] === code && hasQuote(p)).length;
    const partners = (side) => uniq(side).sort((a, b) => tier(a) - tier(b) || proven(side, b) - proven(side, a) || majorRank(a) - majorRank(b)).slice(0, 8);
    const origins = partners("from");
    const dests = partners("to");
    const jobs = [
      ...lacks("to").map((c) => ({ code: c, pairs: origins.map((f) => ({ from: f, to: c, expected: expectedOf(f, c) })).filter((p) => p.from !== p.to) })),
      ...lacks("from").map((c) => ({ code: c, pairs: dests.map((t) => ({ from: c, to: t, expected: expectedOf(c, t) })).filter((p) => p.from !== p.to) })),
    ].sort((a, b) => tier(a.code) - tier(b.code)); // major airports first; tiny fields only if the cap allows
    for (const { pairs } of jobs) {
      // an earlier follow-up may already have covered this airport (a pair covers both its ends)
      if (pairs.some(hasQuote)) continue;
      if (coverCalls >= coverCap) { coverSkipped++; continue; }
      coverCalls++;
      live.requested += pairs.length;
      live.calls++;
      try {
        let rows = [];
        for (const cabin of opts.cabins) {
          const part = await deps.livePrices(pairs, date, { group: "main", round: 1, batch: g.batch, cover: true, bags: cabinBags(opts), travellers: opts.travellers, minFlightHours: opts.minFlightHours, cabin });
          rows = rows.concat((part || []).map((r) => (r && Number.isFinite(r.fare) ? tagCabin(r, cabin) : r)));
        }
        for (const r of rows) {
          if (!Number.isFinite(r?.fare)) continue;
          const key = `${g.date}|${r.from}-${r.to}`;
          byKey.set(key, byKey.has(key) ? mergeQuotes(byKey.get(key), r) : r);
          live.priced++;
          mainPriced++;
          covered.add(`${r.from}>${r.to}`);
        }
      } catch (e) {
        live.error = live.error || e?.message || String(e);
        break;
      }
    }
  }
  live.coverCap = coverCap;
  live.coverSkipped = coverSkipped;
  if (coverCalls) {
    live.coverCalls = coverCalls;
    live.unpriced = live.unpriced.filter((s) => !covered.has(s));
  }

  // Round 2: flights after the long one, now that we know which day it lands.
  for (const it of itineraries) {
    if (it.mode !== "air" || !it.post.pos) continue;
    const main = it.legs.find((l) => l.kind === "flight" && l.role === "main");
    const q = byKey.get(`${main.date}|${main.fromCode}-${main.toCode}`);
    const landed = q?.arrives ? dayOf(q.arrives) : main.date;
    if (!landed) continue;
    for (const l of it.legs) {
      if (l.kind === "flight" && l.side === "post") l.date = it.post.hotel ? addDays(landed, 1) : landed;
      if (l.kind === "hotel" && l.phase === "post") l.checkIn = landed;
    }
  }
  for (const f of deferred) if (!(f.date && f.date < today) && groupFits(groupOf(f, 2), f)) groupAdd(groupOf(f, 2), f);
  // ...the short flight on to the destination, from each stopover hub whose REAL long-haul fare is
  // lowest (a hub with no real flight from the origin is never offered)...
  const postFare = new Map(); // hub id -> cheapest real fare to it
  for (const it of postHops) {
    const f = it.legs.find((l) => l.kind === "flight" && l.role === "main");
    const q = byKey.get(`${f.date}|${f.fromCode}-${f.toCode}`);
    if (q && (!postFare.has(it.post.end.id) || q.fare < postFare.get(it.post.end.id))) postFare.set(it.post.end.id, q.fare);
  }
  const bestStopHubs = new Set([...postFare.entries()].sort((a, b) => a[1] - b[1]).slice(0, cov.stopHops).map(([id]) => id));
  const destOrder = new Map(); // airport near the destination -> ground minutes to it
  for (const it of postHops) {
    const m = it.post.base.reduce((s, l) => s + l.minutes, 0);
    if (!destOrder.has(it.post.pos.from.id) || m < destOrder.get(it.post.pos.from.id)) destOrder.set(it.post.pos.from.id, m);
  }
  const bestDest = new Set([...destOrder.entries()].sort((a, b) => a[1] - b[1]).slice(0, cov.hopStarts).map(([id]) => id));
  for (const it of postHops) {
    if (!bestStopHubs.has(it.post.end.id) || !bestDest.has(it.post.pos.from.id)) continue;
    const main = it.legs.find((l) => l.kind === "flight" && l.role === "main");
    if (!byKey.has(`${main.date}|${main.fromCode}-${main.toCode}`)) continue; // no real long flight to this hub from here
    const hop = it.legs.find((l) => l.kind === "flight" && l.side === "post");
    if (hop.date && hop.date < today) continue;
    groupAdd(groupOf(hop, 2, "post", true), hop);
  }
  // ...and the short flight to each hub whose REAL long-haul fare is lowest. (A hub with no real
  // long-haul flight is never offered, so nothing like Shannon to Newark can appear.)
  const hubFare = new Map(); // hubId -> cheapest real long-haul fare found from it
  for (const it of preHops) {
    const f = it.legs.find((l) => l.kind === "flight" && l.role === "main");
    const q = byKey.get(`${f.date}|${f.fromCode}-${f.toCode}`);
    if (q && (!hubFare.has(it.pre.end.id) || q.fare < hubFare.get(it.pre.end.id))) hubFare.set(it.pre.end.id, q.fare);
  }
  const bestHubs = new Set([...hubFare.entries()].sort((a, b) => a[1] - b[1]).slice(0, cov.hopHubs).map(([id]) => id));
  const startOrder = new Map(); // starting airport -> its ground minutes (nearest first)
  for (const it of preHops) {
    const m = it.pre.base.reduce((s, l) => s + l.minutes, 0);
    if (!startOrder.has(it.pre.pos.from.id) || m < startOrder.get(it.pre.pos.from.id)) startOrder.set(it.pre.pos.from.id, m);
  }
  const bestStarts = new Set([...startOrder.entries()].sort((a, b) => a[1] - b[1]).slice(0, cov.hopStarts).map(([id]) => id));
  for (const it of preHops) {
    if (!bestHubs.has(it.pre.end.id) || !bestStarts.has(it.pre.pos.from.id)) continue;
    const hop = it.legs.find((l) => l.kind === "flight" && l.side === "pre");
    if (hop.date && hop.date < today) continue; // "the day before" is already past
    if (cov.spill || groupFits(groupOf(hop, 2), hop)) groupAdd(groupOf(hop, 2, "pre", cov.spill), hop);
  }
  await priceGroups();

  // Real quotes can show a trip is impossible (the hop lands after the long flight leaves,
  // on every option we were sent). Those are removed, not listed.
  const kept = [];
  for (const it of itineraries) {
    if (it.mode !== "air") { kept.push(it); continue; }
    const next = applyQuotes(it, byKey, opts, ctx);
    if (next === "stops") {
      live.droppedByStops++;
      // Kept aside: if NOTHING keeps to the stop limit, these (same real fares, stops allowed) are what we show.
      const relaxed = applyQuotes(it, byKey, { ...opts, maxLayovers: Infinity }, ctx);
      if (relaxed && relaxed !== "stops" && relaxed !== "length") live.relaxedByStops.push(relaxed);
    } else if (next === "seat") {
      live.droppedBySeat++;
    } else if (next === "length") {
      live.droppedByLength++;
      const main = it.legs.find((l) => l.kind === "flight" && l.role === "main");
      const q = main && byKey.get(`${main.date || ""}|${main.fromCode}-${main.toCode}`);
      for (const o of q ? quoteOptions(q) : []) if (Number.isFinite(o.minutes)) live.longestMainMinutes = Math.max(live.longestMainMinutes || 0, longestFlightMinutes(o));
    } else if (next) kept.push(next);
    else {
      live.rejectedByTimetable++;
      if (live.dropped.length < 60) live.dropped.push(it.route.join(">"));
    }
  }
  itineraries.splice(0, itineraries.length, ...kept);
}

// The night a hotel leg is for: set when the trip is built (and corrected once the real
// landing time is known), defaulting to the travel date's neighbours.
const hotelDate = (leg, ctx) => leg.checkIn || (leg.phase === "pre" ? addDays(ctx.date, -1) : ctx.date);
const hotelKey = (leg, ctx) => `${leg.hubId}|${leg.phase}|${hotelDate(leg, ctx)}`;

// Live hotel rates for the few overnight options that matter, applied to every
// itinerary that uses the same hub/side so numbers stay consistent.
async function refineHotels(itineraries, opts, ctx, deps, live) {
  if (!ctx.date) return;
  const N = deps.liveHotelTop ?? 3; // each lookup costs a search
  const pool = (live.active ? itineraries.filter(isVerified) : itineraries)
    .filter((i) => i.hotelNights > 0)
    .sort((x, y) => x.score - y.score);

  const lookups = new Map();
  for (const it of dedupe(pool).slice(0, N)) {
    for (const leg of it.legs) if (leg.kind === "hotel" && leg.source !== "free") lookups.set(hotelKey(leg, ctx), leg);
  }
  const rates = new Map();
  await Promise.all(
    [...lookups.entries()].map(async ([key, leg]) => {
      try {
        const checkIn = hotelDate(leg, ctx);
        const r = await deps.liveHotel(ctx.hubsById.get(leg.hubId), checkIn, addDays(checkIn, 1));
        if (r && Number.isFinite(r.nightly) && r.nightly > 0) rates.set(key, r);
      } catch {
        /* a failed hotel lookup just leaves the estimate in place */
      }
    })
  );
  live.hotelsPriced = rates.size;
  if (!rates.size) return;

  for (const it of itineraries) {
    let changed = false;
    for (const leg of it.legs) {
      const r = leg.kind === "hotel" && leg.source !== "free" ? rates.get(hotelKey(leg, ctx)) : null;
      if (r) {
        leg.cost = Math.round(r.nightly);
        leg.source = "live";
        leg.note = r.name ? `Typical cheaper room: ${r.name}` : undefined;
        changed = true;
      }
    }
    if (changed) finish(it, opts);
  }
}

// ---- diagnostics + selection ------------------------------------------------------------------------
function countHubs(point, windowMin, opts, ctx) {
  if (point.region) return regionAirports(ctx, point.region).length;
  const wanted = new Set(opts.modes);
  return ctx.hubs.filter(
    (h) => wanted.has(h.type) && (groundLeg(point, h, { ownCar: ctx.ownCar, noRoadBorder: ctx.noRoadBorder }).minutes <= windowMin || (h.type === "air" && h.tier <= 2 && haversineKm(point, h) <= METRO_KM))
  ).length;
}

function warn(itineraries, opts, ctx, origin, destination, preWindow, postWindow, live) {
  const out = [];
  if (live.error && live.active) out.push(`The live search stopped early (${live.error}), so only ${live.priced} airport pair${live.priced === 1 ? "" : "s"} ${live.priced === 1 ? "was" : "were"} priced and some airports may be missing from these results.`);
  else if (live.error) out.push(`Live prices were unavailable (${live.error}), so showing estimates instead.`);
  if (opts.seat && !live.active) out.unshift("A lie-flat seat needs live prices: Google's own flight details say which flights have one. The numbers shown are economy estimates.");
  else if (opts.cabin > 1 && !live.active) out.unshift(`${CABIN_NAMES[opts.cabin]} fares need live prices. The numbers shown are economy estimates, not ${CABIN_NAMES[opts.cabin].toLowerCase()} prices.`);
  if (live.active && live.coverSkipped > 0 && !live.error) out.push(`The search stopped looking up airports one by one after ${live.coverCap} follow-up lookups (a limit that protects your live searches), so ${live.coverSkipped} more airport${live.coverSkipped > 1 ? "s were" : " was"} never priced and ${live.coverSkipped > 1 ? "their routes aren't" : "its routes aren't"} shown.`);
  if (opts.seat && live.droppedBySeat) out.push(`${live.droppedBySeat} route${live.droppedBySeat > 1 ? "s were" : " was"} left out because Google doesn't list a lie-flat seat on any of ${live.droppedBySeat > 1 ? "their" : "its"} flights (business and first were both checked).`);
  const limit = opts.maxLayovers === 0 ? "no layovers" : `${opts.maxLayovers} layover${opts.maxLayovers > 1 ? "s" : ""}`;
  if (live.relaxed) {
    const longEnough = opts.minFlightHours > 0 ? ` and with a single flight of at least ${opts.minFlightHours} hours` : "";
    out.unshift(`No flight is both within your stop limit (${limit})${longEnough}, so these are the real flights that meet your other settings, with the stops you ruled out.`);
    if (opts.minFlightHours > 0 && !opts.positioningEnd) out.splice(1, 0, `For a nonstop flight that long, switch on "Check a stopover" to fly into another city first and then on to your destination.`);
  } else if (live.droppedByStops) {
    out.push(`${live.droppedByStops} route${live.droppedByStops > 1 ? "s were" : " was"} left out because ${live.droppedByStops > 1 ? "they have" : "it has"} more than ${limit} (your stop limit).`);
  }
  if (live.droppedByLength) {
    const longest = live.longestMainMinutes ? ` The longest single flight found takes ${hoursMinutes(live.longestMainMinutes)}. Switch off "Only long flights" (now ${opts.minFlightHours} h) in Preferences, or lower its hours, to see them.` : "";
    out.push(`${live.droppedByLength} route${live.droppedByLength > 1 ? "s were" : " was"} left out because no single flight in ${live.droppedByLength > 1 ? "them" : "it"} reaches your ${opts.minFlightHours}-hour minimum (connecting flights are not added together).${longest}`);
    if (!opts.positioningEnd) out.push(`To get a longer flight into another city and then on to your destination, switch on "Check a stopover".`);
  }
  if (live.rejectedByTimetable) out.push(`${live.rejectedByTimetable} route${live.rejectedByTimetable > 1 ? "s were" : " was"} dropped because the real flight times don't connect (for example, the short flight lands after the long one has left).`);
  else if (live.requested > 0 && live.priced === 0) out.push("The live price provider returned no fares for these routes, so showing estimates instead.");
  const a = countHubs(origin, preWindow, opts, ctx);
  const b = countHubs(destination, postWindow, opts, ctx);
  const nearest = (point) =>
    ctx.hubs
      .filter((h) => opts.modes.has(h.type))
      .map((h) => ({ h, m: groundLeg(point, h, { ownCar: ctx.ownCar, noRoadBorder: ctx.noRoadBorder }).minutes }))
      .filter((x) => x.m <= 8 * 60) // beyond ~8h by road (about 800 km) it's just not this area
      .sort((x, y) => x.m - y.m)
      .slice(0, 3)
      .map((x) => `${x.h.name} (${hoursMinutes(x.m)} by road)`)
      .join(", ");
  if (a === 0) out.push(`No departure point within ${opts.beforeHours}h of ${shortName(origin)}. Nearest in the built-in data: ${nearest(origin) || "none (this area isn't covered yet)"}.`);
  if (b === 0) out.push(`No arrival point within ${opts.afterHours}h of ${shortName(destination)}. Nearest in the built-in data: ${nearest(destination) || "none (this area isn't covered yet)"}.`);
  if (a > 0 && b > 0 && itineraries.length === 0) out.push("Departure and arrival points were found, but none are linked by the selected travel modes (flights need an airport at both ends; trains, buses and ferries need stations on a known route).");
  return out;
}

// Direct baseline: best itinerary using only local (<= 90 min) hubs at both
// ends, no hotel, no repositioning flight. Falls back to the closest-hub
// itinerary when nothing local connects.
function pickBaseline(itineraries, opts) {
  // "Local" is about TIME, not method: reaching Heathrow by Heathrow Express is
  // still just leaving from your local hub. (Jump-offs like Paris-via-Eurostar
  // take far longer, so they never qualify.)
  const plain = itineraries.filter((i) => !i.pre.pos && !i.post.pos);
  const local = plain.filter((i) => i.pre.minutes <= LOCAL_MINUTES && i.post.minutes <= LOCAL_MINUTES && !i.pre.needsHotel && !i.post.needsHotel);
  if (local.length) return { ...local.sort((x, y) => x.score - y.score)[0], fallback: false };
  if (plain.length) {
    const nearest = [...plain].sort((x, y) => x.pre.minutes + x.post.minutes - (y.pre.minutes + y.post.minutes) || x.score - y.score)[0];
    return { ...nearest, fallback: true };
  }
  return null;
}

// One entry per distinct journey (route + hotel pattern), best first.
const routeKey = (it) => `${it.mode}|${it.pre.pos?.from.id || ""}>${it.pre.pos?.to.id || ""}|${it.jumpOff.id}|${it.landing.id}|${it.post.pos?.from.id || ""}>${it.post.pos?.to.id || ""}|${it.pre.needsHotel}|${it.post.needsHotel}`;

function dedupe(sorted) {
  const seen = new Set();
  const out = [];
  for (const it of sorted) {
    const key = routeKey(it);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(it);
  }
  return out;
}
