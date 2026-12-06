# personal-hub skills

Skills that teach Claude to get the most out of your own [Claude Hub](../../README.md): charts of
your data, weekly reviews, fast logging, recommendations based on your own taste, and store deals.

They work with your hub's tools, so connect your hub first. Its `/setup` page has the address.

## The skills

| Skill | Try saying |
|---|---|
| **hub-charts** | "Chart my calories this month against my goal" · "Show my weight trend" · "Graph my workouts per week" · "What genres do I watch most?" |
| **hub-weekly-review** | "How was my week?" · "Weekly check-in" · "Review last week" · "How was my month?" · "My year in review" |
| **hub-logging** | "Had a burrito bowl and an iced latte for lunch" · "Bench 3x8 at 185, then a 20 min run" · "Finished Severance season 2, 9/10" · "Tacos El Gordo, the al pastor was a 9" |
| **hub-recommend** | "What should I watch tonight, something short?" · "Where should we eat, we're craving noodles?" · "What can I cook in 30 minutes?" |
| **hub-deals** | "Check this week's deals at my grocery store" · "What's on sale that I could cook with?" (reading the ads needs a browser, such as the Claude desktop app's or Claude in Chrome) |

Claude picks the right skill from what you say. You don't need to name it.

## Add them

### Claude apps (claude.ai, Claude Desktop)

1. Open **Customize**, then **Plugins**, then **Add**, then **Add marketplace**.
2. Paste `https://github.com/K-ennethA/claude-hub` and add it.
3. Install **personal-hub**.

Skills need code execution to be turned on in your Claude settings. If you'd rather add a single
skill, download its ZIP from the
[latest release](https://github.com/K-ennethA/claude-hub/releases/latest), then go to
**Customize**, then **Skills**, then **+**, then **Upload a skill**.

### Claude Code

```
/plugin marketplace add K-ennethA/claude-hub
```

```
/plugin install personal-hub@personal-hub
```

Then `/reload-plugins`, or start a new session. If your hub isn't connected to Claude Code yet,
the `/setup` page of your hub shows the command.

### Updates

- **Claude apps:** the plugin follows the repository.
- **Claude Code:** third-party marketplaces don't update on their own unless you turn that on.
  Run `/plugin`, open the **Marketplaces** tab, and enable auto-update for `personal-hub`, or run
  `claude plugin marketplace update personal-hub` now and then.

## Share them

Send someone the repository address, `https://github.com/K-ennethA/claude-hub`. That's all they
need for both Claude apps and Claude Code. The skills read only the hub they're connected to:
sharing the skills never shares your data.

## Add your own

See [docs/SKILLS.md](../../docs/SKILLS.md). A skill is one folder with a `SKILL.md`. Add it under
`skills/`, open a pull request, and once it's merged everyone who has the plugin gets it.
