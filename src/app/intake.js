// Shared parts of the intake pages (/books/intake, /media/intake, /food/intake, /places/intake): a
// long list of well-known titles or places, grouped by genre in sections that fold, where the owner ticks what they have read or
// watched in one go. One form, one save. Works without JavaScript.
import { esc } from '../html.js';
import { hidden, ratingSelect } from './shell.js';

/** A form-field-safe key for a title: lowercase letters, digits and dashes. */
export const fieldKey = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** Radio choices shown as chips: one tap picks. `options` are [value, label]. */
export function chips(name, options, checked, legend) {
  return `<fieldset class="seg"><legend class="sr">${esc(legend)}</legend>${options
    .map(([v, l]) => `<label><input type="radio" name="${esc(name)}" value="${esc(v)}"${v === checked ? ' checked' : ''}><span>${esc(l)}</span></label>`)
    .join('')}</fieldset>`;
}

export const rating = (key, value, name) => ratingSelect(`r.${key}`, value, 'Rating', `Rate ${name}`);

/** One title. `sub` and `have` are trusted HTML (build them with meta() / esc()); `controls` too. */
export function pickRow({ name, sub, have, controls }) {
  return `<li class="pick"><div class="what"><b>${esc(name)}</b><div class="meta">${sub}</div>${have ? `<div class="have">${have}</div>` : ''}</div>${controls ? `<div class="acts">${controls}</div>` : ''}</li>`;
}

/** "In your library" note for a title the owner already has. */
export const haveNote = (text) => `<span class="tag">In your library</span>${esc(text)}`;

/**
 * The page: heading, a short explanation, then one form with a folding section per genre and a
 * save button that stays in reach. `groups`: [{ id, name, rows: [html], have: count in library }];
 * `top` (trusted HTML) goes first in the form, e.g. rows for the owner's own entries.
 */
export function intakePage({ heading, lede, back, groups, saveLabel = 'Save', top = '' }) {
  const sections = groups.map((g) => `<section class="card" id="g-${esc(g.id)}"><details class="fold">
<summary><span><span class="h2">${esc(g.name)}</span> <span class="count">${esc(g.rows.length)}</span></span>${g.have ? `<span class="meta">${esc(g.have)} in your library</span>` : ''}</summary>
<ul class="rows">${g.rows.join('')}</ul></details></section>`).join('\n');
  return `<h1>${esc(heading)}</h1>
<p class="lede">${lede} <a href="${esc(back.href)}">${esc(back.label)}</a></p>
<form method="post">${hidden({ action: 'save' })}
${top}${sections}
<div class="savebar"><button class="primary">${esc(saveLabel)}</button><span class="muted">Saves your picks in every section.</span></div>
</form>`;
}

/** The flash after saving, e.g. "Added 3 read, 2 to read. Updated 1 rating." Parts with 0 are left out. */
export function summary(parts, ratings, nothing) {
  const said = parts.filter(([n]) => n > 0).map(([n, l]) => `${n} ${l}`);
  const out = [said.length ? `Added ${said.join(', ')}.` : '', ratings ? `Updated ${ratings} rating${ratings === 1 ? '' : 's'}.` : ''].filter(Boolean).join(' ');
  return esc(out || nothing);
}
