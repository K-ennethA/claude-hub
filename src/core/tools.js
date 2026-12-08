// How a domain declares a tool, and how tools are validated and run.
// The same tool list is served over MCP (/mcp) and plain HTTP (/api/tools/:name).

/**
 * @typedef {object} ToolContext
 * @property {import('./store.js').Store} store
 * @property {string} device      who is calling: 'claude' over MCP, or the X-Hub-Device header over HTTP
 * @property {string} timeZone    the owner's IANA time zone (env TIMEZONE)
 * @property {() => Date} now
 */

/**
 * @param {object} def
 * @param {string} def.name          snake_case, prefixed with the domain, e.g. 'media_log_watch'
 * @param {string} def.description   what it does and when Claude should use it
 * @param {object} def.input         JSON Schema `properties` object
 * @param {string[]} [def.required]
 * @param {boolean} [def.readOnly]   true for search/list/recommend tools
 * @param {(args: object, ctx: ToolContext) => Promise<any>} def.handler
 * @param {string[]} [def.echo]      keys of the answer that repeat what was saved (the entry, the
 *   day's totals) and that its `message` already says. Claude gets the answer without them, plus
 *   the saved record's `id` (see answerFor in mcp.js); pages and /api/tools get everything.
 */
export function defineTool({ name, description, input = {}, required = [], readOnly = false, handler, echo }) {
  if (!/^[a-z][a-z0-9_]{2,63}$/.test(name)) throw new Error(`bad tool name: ${name}`);
  return {
    name,
    description,
    inputSchema: { type: 'object', properties: input, required, additionalProperties: false },
    annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly && /delete|remove/.test(name) },
    handler,
    ...(echo?.length ? { echo } : {}),
  };
}

export class ToolError extends Error {}

function typeOk(value, schema) {
  if (!schema || !schema.type) return true;
  const types = [].concat(schema.type);
  return types.some((t) => {
    if (t === 'integer') return Number.isInteger(value);
    if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
    if (t === 'array') return Array.isArray(value);
    if (t === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
    if (t === 'null') return value === null;
    return typeof value === t;
  });
}

/** Light validation: required fields, unknown fields, top-level types, enums. */
export function validateArgs(tool, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new ToolError('arguments must be an object');
  const { properties, required } = tool.inputSchema;
  for (const r of required) if (args[r] === undefined || args[r] === '') throw new ToolError(`missing required argument: ${r}`);
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    const schema = properties[k];
    if (!schema) throw new ToolError(`unknown argument: ${k}`);
    if (!typeOk(v, schema)) throw new ToolError(`argument ${k} should be ${[].concat(schema.type).join(' or ')}`);
    if (schema.enum && !schema.enum.includes(v)) throw new ToolError(`argument ${k} must be one of: ${schema.enum.join(', ')}`);
  }
}

/**
 * Validates and runs a tool. Its writes share one `tx` in the changes log (Store.forCall), so
 * "undo that" undoes the whole call, and the log says which tool made them.
 */
export async function runTool(tool, args, ctx) {
  validateArgs(tool, args ?? {});
  const store = ctx.store?.forCall ? ctx.store.forCall(tool.name) : ctx.store;
  return tool.handler(args ?? {}, { ...ctx, store });
}

/** Today's date (YYYY-MM-DD) in the owner's time zone. */
export function localDate(ctx, offsetDays = 0) {
  const d = new Date(ctx.now().getTime() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: ctx.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
