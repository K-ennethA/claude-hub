// The hub's own pages:
//   /        signed out: a plain "this hub is running" page (says nothing about the owner or the
//            data); signed in, the owner's Today page (src/app/home.js) answers instead
//   /setup   the owner's settings: connect Claude, time zone, API keys, share links (with what
//            was changed through each, and Undo). Signed in with the
//            owner passphrase (the OWNER_PASSPHRASE secret, asked for by the Deploy button).
//
// No passphrase set = the hub is unclaimed and only shows how to set one. Nobody can claim a
// fresh hub from the web, so a stranger who finds the URL first gets nothing.
import { esc, htmlResponse, copyField, COPY_SCRIPT } from './html.js';
import {
  sameSecret,
  getSettings,
  setSetting,
  validTimeZone,
  timeZoneOf,
  createKey,
  listKeys,
  revokeKey,
  makeSession,
  checkSession,
  readCookie,
  SESSION_COOKIE,
} from './core/hub.js';
import { updateStatus, normalizeRepoUrl } from './core/updates.js';
import { UPSTREAM } from './version.js';
import { toolContext } from './core/context.js';
import { ToolError } from './core/tools.js';
import { createGrant, revokeGrants, SCOPES } from './core/grants.js';
import { undoChange } from './core/changes.js';
import { loadGroups } from './core/lists.js';
import { grantsWithHistory, grantWhat, historyHtml, grantMeta, grantPowers } from './app/shares.js';

const MIN_PASSPHRASE = 12;

export function setupNeeded() {
  return htmlResponse(
    'Finish setting up your Claude Hub',
    `<h1>Almost there: choose a passphrase</h1>
<p>This hub is deployed but has no owner passphrase yet, so nobody can use it. Add one in Cloudflare:</p>
<ol>
  <li>Open the <a href="https://dash.cloudflare.com/?to=/:account/workers-and-pages" rel="noopener">Cloudflare dashboard</a>, then <b>Workers &amp; Pages</b>, then this hub.</li>
  <li>Go to <b>Settings</b>, then <b>Variables and Secrets</b>, and click <b>Add</b>.</li>
  <li>Type: <b>Secret</b>. Name: <code>OWNER_PASSPHRASE</code>. Value: a passphrase only you know, ${MIN_PASSPHRASE}+ characters. Save and deploy.</li>
  <li>Come back and reload this page.</li>
</ol>`,
    503
  );
}

// Pages the sign-in form may return to.
const NEXT_PAGES = ['/', '/setup', '/media', '/books', '/kitchen', '/books/intake', '/media/intake', '/places', '/places/intake', '/food/intake'];

export function loginPage(error, next = '/setup') {
  if (!NEXT_PAGES.includes(next)) next = '/setup';
  return htmlResponse(
    'Sign in to your Claude Hub',
    `<h1>Sign in to your Claude Hub</h1>
${error ? `<p class="warn">${esc(error)}</p>` : ''}
<form method="post" action="/setup">
  <input type="hidden" name="action" value="login">
  <input type="hidden" name="next" value="${esc(next)}">
  <label for="pp">Owner passphrase</label>
  <input id="pp" type="password" name="passphrase" autocomplete="current-password" required autofocus>
  <button>Sign in</button>
</form>`,
    error ? 401 : 200
  );
}

function fmt(ts) {
  return ts ? esc(String(ts).slice(0, 16).replace('T', ' ')) + ' UTC' : 'never';
}

function newKeyBox(origin, k) {
  return `<div class="box ok">
<p><b>Key "${esc(k.name)}" created.</b> Copy it now: it is not stored and won't be shown again.</p>
${copyField('newkey', k.key)}
<p class="muted">Claude Code on a computer (run once in a terminal):</p>
${copyField('cc', `claude mcp add --transport http --scope user claude-hub ${origin}/mcp --header "Authorization: Bearer ${k.key}"`)}
<p class="muted">Session index on a computer (from a copy of this project):</p>
${copyField('hook', `node hooks/install.mjs --url ${origin} --key ${k.key}`)}
<p class="muted">iPhone Shortcuts and scripts: POST JSON to <code>${esc(origin)}/api/tools/&lt;tool name&gt;</code> with the header <code>Authorization: Bearer &lt;key&gt;</code>.</p>
</div>`;
}

function updatesSection(u) {
  const date = (ts) => esc(String(ts || '').slice(0, 10));
  const runLink = u.repo
    ? `<a href="${esc(u.repo)}/actions/workflows/update.yml" rel="noopener">open your hub's updater on GitHub</a>, click <b>Run workflow</b>${u.major ? ', tick <b>Also install a major version</b>' : ''}, then <b>Run workflow</b> again`
    : 'add your GitHub copy below, and a link to update will appear here';
  let line;
  if (u.available && u.major) {
    line = `<p class="warn"><b>${esc(u.latest.tag)}</b> is a major update (released ${date(u.latest.published_at)}) and may change how things work, so it installs only when you choose. <a href="${esc(u.latest.url)}" rel="noopener">What's new</a>. To install it, ${runLink}.</p>`;
  } else if (u.available) {
    line = `<p class="ok"><b>${esc(u.latest.tag)}</b> is available (released ${date(u.latest.published_at)}). <a href="${esc(u.latest.url)}" rel="noopener">What's new</a>. Your hub installs it on its own within a few days. To install it now, ${runLink}.</p>`;
  } else if (u.latest) {
    line = '<p class="muted">You are up to date.</p>';
  } else {
    line = '<p class="muted">Could not check for updates right now.</p>';
  }
  return `<h2>4. Updates</h2>
<p>This hub runs version <b>${esc(u.current)}</b>.</p>
${line}
<form method="post" action="/setup">
  <input type="hidden" name="action" value="repo">
  <label for="repo" class="muted">Your hub's copy on GitHub (where its updater runs)</label>
  <input type="text" id="repo" name="repo" value="${esc(u.repo)}" placeholder="https://github.com/you/claude-hub">
  <button>Save</button>
</form>`;
}

/** What a new link can share: the built-in scopes, then each list, trip and occasion. */
function shareChoices(groups) {
  const own = Object.entries(SCOPES).filter(([, s]) => !s.target).map(([k, s]) => [k, s.label]);
  const of = (types, scope) => groups.filter((g) => types.includes(g.type)).map((g) => [`${scope}:${g.id}`, `${g.name} (${g.type})`]);
  return [...own, ...of(['list'], 'list'), ...of(['trip', 'occasion'], 'trip')];
}

/** Share links: each with what it shares, what was changed through it (with Undo), and Revoke. */
async function sharingSection(env, origin, made) {
  const ctx = await toolContext(env, 'web');
  const [{ grants, history, targets }, groups] = await Promise.all([grantsWithHistory(ctx), loadGroups(ctx.store)]);
  const row = (g) => `<li><div class="what"><b>${esc(g.name)}</b><div class="meta">${esc(grantWhat(g, targets))} · ${esc(grantMeta(g))}</div>
${historyHtml(history.get(`grant:${g.id}`))}</div>
<form class="inline" method="post" action="/setup" onsubmit="return confirm('Revoke this link? It stops working right away.')"><input type="hidden" name="action" value="share_revoke"><input type="hidden" name="id" value="${esc(g.id)}"><button aria-label="Revoke the link for ${esc(g.name)}">Revoke</button></form></li>`;
  return `<h2 id="sharing">5. Share links</h2>
<p class="muted">A private link shows one thing (the meal plan and grocery list, the watchlist, the reading list, one list or one trip) to someone without an account, and nothing else in your hub. An edit link lets them add to it; what they change is listed under the link, with Undo. Claude can make them too: "share my comfort movies list with Mom".</p>
${made ? `<div class="box ok"><p><b>Link for ${esc(made.grant.name)}</b>: they can ${esc(grantPowers(made.grant))}. Copy it now: it is shown only once.</p>${copyField('share-url', `${origin}/s/${made.token}`)}</div>` : ''}
${grants.length ? `<div class="box"><ul class="rows">${grants.map(row).join('')}</ul></div>` : '<p class="muted">No share links.</p>'}
<form method="post" action="/setup" class="box">
  <h3 style="font-size:1rem;margin:.75rem 0 .5rem">New link</h3>
  <input type="hidden" name="action" value="share_create">
  <label for="sh-what">Share</label>
  <select id="sh-what" name="what">${shareChoices(groups).map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}</select>
  <label for="sh-name">With</label>
  <input type="text" id="sh-name" name="name" maxlength="40" required placeholder="Mom">
  <label class="check"><input type="checkbox" name="can_edit" value="1"> They can add to it</label>
  <button>Make a link</button>
</form>`;
}

/** The new link's scope and target from the form's `what`, or a ToolError. */
async function shareTarget(ctx, what) {
  if (SCOPES[what] && !SCOPES[what].target) return { scope: what };
  const m = /^(list|trip):(.+)$/.exec(what);
  const g = m && (await loadGroups(ctx.store)).find((x) => x.id === m[2]);
  if (!g) throw new ToolError('That list or trip is gone.');
  return { scope: m[1], target: g };
}

async function dashboard(env, origin, { newKey, newGrant, fetchImpl } = {}) {
  const settings = await getSettings(env.DB);
  const tz = timeZoneOf(settings, env);
  const tzSource = validTimeZone(settings.timezone) ? 'chosen here' : validTimeZone(env.TIMEZONE) ? 'from the TIMEZONE setting' : 'default';
  const keys = await listKeys(env.DB);
  const weak = String(env.OWNER_PASSPHRASE).length < MIN_PASSPHRASE;
  const updates = await updateStatus(env.DB, fetchImpl ? { fetchImpl } : {});

  const keyRows = keys.length
    ? `<table><tr><th>Name</th><th>Created</th><th>Last used</th><th></th></tr>${keys
        .map(
          (k) => `<tr><td>${esc(k.name)}</td><td>${fmt(k.created_at)}</td><td>${fmt(k.last_used_at)}</td><td>
<form class="inline" method="post" action="/setup" onsubmit="return confirm('Revoke this key? Anything using it stops working.')">
<input type="hidden" name="action" value="revoke_key"><input type="hidden" name="id" value="${esc(k.id)}"><button>Revoke</button></form></td></tr>`
        )
        .join('')}</table>`
    : '<p class="muted">No keys yet.</p>';

  return htmlResponse(
    'Your Claude Hub',
    `<h1>Your Claude Hub</h1>
<p class="muted">Only you can see this page. Your data stays in your own Cloudflare account.</p>
<p class="links"><a href="/media">Shows &amp; movies</a><a href="/books">Books</a><a href="/kitchen">Kitchen</a><a href="/places">Places</a></p>
${weak ? `<p class="warn">Your passphrase is shorter than ${MIN_PASSPHRASE} characters. Anyone who guesses it can read your data: change <code>OWNER_PASSPHRASE</code> in Cloudflare to something longer.</p>` : ''}

<h2>1. Connect Claude</h2>
<p>In Claude, open <b>Settings</b>, then <b>Connectors</b>, then <b>Add custom connector</b>. Paste this address, then sign in with your passphrase when it asks.</p>
${copyField('mcp', `${origin}/mcp`)}
<p class="muted">Then try: "log 2 eggs and toast for breakfast" or "add Dune to my watchlist".</p>
<p><b>Optional: add the skills</b> for charts, weekly reviews and recommendations. In Claude, open <b>Customize</b>, then <b>Plugins</b>, then <b>Add marketplace</b>. Paste this, then install <b>personal-hub</b>:</p>
${copyField('skills', `https://github.com/${UPSTREAM}`)}
<p class="muted">In Claude Code: <code>/plugin marketplace add ${esc(UPSTREAM)}</code>, then <code>/plugin install personal-hub@personal-hub</code>.</p>

<h2>2. Your time zone</h2>
<p>Decides what "today" means when you log something. Now: <b>${esc(tz)}</b> <span class="muted">(${tzSource})</span>.</p>
${tzSource === 'chosen here' ? '' : '<p class="warn">Check this is your time zone and press Save, so late-evening logs land on the right day.</p>'}
<form method="post" action="/setup">
  <input type="hidden" name="action" value="timezone">
  <input type="text" id="tz" name="timezone" value="${esc(tz)}" aria-label="Time zone">
  <button>Save time zone</button> <span class="muted" id="tzhint"></span>
</form>

<h2>3. Keys for Shortcuts, scripts and Claude Code</h2>
<p class="muted">Claude itself doesn't need a key. Make one key per device or app, so you can revoke each on its own.</p>
${newKey ? newKeyBox(origin, newKey) : ''}
${keyRows}
<form method="post" action="/setup">
  <input type="hidden" name="action" value="create_key">
  <input type="text" name="name" placeholder="What is it for? e.g. iPhone Shortcuts" maxlength="60" required aria-label="Key name">
  <button>Create key</button>
</form>
${env.HUB_API_KEY ? '<p class="muted">This hub also has a <code>HUB_API_KEY</code> secret set in Cloudflare. It keeps working until you remove it there.</p>' : ''}

${updatesSection(updates)}

${await sharingSection(env, origin, newGrant)}

<h2>Sign out</h2>
<form method="post" action="/setup"><input type="hidden" name="action" value="logout"><button>Sign out</button></form>
${COPY_SCRIPT}
<script>
const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
const box = document.getElementById('tz');
if (here && box && ${tzSource === 'chosen here' ? 'false' : 'true'}) box.value = here;
if (here && box && box.value !== here) {
  document.getElementById('tzhint').innerHTML = 'Your device says <a href="#" id="usetz"></a>';
  const a = document.getElementById('usetz');
  a.textContent = here;
  a.onclick = (e) => { e.preventDefault(); box.value = here; };
}
</script>`
  );
}

export function redirect(location, ...cookies) {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  for (const c of cookies) if (c) headers.append('Set-Cookie', c);
  return new Response(null, { status: 303, headers });
}

function sessionCookie(value, secure, maxAge, path = '/') {
  return `${SESSION_COOKIE}=${value}; Path=${path}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

/**
 * Handles / and /setup. Returns null for other paths.
 * @param {Request} request
 * @param {object} env   { DB, OWNER_PASSPHRASE, HUB_API_KEY?, TIMEZONE? }
 * @param {{ wrongPassDelayMs?: number, fetchImpl?: typeof fetch }} [opts]  fetchImpl: for tests
 */
export async function handleSetup(request, env, { wrongPassDelayMs = 1500, fetchImpl } = {}) {
  const url = new URL(request.url);
  const origin = url.origin;
  const secure = url.protocol === 'https:';

  if (url.pathname === '/') {
    if (!env.OWNER_PASSPHRASE) return setupNeeded();
    return htmlResponse(
      'Claude Hub',
      `<h1>This Claude Hub is running</h1>
<p class="muted">It is a private hub. Its owner connects to it from Claude.</p>
<p><a href="/setup?next=%2F">Owner sign-in</a></p>`
    );
  }
  if (url.pathname !== '/setup') return null;
  if (!env.OWNER_PASSPHRASE) return setupNeeded();

  const signedIn = await checkSession(env.OWNER_PASSPHRASE, readCookie(request, SESSION_COOKIE));

  if (request.method === 'GET') return signedIn ? dashboard(env, origin, { fetchImpl }) : loginPage(undefined, url.searchParams.get('next') || undefined);
  if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });

  // Forms are only accepted from this hub's own pages.
  if (request.headers.get('Origin') !== origin) return new Response('Forbidden', { status: 403 });
  const form = await request.formData();
  const action = String(form.get('action') || '');

  if (action === 'login') {
    if (!(await sameSecret(String(form.get('passphrase') || ''), env.OWNER_PASSPHRASE))) {
      await new Promise((r) => setTimeout(r, wrongPassDelayMs));
      // Keep where they were going, so a retry still lands there.
      return loginPage('Wrong passphrase.', String(form.get('next') || '/setup'));
    }
    const next = String(form.get('next') || '/setup');
    return redirect(NEXT_PAGES.includes(next) ? next : '/setup', sessionCookie(await makeSession(env.OWNER_PASSPHRASE), secure, 12 * 3600));
  }
  if (!signedIn) return loginPage('Your session ended. Sign in again.');

  if (action === 'logout') return redirect('/', sessionCookie('', secure, 0), sessionCookie('', secure, 0, '/setup'));
  if (action === 'timezone') {
    const tz = String(form.get('timezone') || '').trim();
    if (!validTimeZone(tz)) return htmlResponse('Unknown time zone', `<h1>Unknown time zone</h1><p>"${esc(tz)}" isn't a time zone name like America/Los_Angeles or Europe/London.</p><p><a href="/setup">Back</a></p>`, 400);
    await setSetting(env.DB, 'timezone', tz);
    return redirect('/setup');
  }
  if (action === 'create_key') return dashboard(env, origin, { fetchImpl, newKey: await createKey(env.DB, form.get('name')) });
  if (action === 'repo') {
    const text = String(form.get('repo') || '').trim();
    const repo = text ? normalizeRepoUrl(text) : '';
    if (repo === null) return htmlResponse('Not a GitHub address', `<h1>Not a GitHub repository address</h1><p>"${esc(text)}" should look like https://github.com/you/claude-hub.</p><p><a href="/setup">Back</a></p>`, 400);
    await setSetting(env.DB, 'repo_url', repo);
    return redirect('/setup');
  }
  if (action === 'revoke_key') {
    await revokeKey(env.DB, form.get('id'));
    return redirect('/setup');
  }
  if (action === 'share_create' || action === 'share_revoke' || action === 'change_undo') {
    const ctx = await toolContext(env, 'web');
    try {
      if (action === 'share_create') {
        const where = await shareTarget(ctx, String(form.get('what') || ''));
        const made = await createGrant(ctx, { name: form.get('name'), ...where, canEdit: form.get('can_edit') === '1' });
        return dashboard(env, origin, { fetchImpl, newGrant: made });
      }
      if (action === 'share_revoke') await revokeGrants(ctx, [String(form.get('id') || '')]);
      else await undoChange(ctx.store.forCall('undo'), String(form.get('id') || ''));
      return redirect('/setup#sharing');
    } catch (err) {
      if (!(err instanceof ToolError)) throw err;
      return htmlResponse('Could not do that', `<h1>Could not do that</h1><p>${esc(err.message)}</p><p><a href="/setup#sharing">Back</a></p>`, 400);
    }
  }
  return new Response('Unknown action', { status: 400 });
}
