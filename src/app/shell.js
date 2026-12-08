// Shared layout and helpers for the owner's pages (/media, /books, /kitchen, /places) and the shared page.
// Pages are plain HTML forms: they work without JavaScript and on any phone. See docs/UI.md.
import { esc } from '../html.js';
import { runTool } from '../core/tools.js';
import { TOOLS } from '../registry.js';
import { ICON_SVG, ICON_180_PNG, ICON_512_PNG } from './icons.js';

// Inline icons (no external files). Decorative: the nav always shows a text label too.
const ICON = {
  home: '<path d="M4 10.5 12 4l8 6.5V19a1.5 1.5 0 0 1-1.5 1.5H15v-6H9v6H5.5A1.5 1.5 0 0 1 4 19z"/>',
  tv: '<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M12 17v4"/>',
  book: '<path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5z"/><path d="M5 19.5A1.5 1.5 0 0 0 6.5 21H19"/>',
  pot: '<path d="M4 10h16v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5z"/><path d="M2 10h20M9 6.5c0-1.4 1.3-2.5 3-2.5s3 1.1 3 2.5"/>',
  pin: '<path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  sliders: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
};
const icon = (name) => `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICON[name]}</svg>`;

// [href, label, short label for the phone bar, icon]
const NAV = [
  ['/', 'Today', 'Today', 'home'],
  ['/media', 'Shows & movies', 'Watch', 'tv'],
  ['/books', 'Books', 'Books', 'book'],
  ['/kitchen', 'Kitchen', 'Kitchen', 'pot'],
  ['/places', 'Places', 'Places', 'pin'],
];

const CSS = `
:root {
  color-scheme: light dark;
  --bg: #f6f5f1; --card: #ffffff; --ink: #1d1c1a; --muted: #605e58; --line: #e2dfd7; --soft: #efece5;
  --accent: #b4440e; --accent-ink: #ffffff; --accent-soft: #fbeadf;
  --good: #166534; --good-soft: #e3f3e7; --bad: #b91c1c; --focus: #2563eb;
  --r: 16px; --r-sm: 10px; --tap: 2.75rem; --shadow: 0 1px 2px rgb(0 0 0 / .04), 0 4px 14px rgb(0 0 0 / .04);
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root { --bg: #131312; --card: #1e1d1b; --ink: #edebe6; --muted: #a9a69e; --line: #35332f; --soft: #2a2926;
    --accent: #fb923c; --accent-ink: #1a1006; --accent-soft: #3a2415;
    --good: #4ade80; --good-soft: #15291c; --bad: #f87171; --focus: #93c5fd; --shadow: none; }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; scroll-padding-top: 4.25rem; -webkit-tap-highlight-color: transparent; }
body { margin: 0; background: var(--bg); color: var(--ink); line-height: 1.5; font-size: 16px; }
a { color: var(--accent); text-underline-offset: .15em; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
.ico { width: 1.35rem; height: 1.35rem; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; flex: none; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

/* Header. On phones the page links move to a bar at the bottom, within thumb reach. */
header.top { background: var(--card); border-bottom: 1px solid var(--line); padding-top: env(safe-area-inset-top); }
.gear { display: inline-flex; align-items: center; justify-content: center; width: var(--tap); height: var(--tap); border-radius: 999px; color: var(--muted); flex: none; }
.gear:hover { background: var(--soft); color: var(--ink); }
header.top .in { max-width: 54rem; margin: 0 auto; padding: 0 1rem; min-height: 3.25rem; display: flex; align-items: center; gap: .5rem; }
.brand { font-weight: 700; color: var(--ink); text-decoration: none; margin-right: auto; letter-spacing: -.01em; min-height: var(--tap); display: inline-flex; align-items: center; gap: .4rem; }
/* Inline links get a taller hit area without changing the layout. */
.lede a, .meals a { padding: .75rem 0; }
nav.tabs { display: flex; gap: .25rem; }
nav.tabs a { display: inline-flex; align-items: center; gap: .4rem; min-height: var(--tap); padding: 0 .8rem; border-radius: 999px; color: var(--muted); text-decoration: none; font-size: .95rem; }
nav.tabs a .short { display: none; }
nav.tabs a, .brand { white-space: nowrap; }
/* Between phone and wide screens, the short labels keep the bar on one line. */
@media (min-width: 720px) and (max-width: 899px) { nav.tabs a .long { display: none; } nav.tabs a .short { display: inline; } nav.tabs a { padding: 0 .65rem; } }
nav.tabs a[aria-current="page"] { background: var(--accent-soft); color: var(--ink); font-weight: 650; }
nav.tabs a[aria-current="page"] .ico { color: var(--accent); }
@media (max-width: 719px) {
  nav.tabs { position: fixed; left: 0; right: 0; bottom: 0; z-index: 5; background: color-mix(in srgb, var(--card) 86%, transparent); -webkit-backdrop-filter: saturate(1.6) blur(16px); backdrop-filter: saturate(1.6) blur(16px); border-top: 1px solid var(--line);
    padding: .2rem .25rem calc(.2rem + env(safe-area-inset-bottom)); justify-content: space-around; gap: 0; }
  nav.tabs a { flex: 1; flex-direction: column; gap: .1rem; padding: .3rem 0; border-radius: var(--r-sm); font-size: .75rem; min-height: 3.25rem; justify-content: center; }
  nav.tabs a .long { display: none; }
  nav.tabs a .short { display: inline; }
  nav.tabs a[aria-current="page"] { background: transparent; color: var(--accent); }
  body.has-tabs main { padding-bottom: 6.5rem; }
}

main { max-width: 54rem; margin: 0 auto; padding: 1rem 1rem 4rem; }
h1 { font-size: 1.85rem; line-height: 1.15; margin: .6rem 0 .3rem; letter-spacing: -.025em; font-weight: 750; }
.lede { color: var(--muted); margin: 0 0 1rem; }
h2 { font-size: 1.15rem; line-height: 1.3; margin: 0; letter-spacing: -.01em; }
h3 { font-size: .98rem; margin: 0 0 .4rem; }
.count { display: inline-block; min-width: 1.6rem; text-align: center; font-size: .8rem; font-weight: 600; color: var(--muted); background: var(--soft); border-radius: 999px; padding: .05rem .5rem; margin-left: .35rem; vertical-align: .15em; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: var(--r); padding: 1rem; margin: 0 0 1rem; box-shadow: var(--shadow); }
@media (min-width: 720px) { .card { padding: 1.25rem 1.4rem; } }
.sec-head { display: flex; align-items: center; justify-content: space-between; gap: .5rem; flex-wrap: wrap; margin: 0 0 .35rem; }
.sec-sub { color: var(--muted); font-size: .9rem; margin: 0 0 .9rem; }
.muted { color: var(--muted); font-size: .9rem; }
.meta { color: var(--muted); font-size: .86rem; }
.error, .flash { background: var(--card); border: 1px solid var(--line); border-left-width: 4px; padding: .75rem .9rem; border-radius: var(--r-sm); margin: 0 0 1rem; }
.error { border-left-color: var(--bad); }
.error::before { content: "Problem: "; font-weight: 700; }
.flash { border-left-color: var(--good); }

/* Section links: a row that stays at the top while scrolling a long page. */
nav.jump { position: sticky; top: 0; z-index: 4; background: var(--bg); margin: 0 -1rem .75rem; padding: .5rem 1rem; display: flex; gap: .4rem; overflow-x: auto; scrollbar-width: none; }
nav.jump::-webkit-scrollbar { display: none; }
nav.jump a { flex: none; display: inline-flex; align-items: center; gap: .35rem; min-height: var(--tap); font-size: .9rem; text-decoration: none; border: 1px solid var(--line); border-radius: 999px; padding: 0 .9rem; color: var(--ink); background: var(--card); }
nav.jump a.hot { border-color: var(--accent); background: var(--accent-soft); font-weight: 600; }

/* Rows */
.rows { list-style: none; margin: 0; padding: 0; }
.rows > li { display: flex; gap: .5rem .75rem; align-items: center; justify-content: space-between; flex-wrap: wrap; padding: .7rem 0; border-top: 1px solid var(--line); min-height: var(--tap); }
.rows > li:first-child { border-top: 0; }
.what { min-width: 0; flex: 1 1 13rem; overflow-wrap: anywhere; }
.what b { font-weight: 600; }
.acts { display: flex; gap: .4rem; align-items: center; flex-wrap: wrap; }

/* Forms and buttons */
form { margin: 0; }
form.inline { display: inline-flex; gap: .4rem; align-items: center; flex-wrap: wrap; }
form.addbar { display: flex; gap: .5rem; width: 100%; }
form.addbar input { flex: 1; min-width: 0; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: .75rem; align-items: end; }
.grid .wide { grid-column: 1 / -1; }
label { display: block; font-size: .85rem; font-weight: 550; color: var(--muted); margin-bottom: .25rem; }
input, select, textarea { font: inherit; font-size: 16px; color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: var(--r-sm); padding: .5rem .7rem; width: 100%; min-height: var(--tap); }
input:focus, select:focus, textarea:focus { border-color: var(--accent); }
textarea { min-height: 6rem; }
input.num { width: 4.5rem; }
select.small, input.small { width: auto; }
.choice { display: flex; gap: 1rem; flex-wrap: wrap; }
.choice label { display: inline-flex; gap: .45rem; align-items: center; color: var(--ink); font-size: .95rem; font-weight: 400; margin: 0; min-height: var(--tap); }
.choice input { width: 1.2rem; height: 1.2rem; min-height: 0; accent-color: var(--accent); }
button, .btn { font: inherit; font-size: .95rem; font-weight: 550; cursor: pointer; border-radius: var(--r-sm); min-height: var(--tap); padding: .4rem 1rem;
  border: 1px solid var(--line); background: var(--soft); color: var(--ink); white-space: nowrap; display: inline-flex; align-items: center; justify-content: center; gap: .4rem; text-decoration: none; }
button:hover, .btn:hover { border-color: var(--muted); }
button, .btn, nav.tabs a, nav.jump a, .pills a { transition: transform .08s ease, background-color .15s ease; }
button:active, .btn:active, nav.tabs a:active, nav.jump a:active, .pills a:active { transform: scale(.97); }
button.primary, .btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); font-weight: 650; }
button.ghost { background: transparent; border-color: transparent; color: var(--muted); }
button.ghost:hover { border-color: var(--line); color: var(--ink); }
button.x { width: var(--tap); padding: 0; font-size: 1.1rem; }
button.block, .btn.block { width: 100%; white-space: normal; text-align: center; }

/* Tick-off rows: the whole row is the button. */
button.check { background: transparent; border: 0; padding: .35rem 0; min-height: var(--tap); text-align: left; display: flex; justify-content: flex-start; gap: .8rem; align-items: flex-start; white-space: normal; width: 100%; font-weight: 400; border-radius: var(--r-sm); }
button.check .box { width: 1.5rem; height: 1.5rem; border: 2px solid var(--muted); border-radius: 7px; flex: none; margin-top: .05rem; display: inline-flex; align-items: center; justify-content: center; font-size: .95rem; color: var(--accent-ink); }
.done button.check .box { background: var(--good); border-color: var(--good); }
.done button.check .box::after { content: "✓"; font-weight: 800; color: var(--card); }
.done .what b, .done .what .qty { color: var(--muted); text-decoration: line-through; }
.qty { color: var(--muted); font-size: .9rem; margin-left: .3rem; }

/* Groups (grocery store sections) */
.group + .group { margin-top: .9rem; }
.group-h { font-size: .78rem; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: 0; padding: .4rem 0; border-bottom: 1px solid var(--line); display: flex; justify-content: space-between; }
.group .rows > li:first-child { border-top: 0; }

/* Tags */
.tag { display: inline-block; font-size: .72rem; font-weight: 650; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); background: var(--soft); border-radius: 6px; padding: .1rem .4rem; margin-right: .4rem; vertical-align: .1em; }
.sale { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 0 .35rem; font-size: .84rem; color: var(--ink); background: var(--good-soft); border: 1px solid color-mix(in srgb, var(--good) 35%, transparent); border-radius: 8px; padding: .1rem .5rem; margin: .3rem .3rem 0 0; max-width: 100%; }
.sale .k { font-size: .7rem; font-weight: 800; letter-spacing: .06em; text-transform: uppercase; color: var(--good); }
.sale .on { color: var(--muted); font-size: .8rem; }
.chips { display: flex; flex-wrap: wrap; gap: .4rem; list-style: none; padding: 0; margin: 0 0 .75rem; }
.chips li { display: inline-flex; align-items: center; background: var(--soft); border-radius: 999px; padding: 0 0 0 .85rem; font-size: .92rem; min-height: var(--tap); }
.chips button { border-radius: 999px; }

/* Empty states */
.empty { color: var(--muted); font-size: .92rem; margin: .25rem 0; border: 1px dashed var(--line); border-radius: var(--r-sm); padding: .9rem 1rem; }
.empty b { display: block; color: var(--ink); font-size: .98rem; margin-bottom: .15rem; }
.empty q { font-style: italic; quotes: "“" "”"; }

/* Week view: one row per day, date on the left. */
.week { list-style: none; margin: 0; padding: 0; }
.week > li { display: grid; grid-template-columns: 3.5rem 1fr; gap: .75rem; padding: .75rem 0; border-top: 1px solid var(--line); }
.week > li:first-child { border-top: 0; }
.date { text-align: center; border-radius: var(--r-sm); padding: .35rem 0; background: var(--soft); align-self: start; line-height: 1.15; }
.date .wd { display: block; font-size: .72rem; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
.date .dn { display: block; font-size: 1.35rem; font-weight: 700; }
.today .date { background: var(--accent); color: var(--accent-ink); }
.today .date .wd { color: inherit; }
.now { display: inline-block; font-size: .72rem; font-weight: 750; text-transform: uppercase; letter-spacing: .06em; color: var(--accent); margin-bottom: .1rem; }
.meals { list-style: none; margin: 0; padding: 0; }
.meals > li { display: flex; align-items: center; justify-content: space-between; gap: .5rem; min-height: 2.25rem; }
.meals .nm { font-weight: 600; }
.meals .meta { white-space: nowrap; }
.nothing { color: var(--muted); font-size: .92rem; font-style: italic; padding: .35rem 0; display: block; }
@media (min-width: 720px) { .week > li { grid-template-columns: 4rem 1fr; } }

/* Cards in a grid (recipes) */
.tiles { list-style: none; margin: 0; padding: 0; display: grid; gap: .75rem; grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr)); }
.tile { border: 1px solid var(--line); border-radius: var(--r-sm); background: var(--card); scroll-margin-top: 4.5rem; }
.tile > details > summary { padding: .8rem .9rem; display: flex; gap: .75rem; align-items: flex-start; min-height: var(--tap); }
.tile > details[open] { padding-bottom: .9rem; }
.tile > details > *:not(summary) { margin-left: .9rem; margin-right: .9rem; }
.tile > details[open] > summary { border-bottom: 1px solid var(--line); margin-bottom: .75rem; }
.mono { width: 2.6rem; height: 2.6rem; border-radius: 10px; flex: none; display: flex; align-items: center; justify-content: center; font-weight: 750; font-size: 1.1rem; color: #fff; }
.facts { display: flex; flex-wrap: wrap; gap: .15rem .7rem; color: var(--muted); font-size: .84rem; margin-top: .15rem; }
.warn-note { font-size: .82rem; color: var(--muted); border-left: 3px solid var(--accent); padding-left: .5rem; margin-top: .3rem; }

/* Disclosure */
details > summary { cursor: pointer; list-style: none; }
details > summary::-webkit-details-marker { display: none; }
.more > summary { display: inline-flex; align-items: center; gap: .4rem; min-height: var(--tap); color: var(--accent); font-weight: 600; font-size: .95rem; }
.more > summary::before { content: "+"; font-size: 1.15rem; line-height: 1; width: 1rem; text-align: center; }
.more[open] > summary::before { content: "−"; }
.more[open] > summary { margin-bottom: .5rem; }
.sub { margin: .25rem 0 0; padding-left: 1.2rem; }
.sub li { margin: .15rem 0; }

/* Progress */
.progress { display: flex; align-items: center; gap: .6rem; margin-top: .4rem; }
.bar { flex: 1; height: 8px; background: var(--soft); border-radius: 999px; overflow: hidden; max-width: 18rem; }
.bar span { display: block; height: 100%; background: var(--accent); border-radius: 999px; }
.pct { font-size: .85rem; font-weight: 650; min-width: 2.6rem; }
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr)); gap: .6rem; margin: .5rem 0 1rem; }
.stat { background: var(--card); border: 1px solid var(--line); border-radius: var(--r-sm); padding: .6rem .8rem; }
.stat b { display: block; font-size: 1.4rem; line-height: 1.2; }
.stat span { color: var(--muted); font-size: .82rem; }

.weeknav { display: flex; gap: .4rem; align-items: center; flex-wrap: wrap; }
.weeknav a { min-height: var(--tap); display: inline-flex; align-items: center; padding: 0 .6rem; border-radius: var(--r-sm); text-decoration: none; font-weight: 550; }
.weeknav a:hover { background: var(--soft); }
.callout { border-color: var(--accent); border-left-width: 4px; }
.copy { display: flex; gap: .4rem; align-items: center; margin: .5rem 0; }
.copy code { flex: 1; min-width: 0; overflow-wrap: anywhere; background: var(--soft); border-radius: 8px; padding: .5rem .6rem; font-size: .88rem; }
.reply { border-left: 3px solid var(--line); padding-left: .6rem; margin-top: .35rem; }
.reply::before { content: "Reply: "; color: var(--muted); font-size: .85rem; }
.hero { background: var(--accent-soft); border-color: transparent; }
.hero .eyebrow { font-size: .75rem; font-weight: 750; text-transform: uppercase; letter-spacing: .07em; color: var(--accent); margin: 0; }
.hero .big { font-size: 1.4rem; font-weight: 700; margin: .1rem 0 0; line-height: 1.25; }

/* Intake pages: genre sections that fold, one-tap choice chips per title, a save bar in reach. */
.fold > summary { display: flex; align-items: center; justify-content: space-between; gap: .5rem; flex-wrap: wrap; min-height: var(--tap); }
.fold > summary::after { content: "+"; font-size: 1.3rem; line-height: 1; color: var(--accent); margin-left: auto; }
.fold[open] > summary::after { content: "−"; }
.fold[open] > summary { margin-bottom: .4rem; }
.fold .h2 { font-size: 1.15rem; font-weight: 700; letter-spacing: -.01em; }
.seg { border: 0; margin: 0; padding: 0; min-width: 0; display: flex; flex-wrap: wrap; gap: .35rem; }
.seg label { position: relative; display: inline-flex; margin: 0; color: var(--ink); font-size: .9rem; font-weight: 450; }
.seg input { position: absolute; opacity: 0; width: 1px; height: 1px; min-height: 0; margin: 0; padding: 0; }
.seg span { display: inline-flex; align-items: center; min-height: var(--tap); padding: 0 .8rem; border: 1px solid var(--line); border-radius: 999px; background: var(--card); cursor: pointer; }
.seg input:checked + span { background: var(--accent-soft); border-color: var(--accent); font-weight: 650; }
.seg input:checked + span::before { content: "✓"; margin-right: .3rem; color: var(--accent); }
.seg input:focus-visible + span { outline: 3px solid var(--focus); outline-offset: 2px; }
.pick .acts { flex: 1 1 100%; }
.have { font-size: .86rem; margin-top: .15rem; }
.savebar { position: sticky; bottom: 0; z-index: 3; background: var(--bg); padding: .6rem 0; display: flex; gap: .75rem; align-items: center; flex-wrap: wrap; }
@media (max-width: 719px) { .savebar { bottom: calc(3.65rem + env(safe-area-inset-bottom)); } }
/* Ranking: "which was better?" as two big buttons; map links under a place. */
.duel { display: grid; grid-template-columns: 1fr 1fr; gap: .75rem; margin: .5rem 0 1rem; }
.duel button { width: 100%; min-height: 7.5rem; font-size: 1.15rem; font-weight: 700; white-space: normal; flex-direction: column; background: var(--card); border-width: 2px; }
.duel button:hover { border-color: var(--accent); }
.duel small, .tiers small { display: block; font-size: .82rem; font-weight: 450; color: var(--muted); }
.tiers { display: grid; gap: .6rem; margin: .5rem 0 1rem; }
.tiers button { width: 100%; min-height: 3.75rem; font-size: 1.1rem; white-space: normal; flex-direction: column; }
.maplinks a { font-size: .84rem; padding: .6rem 0; }
.stat b, .pct, .count, .ring-num b, .date .dn { font-variant-numeric: tabular-nums; }

/* Pages slide into each other where the browser can (no script). */
@view-transition { navigation: auto; }
@media (prefers-reduced-motion: reduce) {
  @view-transition { navigation: none; }
  button, .btn, nav.tabs a, nav.jump a, .pills a { transition: none; }
  button:active, .btn:active, nav.tabs a:active, nav.jump a:active, .pills a:active { transform: none; }
}

/* Today (/) */
.today-head { margin: .25rem 0 1rem; }
.today-head h1 { margin: .1rem 0 0; }
.eyebrow { font-size: .75rem; font-weight: 750; text-transform: uppercase; letter-spacing: .07em; color: var(--accent); margin: 0; }
.today-grid { display: grid; gap: 0 1rem; }
@media (min-width: 720px) { .today-grid { grid-template-columns: 1fr 1fr; align-items: start; } }
.today-cal { display: flex; align-items: center; gap: 1.1rem; }
.ring-wrap { position: relative; width: 6.75rem; height: 6.75rem; flex: none; }
.ring { width: 100%; height: 100%; transform: rotate(-90deg); }
.ring circle { fill: none; stroke: var(--soft); stroke-width: 10; }
.ring .fill { stroke: var(--accent); stroke-linecap: round; }
.ring.over .fill { stroke: var(--bad); }
.ring-num { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; line-height: 1.1; }
.ring-num b { font-size: 1.4rem; font-weight: 750; letter-spacing: -.02em; }
.ring-num span { font-size: .72rem; color: var(--muted); text-transform: uppercase; letter-spacing: .06em; }
.cal-text { min-width: 0; }
.cal-text h2 { margin-bottom: .15rem; }
.cal-text p { margin: .1rem 0; }
.over-text { color: var(--bad); font-weight: 650; font-size: .9rem; }
.big-line { display: flex; gap: .75rem; align-items: center; margin: .5rem 0 .75rem; }
.big-line b { display: block; font-size: 1.1rem; font-weight: 650; }
.pills { display: flex; gap: .4rem; flex-wrap: wrap; }
.pills a { display: inline-flex; align-items: center; min-height: var(--tap); padding: 0 .9rem; border-radius: 999px; background: var(--soft); color: var(--ink); text-decoration: none; font-size: .92rem; font-weight: 550; }
.rows.compact .what { flex-basis: 9rem; }
.see { display: inline-flex; align-items: center; min-height: var(--tap); padding: 0 .3rem; font-weight: 600; font-size: .92rem; text-decoration: none; }
.news q, .can-do q { quotes: "“" "”"; }
.ver { font-size: .72rem; color: var(--muted); background: var(--soft); border-radius: 6px; padding: 0 .35rem; margin-left: .15rem; white-space: nowrap; }
.areas { list-style: none; margin: 0; padding: 0; display: grid; gap: 0 1.5rem; }
@media (min-width: 720px) { .areas { grid-template-columns: 1fr 1fr; } }
.areas > li { padding: .7rem 0 .4rem; border-top: 1px solid var(--line); }
.says { margin: 0; padding-left: 1.1rem; font-size: .94rem; }
.says li { margin: .15rem 0; }
.links { display: flex; flex-wrap: wrap; gap: 0 1rem; margin: .1rem 0 0; font-size: .92rem; }
.links a { display: inline-block; padding: .6rem 0; font-weight: 550; }
`;

const HEADERS = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY' };
const HEAD = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex"><meta name="color-scheme" content="light dark">
<link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/icon-180.png">`;
// The owner's pages can be added to a phone's home screen and open full screen, like an app.
const APP_HEAD = `<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#1e1d1b" media="(prefers-color-scheme: dark)">
<meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Hub"><meta name="apple-mobile-web-app-status-bar-style" content="default">`;

const MANIFEST = JSON.stringify({
  name: 'Claude Hub', short_name: 'Hub', start_url: '/', scope: '/', display: 'standalone',
  background_color: '#f6f5f1', theme_color: '#ffffff',
  icons: [
    { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    { src: '/icon-180.png', sizes: '180x180', type: 'image/png' },
  ],
});
const fromBase64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const ASSETS = {
  '/manifest.webmanifest': () => [MANIFEST, 'application/manifest+json'],
  '/icon.svg': () => [ICON_SVG, 'image/svg+xml'],
  '/icon-180.png': () => [fromBase64(ICON_180_PNG), 'image/png'],
  '/icon-512.png': () => [fromBase64(ICON_512_PNG), 'image/png'],
};

/** The app manifest and icons, served to anyone: they say nothing about the owner. Null for other paths. */
export function appAsset(pathname) {
  const asset = ASSETS[pathname];
  if (!asset) return null;
  const [body, type] = asset();
  return new Response(body, { headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' } });
}
export const APP_ASSETS = Object.keys(ASSETS);

/** A full page with the nav bar. */
export function appPage(title, active, body, status = 200) {
  const nav = NAV.map(([href, label, short, ico]) =>
    `<a href="${href}"${href === active ? ' aria-current="page"' : ''}>${icon(ico)}<span class="long">${esc(label)}</span><span class="short">${esc(short)}</span></a>`
  ).join('');
  const html = `<!doctype html><html lang="en"><head>${HEAD}${APP_HEAD}<title>${esc(title)} · Claude Hub</title><style>${CSS}</style></head>
<body class="has-tabs"><header class="top"><div class="in"><a class="brand" href="/">Claude Hub</a><nav class="tabs" aria-label="Pages">${nav}</nav><a class="gear" href="/setup" aria-label="Settings" title="Settings">${icon('sliders')}</a></div></header><main>${body}</main></body></html>`;
  return new Response(html, { status, headers: HEADERS });
}

/** A page for someone the owner shared something with: no owner nav, no links into the hub. `ico`: tv, book, pot or list. */
export function sharedShell(title, body, status = 200, ico = 'pot') {
  const html = `<!doctype html><html lang="en"><head>${HEAD}<title>${esc(title)}</title><style>${CSS}</style></head>
<body><header class="top"><div class="in"><span class="brand">${icon(ICON[ico] ? ico : 'pot')} ${esc(title)}</span></div></header><main>${body}</main></body></html>`;
  return new Response(html, { status, headers: HEADERS });
}

/**
 * Run one of the hub's tools, exactly as Claude would. Empty form values are left out, except with
 * `keepEmpty` (an edit form that sends only the fields that changed, where "" clears one).
 */
export function call(ctx, name, args, { keepEmpty = false } = {}) {
  const tool = TOOLS.get(name);
  if (!tool) throw new Error(`no tool ${name}`);
  const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined && (keepEmpty || v !== '')));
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

export function ratingSelect(name = 'rating', value, placeholder = 'Rating', label = placeholder) {
  const opts = [`<option value="">${esc(placeholder)}</option>`];
  for (let i = 10; i >= 0; i--) {
    // A rating with a decimal (an imported 4.25 stars is 8.5) keeps its own option, so saving the row keeps it.
    if (typeof value === 'number' && !Number.isInteger(value) && value > i && value < i + 1) opts.push(`<option value="${value}" selected>${value}/10</option>`);
    opts.push(`<option value="${i}"${value === i ? ' selected' : ''}>${i}/10</option>`);
  }
  return `<select class="small" name="${esc(name)}" aria-label="${esc(label)}">${opts.join('')}</select>`;
}

/** Hidden fields every action form carries. */
export function hidden(fields) {
  return Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join('');
}

/**
 * A one-button form. `button` is trusted HTML; `label` (escaped) names it for screen readers. `confirm`
 * goes into the handler as a JSON string, so a name with an apostrophe (Ender's Game) still asks first.
 */
export function act(action, fields, button, { cls = '', confirm, label } = {}) {
  return `<form class="inline" method="post"${confirm ? ` onsubmit="return confirm(${esc(JSON.stringify(confirm))})"` : ''}>${hidden({ action, ...fields })}<button class="${cls}"${label ? ` aria-label="${esc(label)}"` : ''}>${button}</button></form>`;
}

/** A section heading with an optional count and something on the right (trusted HTML). */
export function sectionHead(title, { count, side = '', id } = {}) {
  return `<div class="sec-head"><h2${id ? ` id="${esc(id)}"` : ''}>${esc(title)}${count !== undefined ? ` <span class="count">${esc(count)}</span>` : ''}</h2>${side}</div>`;
}

/** An empty state: what goes here, then the next step. Both are trusted HTML. */
export function emptyState(title, hint = '') {
  return `<div class="empty"><b>${title}</b>${hint}</div>`;
}

/**
 * A sale tag. Deal text from the tools looks like "Store: $1.99 lb (Item in the ad)";
 * anything else is shown as is. Starts with the word "Sale", so colour is not the only cue.
 */
export function saleTag(deal) {
  const m = /^(.+?): (.+?)(?: \((.+)\))?$/.exec(String(deal ?? ''));
  const body = m ? `<span>${esc(m[1])}</span> <b>${esc(m[2])}</b>${m[3] ? ` <span class="on">${esc(m[3])}</span>` : ''}` : `<span>${esc(deal)}</span>`;
  return `<span class="sale"><span class="k">Sale</span> ${body}</span>`;
}

/** "2026-12-01" -> "Tue, Dec 1" */
export function fmtDay(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day))) return esc(day ?? '');
  return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${day}T12:00:00Z`));
}

/** The date block of a week row: weekday over day number. */
export function dateBlock(day) {
  const d = new Date(`${day}T12:00:00Z`);
  const wd = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' }).format(d);
  return `<div class="date" aria-hidden="true"><span class="wd">${esc(wd)}</span><span class="dn">${d.getUTCDate()}</span></div>`;
}

/** A colour from a name, for decorative initials tiles. Mid lightness keeps white text readable in both modes. */
export function hue(name) {
  let h = 0;
  for (const c of String(name ?? '')) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `hsl(${h} 45% 36%)`;
}

export const dot = ' · ';
// Skips missing parts, including the false/0 that `cond && text` gives.
export const meta = (...parts) => parts.filter((p) => p !== undefined && p !== null && p !== '' && p !== false && p !== 0).map((p) => esc(p)).join(dot);
