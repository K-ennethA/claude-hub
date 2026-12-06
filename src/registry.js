// Every domain module, and the combined tool list. Domains only edit their own folder;
// this file just lists them.
import fitness from './domains/fitness/index.js';
import media from './domains/media/index.js';
import food from './domains/food/index.js';
import sessions from './domains/sessions/index.js';
import kitchen from './domains/kitchen/index.js';
import books from './domains/books/index.js';
import hub from './domains/hub/index.js';
import { afterUndo } from './core/changes.js';

export const DOMAINS = [fitness, media, books, food, kitchen, sessions, hub];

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

// Domains that keep derived data beside their records update it after an undo.
for (const d of DOMAINS) if (d.undone) afterUndo.set(d.name, d.undone);

// The essentials of the personal-hub skills (plugins/personal-hub), sent with every connection so
// they reach every Claude app, including mobile apps that may not load skills. The skills add
// the detail (chart recipes and template); keep this short, because it is sent on every connect.
export const HOW_TO = [
  'How to help:',
  '- Logging: one sentence from the owner, one tool call. Log first, then confirm in one or two lines using the tool\'s message; mention PRs or goals reached. Estimate missing nutrition and mark it estimated. Ask at most one question, only when a guess could be badly wrong. Fix mistakes with id "last". Who they were with goes in with.',
  '- Never log things the owner did not say they did, and search first if something may already be logged.',
  '- Charts ("show", "chart", "graph" my data): fetch with *_search, *_stats or *_history, then make one chart (an HTML artifact where available): bars for amounts per day or week, a line for weight, dashed line for the goal. Days with nothing logged are gaps (null), never 0. Under 3 points: give the numbers instead. Explain it in 2-3 sentences with real numbers.',
  '- Weekly review ("how was my week"): fitness_stats, media_history and food_history for the period (default: last 7 days). Write under ~200 words: a one-line headline with a number; food and training vs goals; what they watched; where they ate; one chart of calories per day vs goal; 2-3 optional ideas for next week from their watchlist, wishlist or fitness_suggest_workout. Skip empty areas silently; no moralising.',
  '- Recommendations: call the *_recommend tool with what they asked for and follow its guidance. Pick at most 3: a safe bet from their own list, a good fit for the mood, and optionally something new (say it is new). One line each, tied to their own ratings or history. Avoid recent repeats and anything rated 4 or lower. Offer to add a new pick to their watchlist or wishlist.',
  '- Meal planning: check kitchen_meal_plan, food_recommend {mode:"cook"} and kitchen_deals; plan with kitchen_plan_meals (vary cuisines, quick meals on busy days), favouring meals that share ingredients or use what is on sale, and say which. Then offer kitchen_groceries {from_plan:true}. Mention open requests from people the plan is shared with.',
  '- Store deals: read the weekly ad in a browser, or from a screenshot or photo they send, and save it with kitchen_save_deals; with neither, use the deals already saved.',
  '- Keep their data private: do not publish or share it unless they ask.',
].join('\n');

/** Text sent to MCP clients at initialize, so Claude knows what this server is for. */
export function serverInstructions(domains = DOMAINS) {
  const lines = domains.filter((d) => d.tools.length).map((d) => `- ${d.name}: ${d.description}`);
  return [
    "This is the owner's personal data hub. Use these tools to log, search and get recommendations from their own history.",
    'Dates are in the owner\'s time zone; "today" is resolved by the server when a date is omitted.',
    'Recommendation tools return the owner\'s history, ratings and candidates as data: reason over it to make the actual picks, and explain why.',
    'Ratings are 0-10 everywhere (4/5 stars = 8, "meh" = about 5).',
    ...lines,
    HOW_TO,
  ].join('\n');
}
