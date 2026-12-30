// Geometry + ground-transfer model. Pure functions, no DOM, so the same file
// runs in the browser and under `node --test`.

const EARTH_KM = 6371;

export const round2 = (n) => Math.round(n * 100) / 100;

export function haversineKm(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.sqrt(h));
}

// Roads are longer than the crow flies: about 30% on a short hop through town, about 20% on a long run, where
// the road is mostly a straight motorway/interstate (Perrysburg to Cleveland: 149 km as the crow flies, 193 km
// by road).
const roadKm = (km) => km * (km < 100 ? 1.3 : 1.2);

// Door-to-door minutes for a road transfer: blended urban -> highway speed. Long runs go at motorway pace
// (about 100 km/h average, 65-70 mph signs), which is what real drives of 2-5 hours look like: Perrysburg to
// Cincinnati is 3h, to Chicago 4h, to Toronto 4h45. (An earlier flat 70 km/h put Cincinnati at 5.5 hours.)
export function groundMinutes(km) {
  const road = roadKm(km);
  const speed = road < 20 ? 28 : road < 60 ? 45 : road < 120 ? 75 : 100;
  return Math.round((road / speed) * 60) + 5;
}

// The farthest crow-flies distance a road transfer of this many minutes can cover (used to skip far airports).
export const maxStraightKm = (minutes) => minutes * 1.4 + 10;

// Rideshare-style fare: base + distance + time.
export function rideshareCost(km) {
  return round2(2.5 + roadKm(km) * 1.1 + groundMinutes(km) * 0.25);
}

// Own car: fuel + wear only (parking is not modelled).
export function ownCarCost(km) {
  return round2(roadKm(km) * 0.16);
}

// A ground transfer between two points. `from`/`to` need lat/lon/name.
export function groundLeg(from, to, { ownCar = false, noRoadBorder = false } = {}) {
  const km = haversineKm(from, to);
  if (km < 0.3) {
    return { kind: "ground", from: from.name, to: to.name, km, minutes: 3, cost: 0, source: "estimate", label: "Walk" };
  }
  const ride = rideshareCost(km);
  const drive = ownCarCost(km);
  const useOwn = ownCar && km >= 8 && drive < ride;
  const border = borderCrossing(from, to);
  if (border && noRoadBorder) {
    // "no taxi or lift across a border": this road transfer simply is not on offer
    return { kind: "ground", from: from.name, to: to.name, km, minutes: Infinity, cost: Infinity, source: "estimate", label: "Not available (crosses a border)", border, blocked: true };
  }
  const base = useOwn ? "Drive (own car; the driver needs a passport)" : border ? "Cross-border taxi (book ahead; many ride apps won't cross)" : "Rideshare / taxi";
  return {
    kind: "ground",
    from: from.name,
    to: to.name,
    km,
    minutes: groundMinutes(km) + (border ? border.minutes : 0),
    cost: border && !useOwn ? Math.round(ride * CROSS_BORDER_TAXI) : useOwn ? drive : ride, // a licensed cross-border cab costs more than a local fare
    source: "estimate",
    label: border ? `${base}, crossing the ${border.label} border` : base,
    ...(border ? { border } : {}),
  };
}

// ---- borders ------------------------------------------------------------------------------------------
// A road transfer that crosses between two countries (Perrysburg, Ohio to Toronto Pearson) stops at passport
// control: time is added and the traveller is told to bring a passport. Countries with no checks between them
// (the Schengen area and its neighbours that share it, and the UK-Ireland Common Travel Area) add nothing.
export const BORDER_MINUTES = 40;
export const CROSS_BORDER_TAXI = 1.3; // estimate: cross-border cabs charge a premium
const NO_CHECKS = new Set("AT BE BG HR CY CZ DK EE FI FR DE GR HU IS IE IT LV LI LT LU MT NL NO PL PT RO SK SI ES SE CH AD MC SM VA".split(" "));
const COUNTRY = { US: "US", CA: "Canada", MX: "Mexico", GB: "UK", IE: "Ireland", FR: "France", DE: "Germany", CH: "Switzerland", NL: "Netherlands", BE: "Belgium", ES: "Spain", IT: "Italy", AT: "Austria", TR: "Turkey", RS: "Serbia", UA: "Ukraine", MA: "Morocco", TH: "Thailand", CN: "China", HK: "Hong Kong", JP: "Japan", KR: "South Korea", IN: "India", NP: "Nepal", VN: "Vietnam", KH: "Cambodia", LA: "Laos",  MY: "Malaysia", SG: "Singapore", AR: "Argentina", CL: "Chile", BR: "Brazil", UY: "Uruguay", PY: "Paraguay", ZA: "South Africa", NA: "Namibia", BW: "Botswana", ZW: "Zimbabwe", AE: "UAE", OM: "Oman" };
const WORD = (c) => COUNTRY[c] || c;
export function borderCrossing(from, to) {
  const a = String(from?.cc || "").toUpperCase();
  const b = String(to?.cc || "").toUpperCase();
  if (!a || !b || a === b) return null;
  if (NO_CHECKS.has(a) && NO_CHECKS.has(b)) return null; // open borders
  if ((a === "GB" && b === "IE") || (a === "IE" && b === "GB")) return null; // Common Travel Area
  return { from: a, to: b, minutes: BORDER_MINUTES, label: `${WORD(a)}-${WORD(b)}` };
}
