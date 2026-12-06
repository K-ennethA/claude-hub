// What every tool call gets: storage, who is calling, and the owner's time zone.
import { Store } from './store.js';
import { getSettings, timeZoneOf } from './hub.js';

/**
 * @param {object} env
 * @param {string} device   who is calling: 'claude', 'web', an API device...
 * @param {object} [opts]   actor: who the changes log names instead of the device (a share link);
 *                          origin: this hub's address, for links in answers (share links)
 * @returns {Promise<import('./tools.js').ToolContext>}
 */
export async function toolContext(env, device, { actor, origin } = {}) {
  const store = new Store(env.DB, { device, actor });
  const timeZone = timeZoneOf(await getSettings(env.DB), env);
  return { store, device, timeZone, now: () => new Date(), origin };
}
