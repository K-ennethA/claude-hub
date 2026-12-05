// Shared layout and helpers for the owner's pages (/media, /books, /kitchen).
// Pages are plain HTML forms: they work without JavaScript and on any phone.
import { esc } from '../html.js';
import { runTool } from '../core/tools.js';
import { TOOLS } from '../registry.js';

const NAV = [
  ['/media', 'Shows & movies'],
  ['/books', 'Books'],
  ['/kitchen', 'Kitchen'],
  ['/setup', 'Settings'],
];

const CSS = `
:root {
  color-scheme: light dark;
  --bg: #f7f6f3; --card: #ffffff; --ink: #1f1f1d; --muted: #6b6a66; --line: #e4e2dc; --soft: #f0eee9;
  --accent: #c2410c; --accent-ink: #ffffff; --good: #15803d; --bad: #b91c1c;
  font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root { --bg: #171716; --card: #21211f; --ink: #ecebe7; --muted: #a3a29c; --line: #34332f; --soft: #2a2a27;
    --accent: #f97316; --accent-ink: #1b1b1a; --good: #4ade80; --bad: #f87171; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); line-height: 1.5; font-size: 16px; }
a { color: var(--accent); }
header { background: var(--card); border-bottom: 1px solid var(--line); position: sticky; top: 0; z-index: 2; }
header nav { max-width: 52rem; margin: 0 auto; padding: .6rem 1rem; display: flex; gap: .25rem; flex-wrap: wrap; align-items: center; }
header .brand { font-weight: 650; margin-right: auto; color: var(--ink); text-decoration: none; }
header nav a.tab { color: var(--muted); text-decoration: none; padding: .35rem .6rem; border-radius: 999px; font-size: .92rem; }
header nav a.tab.on { background: var(--soft); color: var(--ink); font-weight: 600; }
main { max-width: 52rem; margin: 0 auto; padding: 1.25rem 1rem 4rem; }
h1 { font-size: 1.5rem; margin: .25rem 0 1rem; }
h2 { font-size: 1.08rem; margin: 0 0 .75rem; display: flex; align-items: baseline; gap: .5rem; }
h2 .count { color: var(--muted); font-weight: 400; font-size: .9rem; }
h3 { font-size: .95rem; margin: 0 0 .4rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1rem 1.1rem; margin: 0 0 1rem; scroll-margin-top: 4rem; }
.muted { color: var(--muted); font-size: .9rem; }
.error { border-left: 3px solid var(--bad); background: var(--card); padding: .6rem .9rem; border-radius: 6px; margin: 0 0 1rem; }
.jump { display: flex; gap: .4rem; flex-wrap: wrap; margin: -.25rem 0 1rem; }
.jump a { font-size: .88rem; text-decoration: none; border: 1px solid var(--line); border-radius: 999px; padding: .2rem .7rem; color: var(--ink); background: var(--card); }
.rows { list-style: none; margin: 0; padding: 0; }
.rows > li { display: flex; gap: .6rem; align-items: center; justify-content: space-between; flex-wrap: wrap; padding: .55rem 0; border-top: 1px solid var(--line); }
.rows > li:first-child { border-top: 0; }
.what { min-width: 0; flex: 1 1 14rem; }
.what b { font-weight: 600; }
.meta { color: var(--muted); font-size: .86rem; }
.acts { display: flex; gap: .35rem; align-items: center; flex-wrap: wrap; }
form { margin: 0; }
form.inline { display: inline-flex; gap: .35rem; align-items: center; flex-wrap: wrap; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: .6rem .75rem; align-items: end; }
.grid .wide { grid-column: 1 / -1; }
label { display: block; font-size: .85rem; color: var(--muted); margin-bottom: .2rem; }
input, select, textarea { font: inherit; font-size: 16px; color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: .45rem .55rem; width: 100%; }
textarea { min-height: 6rem; }
input.num { width: 4.2rem; }
select.small { width: auto; }
.choice { display: flex; gap: .9rem; padding: .4rem 0; }
.choice label { display: inline-flex; gap: .3rem; align-items: center; color: var(--ink); font-size: .95rem; margin: 0; }
.choice input { width: auto; }
button { font: inherit; font-size: .9rem; cursor: pointer; border-radius: 8px; padding: .42rem .8rem; border: 1px solid var(--line); background: var(--soft); color: var(--ink); white-space: nowrap; }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); font-weight: 600; }
button.ghost { background: transparent; border-color: transparent; color: var(--muted); padding: .42rem .5rem; }
button.check { background: transparent; border: 0; padding: .2rem 0; text-align: left; display: flex; gap: .6rem; align-items: baseline; white-space: normal; width: 100%; }
button.check .box { width: 1.1rem; height: 1.1rem; border: 2px solid var(--muted); border-radius: 4px; flex: none; position: relative; top: .15rem; }
.done button.check .box { background: var(--good); border-color: var(--good); }
.done .what { color: var(--muted); text-decoration: line-through; }
.chips { display: flex; flex-wrap: wrap; gap: .4rem; list-style: none; padding: 0; margin: 0 0 .75rem; }
.chips li { display: inline-flex; align-items: center; background: var(--soft); border-radius: 999px; padding: .1rem .2rem .1rem .7rem; font-size: .9rem; }
.chips button { padding: .1rem .45rem; }
.tag { display: inline-block; font-size: .75rem; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); border: 1px solid var(--line); border-radius: 4px; padding: 0 .3rem; margin-right: .35rem; }
.days { display: grid; gap: .6rem; }
.day { border: 1px solid var(--line); border-radius: 10px; padding: .6rem .75rem; }
.day.today { border-color: var(--accent); }
.day .rows > li { padding: .3rem 0; }
.bar { height: 6px; background: var(--soft); border-radius: 999px; overflow: hidden; margin-top: .3rem; max-width: 14rem; }
.bar span { display: block; height: 100%; background: var(--accent); }
details > summary { cursor: pointer; list-style: none; }
details > summary::-webkit-details-marker { display: none; }
details[open] > summary { margin-bottom: .5rem; }
.pill { display: inline-block; font-size: .9rem; border: 1px solid var(--line); background: var(--soft); border-radius: 8px; padding: .42rem .8rem; }
.sub { margin: .5rem 0 0; padding-left: 1.2rem; }
.empty { color: var(--muted); font-size: .92rem; margin: .25rem 0; }
.weeknav { display: flex; gap: .5rem; align-items: center; justify-content: space-between; margin-bottom: .75rem; flex-wrap: wrap; }
.sale { display: inline-block; font-size: .78rem; color: var(--good); border: 1px solid currentColor; border-radius: 4px; padding: 0 .3rem; margin: .15rem .3rem 0 0; }
.flash { border-left: 3px solid var(--good); background: var(--card); padding: .75rem .9rem; border-radius: 6px; margin: 0 0 1rem; }
.copy { display: flex; gap: .4rem; align-items: center; margin: .4rem 0; }
.copy code { flex: 1; min-width: 0; overflow-wrap: anywhere; background: var(--soft); border-radius: 6px; padding: .4rem .55rem; font-size: .88rem; }
.reply { border-left: 2px solid var(--line); padding-left: .6rem; margin-top: .25rem; }
`;

const HEADERS = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY' };

/** A full page with the nav bar. */
export function appPage(title, active, body, status = 200) {
  const nav = NAV.map(([href, label]) => `<a class="tab${href === active ? ' on' : ''}" href="${href}">${esc(label)}</a>`).join('');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)} · Claude Hub</title><style>${CSS}</style></head>
<body><header><nav><a class="brand" href="/setup">Claude Hub</a>${nav}</nav></header><main>${body}</main></body></html>`;
  return new Response(html, { status, headers: HEADERS });
}

/** A page for someone the owner shared something with: no owner nav, no links into the hub. */
export function sharedShell(title, body, status = 200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style></head>
<body><header><nav><span class="brand">${esc(title)}</span></nav></header><main>${body}</main></body></html>`;
  return new Response(html, { status, headers: HEADERS });
}

/** Run one of the hub's tools, exactly as Claude would. */
export function call(ctx, name, args) {
  const tool = TOOLS.get(name);
  if (!tool) throw new Error(`no tool ${name}`);
  const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined && v !== ''));
  return runTool(tool, clean, ctx);
}

/** A trimmed form value, or undefined when empty. */
export function text(form, name) {
  const v = form.get(name);
  const s = v === null ? '' : String(v).trim();
  return s === '' ? undefined : s;
}

/** A form value as a number, or undefined when empty. */
export function num(form, name) {
  const s = text(form, name);
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

export function int(form, name) {
  const n = num(form, name);
  return n === undefined ? undefined : Math.round(n);
}

export function ratingSelect(name = 'rating', value, placeholder = 'Rating') {
  const opts = [`<option value="">${esc(placeholder)}</option>`];
  for (let i = 10; i >= 0; i--) opts.push(`<option value="${i}"${value === i ? ' selected' : ''}>${i}/10</option>`);
  return `<select class="small" name="${esc(name)}" aria-label="${esc(placeholder)}">${opts.join('')}</select>`;
}

/** Hidden fields every action form carries. */
export function hidden(fields) {
  return Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join('');
}

/** "2026-12-01" -> "Tue, Dec 1" */
export function fmtDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day))) return esc(day ?? '');
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T12:00:00Z`));
}

export const dot = ' · ';
// Skips missing parts, including the false/0 that `cond && text` gives.
export const meta = (...parts) => parts.filter((p) => p !== undefined && p !== null && p !== '' && p !== false && p !== 0).map((p) => esc(p)).join(dot);
