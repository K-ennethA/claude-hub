// /places/rank?d=food|places&id=<place id>: rank a restaurant or a place by comparison, as in Beli
// (src/core/ranking.js). First "how was it?" (liked it, fine, didn't like it), then "which was
// better?" with two big buttons, about log2(n) times, then where it landed. Answers go through
// food_add_place / places_add like Claude's, so each landing is one change hub_changes can undo.
// Where the search is lives in the URL (`s`, the step), so the back button and a reload are safe:
// showing a question never writes.
import { esc } from '../html.js';
import { ToolError } from '../core/tools.js';
import { call, text, hidden, emptyState, act } from './shell.js';
import { rankQuestion, rankingView, tierWords, TIERS } from '../core/ranking.js';
import { RESTAURANTS } from '../domains/food/ranking.js';
import { rankingOf } from '../domains/places/index.js';
import { mapLinksHtml } from './map.js';

const SOURCES = {
  food: { domain: 'food', tool: 'food_add_place', kindOf: () => RESTAURANTS, back: '/food', backLabel: 'Back to Restaurants', want: 'want_to_try' },
  places: { domain: 'places', tool: 'places_add', kindOf: (p) => rankingOf(p.category), back: '/places', backLabel: 'Back to Places', want: 'want_to_go' },
};
const ID = /^[\w-]{1,80}$/;
const STEP = /^[lfd](\.[a-z0-9]{1,8}){4}$/;
const RANGE = { liked: '7 to 10', fine: '4 to 6.9', disliked: '0 to 3.9' };
const LABEL = { liked: 'I liked it', fine: 'It was fine', disliked: "I didn't like it" };

/** The page's own address for a place, with a step or the result. Only safe characters (see backTo in index.js). */
export const rankHref = (d, id, extra = '') => `/places/rank?d=${d}&id=${encodeURIComponent(id)}${extra}`;
const query = (d, id, extra = '') => `?d=${d}&id=${id}${extra}`;

function target(form) {
  const d = text(form, 'd');
  const id = text(form, 'id');
  if (!SOURCES[d] || !ID.test(id || '')) throw new ToolError('That place cannot be ranked here.');
  return { d, id, src: SOURCES[d] };
}

/** After an answer: the next question, or where it landed. Sets the form's `back`, which the app redirects to. */
function goOn(form, d, id, r) {
  const step = r?.rank?.step;
  form.set('back', query(d, id, step && STEP.test(step) ? `&s=${step}` : '&done=1'));
}

function placeLine(p) {
  return [p.area || p.city || p.region, p.category && p.category !== 'other' ? p.category.replace(/_/g, ' ') : undefined, Array.isArray(p.cuisine) ? p.cuisine[0] : undefined].filter(Boolean).join(' · ');
}

/** The tier around a place: a few above and below, so the owner sees where it sits. */
function around(view, id) {
  for (const t of TIERS) {
    const i = view[t].findIndex((p) => p.id === id);
    if (i < 0) continue;
    const rows = view[t].slice(Math.max(0, i - 2), i + 3).map((p) => `<li${p.id === id ? ' aria-current="true"' : ''}><div class="what">${p.id === id ? '<b>' : ''}#${p.position} ${esc(p.name)} <span class="meta">${esc(p.score)}${p.compared ? '' : ' · rated by hand'}</span>${p.id === id ? '</b>' : ''}</div></li>`);
    return { tier: t, at: view[t][i], of: view[t].length, html: `<ol class="rows">${rows.join('')}</ol>` };
  }
  return null;
}

export default {
  title: 'Rank',
  nav: '/places',
  async render(ctx, url) {
    const d = url.searchParams.get('d');
    const id = url.searchParams.get('id') || '';
    const src = SOURCES[d];
    const place = src && ID.test(id) ? await ctx.store.get(src.domain, id) : null;
    if (!place || place.type !== 'place') {
      return `<h1>Rank</h1>${emptyState('No such place', '<p>Pick one to rank from <a href="/food">Restaurants</a> or <a href="/places">Places</a>.</p>')}`;
    }
    const kind = src.kindOf(place);
    const back = `<p><a href="${src.back}">${esc(src.backLabel)}</a></p>`;
    const step = url.searchParams.get('s');
    const q = step && STEP.test(step) && !url.searchParams.get('done') ? await rankQuestion(ctx.store, kind, place, { step }) : null;
    if (q) {
      const answer = (value, label, cls = '') => `<form method="post">${hidden({ action: 'answer', d, id, s: q.step, answer: value })}<button${cls ? ` class="${cls}"` : ''}>${label}</button></form>`;
      return `<h1>Which was better?</h1>
<p class="lede">Ranking ${esc(place.name)} among the ${esc(kind.noun)} you ${q.tier === 'fine' ? 'found fine' : esc(tierWords(q.tier))}. ${q.questions_left > 1 ? `About ${q.questions_left} more questions.` : 'Last question.'}</p>
${q.note ? `<p class="flash" role="status">${esc(q.note)}</p>` : ''}
<div class="duel">
${answer('better', `${esc(place.name)}<small>${esc(placeLine(place)) || 'this one'}</small>`)}
${answer('worse', `${esc(q.vs.name)}<small>${esc(q.vs.score)}${q.vs.others ? ` · stands for ${q.vs.others + 1} places rated about ${Math.round(Number(q.vs.score))}` : ''}</small>`)}
</div>
<div class="acts">${answer('same', 'About the same')}${answer('stop', 'Stop here and place it', 'ghost')}<a class="btn ghost" href="${esc(rankHref(d, id))}">Start over</a></div>
${back}`;
    }
    const view = await rankingView(ctx.store, kind);
    const where = around(view, place.id);
    const done = url.searchParams.get('done');
    const now = where
      ? `<section class="card${done ? ' hero' : ''}">${done ? '<p class="eyebrow">Ranked</p>' : ''}<p${done ? ' class="big"' : ''}>${esc(place.name)}: ${esc(where.at.score)}, #${where.at.position} of ${where.of} ${esc(kind.noun)} you ${where.tier === 'fine' ? 'found fine' : esc(tierWords(where.tier))}${where.at.compared ? '' : ' (by its hand rating)'}.</p>${where.html}</section>`
      : '';
    const tiers = TIERS.map((t) => `<form method="post">${hidden({ action: 'start', d, id, tier: t })}<button${t === 'liked' ? ' class="primary"' : ''}>${LABEL[t]}<small>${RANGE[t]}</small></button></form>`).join('');
    const ranked = typeof place.rank_score === 'number';
    return `<h1>${done ? esc(place.name) : `How was ${esc(place.name)}?`}</h1>
<p class="lede">${done ? 'Rank it again any time, after another visit.' : `Then a few taps of "which was better?" put it in order among your ${esc(kind.noun)}, and its 0-10 score follows from where it lands. Places you only rated by hand keep their rating.`}${place.status === src.want && !done ? ' Ranking it marks it as been.' : ''}</p>
${now}
${done ? `<details class="more"><summary>Rank it again</summary><div class="tiers">${tiers}</div></details>` : `<div class="tiers">${tiers}</div>`}
${ranked ? act('unrank', { d, id }, 'Take it out of the ranking', { cls: 'ghost', label: `Take ${place.name} out of the ranking` }) : ''}
<p>${mapLinksHtml(place)}</p>
${back}`;
  },
  actions: {
    async start(form, ctx) {
      const { d, id, src } = target(form);
      const tier = text(form, 'tier');
      if (!TIERS.includes(tier)) throw new ToolError('Pick liked it, fine or did not like it.');
      goOn(form, d, id, await call(ctx, src.tool, { name: id, rank: tier }));
    },
    async answer(form, ctx) {
      const { d, id, src } = target(form);
      goOn(form, d, id, await call(ctx, src.tool, { name: id, rank_step: text(form, 's'), answer: text(form, 'answer') }));
    },
    async unrank(form, ctx) {
      const { d, id, src } = target(form);
      await call(ctx, src.tool, { name: id, rank: 'none' });
      form.set('back', query(d, id));
    },
  },
};
