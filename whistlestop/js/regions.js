// Places that are an AREA, not a point: "Europe", "Italy". Flying to Europe means landing at ANY airport in
// Europe, so such a destination (or origin) is a set of airports with no ground leg, instead of one map
// point - the map service's "centre of Europe" is a spot in central Germany, which is not somewhere to fly to.
//
// Three levels of place can be searched: a continent or a country (areas, handled here) and a city or an
// airport (points, handled by places.js as before).

const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();

// ISO country codes per continent. The edges are judgement calls, noted where they matter:
//  - Europe leaves out Russia (no useful service from most origins) and Turkey except Istanbul.
//  - Asia counts Turkey (most of it) and the Middle East.
//  - North America includes Central America and the Caribbean.
export const EUROPE_CCS = [
  "AD", "AL", "AT", "BA", "BE", "BG", "BY", "CH", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GB", "GR", "HR", "HU",
  "IE", "IS", "IT", "LI", "LT", "LU", "LV", "MC", "MD", "ME", "MK", "MT", "NL", "NO", "PL", "PT", "RO", "RS", "SE", "SI", "SK", "SM", "UA", "XK",
];

export const CONTINENTS = [
  { name: "Europe", ccs: EUROPE_CCS, include: ["IST"], aliases: [], lat: 50, lon: 10 },
  {
    name: "Asia", aliases: [], lat: 34, lon: 100, include: [],
    ccs: ["AE", "AF", "AM", "AZ", "BD", "BH", "BN", "BT", "CN", "GE", "HK", "ID", "IL", "IN", "IQ", "IR", "JO", "JP", "KG", "KH", "KR", "KW", "KZ", "LA", "LB", "LK", "MM", "MN", "MO", "MV", "MY", "NP", "OM", "PH", "PK", "PS", "QA", "SA", "SG", "SY", "TH", "TJ", "TM", "TR", "TW", "UZ", "VN", "YE"],
  },
  {
    name: "Africa", aliases: [], lat: 2, lon: 20, include: [],
    ccs: ["AO", "BF", "BI", "BJ", "BW", "CD", "CF", "CG", "CI", "CM", "CV", "DJ", "DZ", "EG", "ER", "ET", "GA", "GH", "GM", "GN", "GQ", "GW", "KE", "KM", "LR", "LS", "LY", "MA", "MG", "ML", "MR", "MU", "MW", "MZ", "NA", "NE", "NG", "RE", "RW", "SC", "SD", "SL", "SN", "SO", "SS", "ST", "SZ", "TD", "TG", "TN", "TZ", "UG", "ZA", "ZM", "ZW"],
  },
  {
    name: "North America", aliases: ["northamerica", "central america", "caribbean"], lat: 45, lon: -100, include: [],
    ccs: ["US", "CA", "MX", "GT", "BZ", "SV", "HN", "NI", "CR", "PA", "CU", "JM", "HT", "DO", "BS", "BB", "TT", "PR", "AG", "AW", "CW", "DM", "GD", "KN", "LC", "VC", "KY", "BM", "VI"],
  },
  { name: "South America", ccs: ["AR", "BO", "BR", "CL", "CO", "EC", "GY", "PE", "PY", "SR", "UY", "VE", "GF"], aliases: ["southamerica", "latin america"], lat: -15, lon: -60, include: [] },
  { name: "Oceania", ccs: ["AU", "NZ", "FJ", "PG", "NC", "PF", "WS", "TO", "VU", "SB", "CK", "GU"], aliases: ["australasia", "pacific"], lat: -25, lon: 135, include: [] },
];

const regionOf = (c) => ({ name: c.name, ccs: c.ccs, include: c.include || [] });
const continentByName = (name) => {
  const n = norm(name);
  return CONTINENTS.find((c) => norm(c.name) === n || c.aliases.includes(n)) || null;
};

// The area a map result stands for, or null for an ordinary place. `p` is a Photon `properties` object.
export function regionFor(p) {
  if (!p) return null;
  const isContinent = p.osm_value === "continent" || p.type === "continent";
  if (isContinent) {
    const c = continentByName(p.name);
    return c ? regionOf(c) : null;
  }
  const isCountry = p.type === "country" || p.osm_value === "country";
  if (isCountry && p.countrycode) return { name: p.name || p.country, ccs: [String(p.countrycode).toUpperCase()], include: [] };
  return null;
}

// Continent suggestions for the From/To boxes, instant and offline: typing "eur" or "north am" offers
// "Anywhere in Europe" / "North America" without waiting for the map service.
export function suggestContinents(query) {
  const q = norm(query);
  if (q.length < 3) return [];
  return CONTINENTS.filter((c) => norm(c.name).startsWith(q) || c.aliases.some((a) => a.startsWith(q))).map((c) => ({
    label: c.name,
    sub: `Anywhere in ${c.name}`,
    kind: "place",
    lat: c.lat,
    lon: c.lon,
    cc: null,
    broad: true,
    region: regionOf(c),
  }));
}

// A usable region object, or null (it came out of storage or the page, so check it).
export function cleanRegion(r) {
  if (!r || !Array.isArray(r.ccs) || !r.ccs.length) return null;
  const ccs = r.ccs.map((c) => String(c).toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
  if (!ccs.length) return null;
  return {
    name: String(r.name || "this region"),
    ccs,
    include: Array.isArray(r.include) ? r.include.map((c) => String(c).toUpperCase()).filter((c) => /^[A-Z]{3}$/.test(c)) : [],
  };
}
