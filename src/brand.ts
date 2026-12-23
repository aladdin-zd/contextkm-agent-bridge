// Shared look of the relay's public pages. Colours, type and radii follow the
// Codreo Technologies brand (codreo.tech). Keep the logo in step with
// rust/src/ui/logo.svg.

export const REPOSITORY_URL = "https://github.com/aladdin-zd/contextkm-agent-bridge";

export const LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" aria-hidden="true"><defs><linearGradient id="ckm" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3f7ff5"/><stop offset="1" stop-color="#1748b7"/></linearGradient></defs><rect width="512" height="512" rx="116" fill="url(#ckm)"/><g fill="none" stroke-width="48" stroke-linecap="round" stroke-linejoin="round"><path d="M210 388H156a52 52 0 0 1-52-52V180a52 52 0 0 1 52-52h36l40 46" stroke="#fff"/><path d="M302 174h54a52 52 0 0 1 52 52v110a52 52 0 0 1-52 52h-54" stroke="#b9cdff"/><path d="M194 281h124" stroke="#ffd4da"/></g></svg>';

export const FAVICON_LINK = `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(LOGO_SVG)}">`;

export const MAKER_LINK = '<a href="https://codreo.tech" rel="noopener">Codreo Technologies</a>';

export const BRAND_CSS = `
    :root {
      color-scheme: light dark;
      --page: #e7edff; --card: #fff; --soft: #f2f6ff; --line: #dbe2f2; --line-strong: #bfcbea;
      --ink: #102474; --ink-soft: #304173; --muted: #5b6890; --blue: #1748b7; --blue-soft: #e2ebff;
      --btn: #2f63d2; --btn-ink: #fff; --bad: #8c3042; --bad-bg: #ffe3e7;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --page: #0b1125; --card: #151e35; --soft: #1a2540; --line: #2a3858; --line-strong: #465a82;
        --ink: #edf2ff; --ink-soft: #c3cee9; --muted: #9ba7c7; --blue: #a5bdff; --blue-soft: #1c2e56;
        --btn: #78a0ff; --btn-ink: #0b1125; --bad: #ff9daf; --bad-bg: #4a2838;
      }
    }
    * { box-sizing: border-box; min-width: 0; }
    body { margin: 0; background: var(--page); color: var(--ink-soft); font: 16px/1.55 "Segoe UI", system-ui, Arial, sans-serif; }
    h1, h2, h3, strong { color: var(--ink); }
    a { color: var(--blue); }
    code, pre { font-family: "Cascadia Mono", Consolas, monospace; font-size: .92em; overflow-wrap: anywhere; }
    :focus-visible { outline: 3px solid var(--btn); outline-offset: 2px; }
    .brand { display: inline-flex; gap: 11px; align-items: center; color: inherit; text-decoration: none; }
    .brand svg { flex: none; width: 40px; height: 40px; }
    .brand strong { display: block; line-height: 1.2; }
    .brand span span { font-size: 13px; color: var(--muted); }`;

export const BRAND_MARK = `<span class="brand">${LOGO_SVG}<span><strong>Agent Bridge</strong><span>ContextKM</span></span></span>`;
