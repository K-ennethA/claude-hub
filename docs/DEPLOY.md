# Deploying Claude Hub

Each person runs their own hub in their own Cloudflare account: one Worker, one D1 database,
one KV namespace. Personal use normally fits in Cloudflare's free plan.

## The easy way: Deploy to Cloudflare button

1. Click **Deploy to Cloudflare** in the README (or on the sign-up guide in `site/`).
2. Sign in to Cloudflare and GitHub when asked. The button copies the project to your GitHub,
   creates the database and KV namespace, and deploys.
3. When it asks for `OWNER_PASSPHRASE`, make up a passphrase of 12+ characters. You'll type it
   when connecting Claude.
4. Open `https://<your hub>.workers.dev/setup`, sign in with the passphrase, and:
   - copy the connector address into Claude (Settings → Connectors → Add custom connector);
   - save your time zone;
   - make API keys for iPhone Shortcuts, Claude Code or the session hook if you want them.

The hub creates its own tables the first time it runs, so there's nothing else to run.
Updates install themselves from new releases, after their tests pass: see [UPDATES.md](UPDATES.md). Any push to your copy on GitHub redeploys the hub.

If you skipped the passphrase, the hub shows how to add it: Cloudflare dashboard → Workers &
Pages → your hub → Settings → Variables and Secrets → add a **Secret** named `OWNER_PASSPHRASE`.
Until then the hub does nothing, and nobody can claim it from the web.

## The manual way (command line)

PowerShell from the repo folder; the same commands work in a Mac terminal.

1. Log wrangler in (opens a browser):

   ```powershell
   npx wrangler login
   ```

2. Create the database and KV namespace, and put the printed ids in `wrangler.jsonc`
   (`database_id` and the KV `id`):

   ```powershell
   npx wrangler d1 create claude-hub
   ```

   ```powershell
   npx wrangler kv namespace create OAUTH_KV
   ```

3. Set the passphrase:

   ```powershell
   npx wrangler secret put OWNER_PASSPHRASE
   ```

4. Deploy:

   ```powershell
   npm run deploy
   ```

5. Open `https://claude-hub.<your-subdomain>.workers.dev/setup` and continue as in step 4 above.

Tables are created on first use. `npm run db:migrate:remote` also works and agrees with it
(both record progress in the `d1_migrations` table).

`HUB_API_KEY` is optional: if you set it as a secret, it works as an extra API key alongside the
keys made on `/setup`.

## Connecting things

- **Claude app, claude.ai, Claude Desktop:** add a custom connector with `https://<your hub>/mcp`
  and sign in with your passphrase on the consent page. Verify the exact menu names in your app
  version.
- **Claude Code** (each machine), either sign in through the browser:

  ```powershell
  claude mcp add --transport http --scope user claude-hub https://<your hub>/mcp
  ```

  then run `/mcp` inside Claude Code; or use a key from `/setup` (the page shows the full command).

- **Session index hook** (each machine with Claude Code, Node 18+), with a key from `/setup`:

  ```powershell
  node hooks/install.mjs --url https://<your hub> --key <key> --device <machine name>
  ```

  It copies the hook to `~/.claude-hub/`, saves the URL and key in `~/.claude-hub/config.json`,
  and adds 4 hooks to `~/.claude/settings.json` (a backup is kept next to it). Remove it with
  `node hooks/install.mjs --uninstall`.

## The sign-up guide (`site/`)

A single static page that walks a non-technical person through the button, checks that their new
hub is up (it calls the hub's public `/health` from their browser) and shows how to connect
Claude. It has no server and stores nothing. Host it anywhere; on Cloudflare:

```powershell
npm run site:deploy
```

The repository it points the button at is set at the top of its script (`REPO`). The button only
works for a **public** repository on GitHub or GitLab.

## Local development

```powershell
npm test
```

Copy `.dev.vars.example` to `.dev.vars` and fill in a passphrase, then `npm run dev`. Locally
(plain http) the setup page works at `http://localhost:8787/setup`, and so do `/api/tools/*` and
`/mcp` with a key made there. OAuth sign-in needs https, so test it on a deployed hub.

## Backups

D1 keeps 30 days of point-in-time history (Time Travel). For your own copy:

```powershell
npx wrangler d1 export DB --remote --output backup.sql
```
