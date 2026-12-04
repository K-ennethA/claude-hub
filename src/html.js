// Small HTML helpers for the hub's own pages (consent, setup).

export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
  body { max-width: 34rem; margin: 2.5rem auto; padding: 0 1.25rem; line-height: 1.55; }
  h1 { font-size: 1.35rem; } h2 { font-size: 1.05rem; margin-top: 2rem; }
  .muted { opacity: .75; font-size: .92rem; }
  .warn { border-left: 3px solid #d97706; padding-left: .75rem; }
  .ok { border-left: 3px solid #16a34a; padding-left: .75rem; }
  input[type=password], input[type=text] { width: 100%; box-sizing: border-box; padding: .6rem; font-size: 1rem; margin: .25rem 0 .75rem; }
  button { padding: .55rem 1rem; font-size: .95rem; margin-right: .5rem; cursor: pointer; }
  .copy { display: flex; gap: .5rem; align-items: center; margin: .5rem 0 1rem; }
  .copy code { flex: 1; overflow-x: auto; white-space: nowrap; padding: .55rem .65rem; border: 1px solid #8884; border-radius: 6px; font-size: .88rem; }
  .copy button { margin: 0; }
  table { width: 100%; border-collapse: collapse; font-size: .9rem; margin: .5rem 0 1rem; }
  td, th { text-align: left; padding: .4rem .3rem; border-bottom: 1px solid #8883; }
  form.inline { display: inline; }
  .box { border: 1px solid #8885; border-radius: 8px; padding: .25rem 1rem .5rem; margin: 1rem 0; }
</style></head><body>${body}</body></html>`;
}

export function htmlResponse(title, body, status = 200, headers = {}) {
  return new Response(page(title, body), {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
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
