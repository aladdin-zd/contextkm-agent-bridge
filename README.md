# ContextKM Agent Bridge

**English** · [简体中文](docs/README.zh-CN.md) · [한국어](docs/README.ko.md) · [Türkçe](docs/README.tr.md) · [Azərbaycanca](docs/README.az.md)

![Give your AI a folder. Not your PC.](docs/images/social.png)

**Use the ChatGPT or Gemini in your browser as an extra agent on your PC, only in the folders you choose.**

Pick a folder, tick what the AI may do there, and enter a pairing code. No port
forwarding, no uploads, no API key. Everything you did not tick stays off.

> Beta. Windows only for now. MIT licensed. Made by [Codreo Technologies](https://codreo.tech).

[![How it works in 34 seconds: pick a folder, connect with a code, ask for an audit](docs/images/demo.gif)](docs/images/demo.mp4)

## Why use it

- **Your coding agent hit its limit?** Keep going with the AI in your browser, in
  the same project folder.
- **Want a second opinion?** Let a different AI audit your code and save its
  report right in the project.
- **Don't trust it with your code?** Let it read and add new notes, but not change
  a single existing file. You decide this for each folder.
- **No copy-pasting files into a chat**, no API key, no port forwarding.
- **Open source.** The folder rules are checked on your PC, and you can run the
  relay yourself.

![Control panel: connection status, pairing code and shared folders](docs/images/panel-overview.png)

## What you can ask

- "Read the notes in `Documents\notes` and write a summary into a new file."
- "Look through my `api` folder and explain how login works."
- "Fix the broken link on the home page in `website`." (needs *Edit*)
- "Audit this project and save your findings as `audit-1.md`." ([more for coders](#hit-the-limit-in-your-coding-agent-keep-going-from-the-browser))

## Hit the limit in your coding agent? Keep going from the browser

Claude Code, Codex, Cursor and similar tools stop when you reach their usage
limit. If you also have ChatGPT or Gemini in the browser, connect it to the same
project folder and carry on there.

| Use it as | Access to tick | Example |
| --- | --- | --- |
| **A second pair of eyes** | *View* + *Create* | "Audit the `api` folder for security problems and bugs. Save what you find, with file names and line numbers, as `audit-1.md`." |
| **A planner while you wait** | *View* + *Create* | "Read the project and write a step-by-step plan for adding password reset to `plan-reset.md`." |
| **A stand-in coder** (ChatGPT only) | *View* + *Edit* | "Fix problems 1 and 3 from `audit-1.md`." |

With *View* + *Create* the AI cannot change your code; it can only add new notes.
When your limit resets, read the report, then tell your coding agent:
"Check each finding in `audit-1.md` and fix the real ones." A different model
often notices things the first one missed, but it also makes mistakes, so treat
its report as suggestions.

- Commit to Git before you allow *Edit*, and don't let two agents change the same
  files at the same time.
- ChatGPT and Gemini have usage limits of their own. This does not raise or
  bypass anyone's limits; it lets you use a plan you already have.

## You set the access, folder by folder

| Level | What the AI can do in that folder |
| --- | --- |
| *(nothing)* | The folder is invisible. This is the default for everything. |
| **View** | List, read and search files |
| **Create** | Also add new `.md` / `.txt` files. Existing files are never changed. |
| **Edit** | Also change files |
| **Delete** | Let shell commands and Codex tasks delete files. There is no separate delete tool. |
| **Shell** | Also run commands. **These run with your full Windows rights and can reach outside the folder.** |

![Folders tab: each folder with its access level](docs/images/panel-folders.png)

The nearest rule wins, so you can share a folder and block one subfolder inside
it. Files that look like secrets (`.env`, private keys, `.ssh`, `*token*`, ...)
are refused by the file tools even in shared folders.

Gemini gets *View* and *Create* at most. ChatGPT can use every level you grant.

## Get started

1. **Get the app.** Download the zip from [Releases](../../releases), unpack it
   and run `codexbridge.exe`. It is not code-signed yet, so Windows SmartScreen
   will warn you; you can [build it yourself](#build-from-source) instead.
2. **Choose folders.** The control panel opens in your browser. Go to
   **Folders → + Add folder**, pick a folder and tick what the AI may do there.
   **Set access** changes it later.
3. **Connect your AI.** Add this address as a custom app / connector:

   ```text
   https://agent.contextkm.com/mcp
   ```

   - **Gemini:** <https://gemini.google.com/devmode>
   - **ChatGPT:** open [Plugins](https://chatgpt.com/plugins), then **Add → Add
     custom MCP server**. Leave authentication on OAuth. Menus and availability
     can differ by plan.
4. **Pair.** Press **Create pairing code** on the panel's Overview tab and enter
   the code on the page that opens.

Keep the console window open while you use it. Closing it disconnects the AI
from your PC.

## How it works

```text
ChatGPT / Gemini  ──MCP + OAuth──▶  relay  ◀──polls over HTTPS──  codexbridge.exe on your PC
                                                                  checks every request against
                                                                  your folder rules
```

Your PC only makes outgoing connections; nothing listens on your network. The
control panel answers only on `127.0.0.1`. The folder rules live and are checked
on your PC, not on the relay.

- `rust/` is the Windows app: control panel, folder rules and file tools.
- `src/` is the relay: MCP server, OAuth and pairing (TypeScript).

## Before you trust it

- **The relay can see what passes through it.** Files the AI reads and commands
  it runs travel through the relay in readable form on their way to OpenAI or
  Google. It does not store file contents, but you are trusting whoever runs it.
  If that is not OK for your files, [run your own relay](docs/self-hosting.md):
  on a server, or on a computer you already have, without opening ports.
- **An AI can be tricked by text it reads.** A malicious file or web page can
  contain instructions aimed at the AI. Share narrow folders, prefer *View* or
  *Create*, keep backups, and enable *Shell* only if you accept the risk above.
- **Never share a pairing code**, and never enter one that someone sent you.
- The public relay is a free beta with no uptime promise. It limits requests per
  PC and how many PCs can connect at once.

Found a vulnerability? See [SECURITY.md](SECURITY.md).

## Build from source

You need [Rust](https://rustup.rs) on Windows.

```powershell
cargo build --release
.\START_CODEXBRIDGE.bat
```

To work on the relay you also need Node.js 20.12 or newer:

```powershell
npm install
npm test
cargo test
```

More: [command line and terminal UI](docs/rust-local-cli.md) ·
[run your own relay](docs/self-hosting.md)

## Optional: hand tasks to Codex

If the [Codex CLI](https://github.com/openai/codex) is installed and signed in,
ChatGPT can also give it whole coding tasks. Each task runs in its own Git
worktree, waits for your approval on the PC, and changes your project only after
you apply the result.

## License

[MIT](LICENSE), © 2026 [Codreo Technologies](https://codreo.tech). This is an
independent project, not affiliated with or endorsed by OpenAI or Google. ChatGPT, Codex and Gemini are trademarks of their owners.
