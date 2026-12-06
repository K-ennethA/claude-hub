// Where a place is: an optional street `address` and coordinates (`lat`, `lng`, decimal degrees)
// on restaurants (food) and places, and "Open in Maps" links built from them.
//
// Privacy: nothing here contacts a map service, and no key is needed. The server only writes
// links (Apple Maps and Google Maps URLs); the owner's browser follows one when the owner taps it.
// Pages show no embedded map, so no tile server learns where the owner goes by opening a page.
import { ToolError } from './tools.js';

const round6 = (n) => Math.round(n * 1e6) / 1e6;

/**
 * { lat, lng } from "37.7749, -122.4194", "37.7749 -122.4194", [37.7749, -122.4194] or { lat, lng }.
 * null for "" / "none" (clear them), undefined when not given; a ToolError when unreadable.
 */
export function parseCoords(v, field = 'coords') {
  if (v === undefined) return undefined;
  if (v === null || (typeof v === 'string' && /^\s*(none|clear)?\s*$/i.test(v))) return null;
  let pair;
  if (Array.isArray(v)) pair = v;
  else if (typeof v === 'object') pair = [v.lat ?? v.latitude, v.lng ?? v.lon ?? v.longitude];
  else pair = String(v).trim().split(/\s*[,;]\s*|\s+/);
  const [lat, lng] = pair.map((x) => (typeof x === 'number' ? x : Number(String(x ?? '').trim())));
  if (pair.length !== 2 || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new ToolError(`${field} must be "latitude, longitude" in decimal degrees, e.g. "37.7749, -122.4194" (got ${JSON.stringify(v)}).`);
  }
  return { lat: round6(lat), lng: round6(lng) };
}

/** A record with coordinates set (or removed, for null) from parseCoords; unchanged for undefined. */
export function withCoords(rec, coords) {
  if (coords === undefined) return rec;
  const out = { ...rec };
  if (coords === null) {
    delete out.lat;
    delete out.lng;
  } else Object.assign(out, coords);
  return out;
}

/** "37.7749,-122.4194" for answers, or undefined. */
export const coordsText = (p) => (typeof p?.lat === 'number' && typeof p?.lng === 'number' ? `${p.lat},${p.lng}` : undefined);

/** Input schemas for the location fields of tools that add or change a place. */
export const ADDRESS_INPUT = { type: 'string', description: 'Street address, from your own knowledge if you know it ("" clears it)' };
export const COORDS_INPUT = {
  type: ['string', 'array'],
  items: { type: 'number' },
  description: 'Coordinates "lat, lng" in decimal degrees, from your own knowledge for a well-known place ("" clears them)',
};

/** Words a map search needs: the name, then the address, else the area, city, region and country. */
export function mapQuery(p) {
  const where = p.address ? [p.address] : [p.area, p.city, p.region, p.country];
  const parts = [p.name, ...where].map((s) => String(s ?? '').trim()).filter(Boolean);
  return [...new Set(parts)].join(', ');
}

/**
 * Links that open a place in Apple Maps and Google Maps (no key needed), or null without a name.
 * Coordinates pin it exactly (Apple keeps the name as the pin's label); else a search for the name
 * and address. The owner's browser follows them only on a tap.
 */
export function mapLinks(p) {
  if (!p?.name) return null;
  const q = encodeURIComponent(mapQuery(p));
  const ll = coordsText(p);
  return {
    apple: ll ? `https://maps.apple.com/?q=${encodeURIComponent(p.name)}&ll=${ll}` : `https://maps.apple.com/?q=${q}`,
    google: ll && !p.address ? `https://www.google.com/maps/search/?api=1&query=${ll}` : `https://www.google.com/maps/search/?api=1&query=${q}`,
  };
}

/** The place a map view groups a record under: its city (else area, region or country). */
export const mapGroup = (p) => String(p.city || p.area || p.region || p.country || '').trim() || 'Somewhere else';
