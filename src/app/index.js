// The owner's pages for adding and browsing data by hand: /media, /books and /kitchen.
// Signed in with the same passphrase session as /setup. Every change goes through the same
// tools Claude uses, so the pages and Claude always see the same data.
//
// A page module is { title, render(ctx, url, { error }) -> html, actions: { name: (form, ctx) -> anchor? } }.
import { ToolError } from '../core/tools.js';
import { checkSession, readCookie, SESSION_COOKIE } from '../core/hub.js';
import { toolContext } from '../core/context.js';
import { loginPage, setupNeeded, redirect } from '../setup.js';
import { appPage } from './shell.js';
import { esc } from '../html.js';
import media from './media.js';
import books from './books.js';
import kitchen from './kitchen.js';

export const PAGES = { '/media': media, '/books': books, '/kitchen': kitchen };

async function render(page, ctx, url, error, status = 200) {
  const body = await page.render(ctx, url, { error });
  return appPage(page.title, url.pathname, (error ? `<p class="error" role="alert">${esc(error)}</p>` : '') + body, status);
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
  const page = PAGES[url.pathname];
  if (!page) return null;
  if (!env.OWNER_PASSPHRASE) return setupNeeded();
  const signedIn = await checkSession(env.OWNER_PASSPHRASE, readCookie(request, SESSION_COOKIE));
  if (!signedIn) return loginPage(undefined, url.pathname);

  const ctx = await toolContext(env, 'web');
  if (request.method === 'GET') return render(page, ctx, url);
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });

  // Forms are only accepted from this hub's own pages.
  if (request.headers.get('Origin') !== url.origin) return new Response('Forbidden', { status: 403 });
  const form = await request.formData();
  const action = page.actions[String(form.get('action') || '')];
  if (!action) return new Response('Unknown action', { status: 400 });
  try {
    const anchor = await action(form, ctx);
    return redirect(backTo(url, form, anchor));
  } catch (err) {
    if (err instanceof ToolError) return render(page, ctx, url, err.message, 400);
    throw err;
  }
}
