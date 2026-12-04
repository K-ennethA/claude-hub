# Updates

Every hub is its own copy, in its owner's GitHub and Cloudflare accounts. Updates are
**pulled** by each copy from public releases of the original repository; nobody can push code
into someone else's hub.

## For hub owners

Your copy includes an updater (`.github/workflows/update.yml`). Once a day it checks for a new
release and, if there is one:

1. waits until the release is 3 days old, so problems surface first (security fixes install
   right away);
2. applies the changes to your copy, keeping your own edits and the settings the Deploy button
   wrote (your Worker name, database and KV ids, time zone);
3. runs the tests, and only if they pass, saves the update to your copy. Cloudflare then
   redeploys your hub within a minute or two.

If something clashes with your own edits or the tests fail, **nothing changes**: your hub keeps
running, and an issue in your copy explains what happened.

Your hub's settings page (`/setup`) shows your version and whether a newer one is out. To update
right away: on GitHub, open your copy, then **Actions**, then **Update Claude Hub**, then click
**Run workflow**. Saving your copy's address on `/setup` puts a direct link there.

**Major versions** (e.g. 1.x to 2.x) may change how things work, so they never install by
themselves. Run the updater by hand with **Also install a major version** ticked.

### Settings

On GitHub: your copy, then **Settings**, then **Secrets and variables**, then **Actions**, then
the **Variables** tab:

| Variable | Effect |
|---|---|
| `HUB_AUTO_UPDATE` = `off` | No automatic updates. Running it by hand still works. |
| `HUB_PIN` = `1.4` | Stay on 1.4.x (or `1` for 1.x.x). |
| `HUB_UPDATE_DELAY_DAYS` = `7` | Days to wait after a release (default 3). |
| `HUB_ALLOW_MAJOR` = `true` | Install major versions automatically too. |

### Good to know

- **The updater can't update itself.** GitHub doesn't let a workflow change workflow files.
  When a release changes the updater, your hub still updates, and an issue tells you which file
  to copy over.
- **GitHub pauses scheduled workflows after 60 days without activity** in a repository. If
  `/setup` says an update is available but nothing happens, open **Actions** and turn the
  workflow back on, or just run it by hand.
- **Actions must be allowed** in your copy (Settings, Actions, General). They are by default.

## For the maintainer (publishing a release)

```powershell
npm run release -- minor
```

That checks the tree is clean, runs the tests, bumps the version in `package.json` and
`src/version.js`, commits and tags. It prints the two commands that publish it: a push, then
`gh release create`. Use `patch` for fixes, `minor` for features, `major` for anything an owner
has to act on. Add `--security` for a security fix (the notes must contain `[security]`, which
skips the waiting period).

Rules that keep everyone's updates safe:

- **Database changes only add things.** Add tables, columns and indexes with
  `IF NOT EXISTS`; never drop or rename. Add the migration to both `migrations/` and
  `src/core/schema.js` (a test checks they match).
- **Keep `wrangler.jsonc` changes small** and away from the per-owner values where possible.
  The updater carries owners' values across, but a change on the same line as an owner's own
  edit stops their update.
- **Anything that needs an owner to act is a major version.** Examples: a new required
  secret, or a changed connector address.
- **Avoid changing the updater** (`.github/workflows/update.yml`). Put logic in
  `scripts/update.mjs`, which does update itself.
- **Hub-to-hub sharing, once built, must keep accepting the previous format** for at least
  one minor version, because hubs update at different times.
