// Every domain module, and the combined tool list. Domains only edit their own folder;
// this file just lists them.
import fitness from './domains/fitness/index.js';
import media from './domains/media/index.js';
import food from './domains/food/index.js';
import sessions from './domains/sessions/index.js';

export const DOMAINS = [fitness, media, food, sessions];

export function buildRegistry(domains = DOMAINS) {
  const tools = new Map();
  for (const d of domains) {
    for (const t of d.tools) {
      if (tools.has(t.name)) throw new Error(`duplicate tool name: ${t.name}`);
      tools.set(t.name, t);
    }
  }
  return tools;
}

export const TOOLS = buildRegistry();

/** Text sent to MCP clients at initialize, so Claude knows what this server is for. */
export function serverInstructions(domains = DOMAINS) {
  const lines = domains.filter((d) => d.tools.length).map((d) => `- ${d.name}: ${d.description}`);
  return [
    "This is the owner's personal data hub. Use these tools to log, search and get recommendations from their own history.",
    'Dates are in the owner\'s time zone; "today" is resolved by the server when a date is omitted.',
    'Recommendation tools return the owner\'s history, ratings and candidates as data: reason over it to make the actual picks, and explain why.',
    ...lines,
  ].join('\n');
}
