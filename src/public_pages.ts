import type express from "express";
import { BRAND_CSS, BRAND_MARK, FAVICON_LINK, MAKER_LINK, REPOSITORY_URL } from "./brand.js";
import type { AppConfig } from "./config.js";

export const PUBLIC_DOWNLOAD_PAGE_BUILD_ID = "contextkm-agent-bridge-download-2026-12-24-v2";

export function registerPublicPages(app: express.Express, config: AppConfig): void {
  app.get("/download", (_req, res) => {
    res
      .type("html")
      .setHeader("Cache-Control", "public, max-age=300")
      .setHeader("Content-Security-Policy", publicPageCsp())
      .send(downloadHtml(config));
  });
  app.get("/windows", (_req, res) => res.redirect(302, "/download"));
  app.get("/privacy", (_req, res) => {
    res
      .type("html")
      .setHeader("Cache-Control", "public, max-age=300")
      .setHeader("Content-Security-Policy", publicPageCsp())
      .send(privacyHtml(config));
  });
  app.get("/privacy-agent-bridge", (_req, res) => res.redirect(302, "/privacy"));
  app.get("/terms", (_req, res) => {
    res
      .type("html")
      .setHeader("Cache-Control", "public, max-age=300")
      .setHeader("Content-Security-Policy", publicPageCsp())
      .send(termsHtml(config));
  });
}

function downloadHtml(config: AppConfig): string {
  const appName = htmlEscape(config.appName);
  const mcpUrl = htmlEscape(new URL("/mcp", config.publicBaseUrl).href);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="Let ChatGPT and Gemini work with folders on your PC that you choose. Open source, Windows, beta.">
  <meta name="contextkm-agent-bridge-page" content="${PUBLIC_DOWNLOAD_PAGE_BUILD_ID}">
  ${FAVICON_LINK}
  <title>${appName} Download</title>
  <style>${BRAND_CSS}
    .band { padding: clamp(36px, 5vw, 72px) max(5vw, 20px); }
    .in { max-width: 1120px; margin: 0 auto; }
    .hero { background: linear-gradient(135deg, #2f63d2, #102474); color: #dfe8ff; padding-top: 24px; overflow: hidden; }
    .hero .brand svg { border-radius: 10px; box-shadow: 0 0 0 1.5px rgba(255, 255, 255, .35); }
    .hero .brand strong, .hero h1, .hero p strong { color: #fff; }
    .hero .brand span span { color: #c4d3ff; }
    .cols { display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(0, .9fr); gap: 48px; align-items: center; margin-top: clamp(32px, 5vw, 64px); }
    h1 { margin: 0 0 18px; font-size: clamp(34px, 4.6vw, 52px); line-height: 1.06; }
    h2 { margin: 0 0 24px; font-size: clamp(25px, 3vw, 34px); line-height: 1.12; }
    h3 { margin: 0 0 6px; font-size: 18px; }
    .hero p { max-width: 54ch; font-size: 18px; margin: 0 0 24px; }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; }
    .button { padding: 12px 20px; border-radius: 6px; border: 1px solid #fff; background: #fff; color: #1748b7; font-weight: 700; text-decoration: none; }
    .button.ghost { background: transparent; color: #fff; border-color: rgba(255, 255, 255, .5); }
    .panel { background: var(--card); color: var(--ink-soft); border-radius: 14px; padding: 8px 22px 18px; box-shadow: 0 28px 70px rgba(6, 14, 50, .45); }
    .panel div { display: flex; gap: 12px; align-items: center; justify-content: space-between; padding: 14px 0; border-bottom: 1px solid var(--line); }
    .panel p { margin: 14px 0 0; font-size: 14px; max-width: none; color: var(--muted); }
    .tag { flex: none; padding: 3px 11px; border-radius: 999px; font-size: 13px; font-weight: 600; background: var(--blue-soft); color: var(--blue); }
    .tag.off { background: var(--soft); color: var(--muted); }
    .tag.block { background: var(--bad-bg); color: var(--bad); }
    .steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 36px; margin: 0; padding: 0; list-style: none; counter-reset: s; }
    .steps li { counter-increment: s; }
    .steps li::before { content: counter(s); display: block; width: 38px; height: 38px; margin-bottom: 14px; border-radius: 10px; background: var(--btn); color: var(--btn-ink); font-weight: 700; line-height: 38px; text-align: center; }
    .steps p { margin: 0 0 12px; }
    pre { margin: 0; padding: 11px 13px; border-radius: 8px; background: var(--soft); border: 1px solid var(--line); color: var(--ink); white-space: pre-wrap; }
    .white { background: var(--card); }
    .levels { margin: 0; display: grid; grid-template-columns: 130px minmax(0, 1fr); }
    .levels dt, .levels dd { margin: 0; padding: 12px 0; border-top: 1px solid var(--line); }
    .levels dt { color: var(--ink); font-weight: 700; }
    .two { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 24px 56px; }
    .two p { margin: 0 0 16px; }
    footer { display: flex; flex-wrap: wrap; gap: 8px 22px; padding: 26px max(5vw, 20px, calc((100% - 1120px) / 2)); font-size: 14px; color: var(--muted); }
    footer span { margin-right: auto; }
    @media (max-width: 860px) { .cols, .steps, .two { grid-template-columns: minmax(0, 1fr); } .cols { gap: 36px; } }
    @media (max-width: 480px) { .levels { grid-template-columns: 92px minmax(0, 1fr); } }
  </style>
</head>
<body>
  <header class="band hero"><div class="in">
    ${BRAND_MARK}
    <div class="cols">
      <div>
        <h1>Let ChatGPT and Gemini work in folders you choose</h1>
        <p>${appName} connects the AI app in your browser to your own PC. You pick the folders and what the AI may do in each one. <strong>Everything else stays off.</strong></p>
        <div class="actions">
          <a class="button" href="${REPOSITORY_URL}">Get it on GitHub</a>
          <a class="button ghost" href="#install">How to set it up</a>
        </div>
      </div>
      <div class="panel" role="img" aria-label="Example: notes can be viewed and get new files, website can be edited, api can be viewed, private is blocked">
        <div><strong>notes</strong><span class="tag">View + new files</span></div>
        <div><strong>website</strong><span class="tag">Edit</span></div>
        <div><strong>api</strong><span class="tag">View</span></div>
        <div><strong>private</strong><span class="tag block">Blocked</span></div>
        <div><strong>everything else</strong><span class="tag off">Not shared</span></div>
        <p>Example. The rules live on your PC and are checked there.</p>
      </div>
    </div>
  </div></header>

  <main>
    <section class="band" id="install"><div class="in">
      <h2>Set up in three steps</h2>
      <ol class="steps">
        <li><h3>Run the app</h3><p>Get the Windows app from GitHub, or build it with <code>cargo build --release</code>. It opens a control panel that only this PC can reach.</p><pre>target\\release\\codexbridge.exe ui</pre></li>
        <li><h3>Choose folders</h3><p>In the panel, open Folders, add a folder and set its access. A subfolder can have its own rule, or be blocked.</p></li>
        <li><h3>Pair with ChatGPT or Gemini</h3><p>Add this address as a custom app or connector, then enter the pairing code from the panel.</p><pre>${mcpUrl}</pre></li>
      </ol>
    </div></section>

    <section class="band white"><div class="in two">
      <div>
        <h2>You set the access</h2>
        <dl class="levels">
          <dt>View</dt><dd>List, read and search files</dd>
          <dt>Create</dt><dd>Add new .md and .txt files. Existing files are never changed.</dd>
          <dt>Edit</dt><dd>Change files</dd>
          <dt>Delete</dt><dd>Let shell commands and Codex tasks delete files</dd>
          <dt>Shell</dt><dd>Run commands with your full Windows rights, also outside the folder</dd>
        </dl>
      </div>
      <div>
        <h2>Good to know</h2>
        <p><strong>Files pass through this relay.</strong> What the AI reads travels through it in readable form on the way to OpenAI or Google. It is not stored here. You can also run your own relay.</p>
        <p><strong>Gemini is limited by default</strong> to viewing and creating new text files. It cannot edit, delete or run commands.</p>
        <p><strong>OpenAI API key:</strong> Not required for pairing.</p>
        <p><strong>Beta, with no uptime promise.</strong> Share narrow folders and keep backups.</p>
        <p>The Owner password field is for relay administrators only. Leave it empty.</p>
      </div>
    </div></section>
  </main>
  ${pageFooter(config)}
</body>
</html>`;
}

function pageFooter(config: AppConfig): string {
  return `<footer><span>Made by ${MAKER_LINK}</span><a href="/download">Download</a><a href="${REPOSITORY_URL}">GitHub</a><a href="${htmlEscape(config.privacyPolicyUrl)}">Privacy</a><a href="/terms">Terms</a><a href="${htmlEscape(config.supportUrl)}">Support</a></footer>`;
}

function legalPage(title: string, content: string, config: AppConfig): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="contextkm-agent-bridge-page" content="${PUBLIC_DOWNLOAD_PAGE_BUILD_ID}">
  ${FAVICON_LINK}
  <title>${title}</title>
  <style>${BRAND_CSS}
    header, main { width: min(820px, calc(100% - 32px)); margin: 0 auto; }
    header { padding: 28px 0; }
    h1 { margin: 0 0 6px; font-size: clamp(28px, 4vw, 40px); line-height: 1.1; }
    h2 { margin: 28px 0 8px; font-size: 19px; }
    ul { padding-left: 20px; }
    .meta { margin: 0; color: var(--muted); }
    .panel { margin: 22px 0 40px; padding: 12px 28px 24px; background: var(--card); border: 1px solid var(--line); border-radius: 14px; }
    footer { display: flex; flex-wrap: wrap; gap: 8px 22px; width: min(820px, calc(100% - 32px)); margin: 0 auto 40px; font-size: 14px; color: var(--muted); }
    footer span { margin-right: auto; }
  </style>
</head>
<body>
  <header><a class="brand" href="/download">${BRAND_MARK}</a></header>
  <main>
${content}  </main>
  ${pageFooter(config)}
</body>
</html>`;
}

function privacyHtml(config: AppConfig): string {
  const appName = htmlEscape(config.appName);
  return legalPage(`${appName} Privacy Policy`, `
    <h1>${appName} Privacy Policy</h1>
    <p class="meta">Effective date: December 24, 2026</p>
    <section class="panel">
      <p>${appName} connects ChatGPT or Google Gemini to user-approved local development folders so the AI app can read approved files, make permission-gated edits, run shell commands only in folders where the user enabled shell, delegate coding tasks to a local Codex runner, and review Git diffs.</p>

      <h2>Data Processed</h2>
      <ul>
        <li>Workspace paths and folder permission settings selected by the user.</li>
        <li>Task prompts entered by the user or the connected AI app.</li>
        <li>Contents of files the AI app reads in approved folders, and output of shell commands it runs in folders where shell is enabled. These are returned to the AI app (OpenAI or Google) under that provider's own terms.</li>
        <li>Runner logs generated by the local agent.</li>
        <li>Git diff summaries and bounded patches.</li>
        <li>Operational metadata such as task state, timestamps, device id, request id, and error messages.</li>
        <li>Relay metadata required to route MCP tool requests between the AI app and the user's local agent. Tool inputs and results pass through the relay in memory and are not stored there.</li>
      </ul>

      <h2>Data Not Intentionally Collected</h2>
      <ul>
        <li>OpenAI API keys or local Codex authentication tokens.</li>
        <li>Raw .codex auth files.</li>
        <li>Full private Codex session dumps in public review mode.</li>
        <li>Files outside configured allowed roots.</li>
      </ul>

      <h2>Storage And Retention</h2>
      <p>The local agent stores configuration, task metadata, device metadata, audit events, runner logs, and worktree paths on the user's computer. The hosted relay stores the minimum metadata needed to authenticate users and route requests to their paired device: device names, registered AI app connections, an event log, and one-way hashes of device, pairing, and login tokens. IP addresses are used in memory to limit abuse. Relay jobs are short-lived and expire automatically.</p>

      <h2>User Control</h2>
      <p>Users choose exposed folders and subfolders and set view, create-new-file, edit, delete, and shell permissions for each, can block subfolders, require local approval before Codex runs, pause or revoke devices, cancel tasks, disable runners, disconnect the ChatGPT connector or Gemini app, and delete local state files.</p>

      <h2>Security</h2>
      <p>${appName} uses OAuth, one-time device pairing, per-device bearer tokens, allowed-root checks, explicit per-folder permissions, symlink and junction escape checks, managed Git worktrees, bounded reads, secret-path blocking and redaction, limited sessions for Gemini by default (read, plus new .md/.txt files where allowed; never edit, delete, or shell), and a local control panel reachable only from the user's own computer.</p>

      <h2>Contact</h2>
      <p>For support, visit <a href="${htmlEscape(config.supportUrl)}">${htmlEscape(config.supportUrl)}</a>.</p>
    </section>
`, config);
}

function termsHtml(config: AppConfig): string {
  const appName = htmlEscape(config.appName);
  return legalPage(`${appName} Terms of Service`, `
    <h1>${appName} Terms of Service</h1>
    <p class="meta">Effective date: December 24, 2026</p>
    <section class="panel">
      <p>${appName} is a developer tool that lets ChatGPT or Gemini inspect user-approved local project folders, make permission-gated file edits, run bounded shell commands where the user allows them, and delegate coding tasks to a local agent. The local agent runs on the user's computer and performs larger implementation work in managed Git worktrees by default.</p>

      <h2>User Control</h2>
      <ul>
        <li>You choose which local folders and subfolders the agent may expose to ChatGPT or Gemini.</li>
        <li>For each folder you choose whether the AI app may view files, edit files, delete files, or run shell commands.</li>
        <li>You can require local approval before a task runs, cancel tasks, pause devices, revoke devices, and disconnect the AI app.</li>
        <li>Delete and shell permissions are off by default and should be enabled only for trusted local workflows.</li>
      </ul>

      <h2>Local Execution</h2>
      <p>Shell commands are non-interactive, start only in folders where you enabled shell, and are bounded by timeout and output limits. A shell command runs with your full user rights and can reach files outside the folder it starts in, so enable shell only for folders and AI sessions you fully trust. You are responsible for reviewing tool output before accepting, merging, or applying changes to a source checkout.</p>

      <h2>Allowed Use</h2>
      <ul>
        <li>Use the service only with folders, code, and systems you own or are authorized to access.</li>
        <li>Do not use the service to expose secrets, private keys, credentials, regulated data, or third-party confidential material unless you have permission and understand the risk.</li>
        <li>Do not attempt to bypass pairing, OAuth, folder permissions, rate limits, or security controls.</li>
      </ul>

      <h2>Availability</h2>
      <p>The service is provided as a developer-preview tool. It may change, pause, or become unavailable. Keep your own backups and use Git or another version-control system for important work.</p>

      <h2>No Warranty</h2>
      <p>The service is provided as-is. Generated code and tool output may be incomplete or incorrect. Review changes and run tests before relying on them.</p>

      <h2>Contact</h2>
      <p>For support, visit <a href="${htmlEscape(config.supportUrl)}">${htmlEscape(config.supportUrl)}</a>.</p>
    </section>
`, config);
}

function publicPageCsp(): string {
  return "default-src 'none'; script-src https://static.cloudflareinsights.com; style-src 'unsafe-inline'; connect-src 'self' https://cloudflareinsights.com; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
}

function htmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
