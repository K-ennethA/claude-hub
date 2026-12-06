// The relation vocabulary of the `links` table (docs/DATA-MODEL.md, section 2). A fixed list, so
// tools, backfills and Claude use the same words; Store refuses any other relation.
//
// A link points from one record to another: `from rel to`, e.g. a visit `with` a person. Links
// between records of one domain that tools already keep in JSON (a visit's dishes, a watch's
// title as `parent`) stay there; links are for connections across domains and to people.

export const RELS = Object.freeze({
  with: 'event -> person: a visit, watch, cook or workout with someone',
  recommended_by: 'anything -> person: who suggested it',
  for: 'plan, recipe -> person: cooking for someone',
  of: 'plan -> recipe: what a planned meal is',
  adaptation_of: 'movie/show -> book',
  same_work: 'any <-> any: two editions, the audiobook',
  in_series: 'book/movie/show -> series (position = order)',
  by: 'book/title -> person: a creator (data.role = author, director)',
  recreates: 'recipe -> dish: a restaurant dish made at home',
  source: 'recipe -> book/title: from a cookbook or a cooking show',
  is_food: 'dish/recipe -> food: its nutrition identity',
  part_of: 'anything -> trip/occasion',
  in_list: 'anything -> list (position = order)',
  shared_with: 'share link -> person',
  same_event: 'meal -> visit/cook: one meal logged both for calories (fitness) and taste (food)',
});

export function checkRel(rel) {
  if (typeof rel !== 'string' || !Object.hasOwn(RELS, rel)) throw new Error(`unknown relation: ${rel}`);
  return rel;
}
