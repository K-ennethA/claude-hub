# Writing a skill for Claude Hub

A skill teaches Claude how to do one kind of task with your hub: a chart, a review, a way of
logging. It's a folder with a `SKILL.md` file. Claude reads only its short description until a
request matches, then loads the rest.

Skills live in `plugins/personal-hub/skills/<skill-name>/`. Everything there ships to everyone
who has the plugin, in the Claude apps and in Claude Code.

## The file

```markdown
---
name: hub-meal-prep
description: Plans a week of meal prep from the user's saved recipes and calorie goals in their Claude Hub. Use when they ask to plan meals or meal prep.
---

# Meal prep from your recipes

1. Call `fitness_get_goals` and `food_search {kind:"recipe", min_rating:7}`.
2. ...
```

Rules. A test checks these, so a broken skill can't be merged by accident:

- **`name`:** lowercase letters, digits and hyphens, at most 64 characters, and the **same as
  the folder name**. Start it with `hub-`.
- **`description`:** under 200 characters. Say what it does and when to use it, in the words a
  user would say. This is what Claude matches requests against.
- **Frontmatter has only `name` and `description`** (optionally `license`, `compatibility`,
  `metadata`, `allowed-tools`). The Claude apps reject other keys.
- **Keep `SKILL.md` under about 300 lines.** Put long reference material in other files in the
  folder (`references/`, `assets/`) and link them with relative paths. Claude opens them only
  when needed.
- **No secrets, ever:** no API keys, no hub addresses, no personal data. Skills are public, and
  they work for everyone's hub through the tools.

## Writing good instructions

- **Name the exact tools and arguments.** For example, `fitness_search {type:"meal", since,
  until, limit:500}`. To list every tool and its arguments:

  ```powershell
  node --input-type=module -e "import { TOOLS } from './src/registry.js'; for (const t of TOOLS.values()) console.log(t.name, Object.keys(t.inputSchema.properties).join(', '))"
  ```

- **Say how to shape the result,** for example "sum `totals.calories` per `date`", and what to do
  when data is missing.
- **Write for every surface:** an artifact in the Claude apps, a file in Claude Code, plain text
  otherwise.
- **Keep it short and direct.** Steps, a table, a few rules. Claude is already good at the
  general task; the skill adds what's specific to the hub.

## Try it before sharing

- **Claude Code:** load the plugin from your folder, then ask something the skill should handle:

  ```powershell
  claude --plugin-dir ./plugins/personal-hub
  ```

- **Claude apps:** zip the skill folder (the folder itself, not just its contents), then go to
  **Customize**, then **Skills**, then **Upload a skill**.
- **Run the checks:**

  ```powershell
  npm test
  ```

## Share it

Open a pull request that adds the folder and a row in
[plugins/personal-hub/README.md](../plugins/personal-hub/README.md) with example phrases. Once
it's merged:
- everyone with the plugin gets the skill when their marketplace refreshes;
- the next release attaches a ZIP of it for one-by-one uploads.

Bump `version` in `plugins/personal-hub/.claude-plugin/plugin.json` when skills change, so
Claude Code sees an update.
