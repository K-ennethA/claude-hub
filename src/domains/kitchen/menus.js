// Reusable menus ("our usual week"): some days of the meal plan saved under a name, to be put on
// the plan again later. A menu is a small catalog record of the kitchen domain:
//   menu { name, days (how many), start_weekday ('Mon'...), meals: [{ d (day offset), meal, name, recipe_id?, servings?, notes? }] }
// id `mn_` plus the name as a slug, so saving the same name again replaces it.
// Applying a menu changes the plan, so only when the owner asks (kitchen_plan_meals {menu: {apply}}
// or the kitchen page, with a confirm). A meal whose slot (day and meal) already has something
// planned is skipped and reported as a clash; the same recipe already there counts as planned, so
// applying twice adds nothing. A recipe deleted since is planned as text.
import { fold } from '../../core/search.js';
import { newId } from '../../core/store.js';
import { rankMatches } from '../food/lib.js';
import { MEALS, weekday } from './lib.js';

const D = 'kitchen';
const MAX_MEALS = 60;
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)));
const slug = (name) => fold(name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const byDayMeal = (a, b) => a.d - b.d || MEALS.indexOf(a.meal) - MEALS.indexOf(b.meal);

/** Every saved menu (a small catalog), oldest first. */
export const menusCatalog = (ctx, fields) => ctx.store.list(D, { type: 'menu', fields, order: { by: 'id', desc: false }, all: true });

/** The menu a spoken name means, or null. */
export function findMenu(menus, name) {
  const t = String(name ?? '').trim();
  if (!t) return null;
  const byId = menus.find((m) => m.id === t);
  if (byId) return byId;
  const m = rankMatches(menus, t);
  if (!m.length || m[0].level < 2) return null;
  if (m.length > 1 && m[1].level === m[0].level && m[0].level < 3) return null;
  return m[0].rec;
}

/** The menu saved under this very name (ignoring case, accents and punctuation), or undefined. */
export const sameMenu = (menus, name) => menus.find((m) => (slug(name) && m.id === `mn_${slug(name)}`) || slug(m.name) === slug(name));

/** A menu record from the plan entries of since..until (replacing `existing` when given). */
export function menuFromPlans(name, since, until, plans, existing) {
  const meals = plans
    .filter((p) => p.date >= since && p.date <= until)
    .map((p) => clean({ d: daysBetween(since, p.date), meal: p.meal, name: p.name, recipe_id: p.recipe_id, servings: p.servings, notes: p.notes }))
    .sort(byDayMeal)
    .slice(0, MAX_MEALS);
  const id = existing?.id || (slug(name) ? `mn_${slug(name)}` : newId('mn_'));
  return { id, type: 'menu', name: String(name).trim().slice(0, 80), days: daysBetween(since, until) + 1, start_weekday: weekday(since), meals };
}

/** "Our usual week: 7 meals over 7 days from Mon". */
export function menuLine(m) {
  const n = m.meals?.length || 0;
  return `${m.name}: ${n} meal${n === 1 ? '' : 's'} over ${m.days} day${m.days === 1 ? '' : 's'} from ${m.start_weekday}`;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "Mon dinner: Tacos (4 servings)", one line per meal of a menu. */
export function menuMeals(m) {
  const first = WEEKDAYS.indexOf(m.start_weekday);
  return (m.meals || []).map((x) => `${first >= 0 ? WEEKDAYS[(first + x.d) % 7] : `day ${x.d + 1}`} ${x.meal}: ${x.name}${x.servings ? ` (${x.servings} servings)` : ''}`);
}

/** The first day a menu goes on by default: the next day with its first weekday, today included. */
export function defaultStart(menu, today) {
  const want = WEEKDAYS.indexOf(menu.start_weekday);
  if (want < 0) return today;
  const now = new Date(`${today}T12:00:00Z`).getUTCDay();
  return addDays(today, (want - now + 7) % 7);
}

/**
 * What applying a menu from `start` would do, against the plan entries already in those days and
 * the recipes that still exist (a Set of ids). Returns { toSave (plan records), added, clashes,
 * already (count), as_text (recipes gone, planned as text), until }.
 */
export function applyMenu(menu, start, planned, recipeIds) {
  const until = addDays(start, Math.max(1, menu.days) - 1);
  const toSave = [];
  const added = [];
  const clashes = [];
  const asText = [];
  let already = 0;
  const label = (date, meal) => `${weekday(date)} ${date} ${meal}`;
  for (const x of [...(menu.meals || [])].sort(byDayMeal)) {
    const date = addDays(start, x.d);
    const there = planned.filter((p) => p.date === date && p.meal === x.meal);
    const recipeId = x.recipe_id && recipeIds.has(x.recipe_id) ? x.recipe_id : undefined;
    if (there.some((p) => (recipeId && p.recipe_id === recipeId) || fold(p.name) === fold(x.name))) {
      already++;
      continue;
    }
    if (there.length) {
      clashes.push(`${label(date, x.meal)}: ${there.map((p) => `${p.name} (${p.id})`).join(', ')} is planned; the menu has ${x.name}`);
      continue;
    }
    if (x.recipe_id && !recipeId) asText.push(x.name);
    const rec = clean({ id: newId('pl_'), type: 'plan', date, meal: x.meal, name: x.name, recipe_id: recipeId, servings: x.servings, notes: x.notes });
    toSave.push(rec); // only meals planned before clash: a menu may hold two dinners on one day
    added.push(`${label(date, x.meal)}: ${x.name}${x.servings ? ` (${x.servings} servings)` : ''}`);
  }
  return { toSave, added, clashes, already, as_text: asText, until };
}
