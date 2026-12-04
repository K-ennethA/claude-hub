# Deploying Claude Hub

Everything runs on Cloudflare's free tier: one Worker, one D1 database, one KV namespace.
Commands are for PowerShell from the repo folder. They work the same in a Mac terminal.

## 1. Cloudflare account and login (you)

1. Create a free account at dash.cloudflare.com.
2. Log wrangler in. This opens a browser to approve:

   ```powershell
   npx wrangler login
   ```

## 2. Create the database and KV namespace

```powershell
npx wrangler d1 create claude-hub
```

```powershell
npx wrangler kv namespace create OAUTH_KV
```

Each prints an id. Put them in `wrangler.jsonc` (`database_id` and the KV `id`), then create the table:

```powershell
npm run db:migrate:remote
```

Also set `TIMEZONE` in `wrangler.jsonc` to your IANA zone (e.g. `America/Los_Angeles`). It decides what "today" means.

## 3. Secrets (you)

- `OWNER_PASSPHRASE`: what you type once when connecting Claude to the hub. Use a long one.
- `HUB_API_KEY`: used by iPhone Shortcuts, the session hook and scripts. Generate a random one:

```powershell
-join ((1..40) | ForEach-Object { '{0:x}' -f (Get-Random -Maximum 16) })
```

```powershell
npx wrangler secret put OWNER_PASSPHRASE
```

```powershell
npx wrangler secret put HUB_API_KEY
```

Keep the API key in your password manager. You'll paste it into Shortcuts and the hook installer.

## 4. Deploy

```powershell
npm run deploy
```

It prints your URL, e.g. `https://claude-hub.<your-subdomain>.workers.dev`. Check it:

```powershell
curl.exe https://claude-hub.<your-subdomain>.workers.dev/health
```

## 5. Connect Claude

- **Claude app (iPhone) and claude.ai.** Go to Settings → Connectors → Add custom connector, enter URL `https://claude-hub.<your-subdomain>.workers.dev/mcp`, and sign in with your passphrase when the consent page opens. Connectors added on claude.ai show up in the iPhone app too. Verify the exact menu names in your app version.
- **Claude Code** (each machine):

  ```powershell
  claude mcp add --transport http --scope user claude-hub https://claude-hub.<your-subdomain>.workers.dev/mcp
  ```

  Then run `/mcp` inside Claude Code to finish the sign-in.

## 6. Session index hook (each machine with Claude Code)

Needs Node 18+ (`brew install node` on a Mac).

```powershell
node hooks/install.mjs --url https://claude-hub.<your-subdomain>.workers.dev --key <HUB_API_KEY> --device leia
```

This copies the hook to `~/.claude-hub/`, saves the URL and key in `~/.claude-hub/config.json`, and adds 4 hooks to `~/.claude/settings.json` (a backup is kept next to it). New sessions report automatically. Remove it with `node hooks/install.mjs --uninstall`.

## Local development

```powershell
npm test
```

```powershell
npm run db:migrate:local
```

Put `HUB_API_KEY=dev-key` and `OWNER_PASSPHRASE=dev` in `.dev.vars`, then run `npm run dev`. Locally (plain http) only the API-key routes work: `/api/tools/*`, and `/mcp` with `Authorization: Bearer dev-key`.

## Backups

D1 keeps 30 days of point-in-time history (Time Travel). For your own copy:

```powershell
npx wrangler d1 export claude-hub --remote --output backup.sql
```
