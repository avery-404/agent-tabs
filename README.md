# Agent Tabs

Agent Tabs is an MCP server, a local daemon and a Chrome extension that let AI coding agents (Claude Code, Codex, Cursor and other MCP clients) do browser automation in your real, signed-in Chrome, in their own background tabs, while you keep using it.

It is not on npm or the Chrome Web Store. You build it from this repository and load the extension unpacked.

## What you get

- **Your signed-in browser.** Agents work in the Chrome you already use. There is no second browser to log in to.
- **Background tabs.** Each agent thread gets its own numbered, coloured tab group. Its tabs open behind yours, and input goes through Chrome's debugger, not your mouse and keyboard.
- **No permission prompts.** Opening pages, listing your web tabs, taking one over and uploads just happen. Press **Esc** on an agent's tab to take over.
- **Several agents at once.** Each thread acts only on the tabs in its own group.
- **Several Chrome profiles.** Name each one ("work", "personal") and tell the agent which to use.
- **A clean browser too.** `browser: "isolated"` opens a separate Chrome with no cookies.
- **Chrome DevTools tools.** Optional: performance traces, Lighthouse, network and console inspection.
- **Web pages only.** http and https, localhost included. Browser pages, extension pages, local files and the Chrome Web Store are refused.

```
agent (Claude Code, Codex, Cursor, ...)
   │ MCP (stdio): browser_open, browser_snapshot, browser_click, ...
   ▼
agent-tabs mcp
   │ ws /client (token)
   ▼
agent-tabs daemon  127.0.0.1:47723
   │ ws /extension (pinned extension ID), one connection per Chrome profile
   ▼
Agent Tabs extension ── chrome.debugger ──▶ your tabs
```

## Install

Needs Node 20 or newer, [pnpm](https://pnpm.io/installation) and Chrome 120 or newer.

**1. Build.**

```sh
git clone https://github.com/earcherc/agent-tabs
cd agent-tabs
pnpm install
pnpm build
```

Run the commands below from this folder. The CLI's own messages call it `agent-tabs`; from a clone that is `node dist/cli.js`.

**2. Load the Chrome extension.** This is done by hand, once per Chrome profile.

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick `extension/dist` (`node dist/cli.js extension-path` prints the full path).
3. Check that the ID is `pmpopmhcfjedcelgbmllmfjomgjkemnl`. Pin **Agent Tabs** to the toolbar; its popup shows the connection and each agent thread.

**3. Check.** With Chrome open:

```sh
node dist/cli.js doctor
```

It should report the daemon running and the Chrome extension connected. The extension reconnects within a few seconds, so run it again if it was only just loaded.

**4. Register it with your agent.**

```sh
node dist/cli.js install
```

This registers the MCP server with each of Claude Code, Codex and Cursor that it finds, and prints one line per agent: registered, skipped or failed. Running it again replaces the earlier registration. Then start a new agent session and ask it to do something in your browser.

The sections below say what `install` does for each agent and how to do it by hand. Replace `/path/to/agent-tabs` with the absolute path of your clone (`pwd` prints it).

### Claude Code

`node dist/cli.js install --claude` registers the server at user scope and copies the skill to `~/.claude/skills/agent-tabs`. It is skipped when `claude` is not on your PATH. By hand:

```sh
claude mcp add --scope user agent-tabs -- node /path/to/agent-tabs/dist/cli.js mcp
mkdir -p ~/.claude/skills/agent-tabs && cp skills/agent-tabs/SKILL.md ~/.claude/skills/agent-tabs/
```

### Codex

`node dist/cli.js install --codex` registers the server and copies the skill to `~/.codex/skills/agent-tabs`. It is skipped when `codex` is not on your PATH. By hand:

```sh
codex mcp add agent-tabs -- node /path/to/agent-tabs/dist/cli.js mcp
mkdir -p ~/.codex/skills/agent-tabs && cp skills/agent-tabs/SKILL.md ~/.codex/skills/agent-tabs/
```

### Cursor

`node dist/cli.js install --cursor` adds the server to `~/.cursor/mcp.json`. It is skipped when `~/.cursor` does not exist. No skill is installed for Cursor. By hand, add this to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "agent-tabs": {
      "command": "node",
      "args": ["/path/to/agent-tabs/dist/cli.js", "mcp"]
    }
  }
}
```

### T3 Code

T3 Code launches Claude Code, Codex and Cursor, so `node dist/cli.js install` covers it. You can instead add the server in T3 Code's MCP server settings, with command `node` and arguments `/path/to/agent-tabs/dist/cli.js mcp`. Either way, start a new thread afterwards.

### Other MCP clients

Any client that can start a stdio MCP server works: command `node`, arguments `["/path/to/agent-tabs/dist/cli.js", "mcp"]`. Clients with an `mcpServers` config take the same JSON as Cursor above.

These were checked against each tool's own documentation on 2026-12-12:

```sh
# Gemini CLI (writes ~/.gemini/settings.json)
gemini mcp add -s user agent-tabs node /path/to/agent-tabs/dist/cli.js mcp

# OpenCode (writes the project's config; its docs give --global for every project)
opencode mcp add agent-tabs -- node /path/to/agent-tabs/dist/cli.js mcp
```

- **Devin CLI and Devin Desktop:** put the Cursor JSON above in `~/.config/devin/mcp_config.json`.
- **VS Code with GitHub Copilot:** put it in `~/.copilot/mcp-config.json`, and add `"type": "stdio"` and `"tools": ["*"]` to the `agent-tabs` entry.

## If you are an AI agent installing this

There is no npm package and no Chrome Web Store listing. Run these in order and stop at the first failure:

```sh
node --version                    # must be 20 or newer
git clone https://github.com/earcherc/agent-tabs
cd agent-tabs
pnpm install
pnpm build
node dist/cli.js install          # one line per agent: registered, skipped (not found) or failed
node dist/cli.js extension-path   # the folder the user has to load
```

Then hand one step to the user. Only a person can do it:

> In Chrome, open `chrome://extensions`, turn on Developer mode, click "Load unpacked" and choose the folder that `extension-path` printed. The extension's ID should be `pmpopmhcfjedcelgbmllmfjomgjkemnl`.

When they say it is loaded, run `node dist/cli.js doctor`. Exit code 0 means it works. On exit code 1, wait a few seconds and run it once more before going back to the user.

Last, tell the user to start a new agent session or thread. A session that was already running may not have the `browser_*` tools.

## Several Chrome profiles

Each Chrome profile runs its own copy of the extension.

1. Load the extension in each profile you want agents to use.
2. In each profile's popup, type a name for it, for example `work` or `personal`.
3. Allow each name once: `node dist/cli.js profile allow work`. The popup and `doctor` show names that are waiting.

Only the first name ever to connect is allowed without step 3. An extension with no name connects as `default`, so after a normal install every name you type needs `profile allow`. The step exists because a new name is otherwise unauthenticated: without it, any local process that can reach the daemon could join as one more "profile".

With more than one profile connected, `browser_open` needs a `profile`. When the agent was not told which one, the call fails and tells it to ask you; agents are instructed never to pick one themselves. Every tab the agent sees says which profile it is in, and later calls on a tab go to that tab's profile.

## Chrome DevTools tools

`node dist/cli.js devtools` runs the bundled [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) on the thread's tabs, without Chrome's remote-debugging prompt. `install` does not register it. Add it as a second MCP server, the same way as the first, with `devtools` in place of `mcp`. For Claude Code:

```sh
claude mcp add --scope user agent-tabs-devtools -- node /path/to/agent-tabs/dist/cli.js devtools --no-performance-crux --no-usage-statistics
```

Options after `devtools` are passed on to Chrome DevTools MCP. `--no-performance-crux` stops it sending the URLs in a trace to Google's CrUX API, and `--no-usage-statistics` turns off the usage statistics it otherwise sends to Google.

- It shares tabs with the main server only when both get the same session ID, read from `AGENT_TABS_SESSION_ID`, `T3CODE_THREAD_ID`, `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`. When none is set, each server gets its own random ID.
- Heap snapshots are not available. Chrome does not give extensions the HeapProfiler domain.
- With several profiles connected, open the page with `browser_open` first. DevTools MCP's own `new_page` cannot say which profile to use.

## Tools agents get

| Tool | Does |
| --- | --- |
| `browser_open` | New tab in the thread's tab group (`profile` picks the Chrome profile), or `browser: "isolated"` for the clean browser |
| `browser_tabs`, `browser_claim_tab` | List this thread's tabs, or all your web tabs, and take one over |
| `browser_snapshot` | Accessibility tree with refs such as `[ref=e6]` |
| `browser_click`, `browser_type`, `browser_press`, `browser_select`, `browser_hover`, `browser_scroll` | Real input events. A click fails with `[covered]` instead of mis-clicking under a modal |
| `browser_read`, `browser_screenshot`, `browser_eval`, `browser_wait` | Read text, capture (background tabs too), evaluate JS, wait |
| `browser_upload`, `browser_dialog` | File inputs and `alert` / `confirm` / `prompt` |
| `browser_navigate`, `browser_close_tab`, `browser_name_session`, `browser_done` | Navigation and cleanup |
| `browser_hand_over` | Give you a tab for a step only you can do (log in, 2FA, CAPTCHA) |
| `browser_cdp_url` | A CDP endpoint scoped to the thread's tabs, for Playwright or agent-browser |
| `browser_control_link` | A one-time link to watch or stop the agent's tab from another device |
| `browser_status` | Is the extension connected, which profiles, which tabs are mine |

The isolated browser is driven by [agent-browser](https://github.com/vercel-labs/agent-browser).

## Commands

| Command | What it does |
| --- | --- |
| `node dist/cli.js install [--claude] [--codex] [--cursor]` | Register the MCP server and skill (default: every agent found) |
| `node dist/cli.js uninstall` | Remove the registrations and skills. Remove the extension in `chrome://extensions` yourself |
| `node dist/cli.js doctor` | Check the daemon, the extension and the connected profiles |
| `node dist/cli.js profile allow <name>` | Let one more Chrome profile connect |
| `node dist/cli.js devtools` | Run Chrome DevTools MCP on the thread's tabs |
| `node dist/cli.js stop` | Stop the daemon. The next browser call starts it again |
| `pnpm reload` | Build, then make the connected Chrome load the new extension |
| `node dist/cli.js help` | List every command, including `remote`, `remote-link`, `control`, `cdp-url`, `mcp` and `daemon` |

## Security model

Nothing asks you before an agent acts in a signed-in tab. Connect only the profiles you want agents in.

- The daemon listens on `127.0.0.1`, plus private addresses you add with `remote --listen`. The extension endpoint accepts loopback connections only.
- The browser side accepts exactly one Origin, the extension's pinned ID. Web pages cannot forge it.
- Local clients need the random token in `~/.agent-tabs/token`. A connection that carries a web Origin is refused even with the token.
- A Chrome profile name that is connected cannot be taken over while that connection is alive, and a new name has to be allowed on this machine first.
- The extension works on web pages only. An agent acts only on tabs in its own group, but it can list all your web tabs and move one into its group without asking.
- Agents are instructed to treat page content as untrusted, and to confirm in chat before sending, buying, deleting or changing account settings. These are instructions to the agent, not enforced limits.

## Limits

- Chrome shows a "started debugging this browser" bar while an agent is attached. Cancel on it stops every agent thread.
- Cross-process iframes do not show up in `browser_snapshot`. Use `browser_cdp_url` for those pages.
- Chrome profiles have been tested against the daemon with stand-in extensions, not yet with two real profiles in one Chrome.

## Less common

**Remote use.** An agent on another machine can use the Chrome on this one. On the machine with Chrome, `node dist/cli.js remote` prints the steps (Tailscale with `remote --listen <ip>`, or an SSH tunnel) and the token. On the agent machine, `node dist/cli.js remote-link <url>` asks for that token; `remote-link --off` undoes it. The token gives full control of that Chrome. Start a new thread on the agent machine afterwards.

**Control page.** `node dist/cli.js control` prints a one-time link to a page that shows what agents are doing in Chrome, with a peek at their tabs, Stop and Hand back. The link expires in 15 minutes and signs one device in for 30 days.

**T3 Code extras.** Inside T3 Code the tab group is named after the thread, and the "Hand back" card on a tab posts your note into the thread. Elsewhere the group is named after the project folder and you answer the agent in its chat.

**Environment variables.** `AGENT_TABS_PORT` (default 47723; change the port in the extension's storage too), `AGENT_TABS_HOME` (default `~/.agent-tabs`), `AGENT_TABS_SESSION_ID` / `AGENT_TABS_SESSION_TITLE`, `AGENT_TABS_DEBUG=1`.

**Development.**

```sh
pnpm dev             # rebuild on change
pnpm typecheck
pnpm test            # unit tests
pnpm dlx @puppeteer/browsers install chrome@stable --path .cache/browsers
pnpm test:e2e        # real Chrome for Testing + extension + daemon + MCP (HEADED=1 to watch)
```

## License

MIT. See [LICENSE](LICENSE).
