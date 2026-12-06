# Sessions: your Claude Code sessions across machines

The hook (`hooks/session-hook.mjs`, installed per machine, see DEPLOY.md §6) reports each session's start, your prompts, each finished turn and the end. One record per session holds:

- machine, project (worktrees grouped under their repo), working folder, git branch
- the app's session title, if it has one
- first and latest prompt (first 400 characters, obvious secrets like API keys and `password: …` redacted)
- status (`active`, `idle`, `ended`), number of prompts, last active time
- a `resume` command: `cd "<folder>" && claude --resume <id>`

If the hub can't be reached, events are queued in `~/.claude-hub/queue.jsonl` and sent with the next event. The hook never prints anything and never blocks a session.

## Things to say

- "What was I working on yesterday?" → `sessions_find` with `since`
- "Let's keep working on the forge pathing thing" → `sessions_find` with `query`. Claude tells you the machine, the session and how to resume it.
- "Which projects have I touched this week?" → `sessions_projects`
- "Rename that session to …" / "hide that one" → `sessions_update`

## Tools

| Tool | Use |
|---|---|
| `sessions_find` | Search by text, project, machine, date (case and accents ignored); active only. Without a query, the most recently active sessions. Default 10, with `total` when there are more; prompts are clipped to 140 characters in the list |
| `sessions_projects` | Sessions grouped by project (counted in the database), most recently active first: session count, machines, last active and the latest session. Default 10 projects, with `total` |
| `sessions_update` | Title, tags, notes, archive (unarchiving stores `archived` as missing) |
| `sessions_remove` | Delete from the index |
| `sessions_record_event` | Used by the hook only |

## What it can't do

The hub knows where a session is, but it can't open it on your phone for you. From the phone, open that machine's session in the Claude app (Remote Control must be on for that machine), or start a cloud session on the repo if the machine is off.
