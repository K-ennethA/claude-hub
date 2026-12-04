// Worker entry.
//
//   /mcp             MCP endpoint. OAuth (Claude app / claude.ai custom connector) or the API key.
//   /api/tools       GET: list tools.            (API key)
//   /api/tools/:name POST JSON args: run a tool. (API key) For iPhone Shortcuts and hooks.
//   /authorize       Owner sign-in + consent page for OAuth.
//   /health          Liveness.
//
// Secrets (wrangler secret put): OWNER_PASSPHRASE (sign-in), HUB_API_KEY (Shortcuts, hooks, Claude Code).
// Vars: TIMEZONE (owner's IANA zone).
import { OAuthProvider, AuthorizationError, CimdFetchError } from '@cloudflare/workers-oauth-provider';
import { Store } from './core/store.js';
import { runTool, ToolError } from './core/tools.js';
import { handleMcpRequest } from './mcp.js';
import { TOOLS, serverInstructions } from './registry.js';

const SCOPE = 'hub';

function json(data, status = 200) {
  return Response.json(data, { status });
}

async function sameSecret(a, b) {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const ua = new Uint8Array(x);
  const ub = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < ua.length; i++) diff |= ua[i] ^ ub[i];
  return diff === 0;
}

function bearer(request) {
  const h = request.headers.get('Authorization') || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : request.headers.get('X-Hub-Key') || '';
}

function toolContext(env, device) {
  const store = new Store(env.DB, { device });
  return { store, device, timeZone: env.TIMEZONE || 'UTC', now: () => new Date() };
}

function mcpServer(env, device) {
  return { tools: TOOLS, ctx: toolContext(env, device), instructions: serverInstructions() };
}

/** Requests that reached /mcp with a valid OAuth token. */
const mcpApiHandler = {
  async fetch(request, env, ctx) {
    if (!ctx.auth?.scope?.includes(SCOPE)) return new Response('insufficient scope', { status: 403 });
    return handleMcpRequest(request, mcpServer(env, 'claude'));
  },
};

async function handleApi(request, env, url) {
  if (!(await sameSecret(bearer(request), env.HUB_API_KEY))) return json({ error: 'unauthorized' }, 401);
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
      return json({ ok: true, result: await runTool(tool, args, toolContext(env, device)) });
    } catch (err) {
      const status = err instanceof ToolError ? 400 : 500;
      return json({ ok: false, error: err.message }, status);
    }
  }
  return json({ error: 'not found' }, 404);
}

// ---------- owner sign-in + consent ----------

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
  body { max-width: 26rem; margin: 3rem auto; padding: 0 1.25rem; line-height: 1.5; }
  h1 { font-size: 1.3rem; } .muted { opacity: .75; font-size: .92rem; }
  .warn { border-left: 3px solid #d97706; padding-left: .75rem; }
  input[type=password] { width: 100%; box-sizing: border-box; padding: .65rem; font-size: 1rem; margin: .25rem 0 1rem; }
  button { padding: .6rem 1.1rem; font-size: 1rem; margin-right: .5rem; }
</style></head><body>${body}</body></html>`;
}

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

const defaultHandler = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/authorize') return authorize(request, env);
    if (url.pathname === '/health') return json({ ok: true });
    if (url.pathname.startsWith('/api/')) return handleApi(request, env, url);
    if (url.pathname === '/') return new Response('Claude Hub is running. Connect it in Claude as a custom connector at /mcp.');
    return new Response('Not found', { status: 404 });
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

    // Claude Code and scripts can use the API key on /mcp directly instead of OAuth.
    if (url.pathname === '/mcp' && env.HUB_API_KEY && (await sameSecret(bearer(request), env.HUB_API_KEY))) {
      return handleMcpRequest(request, mcpServer(env, 'claude-code'));
    }
    // OAuth needs https; plain-http local dev only serves the API-key routes.
    if (url.protocol !== 'https:') {
      if (url.pathname.startsWith('/api/') || url.pathname === '/health') return defaultHandler.fetch(request, env);
      return json({ error: 'OAuth needs https; use the API key locally' }, 401);
    }
    return getProvider(url.origin).fetch(request, env, ctx);
  },
};
