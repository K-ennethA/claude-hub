// What every tool call gets: storage, who is calling, and the owner's time zone.
import { Store } from './store.js';
import { getSettings, timeZoneOf } from './hub.js';

/** @returns {Promise<import('./tools.js').ToolContext>} */
export async function toolContext(env, device) {
  const store = new Store(env.DB, { device });
  const timeZone = timeZoneOf(await getSettings(env.DB), env);
  return { store, device, timeZone, now: () => new Date() };
}
