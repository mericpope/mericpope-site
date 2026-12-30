// "Check live prices" links per leg. These open real third-party search pages
// so any price can be checked before booking.
const enc = encodeURIComponent;

// Google Flights reads its search from a small binary message in the `tfs` address parameter (route, date,
// stops, airline, one way). Pointing it there opens the real results for that exact pair; the plain-words `q`
// form is unreliable and often lands on an empty search box.
const varint = (n) => { const out = []; while (n > 127) { out.push((n & 127) | 128); n >>>= 7; } out.push(n); return out; };
const bytes = (s) => [...new TextEncoder().encode(s)];
const field = (num, wire, payload) => [...varint((num << 3) | wire), ...payload];
const text = (num, s) => field(num, 2, [...varint(bytes(s).length), ...bytes(s)]);
const sub = (num, inner) => field(num, 2, [...varint(inner.length), ...inner]);

export function flightsTfs({ from, to, date, nonstop = false, airlineCode = "" }) {
  const airport = (code) => text(2, code);
  const one = [
    ...text(2, date),
    ...(nonstop ? field(5, 0, [0]) : []),
    ...(airlineCode ? text(6, airlineCode) : []),
    ...sub(13, airport(from)),
    ...sub(14, airport(to)),
  ];
  const info = [...sub(3, one), ...field(8, 0, [1]), ...field(9, 0, [1]), ...field(19, 0, [2])];
  let bin = "";
  for (const b of info) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function legLink(leg, date) {
  if (leg.kind === "flight" && leg.fromCode && leg.toCode) {
    // Google can't be pointed at one specific flight, so this opens that day's one-way
    // results for the exact pair (narrowed to the airline and nonstop where known); the
    // flight number and departure time on the step tell you which one to pick.
    const day = leg.date || date;
    if (day && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
      const code = (String(leg.flightNumber || "").match(/^([A-Z0-9]{2})\s?\d/) || [])[1] || "";
      const tfs = flightsTfs({ from: leg.fromCode, to: leg.toCode, date: day, nonstop: leg.stops === 0, airlineCode: code });
      return { href: `https://www.google.com/travel/flights?tfs=${tfs}&hl=en&curr=USD`, text: "Find this flight" };
    }
    const parts = [`Flights from ${leg.fromCode} to ${leg.toCode}`, "one way"];
    return { href: `https://www.google.com/travel/flights?q=${enc(parts.join(" "))}`, text: "Find this flight" };
  }
  if ((leg.kind === "rail" || leg.kind === "bus" || leg.kind === "ferry") && leg.fromCity && leg.toCity) {
    return { href: `https://www.rome2rio.com/map/${enc(leg.fromCity)}/${enc(leg.toCity)}`, text: "Check schedules & fares" };
  }
  if (leg.kind === "hotel" && leg.city) {
    return { href: `https://www.google.com/travel/hotels?q=${enc(`hotels in ${leg.city}`)}`, text: "Check hotel prices" };
  }
  return null;
}
