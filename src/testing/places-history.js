// Three years of places for the test history (src/testing/history.js): parks, trails, beaches,
// cafés and venues near home (made-up names in a made-up city), a weekend in Portland, the Tokyo
// trip, national parks and cities, and a want-to-go list. Records are shaped as the places tools
// write them (running totals on the place, `parent` on visits). Its own random numbers, so the
// rest of the history stays the same; deterministic.
import { matchPerson, loadPeople } from '../core/people.js';

const HOME = { city: 'Bayview', region: 'California', country: 'USA' };
const LOCAL = {
  park: ['Park', 'Gardens', 'Commons'],
  beach: ['Beach', 'Cove'],
  trail: ['Trail', 'Loop', 'Ridge Trail'],
  cafe: ['Coffee', 'Roasters'],
  bar: ['Tap House', 'Brewing'],
  museum: ['Museum of Art', 'Science Center', 'History Museum'],
  venue: ['Amphitheater', 'Ballpark', 'Theater'],
  zoo: ['Zoo', 'Aquarium'],
  shop: ['Books', 'Market'],
};
const WORDS = ['Cedar', 'Maple', 'Harbor', 'Sunset', 'Mission', 'Lighthouse', 'Juniper', 'Bluff', 'Canyon', 'Ridge', 'Willow', 'Otter', 'Pelican', 'Granite', 'Fern', 'Driftwood', 'Heron', 'Laurel', 'Seaside', 'Summit'];
const PORTLAND = [['Forest Park', 'park'], ['Powell\'s City of Books', 'shop', 9], ['Multnomah Falls', 'nature', 8], ['Portland Japanese Garden', 'park', 9], ['Pittock Mansion', 'landmark', 7], ['Washington Park', 'park']];
const TOKYO = [['Senso-ji', 'landmark', 9], ['Meiji Jingu', 'landmark', 8], ['teamLab Planets', 'museum', 10], ['Shibuya Crossing', 'landmark', 7], ['Tokyo National Museum', 'museum', 8], ['Ueno Park', 'park', 7], ['Tokyo Skytree', 'landmark', 8], ['Shinjuku Gyoen', 'park', 9]];
const NATIONAL_PARKS = [['Yosemite', 'California'], ['Joshua Tree', 'California'], ['Zion', 'Utah'], ['Arches', 'Utah'], ['Bryce Canyon', 'Utah'], ['Grand Canyon', 'Arizona'], ['Death Valley', 'California'], ['Sequoia', 'California'], ['Olympic', 'Washington'], ['Mount Rainier', 'Washington'], ['Crater Lake', 'Oregon'], ['Redwood', 'California'], ['Yellowstone', 'Wyoming'], ['Glacier', 'Montana'], ['Grand Teton', 'Wyoming'], ['Acadia', 'Maine'], ['Rocky Mountain', 'Colorado'], ['Great Smoky Mountains', 'Tennessee'], ['Denali', 'Alaska'], ['Everglades', 'Florida']];
const CITIES = [['Paris', 'France'], ['London', 'United Kingdom'], ['Rome', 'Italy'], ['Barcelona', 'Spain'], ['Mexico City', 'Mexico'], ['Kyoto', 'Japan'], ['Seoul', 'South Korea'], ['Vancouver', 'Canada'], ['Chicago', 'USA'], ['New Orleans', 'USA'], ['Lisbon', 'Portugal'], ['Amsterdam', 'Netherlands'], ['Istanbul', 'Turkey'], ['Reykjavik', 'Iceland'], ['Buenos Aires', 'Argentina'], ['Cape Town', 'South Africa']];
const LISBON = [['Belém Tower', 'landmark'], ['Jerónimos Monastery', 'landmark'], ['LX Factory', 'shop']];
const FRIENDS = ['Sam', 'Alex', 'Jordan', 'Priya', 'Mom'];
const NOTES = ['great sunset', 'crowded on the weekend', 'parking was easy', 'go early', 'bring a jacket', 'kids loved it', 'free on Tuesdays', 'saw a seal'];

export function placesHistory(start, end) {
  let st = 7654321;
  const rnd = () => {
    st = (st * 1103515245 + 12345) & 0x7fffffff;
    return st / 0x7fffffff;
  };
  const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const chance = (p) => rnd() < p;
  let n = 0;
  const id = (p) => `${p}${(++n).toString(36).padStart(5, '0')}seed`;
  const addDays = (d, k) => new Date(Date.parse(`${d}T00:00:00Z`) + k * 86400000).toISOString().slice(0, 10);
  const someDay = (from = start, to = end) => addDays(from, ri(0, Math.round((Date.parse(to) - Date.parse(from)) / 86400000)));

  const places = [];
  const visits = [];
  const withNames = new Map(); // visit id -> names
  const trips = { tr_tokyo: [], 'tr_portland-weekend': [], tr_lisbon: [] };
  const place = (name, category, where, status, extra = {}) => {
    const p = { id: id('pc_'), type: 'place', name, category, ...where, status, tags: [], added_date: extra.added || someDay(start, addDays(start, 200)), ...extra.fields };
    places.push(p);
    return p;
  };
  const visit = (p, date, rating) => {
    const v = { id: id('pv_'), type: 'visit', date, parent: p.id };
    if (rating !== undefined) v.rating = rating;
    if (chance(0.15)) v.notes = pick(NOTES);
    if (chance(0.3)) withNames.set(v.id, [pick(FRIENDS), ...(chance(0.3) ? [pick(FRIENDS)] : [])]);
    visits.push(v);
    return v;
  };

  // Near home: a few favourites visited often, most a handful of times.
  const used = new Set();
  for (const [category, nouns] of Object.entries(LOCAL)) {
    for (let i = 0; i < 5; i++) {
      let name;
      do name = `${pick(WORDS)} ${pick(nouns)}`; while (used.has(name));
      used.add(name);
      const p = place(name, category, { area: pick(['Old Town', 'Harborside', 'North End', 'Eastlake']), ...HOME }, 'been');
      const count = i === 0 ? ri(25, 45) : ri(1, 8);
      const base = ri(5, 9);
      for (let k = 0; k < count; k++) visit(p, someDay(p.added_date), chance(0.5) ? Math.max(0, Math.min(10, base + ri(-1, 1))) : undefined);
    }
  }
  // Trips.
  for (const [name, category, rating] of PORTLAND) {
    const p = place(name, category, { city: 'Portland', region: 'Oregon', country: 'USA' }, 'been', { added: '2025-08-15' });
    trips['tr_portland-weekend'].push(visit(p, someDay('2025-08-15', '2025-08-17'), rating).id);
  }
  TOKYO.forEach(([name, category, rating], i) => {
    const p = place(name, category, { city: 'Tokyo', country: 'Japan' }, 'been', { added: '2026-04-02' });
    const v = visit(p, someDay('2026-04-02', '2026-04-11'), rating);
    if (i % 2 === 0) trips.tr_tokyo.push(v.id); // the rest is what hub_lists suggests
  });
  for (const [name, cat] of LISBON) trips.tr_lisbon.push(place(name, cat, { city: 'Lisbon', country: 'Portugal' }, 'want_to_go').id);
  // National parks and cities: been to some (a trip or two each), want to go to the rest.
  NATIONAL_PARKS.forEach(([name, region], i) => {
    const been = i % 5 < 3;
    const p = place(`${name} National Park`, 'national_park', { region, country: 'USA' }, been ? 'been' : 'want_to_go');
    if (been) for (let k = ri(1, 2); k > 0; k--) visit(p, someDay(), ri(7, 10));
    else if (chance(0.4)) p.tags.push('road trip');
  });
  CITIES.forEach(([name, country], i) => {
    const p = place(name, 'city', { country }, i % 2 ? 'want_to_go' : 'been');
    if (p.status === 'been') visit(p, someDay(), ri(6, 10));
  });
  // A couple of places they won't go back to, and a few ideas nearby.
  for (let i = 0; i < 3; i++) {
    const p = place(`${pick(WORDS)} Fun Center ${i + 1}`, 'other', HOME, 'avoid');
    visit(p, someDay(), ri(1, 4));
  }
  for (let i = 0; i < 8; i++) place(`${pick(WORDS)} ${pick(['Botanic Garden', 'Sculpture Park', 'Tide Pools', 'Observatory'])} ${i + 1}`, pick(['park', 'nature', 'museum']), HOME, 'want_to_go');

  // Running totals, as places_log_visit keeps them.
  const byPlace = new Map();
  for (const v of visits) byPlace.set(v.parent, [...(byPlace.get(v.parent) || []), v]);
  for (const p of places) {
    const vs = (byPlace.get(p.id) || []).sort((a, b) => a.date.localeCompare(b.date));
    if (vs.length) Object.assign(p, { visit_count: vs.length, first_visited: vs[0].date, last_visited: vs.at(-1).date });
    const rated = vs.filter((v) => v.rating !== undefined).at(-1);
    if (rated) Object.assign(p, { rating: rated.rating, rating_visit: rated.id });
    if (!p.tags.length) delete p.tags;
  }
  return { records: [...places, ...visits], places, visits, withNames, trips };
}

/** People and trip links for the places, made once people exist (after the backfills). One write. */
export async function linkPlaces(store, gen) {
  const people = await loadPeople(store);
  const link = [];
  for (const [vid, names] of gen.withNames) {
    for (const name of new Set(names)) {
      const person = matchPerson(people, name).person;
      if (person) link.push({ from: ['places', vid], rel: 'with', to: ['people', person.id] });
    }
  }
  for (const [trip, ids] of Object.entries(gen.trips)) for (const pid of ids) link.push({ from: ['places', pid], rel: 'part_of', to: ['lists', trip] });
  await store.commit({ link });
  const busiest = [...gen.places].sort((a, b) => (b.visit_count || 0) - (a.visit_count || 0))[0];
  return {
    spot: busiest,
    spotWant: gen.places.find((p) => p.status === 'want_to_go' && p.category === 'national_park'),
    spotVisit: [...gen.visits].sort((a, b) => a.date.localeCompare(b.date)).at(-1),
  };
}
