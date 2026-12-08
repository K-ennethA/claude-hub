// Worker entry.
//
//   /                Plain "hub is running" page; signed in, the owner's Today page (src/app/home.js).
//   /setup           Owner settings: connect Claude, time zone, API keys (src/setup.js).
//   /media /books /kitchen  The owner's pages for adding and browsing by hand (src/app/).
//   /s/<token>       What the owner shared through a link (a grant): src/app/shared.js.
//   /mcp             MCP endpoint. OAuth (Claude app / claude.ai custom connector) or an API key.
//   /api/tools       GET: list tools.            (API key)
//   /api/tools/:name POST JSON args: run a tool. (API key) For iPhone Shortcuts and hooks.
//   /authorize       Owner sign-in + consent page for OAuth.
//   /health          Liveness + whether setup is finished (readable by the sign-up site).
//
// Secrets: OWNER_PASSPHRASE (required; the Deploy button asks for it), HUB_API_KEY (optional;
// keys are normally made on /setup). Vars: TIMEZONE (fallback; the owner can set it on /setup).
// Tables are created on first use (src/core/schema.js), so a fresh deploy needs no commands.
import { OAuthProvider, AuthorizationError, CimdFetchError } from '@cloudflare/workers-oauth-provider';
import { runTool, ToolError } from './core/tools.js';
import { ensureSchema } from './core/schema.js';
import { backfillInBackground } from './core/backfill.js';
import { pruneInBackground } from './core/changes.js';
import { sameSecret, checkKey } from './core/hub.js';
import { toolContext } from './core/context.js';
import { handleMcpRequest } from './mcp.js';
import { TOOLS, serverInstructions } from './registry.js';
import { esc, page } from './html.js';
import { handleSetup } from './setup.js';
import { handleApp, PAGES } from './app/index.js';
import { APP_ASSETS } from './app/shell.js';
import { VERSION } from './version.js';

const SCOPE = 'hub';

function json(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers });
}

// Once per Worker instance: create or update tables. Retried on the next request if it fails.
let schemaReady = null;
function ready(env) {
  if (!schemaReady) schemaReady = ensureSchema(env.DB).catch((err) => { schemaReady = null; throw err; });
  return schemaReady;
}

function bearer(request) {
  const h = request.headers.get('Authorization') || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : request.headers.get('X-Hub-Key') || '';
}

async function mcpServer(env, device, origin) {
  return { tools: TOOLS, ctx: await toolContext(env, device, { origin }), instructions: serverInstructions() };
}

/** Requests that reached /mcp with a valid OAuth token. */
const mcpApiHandler = {
  async fetch(request, env, ctx) {
    if (!ctx.auth?.scope?.includes(SCOPE)) return new Response('insufficient scope', { status: 403 });
    return handleMcpRequest(request, await mcpServer(env, 'claude', new URL(request.url).origin));
  },
};

async function handleApi(request, env, url) {
  if (!(await checkKey(env, bearer(request)))) return json({ error: 'unauthorized' }, 401);
  const device = (request.headers.get('X-Hub-Device') || 'api').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 40);
  if (url.pathname === '/api/tools' && request.method === 'GET') {
    return json({ tools: [...TOOLS.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
  }
  const m = url.pathname.match(/^\/api\/tools\/([a-z0-9_]+)$/);
  if (m && request.method === 'POST') {
    const tool = TOOLS.get(m[1]);
    if (!tool) return json({ error: `unknown tool ${m[1]}` }, 404);
    let args = {};
    const text = await request.text();
    if (text.trim()) {
      try {
        args = JSON.parse(text);
      } catch {
        return json({ error: 'body must be JSON' }, 400);
      }
    }
    try {
      return json({ ok: true, result: await runTool(tool, args, await toolContext(env, device, { origin: url.origin })) });
    } catch (err) {
      const status = err instanceof ToolError ? 400 : 500;
      return json({ ok: false, error: err.message }, status);
    }
  }
  return json({ error: 'not found' }, 404);
}

// ---------- owner sign-in + consent ----------

function consentPage(details, handle, error) {
  const name = esc(details.clientName || 'An app');
  const origin = details.clientDomain
    ? `Published by <strong>${esc(details.clientDomain)}</strong>.`
    : 'This app registered itself, so its name is not verified.';
  return page(
    `Connect ${details.clientName || 'app'} to Claude Hub`,
    `<h1>Allow ${name} to use your Claude Hub?</h1>
<p class="muted">${origin} Access will be sent to <strong>${esc(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? '<p class="warn">This sends access to an app on your own computer. Continue only if you just started connecting from it.</p>' : ''}
<p class="muted">It will be able to read and change your fitness, media, food and session data.</p>
${error ? `<p class="warn">${esc(error)}</p>` : ''}
<form method="post">
  <input type="hidden" name="handle" value="${esc(handle)}">
  <label for="pp">Owner passphrase</label>
  <input id="pp" type="password" name="passphrase" autocomplete="current-password" required autofocus>
  <button name="decision" value="approve">Allow</button><button name="decision" value="deny" formnovalidate>Deny</button>
</form>`
  );
}

async function authorize(request, env) {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === 'GET') {
      const authReq = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authReq);
      const consent = await oauth.beginConsent(authReq);
      consent.headers.set('Content-Type', 'text/html; charset=utf-8');
      return new Response(consentPage(details, consent.handle), { headers: consent.headers });
    }
    if (request.method === 'POST') {
      const form = await request.formData();
      const handle = String(form.get('handle') || '');
      if (form.get('decision') !== 'approve') {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      if (!(await sameSecret(String(form.get('passphrase') || ''), env.OWNER_PASSPHRASE))) {
        // Slow down guessing, then send the owner back to start over (the handle is single-use).
        await new Promise((r) => setTimeout(r, 1500));
        return new Response(page('Wrong passphrase', '<h1>Wrong passphrase</h1><p>Go back to the app and start connecting again.</p>'), {
          status: 401,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE, 'offline_access'] });
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: 'owner',
        metadata: {},
        scope: approved.request.scope,
        props: { userId: 'owner' },
      });
      approved.headers.set('Location', redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }
    return new Response('Method Not Allowed', { status: 405 });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const message = error instanceof AuthorizationError ? error.description : 'This app could not be verified.';
      return new Response(page('Cannot connect', `<h1>Cannot connect</h1><p>${esc(message)}</p>`), {
        status: 400,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    throw error;
  }
}

/** Public and harmless: lets the sign-up site check that a new hub is up and finished. */
function health(env, url) {
  return json(
    { ok: true, app: 'claude-hub', version: VERSION, setup_needed: !env.OWNER_PASSPHRASE, connector: `${url.origin}/mcp` },
    200,
    { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }
  );
}

const defaultHandler = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/authorize') return authorize(request, env);
    if (url.pathname === '/health') return health(env, url);
    if (url.pathname.startsWith('/api/')) return handleApi(request, env, url);
    return (await handleApp(request, env)) || (await handleSetup(request, env)) || new Response('Not found', { status: 404 });
  },
};

// The OAuth provider needs this deployment's public https URL, which is only known per
// request, so it is built on first use.
let provider;
let providerOrigin;
function getProvider(origin) {
  if (!provider || providerOrigin !== origin) {
    providerOrigin = origin;
    provider = new OAuthProvider({
      apiRoute: '/mcp',
      apiHandler: mcpApiHandler,
      defaultHandler,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      clientRegistrationEndpoint: '/oauth/register',
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: [SCOPE, 'offline_access'],
      requiredScopes: [SCOPE],
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin] },
    });
  }
  return provider;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== '/health') {
      await ready(env);
      backfillInBackground(env, ctx);
      pruneInBackground(env, ctx);
    }

    // Claude Code and scripts can use an API key on /mcp directly instead of OAuth.
    if (url.pathname === '/mcp' && bearer(request).length && (await checkKey(env, bearer(request)))) {
      return handleMcpRequest(request, await mcpServer(env, 'claude-code', url.origin));
    }
    // OAuth needs https. Plain-http local dev serves the API, health and setup pages only.
    if (url.protocol !== 'https:') {
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      if (url.pathname.startsWith('/api/') || url.pathname === '/health' || (local && (['/', '/setup'].includes(url.pathname) || url.pathname in PAGES || APP_ASSETS.includes(url.pathname) || url.pathname.startsWith('/s/')))) {
        return defaultHandler.fetch(request, env);
      }
      return json({ error: 'OAuth needs https; use an API key locally' }, 401);
    }
    return getProvider(url.origin).fetch(request, env, ctx);
  },
};
