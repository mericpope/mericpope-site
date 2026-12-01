// Which points programs can book which airline's flights - so a flight card can say "check these programs"
// instead of leaving you to try every airline.
//
// This is a HAND-KEPT table, not data from a feed, and partner rules change. Two kinds of entry:
//   - a program's OWN airline(s): always bookable there (the program is that airline's)
//   - ALLIANCE partners: a program generally books the members of its alliance (Star Alliance, oneworld,
//     SkyTeam), but not always every member and not on every route - so these are shown as "usually", and the
//     page says to confirm on the program's site.
//   - a few NAMED partnerships outside an alliance that are long-standing.
// Alliance member lists were checked against Wikipedia's current tables (December 2026); see ASOF.
//
// Nothing here is a price or availability: it only says where to look.

export const ASOF = "2026-12";

// 2-letter IATA codes. Star Alliance 25 members (ITA joined 1 Apr 2026; Asiana leaves as it merges into Korean
// Air, set for 17 Dec 2026), oneworld 15 (Philippine Airlines due to join 2027), SkyTeam (KLM added: the
// page's table omitted it).
export const ALLIANCES = {
  star: {
    name: "Star Alliance",
    members: ["A3", "AC", "CA", "AI", "NZ", "NH", "OZ", "OS", "AV", "SN", "CM", "OU", "MS", "ET", "BR", "AZ", "LO", "LH", "SQ", "SA", "LX", "TP", "TG", "TK", "UA"],
  },
  oneworld: {
    name: "oneworld",
    members: ["AS", "AA", "BA", "CX", "FJ", "AY", "IB", "JL", "MH", "WY", "QF", "QR", "AT", "RJ", "UL"],
  },
  skyteam: {
    name: "SkyTeam",
    members: ["AR", "AM", "UX", "AF", "CI", "MU", "DL", "GA", "KQ", "ME", "KE", "SV", "SK", "RO", "VN", "VS", "MF", "KL"],
  },
};

// Airline code -> name, and its own program (a name from PROGRAMS in points.js), when it has one.
export const AIRLINES = {
  DL: ["Delta Air Lines", "Delta SkyMiles"], UA: ["United Airlines", "United MileagePlus"], AA: ["American Airlines", "American AAdvantage"],
  AC: ["Air Canada", "Air Canada Aeroplan"], AS: ["Alaska Airlines", "Alaska Mileage Plan"], B6: ["JetBlue", "JetBlue TrueBlue"],
  WN: ["Southwest Airlines", "Southwest Rapid Rewards"], BA: ["British Airways", "British Airways Avios"], IB: ["Iberia", "Iberia Avios"],
  EI: ["Aer Lingus", "Aer Lingus AerClub"], VS: ["Virgin Atlantic", "Virgin Atlantic Flying Club"], AF: ["Air France", "Air France-KLM Flying Blue"],
  KL: ["KLM", "Air France-KLM Flying Blue"], LH: ["Lufthansa", "Lufthansa Miles & More"], LX: ["Swiss", "Lufthansa Miles & More"],
  OS: ["Austrian", "Lufthansa Miles & More"], SN: ["Brussels Airlines", "Lufthansa Miles & More"], TK: ["Turkish Airlines", "Turkish Miles&Smiles"],
  QR: ["Qatar Airways", "Qatar Privilege Club"], EK: ["Emirates", "Emirates Skywards"], SQ: ["Singapore Airlines", "Singapore KrisFlyer"],
  CX: ["Cathay Pacific", "Cathay Asia Miles"], JL: ["Japan Airlines", "JAL Mileage Bank"], NH: ["ANA", "ANA Mileage Club"],
  KE: ["Korean Air", "Korean Air SkyPass"], QF: ["Qantas", "Qantas Frequent Flyer"], AY: ["Finnair", "Finnair Plus"], TP: ["TAP Air Portugal", "TAP Miles&Go"],
  SK: ["SAS", "SAS EuroBonus"], FI: ["Icelandair", "Icelandair Saga Club"], AV: ["Avianca", "Avianca LifeMiles"], EY: ["Etihad", "Etihad Guest"],
  AM: ["Aeroméxico", "Aeromexico Club Premier"], LO: ["LOT Polish Airlines", "Lufthansa Miles & More"],
  // airlines with no points program worth checking
  FR: ["Ryanair", null], U2: ["easyJet", null], W6: ["Wizz Air", null], N0: ["Norse Atlantic", null], DY: ["Norwegian", null], VY: ["Vueling", null],
};

// Every program: its site, the alliance(s) whose members it generally books, and named extra partners.
// `domains` are the web addresses its award search lives on (the browser extension uses them to name the
// program when you capture a price).
export const PROGRAM_INFO = {
  "Delta SkyMiles": { url: "https://www.delta.com", domains: ["delta.com"], alliances: ["skyteam"], extra: [] },
  "United MileagePlus": { url: "https://www.united.com", domains: ["united.com"], alliances: ["star"], extra: [] },
  "American AAdvantage": { url: "https://www.aa.com", domains: ["aa.com"], alliances: ["oneworld"], extra: ["EY"] },
  "Air Canada Aeroplan": { url: "https://www.aircanada.com", domains: ["aircanada.com"], alliances: ["star"], extra: [] },
  "Alaska Mileage Plan": { url: "https://www.alaskaair.com", domains: ["alaskaair.com"], alliances: ["oneworld"], extra: ["EK"] },
  "JetBlue TrueBlue": { url: "https://www.jetblue.com", domains: ["jetblue.com"], alliances: [], extra: [] },
  "Southwest Rapid Rewards": { url: "https://www.southwest.com", domains: ["southwest.com"], alliances: [], extra: [] },
  "British Airways Avios": { url: "https://www.britishairways.com", domains: ["britishairways.com", "ba.com"], alliances: ["oneworld"], extra: ["IB", "EI"] },
  "Iberia Avios": { url: "https://www.iberia.com", domains: ["iberia.com"], alliances: ["oneworld"], extra: ["BA", "EI", "VY"] },
  "Aer Lingus AerClub": { url: "https://www.aerlingus.com", domains: ["aerlingus.com"], alliances: ["oneworld"], extra: ["BA", "IB"] },
  "Virgin Atlantic Flying Club": { url: "https://www.virginatlantic.com", domains: ["virginatlantic.com"], alliances: ["skyteam"], extra: [] },
  "Air France-KLM Flying Blue": { url: "https://www.flyingblue.com", domains: ["flyingblue.com", "airfrance.com", "klm.com"], alliances: ["skyteam"], extra: [] },
  "Lufthansa Miles & More": { url: "https://www.miles-and-more.com", domains: ["miles-and-more.com", "lufthansa.com"], alliances: ["star"], extra: [] },
  "Turkish Miles&Smiles": { url: "https://www.turkishairlines.com", domains: ["turkishairlines.com"], alliances: ["star"], extra: [] },
  "Qatar Privilege Club": { url: "https://www.qatarairways.com", domains: ["qatarairways.com"], alliances: ["oneworld"], extra: [] },
  "Emirates Skywards": { url: "https://www.emirates.com", domains: ["emirates.com"], alliances: [], extra: [] },
  "Singapore KrisFlyer": { url: "https://www.singaporeair.com", domains: ["singaporeair.com"], alliances: ["star"], extra: [] },
  "Cathay Asia Miles": { url: "https://www.cathaypacific.com", domains: ["cathaypacific.com"], alliances: ["oneworld"], extra: [] },
  "JAL Mileage Bank": { url: "https://www.jal.co.jp/en/", domains: ["jal.co.jp"], alliances: ["oneworld"], extra: [] },
  "ANA Mileage Club": { url: "https://www.ana.co.jp/en/", domains: ["ana.co.jp"], alliances: ["star"], extra: [] },
  "Korean Air SkyPass": { url: "https://www.koreanair.com", domains: ["koreanair.com"], alliances: ["skyteam"], extra: [] },
  "Qantas Frequent Flyer": { url: "https://www.qantas.com", domains: ["qantas.com"], alliances: ["oneworld"], extra: [] },
  "Finnair Plus": { url: "https://www.finnair.com", domains: ["finnair.com"], alliances: ["oneworld"], extra: [] },
  "TAP Miles&Go": { url: "https://www.flytap.com", domains: ["flytap.com"], alliances: ["star"], extra: [] },
  "SAS EuroBonus": { url: "https://www.flysas.com", domains: ["flysas.com"], alliances: ["skyteam"], extra: [] },
  "Icelandair Saga Club": { url: "https://www.icelandair.com", domains: ["icelandair.com"], alliances: [], extra: [] },
  "Avianca LifeMiles": { url: "https://www.lifemiles.com", domains: ["lifemiles.com"], alliances: ["star"], extra: [] },
  "Etihad Guest": { url: "https://www.etihad.com", domains: ["etihad.com"], alliances: [], extra: [] },
  "Aeromexico Club Premier": { url: "https://www.aeromexico.com", domains: ["aeromexico.com"], alliances: ["skyteam"], extra: [] },
};

const allianceOf = (code) => Object.entries(ALLIANCES).filter(([, a]) => a.members.includes(code)).map(([k]) => k);

/** The 2-letter airline code on a flight leg ("UA 962", or "EI 123 + EI 456" for a connection), or null. */
export function airlineCodeOf(leg) {
  const m = /^\s*([A-Z0-9]{2})\s?\d{1,4}/.exec(String(leg?.flightNumber || ""));
  return m ? m[1] : null;
}

/**
 * Where to look for a points price on this airline's flight, own program first.
 * Returns [{ program, url, why, own }] - `why` says it plainly ("Delta's own program", "Star Alliance partner,
 * usually bookable"). Empty when the airline is unknown or has no program to check.
 */
export function programsFor(code) {
  const airline = AIRLINES[code];
  if (!airline) return [];
  const out = [];
  const seen = new Set();
  const add = (program, why, own) => {
    if (!program || seen.has(program) || !PROGRAM_INFO[program]) return;
    seen.add(program);
    out.push({ program, url: PROGRAM_INFO[program].url, why, own });
  };
  add(airline[1], "its own program", true);
  const groups = allianceOf(code);
  for (const [program, info] of Object.entries(PROGRAM_INFO)) {
    const shared = info.alliances.find((a) => groups.includes(a));
    if (shared) add(program, `${ALLIANCES[shared].name} partner, usually bookable`, false);
    else if (info.extra.includes(code)) add(program, "named partner, usually bookable", false);
  }
  return out;
}

/** The airline's display name, or null. */
export const airlineName = (code) => AIRLINES[code]?.[0] ?? null;

/** Which program a web address belongs to ("www.delta.com" -> "Delta SkyMiles"), or null. */
export function programForHost(host) {
  const h = String(host || "").toLowerCase().replace(/^www\./, "");
  for (const [program, info] of Object.entries(PROGRAM_INFO)) {
    if (info.domains.some((d) => h === d || h.endsWith(`.${d}`))) return program;
  }
  return null;
}
