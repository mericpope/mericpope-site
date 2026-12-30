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
export function groundLeg(from, to, { ownCar = false } = {}) {
  const km = haversineKm(from, to);
  if (km < 0.3) {
    return { kind: "ground", from: from.name, to: to.name, km, minutes: 3, cost: 0, source: "estimate", label: "Walk" };
  }
  const ride = rideshareCost(km);
  const drive = ownCarCost(km);
  const useOwn = ownCar && km >= 8 && drive < ride;
  return {
    kind: "ground",
    from: from.name,
    to: to.name,
    km,
    minutes: groundMinutes(km),
    cost: useOwn ? drive : ride,
    source: "estimate",
    label: useOwn ? "Drive (own car)" : "Rideshare / taxi",
  };
}
