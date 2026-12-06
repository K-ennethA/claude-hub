// Restaurants ranked by comparison (src/core/ranking.js): one ranking of every place in food that
// the owner has been to (visited, closed or avoid). A ranked place keeps `rank_score`, and
// summarize() (lib.js) makes it the place's rating, so food_recommend, food_favorites and the
// rest read the rank without knowing about it. Unranking drops rank_score: the rating then comes
// from the place's own history again.
import { ToolError } from '../../core/tools.js';
import { rankPlace, unrankLink } from '../../core/ranking.js';
import { DOMAIN, summarize } from './lib.js';

function scored(rec, score) {
  const { created_at, updated_at, device, _score, ...r } = rec;
  if (score === undefined) delete r.rank_score;
  else r.rank_score = score;
  const out = summarize(r);
  for (const k of Object.keys(out)) if (out[k] === undefined || out[k] === null) delete out[k];
  return out;
}

export const RESTAURANTS = {
  domain: DOMAIN,
  list: { id: 'li_rank-restaurants', name: 'Restaurant ranking', description: 'ranked by comparison; places only rated by hand sit between these by rating' },
  noun: 'restaurants',
  where: { status: { in: ['visited', 'closed', 'avoid'] } },
  fields: ['area', 'city'],
  scored,
};

/** The change that takes a place off the restaurant ranking (for putWithPeople), when a hand rating replaces its rank. */
export const unrankChange = (id) => ({ link: [], unlink: [unrankLink(RESTAURANTS, id)] });

export const RANK_INPUTS = {
  rank: {
    type: 'string',
    enum: ['liked', 'fine', 'disliked', 'none'],
    description:
      'Rank it by comparison, as in Beli: how the owner found it (from a rating: 7+ liked, 4-6.9 fine, below disliked; else ask). The answer asks "better or worse than X?": ask the owner, then call again with rank_step and answer. Its 0-10 score follows from where it lands. none: take it out of the ranking.',
  },
  rank_step: { type: 'string', description: 'The step of the last ranking question' },
  answer: { type: 'string', enum: ['better', 'worse', 'same', 'stop'], description: 'Was it better or worse than the place asked about? same: about as good; stop: rank it here now' },
};

/** food_add_place {name, rank_step, answer}: one more step of a ranking started earlier. */
export async function rankStep(ctx, place, args) {
  if (!place || place.type !== 'place') throw new ToolError('Pass the place id (from the last ranking answer) as name.');
  return rankPlace(ctx, RESTAURANTS, place, { tier: args.rank, step: args.rank_step, answer: args.answer });
}

export { rankPlace };
