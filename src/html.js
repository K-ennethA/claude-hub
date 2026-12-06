// Small HTML helpers for the hub's own pages (consent, setup).

export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --bg: #f6f5f1; --card: #ffffff; --ink: #1d1c1a; --muted: #605e58; --line: #e2dfd7; --soft: #efece5; --accent: #b4440e; --accent-ink: #fff; --focus: #2563eb; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #131312; --card: #1e1d1b; --ink: #edebe6; --muted: #a9a69e; --line: #35332f; --soft: #2a2926; --accent: #fb923c; --accent-ink: #1a1006; --focus: #93c5fd; }
  }
  * { box-sizing: border-box; }
  body { max-width: 36rem; margin: 0 auto; padding: 2rem 1rem 3rem; line-height: 1.55; font-size: 16px; background: var(--bg); color: var(--ink); }
  a { color: var(--accent); }
  :focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
  h1 { font-size: 1.5rem; line-height: 1.2; letter-spacing: -.02em; } h2 { font-size: 1.1rem; margin-top: 2rem; }
  .muted { color: var(--muted); font-size: .92rem; }
  .warn, .ok { background: var(--card); border: 1px solid var(--line); border-left: 4px solid #d97706; border-radius: 10px; padding: .6rem .85rem; }
  .ok { border-left-color: #16a34a; }
  label { font-weight: 550; }
  input[type=password], input[type=text], select { width: 100%; min-height: 2.75rem; padding: .55rem .7rem; font: inherit; font-size: 16px; margin: .25rem 0 .75rem;
    color: var(--ink); background: var(--card); border: 1px solid var(--line); border-radius: 10px; }
  button { min-height: 2.75rem; padding: .5rem 1.1rem; font: inherit; font-size: .95rem; font-weight: 600; margin: 0 .5rem .25rem 0; cursor: pointer;
    border-radius: 10px; border: 1px solid var(--accent); background: var(--accent); color: var(--accent-ink); }
  form.inline button, .copy button, button[value="deny"] { background: var(--soft); color: var(--ink); border-color: var(--line); font-weight: 550; }
  .copy { display: flex; gap: .5rem; align-items: center; margin: .5rem 0 1rem; }
  .copy code { flex: 1; min-width: 0; overflow-x: auto; white-space: nowrap; padding: .6rem .7rem; background: var(--soft); border-radius: 8px; font-size: .88rem; }
  .copy button { margin: 0; }
  table { width: 100%; border-collapse: collapse; font-size: .9rem; margin: .5rem 0 1rem; }
  td, th { text-align: left; padding: .5rem .3rem; border-bottom: 1px solid var(--line); }
  form.inline { display: inline; }
  .links { display: flex; flex-wrap: wrap; gap: .5rem; }
  .links a { min-height: 2.75rem; display: inline-flex; align-items: center; padding: 0 1rem; border: 1px solid var(--line); border-radius: 999px; background: var(--card); color: var(--ink); text-decoration: none; font-weight: 550; }
  .box { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: .25rem 1rem .75rem; margin: 1rem 0; }
  .rows { list-style: none; margin: 0; padding: 0; }
  .rows > li { display: flex; gap: .5rem .75rem; align-items: center; justify-content: space-between; flex-wrap: wrap; padding: .7rem 0; border-top: 1px solid var(--line); }
  .rows > li:first-child { border-top: 0; }
  .rows .rows > li { padding: .45rem 0; }
  .what { min-width: 0; flex: 1 1 13rem; overflow-wrap: anywhere; }
  .meta { color: var(--muted); font-size: .86rem; }
  details.more summary { cursor: pointer; color: var(--muted); font-size: .88rem; padding: .3rem 0; min-height: 2rem; }
  label.check { display: flex; gap: .55rem; align-items: center; font-weight: 500; margin: .25rem 0 .9rem; }
  label.check input { width: 1.2rem; height: 1.2rem; margin: 0; }
</style></head><body>${body}</body></html>`;
}

export function htmlResponse(title, body, status = 200, headers = {}) {
  return new Response(page(title, body), {
    status,
    // DENY: no other site may frame these pages (clickjacking on revoke, undo and sign-in).
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', ...headers },
  });
}

/** A read-only value with a Copy button (needs COPY_SCRIPT on the page). */
export function copyField(id, value) {
  return `<div class="copy"><code id="${esc(id)}">${esc(value)}</code><button type="button" data-copy="${esc(id)}">Copy</button></div>`;
}

export const COPY_SCRIPT = `<script>
document.addEventListener('click', async (e) => {
  const id = e.target.getAttribute && e.target.getAttribute('data-copy');
  if (!id) return;
  try { await navigator.clipboard.writeText(document.getElementById(id).textContent); e.target.textContent = 'Copied'; }
  catch { e.target.textContent = 'Select and copy'; }
  setTimeout(() => { e.target.textContent = 'Copy'; }, 1500);
});
</script>`;
