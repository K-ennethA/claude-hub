// A stateless MCP server over Streamable HTTP: each POST carries one JSON-RPC message (or a
// batch) and gets a plain JSON response. No sessions or server-initiated streams are needed
// for a tools-only server, so GET returns 405 as the spec allows.
import { runTool, ToolError } from './core/tools.js';

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'claude-hub', version: '0.1.0' };

/**
 * What Claude reads for a tool result: compact JSON, sent once. No structuredContent, since no
 * tool declares an output schema and clients would otherwise get the same data twice.
 */
export function resultText(result) {
  return JSON.stringify(result);
}

/**
 * The answer Claude gets from a tool. A logging tool's `message` says what was saved, so the
 * records it echoes (`tool.echo`: the entry, the day's totals) are left out: fewer tokens, and
 * less of the owner's data in the conversation. The saved record's id stays, first, for fixes.
 * Answers without a message are sent whole; pages and /api/tools always get the full result.
 */
export function answerFor(tool, result) {
  if (!tool?.echo || !result || typeof result !== 'object' || typeof result.message !== 'string') return result;
  const echoed = tool.echo.map((k) => result[k]).find((v) => v && typeof v === 'object' && typeof v.id === 'string');
  const out = echoed && result.id === undefined ? { id: echoed.id } : {};
  for (const [k, v] of Object.entries(result)) if (!tool.echo.includes(k) && !(Array.isArray(v) && !v.length)) out[k] = v; // [] says nothing: no new PRs
  return out;
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

/**
 * Handle one JSON-RPC message. Returns a response object, or null for notifications.
 * @param {object} msg
 * @param {{ tools: Map<string, object>, ctx: object, instructions: string }} server
 */
export async function handleMessage(msg, { tools, ctx, instructions }) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg?.id, -32600, 'Invalid Request');
  }
  const isNotification = msg.id === undefined || msg.id === null;
  if (isNotification) return null;
  const { id, method, params = {} } = msg;

  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions,
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: [...tools.values()].map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations })),
        },
      };
    case 'tools/call': {
      const tool = tools.get(params.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${params.name}`);
      try {
        const result = await runTool(tool, params.arguments ?? {}, ctx);
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: resultText(answerFor(tool, result)) }] } };
      } catch (err) {
        // Tool failures go back to the model as results it can read and correct, not protocol errors.
        const message = err instanceof ToolError ? err.message : `Tool failed: ${err?.message ?? err}`;
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: message }], isError: true } };
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

/** HTTP entry for /mcp. */
export async function handleMcpRequest(request, server) {
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json(rpcError(null, -32700, 'Parse error'), { status: 400 });
  }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleMessage(m, server)))).filter(Boolean);
    return out.length ? Response.json(out) : new Response(null, { status: 202 });
  }
  const res = await handleMessage(body, server);
  return res ? Response.json(res) : new Response(null, { status: 202 });
}
