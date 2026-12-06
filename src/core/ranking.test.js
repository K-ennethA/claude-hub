// Ranking by comparison (src/core/ranking.js) through food_add_place and places_add, and map
// locations (src/core/maps.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testContext } from '../testing/sqlite-d1.js';
import { runTool } from './tools.js';
import { TOOLS } from '../registry.js';
import { tierOf, rankingView, rankQuestion } from './ranking.js';
import { parseCoords, mapLinks, mapQuery, mapGroup } from './maps.js';
import { RESTAURANTS } from '../domains/food/ranking.js';
import { rankingOf } from '../domains/places/index.js';

const call = (ctx, n, args) => runTool(TOOLS.get(n), args, ctx);
const food = (ctx, id) => ctx.store.get('food', id);
const listLinks = (ctx, listId) => ctx.store.related('lists', listId, { dir: 'in', rel: 'in_list', order: 'position', fields: ['name'] });

/** Ranks a place to the end, answering with `decide(question)`; returns the answers and the last result. */
async function rankAll(ctx, tool, start, decide) {
  let r = await call(ctx, tool, start);
  const asked = [];
  while (r.rank) {
    asked.push(r.rank.ask);
    r = await call(ctx, tool, { name: r.rank.id, rank_step: r.rank.step, answer: decide(r.rank.ask) });
  }
  return { asked, r };
}

/** A hub with restaurants rated by hand: two 9s, an 8, a 7, a 5 and a 2. */
async function rated(ctx) {
  const ids = {};
  for (const [name, rating] of [['Nopa', 9], ['Zuni', 9], ['Lotus Thai', 8], ['Pho Hoa', 7], ['Burger Barn', 5], ['Sad Salad', 2]]) {
    ids[name] = (await call(ctx, 'food_add_place', { name, rating })).place.id;
  }
  return ids;
}

test('tiers and scores: 7+ liked, 4-6.9 fine, below disliked', () => {
  assert.equal(tierOf(10), 'liked');
  assert.equal(tierOf(7), 'liked');
  assert.equal(tierOf(6.9), 'fine');
  assert.equal(tierOf(4), 'fine');
  assert.equal(tierOf(3.9), 'disliked');
  assert.equal(tierOf(0), 'disliked');
});

test('a new restaurant is ranked against the hand-rated ones, one question per whole number, and lands between them', async () => {
  const ctx = testContext();
  const ids = await rated(ctx);
  // Liked tier: the 9s (one unit: Nopa and Zuni), 8, 7. Better than the 8, worse than the 9s.
  const { asked, r } = await rankAll(ctx, 'food_add_place', { name: 'Kin Khao', area: 'Union Square', rank: 'liked' }, (ask) => (/Lotus Thai|Pho Hoa/.test(ask) ? 'better' : 'worse'));
  assert.equal(asked.length, 2, asked.join(' / '));
  assert.match(asked[0], /^Better or worse than Lotus Thai \(8\)\?$/);
  assert.match(asked[1], /than (Nopa|Zuni) \(9, like 1 other rated about 9\)/);
  assert.equal(r.ranked.score, 8.5, 'halfway between the 9s and the 8');
  assert.deepEqual([r.ranked.tier, r.ranked.position, r.ranked.of], ['liked', 3, 5]);
  assert.match(r.message, /^Kin Khao: 8\.5, #3 of 5 restaurants you liked \(after (Nopa|Zuni) 9, before Lotus Thai 8\)\.$/);
  assert.equal(r.rescored, undefined, 'hand ratings never move');
  const kin = await food(ctx, r.ranked.id);
  assert.deepEqual([kin.rank_score, kin.rating, kin.status], [8.5, 8.5, 'visited'], 'the score is the rating, and ranking means been');
  assert.equal((await food(ctx, ids.Nopa)).rating, 9);
  // On the ranking list, which hub_lists shows like any list.
  assert.deepEqual((await listLinks(ctx, 'li_rank-restaurants')).map((x) => x.name), ['Kin Khao']);
  const shown = await call(ctx, 'hub_lists', { name: 'restaurant ranking' });
  assert.deepEqual(shown.items, ['1. Kin Khao (place, Union Square, visited, rated 8.5)']);
  // food_get and food_recommend read the rank as the rating.
  assert.equal((await call(ctx, 'food_get', { id: kin.id })).place.ranked, true);
  assert.equal((await call(ctx, 'food_get', { id: kin.id })).place.rating, 8.5);
});

test('places ranked by comparison share their run evenly; the run is rescored in the same change, and undo takes it all back', async () => {
  const ctx = testContext();
  await rated(ctx);
  const rank = (name, decide) => rankAll(ctx, 'food_add_place', { name, rank: 'liked' }, decide);
  const between = (ask) => (/Lotus Thai|Pho Hoa/.test(ask) ? 'better' : 'worse');
  const a = (await rank('Kin Khao', between)).r;
  assert.equal(a.ranked.score, 8.5);
  // Better than Kin Khao, still worse than the 9s: the run between 9 and 8 is now two places.
  const b = (await rank('Delfina', (ask) => (/Kin Khao|Lotus Thai|Pho Hoa/.test(ask) ? 'better' : 'worse'))).r;
  assert.equal(b.ranked.score, 8.7);
  assert.equal(b.rescored, 1);
  assert.equal((await food(ctx, a.ranked.id)).rating, 8.3, 'Kin Khao moved down within the gap');
  assert.deepEqual((await listLinks(ctx, 'li_rank-restaurants')).map((x) => x.name), ['Delfina', 'Kin Khao']);
  const view = await rankingView(ctx.store, RESTAURANTS);
  assert.deepEqual(view.liked.map((p) => `${p.name} ${p.score}`).slice(2), ['Delfina 8.7', 'Kin Khao 8.3', 'Lotus Thai 8', 'Pho Hoa 7']);
  assert.deepEqual(view.fine.map((p) => p.name), ['Burger Barn']);
  // Undo the last landing: Delfina is off the list and Kin Khao is back at 8.5.
  await call(ctx, 'hub_changes', { undo: 'last' });
  assert.equal((await food(ctx, a.ranked.id)).rating, 8.5);
  assert.equal((await food(ctx, b.ranked.id)).rank_score, undefined);
  assert.deepEqual((await listLinks(ctx, 'li_rank-restaurants')).map((x) => x.name), ['Kin Khao']);
});

test('with nothing rated by hand the scores spread over the tier, as in Beli; about log2(n) questions', async () => {
  const ctx = testContext();
  const first = (await rankAll(ctx, 'food_add_place', { name: 'One', rank: 'liked' }, () => 'better')).r;
  assert.equal(first.ranked.score, 8.5, 'alone in the tier: its middle');
  const second = await rankAll(ctx, 'food_add_place', { name: 'Two', rank: 'liked' }, () => 'better');
  assert.equal(second.asked.length, 1);
  assert.equal(second.r.ranked.score, 9);
  assert.equal((await food(ctx, first.ranked.id)).rating, 8);
  for (let i = 3; i <= 16; i++) await rankAll(ctx, 'food_add_place', { name: `Place ${i}`, rank: 'liked' }, () => 'worse');
  const view = await rankingView(ctx.store, RESTAURANTS);
  assert.equal(view.liked.length, 16);
  assert.deepEqual(view.liked.slice(0, 3).map((p) => p.name), ['Two', 'One', 'Place 3']);
  const scores = view.liked.map((p) => p.score);
  assert.ok(scores.every((s, i) => i === 0 || s <= scores[i - 1]), 'best first');
  assert.ok(scores[0] < 10 && scores.at(-1) >= 7);
  // A 17th place: binary search over 16 places, 4 or 5 questions.
  const { asked } = await rankAll(ctx, 'food_add_place', { name: 'Seventeen', rank: 'liked' }, (ask) => (/Place (1[0-6]|[89])/.test(ask) ? 'better' : 'worse'));
  assert.ok(asked.length >= 4 && asked.length <= 5, `${asked.length} questions`);
  assert.equal((await listLinks(ctx, 'li_rank-restaurants')).length, 17);
});

test('same lands next to it, stop lands where the search is, a changed ranking starts over, steps are checked', async () => {
  const ctx = testContext();
  const ids = await rated(ctx);
  // "About the same" as Lotus Thai (the first question): right below it.
  let r = await call(ctx, 'food_add_place', { name: 'Twin', rank: 'liked' });
  assert.match(r.rank.ask, /Lotus Thai/);
  r = await call(ctx, 'food_add_place', { name: r.rank.id, rank_step: r.rank.step, answer: 'same' });
  assert.match(r.message, /after Lotus Thai 8, before Pho Hoa 7/);
  assert.equal(r.ranked.score, 7.5);
  // Stop at once: placed above the place it was asked about.
  r = await call(ctx, 'food_add_place', { name: 'Hasty', rank: 'fine' });
  assert.match(r.rank.ask, /Burger Barn/);
  r = await call(ctx, 'food_add_place', { name: r.rank.id, rank_step: r.rank.step, answer: 'stop' });
  assert.match(r.message, /before Burger Barn 5/);
  // The same step again asks the same question and writes nothing.
  const q = await call(ctx, 'food_add_place', { name: 'Slow', rank: 'liked' });
  const again = await call(ctx, 'food_add_place', { name: q.rank.id, rank_step: q.rank.step });
  assert.deepEqual(again.rank, q.rank);
  // The ranking changes in between: the old step starts over, and says so.
  await call(ctx, 'food_add_place', { name: 'Another', rating: 8.2 });
  const over = await call(ctx, 'food_add_place', { name: q.rank.id, rank_step: q.rank.step, answer: 'better' });
  assert.match(over.rank.note, /starting over/);
  await assert.rejects(call(ctx, 'food_add_place', { name: q.rank.id, rank_step: 'nonsense', answer: 'better' }), /not a step/);
  await assert.rejects(call(ctx, 'food_add_place', { name: q.rank.id, answer: 'better' }), /rank_step/);
  await assert.rejects(call(ctx, 'food_add_place', { name: ids.Nopa, rank: 'loved it' }), /must be one of|liked, fine or disliked/);
  // The page asks the same questions as the tool, without writing.
  const page = await rankQuestion(ctx.store, RESTAURANTS, await food(ctx, q.rank.id), { tier: 'liked' });
  const tool = await call(ctx, 'food_add_place', { name: q.rank.id, rank: 'liked' });
  assert.equal(page.step, tool.rank.step);
  assert.ok(tool.rank.ask.includes(page.vs.name));
  assert.equal(page.questions_left, tool.rank.questions_left);
});

test('a hand rating or unranking takes it out (its own rating comes back); a visit in another tier says so', async () => {
  const ctx = testContext();
  await rated(ctx);
  const { r } = await rankAll(ctx, 'food_add_place', { name: 'Kin Khao', rating: 6, rank: 'liked' }, () => 'worse');
  const id = r.ranked.id;
  assert.equal((await food(ctx, id)).rating, 7, 'worse than the 7 but liked: the bottom of the tier');
  const liked = (await rankingView(ctx.store, RESTAURANTS)).liked.map((p) => p.name);
  assert.deepEqual(liked.slice(-2), ['Pho Hoa', 'Kin Khao'], 'still after the 7 rated by hand');
  // A visit rated in another tier keeps the rank but says so; one in the same tier says nothing.
  const visit = await call(ctx, 'food_log_visit', { place: id, rating: 5 });
  assert.match(visit.rank_note, /Ranked 7 \(liked\); this visit says fine/);
  assert.equal(visit.place.rating, 7);
  assert.equal((await call(ctx, 'food_log_visit', { place: id, rating: 8 })).rank_note, undefined);
  // Out of the ranking: its own (latest) rating is back.
  const out = await call(ctx, 'food_add_place', { name: id, rank: 'none' });
  assert.match(out.message, /out of the restaurants ranking: rated 8 again/);
  assert.equal((await listLinks(ctx, 'li_rank-restaurants')).length, 0);
  assert.match((await call(ctx, 'food_add_place', { name: id, rank: 'none' })).message, /not ranked/);
  // Ranked again, then corrected by hand with food_update: the hand rating wins.
  await rankAll(ctx, 'food_add_place', { name: id, rank: 'liked' }, () => 'better');
  const fixed = await call(ctx, 'food_update', { id, rating: 6.5 });
  assert.match(fixed.unranked, /Out of the restaurant ranking/);
  assert.equal(fixed.updated.rating, 6.5);
  assert.equal((await listLinks(ctx, 'li_rank-restaurants')).length, 0);
  // Ranking is the owner's: not through a share link.
  await assert.rejects(call({ ...ctx, grant: { id: 'sh_x', scope: 'list' } }, 'food_add_place', { name: id, rank: 'liked' }), /owner only/);
});

test('places are ranked within their category, keep their hand rating for unranking, and visits do not move the rank', async () => {
  const ctx = testContext();
  for (const [name, rating] of [['Zion National Park', 9], ['Arches National Park', 8], ['The Getty', 9]]) {
    await call(ctx, 'places_add', { name, rating, category: name.includes('National') ? 'national park' : 'museum' });
  }
  const { asked, r } = await rankAll(ctx, 'places_add', { name: 'Yosemite National Park', region: 'California', rank: 'liked' }, () => 'better');
  assert.deepEqual(asked.map((a) => a.replace(/ \(.*/, '')), ['Better or worse than Arches National Park', 'Better or worse than Zion National Park'], 'only national parks');
  assert.match(r.message, /^Yosemite National Park: 9\.5, #1 of 3 national parks you liked/);
  const id = r.ranked.id;
  let p = await ctx.store.get('places', id);
  assert.deepEqual([p.rating, p.rank_score, p.status], [9.5, 9.5, 'been']);
  // A rated visit: the rank stays the rating, the visit's rating is kept for later.
  await call(ctx, 'places_log_visit', { place: id, rating: 6 });
  p = await ctx.store.get('places', id);
  assert.deepEqual([p.rating, p.hand_rating], [9.5, 6]);
  // Re-rank Zion lower than Arches (it had 9 by hand).
  const zion = (await call(ctx, 'places_search', { query: 'Zion' })).places[0].id;
  await rankAll(ctx, 'places_add', { name: zion, rank: 'liked' }, () => 'worse');
  assert.equal((await ctx.store.get('places', zion)).rating, 7.5);
  assert.deepEqual((await listLinks(ctx, 'li_rank-national-park')).map((x) => x.name), ['Yosemite National Park', 'Zion National Park']);
  // Unranked: back to 9, the rating it had by hand.
  assert.match((await call(ctx, 'places_add', { name: zion, rank: 'none' })).message, /national parks ranking: rated 9 again/);
  // A museum is its own ranking.
  const getty = await rankAll(ctx, 'places_add', { name: 'Broad Museum', category: 'museum', rank: 'fine' }, () => 'worse');
  assert.match(getty.r.message, /#1 of 1 museums you found fine/);
  assert.equal(getty.r.ranked.score, 5.5);
  // A hand rating through places_add takes it out.
  const fixed = await call(ctx, 'places_add', { name: id, rating: 8 });
  assert.match(fixed.unranked, /Out of its ranking/);
  assert.equal(fixed.place.rating, 8);
  assert.deepEqual((await listLinks(ctx, 'li_rank-national-park')).map((x) => x.name), []);
  assert.equal(rankingOf('national_park').noun, 'national parks');
});

test('map locations: address and coordinates on restaurants and places, links that need no key', async () => {
  assert.deepEqual(parseCoords('37.7749, -122.4194'), { lat: 37.7749, lng: -122.4194 });
  assert.deepEqual(parseCoords([35.6586, 139.7454]), { lat: 35.6586, lng: 139.7454 });
  assert.deepEqual(parseCoords('48.8584 2.2945'), { lat: 48.8584, lng: 2.2945 });
  assert.equal(parseCoords(''), null);
  assert.equal(parseCoords(undefined), undefined);
  assert.throws(() => parseCoords('somewhere'), /latitude, longitude/);
  assert.throws(() => parseCoords('95, 10'), /latitude, longitude/);

  const ctx = testContext();
  const added = await call(ctx, 'food_add_place', { name: 'Kin Khao', city: 'San Francisco', address: '55 Cyril Magnin St', coords: '37.7853, -122.4087' });
  assert.equal(added.place.address, '55 Cyril Magnin St');
  assert.equal(added.place.coords, '37.7853,-122.4087');
  const cleared = await call(ctx, 'food_update', { id: added.place.id, coords: '' });
  assert.equal(cleared.updated.coords, undefined);
  const park = await call(ctx, 'places_add', { name: 'Zion National Park', region: 'Utah', coords: [37.2982, -113.0263], address: 'Springdale, UT 84767' });
  assert.equal(park.place.coords, '37.2982,-113.0263');
  assert.equal(park.place.address, 'Springdale, UT 84767');
  // A visit fills blanks only.
  await call(ctx, 'places_log_visit', { place: 'Zion', coords: '1, 1' });
  assert.equal((await ctx.store.get('places', park.place.id)).lat, 37.2982);

  const links = mapLinks({ name: 'Kin Khao', address: '55 Cyril Magnin St', city: 'San Francisco' });
  assert.equal(links.google, 'https://www.google.com/maps/search/?api=1&query=Kin%20Khao%2C%2055%20Cyril%20Magnin%20St');
  assert.equal(links.apple, 'https://maps.apple.com/?q=Kin%20Khao%2C%2055%20Cyril%20Magnin%20St');
  const pinned = mapLinks({ name: 'Zion National Park', lat: 37.2982, lng: -113.0263, region: 'Utah' });
  assert.equal(pinned.apple, 'https://maps.apple.com/?q=Zion%20National%20Park&ll=37.2982,-113.0263');
  assert.equal(pinned.google, 'https://www.google.com/maps/search/?api=1&query=37.2982,-113.0263');
  assert.equal(mapQuery({ name: 'Getty', city: 'Los Angeles', region: 'California' }), 'Getty, Los Angeles, California');
  assert.equal(mapLinks({}), null);
  assert.equal(mapGroup({ region: 'Utah' }), 'Utah');
  assert.equal(mapGroup({}), 'Somewhere else');
});
