// The owner's pages: Today (/, home.js: today across the hub, what's new and what it can do), and
// for adding and browsing data by hand: /media, /books, /kitchen and /places,
// and the quick-add pages (/books/intake, /media/intake, /food/intake, /places/intake).
// /food (restaurants and their ranking), /places/map (everything by city, with map links) and
// /places/rank (rank a restaurant or place by comparison) sit under the Places tab.
// Signed in with the same passphrase session as /setup. Every change goes through the same
// tools Claude uses, so the pages and Claude always see the same data.
//
// A page module is { title, nav?, render(ctx, url, { error }) -> html, actions: { name: (form, ctx) -> anchor? } }.
// `nav` is the tab to highlight when it is not the page's own path (/books/intake -> /books).
// /books/import and /media/import read uploaded CSV exports a piece per request (imports.js).
// An action may instead return { flash }: HTML shown once on the page instead of redirecting, for
// things that must not end up in a URL or the browser history (a new share link).
//
// /s/<token> is the page for someone the owner shared the kitchen with (see shared.js).
import { ToolError } from '../core/tools.js';
import { checkSession, readCookie, SESSION_COOKIE } from '../core/hub.js';
import { toolContext } from '../core/context.js';
import { loginPage, setupNeeded, redirect } from '../setup.js';
import { appPage, appAsset } from './shell.js';
import home from './home.js';
import { esc } from '../html.js';
import media, { intake as mediaIntake } from './media.js';
import books, { intake as booksIntake } from './books.js';
import kitchen from './kitchen.js';
import { booksImport, mediaImport } from './imports.js';
import places, { intake as placesIntake } from './places.js';
import food, { intake as foodIntake } from './food.js';
import placesMap from './map.js';
import rank from './rank.js';
import { handleShared } from './shared.js';

export const PAGES = {
  '/': home,
  '/media': media, '/media/intake': mediaIntake, '/media/import': mediaImport,
  '/books': books, '/books/intake': booksIntake, '/books/import': booksImport,
  '/kitchen': kitchen,
  '/places': places, '/places/intake': placesIntake, '/food/intake': foodIntake,
  '/food': food, '/places/map': placesMap, '/places/rank': rank,
};

async function render(page, ctx, url, error, status = 200, flash = '') {
  const body = await page.render(ctx, url, { error });
  return appPage(page.title, page.nav || url.pathname, (error ? `<p class="error" role="alert">${esc(error)}</p>` : '') + (flash ? `<div class="flash" role="status">${flash}</div>` : '') + body, status);
}

/** Where to go after a form: the same page, keeping its query (e.g. which week) and jumping to a section. */
function backTo(url, form, anchor) {
  const q = String(form.get('back') || '');
  const query = /^\?[\w=&.-]{0,100}$/.test(q) ? q : '';
  return url.pathname + query + (anchor && /^[\w-]+$/.test(anchor) ? `#${anchor}` : '');
}

/**
 * Handles the pages in PAGES; returns null for any other path.
 * @param {Request} request
 * @param {object} env
 */
export async function handleApp(request, env) {
  const url = new URL(request.url);
  const shared = url.pathname.startsWith('/s/') ? url.pathname.slice(3) : null;
  if (shared !== null) return handleShared(request, env, url, shared);
  const asset = request.method === 'GET' && appAsset(url.pathname);
  if (asset) return asset;
  const page = PAGES[url.pathname];
  if (!page) return null;
  if (!env.OWNER_PASSPHRASE) return setupNeeded();
  const signedIn = await checkSession(env.OWNER_PASSPHRASE, readCookie(request, SESSION_COOKIE));
  // Signed out, / is the plain "hub is running" page (setup.js), which says nothing about the owner.
  if (!signedIn) return url.pathname === '/' ? null : loginPage(undefined, url.pathname);

  const ctx = await toolContext(env, 'web');
  if (request.method === 'GET') return render(page, ctx, url);
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });

  // Forms are only accepted from this hub's own pages.
  if (request.headers.get('Origin') !== url.origin) return new Response('Forbidden', { status: 403 });
  const form = await request.formData();
  const action = page.actions[String(form.get('action') || '')];
  if (!action) return new Response('Unknown action', { status: 400 });
  try {
    const out = await action(form, ctx, url);
    if (out && typeof out === 'object' && out.flash) return render(page, ctx, url, undefined, 200, out.flash);
    return redirect(backTo(url, form, out));
  } catch (err) {
    if (err instanceof ToolError) return render(page, ctx, url, err.message, 400);
    throw err;
  }
}
