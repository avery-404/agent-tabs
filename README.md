# Agent Tabs

Let your coding agents use your real, signed-in Chrome, in their own background tabs, while you keep using it.

It works with any agent that speaks MCP. The installer registers it with Claude Code, Codex and Cursor, which also covers apps that launch those, such as T3 Code.

- **Your Chrome, your sign-ins.** Agents work in the browser you already use. There is no second browser to log in to.
- **No permission prompts.** Opening pages, listing your web tabs, taking one over and uploads just happen. You watch it in the tab and press **Esc** to take over.
- **In the background.** Each agent thread gets its own numbered, coloured tab group. Its tabs open behind yours, and input goes through Chrome's debugger, not your mouse and keyboard.
- **Several agents at once.** Threads only touch tabs in their own group.
- **Several Chrome profiles.** Name each profile ("work", "personal") and tell the agent which one to use. If you do not say, the agent has to ask.
- **Chrome DevTools tools.** Performance traces, Lighthouse, network and console inspection on the agent's tabs, through the bundled Chrome DevTools MCP.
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

Needs Node 20+, [pnpm](https://pnpm.io/installation) and Chrome (or another Chromium browser).

```sh
git clone https://github.com/earcherc/agent-tabs
cd agent-tabs
pnpm install
pnpm build
node dist/cli.js install     # registers the MCP server and skill with Claude Code, Codex and Cursor
```

Then load the extension once:

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick `extension/dist` (`node dist/cli.js extension-path` prints the full path).
3. Pin **Agent Tabs** to the toolbar. Its popup shows the connection and each agent thread.

Check it with `node dist/cli.js doctor`, then start a new agent session and ask for something in your browser.

## Several Chrome profiles

Each Chrome profile runs its own copy of the extension.

1. Load the extension in each profile you want agents to use.
2. In each profile's popup, type a name for it, for example `work` or `personal`.
3. Allow each new name once: `node dist/cli.js profile allow work`. The first profile to connect is allowed by itself. `doctor` lists names that are waiting.

With more than one profile connected, `browser_open` needs a `profile`. When the agent was not told which one, the call fails and tells it to ask you. Every tab the agent sees says which profile it is in, and later calls on a tab go to that tab's profile.

The allow step exists because a new name is otherwise unauthenticated: without it, any local process that can reach the daemon could join as one more "profile".

## Chrome DevTools tools

`agent-tabs devtools` runs [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) on the thread's tabs, without Chrome's remote-debugging prompt. Register it as a second MCP server:

```sh
claude mcp add --scope user agent-tabs-devtools -- node /path/to/agent-tabs/dist/cli.js devtools --no-performance-crux
```

Options after `devtools` are passed on to Chrome DevTools MCP. `--no-performance-crux` stops it sending the URLs in a trace to Google's CrUX API.

Not available this way: heap snapshots (Chrome does not give extensions the HeapProfiler domain). With several profiles connected, open the page with `browser_open` first; DevTools MCP's own `new_page` cannot say which profile to use.

## Commands

| Command | What it does |
| --- | --- |
| `node dist/cli.js install` | Register the MCP server and skill with Claude Code, Codex and Cursor |
| `node dist/cli.js doctor` | Check the daemon, the extension and the connected profiles |
| `node dist/cli.js profile allow <name>` | Let one more Chrome profile connect |
| `node dist/cli.js devtools` | Run Chrome DevTools MCP on the thread's tabs |
| `pnpm reload` | Build, then make the connected Chrome load the new extension |
| `node dist/cli.js control` | Print a one-time link to the control page (watch or stop an agent's tab) |
| `node dist/cli.js remote --listen <ip>` | Let agents on other machines use the Chrome on this machine |
| `node dist/cli.js remote-link <url>` | On an agent machine: use the Chrome on another machine |
| `node dist/cli.js stop` | Stop the daemon; the next browser call starts it again |
| `node dist/cli.js uninstall` | Remove the registrations |

## What agents get

| Tool | Does |
| --- | --- |
| `browser_open` | New tab in the thread's tab group (`profile` picks the Chrome profile), or `browser: "isolated"` for a clean browser |
| `browser_tabs` / `browser_claim_tab` | List this thread's tabs, or all your web tabs, and take one over |
| `browser_snapshot` | Accessibility tree with refs such as `[ref=e6]` |
| `browser_click` / `browser_type` / `browser_press` / `browser_select` / `browser_hover` / `browser_scroll` | Real input events. Clicks fail with `[covered]` instead of mis-clicking under a modal |
| `browser_read` / `browser_screenshot` / `browser_eval` / `browser_wait` | Read text, capture (background tabs too), evaluate JS, wait |
| `browser_upload` / `browser_dialog` | File inputs and `alert` / `confirm` / `prompt` |
| `browser_navigate` / `browser_close_tab` / `browser_name_session` / `browser_done` | Navigation and cleanup |
| `browser_hand_over` | Give you a tab for a step only you can do (log in, 2FA, CAPTCHA) |
| `browser_cdp_url` | A CDP endpoint scoped to the thread's tabs, for Playwright or agent-browser |
| `browser_control_link` | A one-time link to watch or stop the agent's tab from another device |
| `browser_status` | Is the extension connected, which profiles, which tabs are mine |

The isolated browser is driven by [agent-browser](https://github.com/vercel-labs/agent-browser) and has no cookies.

## With T3 Code

Inside T3 Code two extras work: the tab group is named after the thread, and the "Hand back" card on a tab posts your note into the thread. Elsewhere the group is named after the project folder and you answer the agent in its chat.

## Security model

- The daemon binds `127.0.0.1`, plus private addresses you add with `remote --listen`. The extension endpoint accepts loopback connections only.
- The browser side accepts exactly one Origin, the extension's pinned ID. Web pages cannot forge it.
- Local clients need the random token in `~/.agent-tabs/token`. A connection that carries a web Origin is refused even with the token.
- A Chrome profile name that is already connected cannot be taken over while that connection is alive, and a new name has to be allowed on this machine first.
- The extension works on web pages only, and an agent only touches tabs in its own group.
- The agent instructions treat page content as untrusted, and agents must confirm in chat before sending, buying, deleting or changing account settings.

Nothing asks you before an agent acts in a signed-in tab. Connect only the profiles you want agents in.

## Limits

- Chrome shows a "started debugging this browser" bar while an agent is attached. Cancel on it also stops the agent.
- The extension is not on the Chrome Web Store, so it is loaded unpacked.
- Cross-process iframes do not show up in `browser_snapshot`. Use `browser_cdp_url` for those pages.
- Chrome profiles have been tested against the daemon with stand-in extensions, not yet with two real profiles in one Chrome.

## Development

```sh
pnpm dev             # rebuild on change
pnpm typecheck
pnpm test            # unit tests
pnpm dlx @puppeteer/browsers install chrome@stable --path .cache/browsers
pnpm test:e2e        # real Chrome for Testing + extension + daemon + MCP (HEADED=1 to watch)
```

Environment: `AGENT_TABS_PORT` (default 47723; change the extension's port in its storage too), `AGENT_TABS_HOME` (default `~/.agent-tabs`), `AGENT_TABS_SESSION_ID` / `AGENT_TABS_SESSION_TITLE`, `AGENT_TABS_DEBUG=1`.

## License

MIT. See [LICENSE](LICENSE).
