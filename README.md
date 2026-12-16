# Agent Tabs

> **這個 fork 的差異：** AI 只能看見並操作它自己開的分頁（以及這些分頁的頁面開出的新分頁）。你原有的分頁不會被列出、搜尋、讀取或認領；`browser_claim_tab` 工具已移除。不自動跟隨上游更新。以下其餘內容沿用上游英文說明。
>
> **What this fork changes:** agents can only see and act on tabs they opened themselves (and tabs those pages open). Your existing tabs cannot be listed, searched, read or claimed; the `browser_claim_tab` tool is removed. It does not follow upstream automatically. The rest of this README is upstream's.

Give Claude Code, Codex, Cursor or T3 Code a background tab in the Chrome profile you already use. Keep typing in your own tab while agents work in separate tab groups.

<img src="https://raw.githubusercontent.com/earcherc/agent-tabs/main/docs/agent-tabs.gif" align="right" width="276" alt="Two agents checking a signup form and an upload page in separate Chrome tab groups">

- **Choose the account.** Agent Tabs detects signed-in Chrome profile names. Tell the agent which one to use. It can also target a specific window.
- **Run agents in parallel.** Subagents with distinct caller IDs get separate tab groups in the same Chrome window. Press **Esc** in an agent tab to take over.
- **Inspect performance.** Run Lighthouse, capture a trace or inspect console messages through the same MCP server.
- **Use a clean browser** for public sites and tests with `browser: "isolated"`.

Agents act in the tabs they open, using that profile's sign-ins, without a per-action prompt. Only load it in profiles you want agents to use. [Read the security model](#security-model).

## Install

Use Node.js 22.12+ (24 recommended), Git and Chrome. Cross-origin frames require Chrome 125+. Install directly from GitHub with npm in a dedicated folder on macOS or Linux.

```sh
npm install --prefix ~/.agent-tabs/app git+https://github.com/earcherc/agent-tabs.git && ~/.agent-tabs/app/node_modules/.bin/agent-tabs install --t3
```

Keep that folder in place. Use `~/.agent-tabs/app/node_modules/.bin/agent-tabs` wherever the source instructions below say `node dist/cli.js`. This is a Git install. There is no npm registry package or Chrome Web Store listing yet.

<details>
<summary>Build from a checkout with pnpm instead</summary>


```sh
git clone https://github.com/earcherc/agent-tabs
cd agent-tabs
pnpm run setup --t3
```

</details>

**Pick your client.** `--t3` prints the command and arguments to add in T3 Code’s MCP settings. For automatic registration use `--claude`, `--codex` or `--cursor` instead. With no flags, setup registers every supported client it detects.

<br clear="right">

**Load the extension** once per profile. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the `extension/dist` folder printed by setup. Pin **Agent Tabs**. Its ID is `pmpopmhcfjedcelgbmllmfjomgjkemnl`.

**Leave the profile field blank** to use the name Chrome already has. If the popup asks for a name, enter a unique label and press Enter. Allow additional profiles by their exact names, for example `node dist/cli.js profile allow Work Personal Projects`. Quote names containing spaces.

**Upgrading?** After rebuilding, run `node dist/cli.js stop` when your agents are idle. Run `node dist/cli.js doctor` to start the new daemon. Reload Agent Tabs at `chrome://extensions` in each profile, then start a fresh agent thread. If upgrading from 0.1, approve the new email permission. Existing manual labels still take priority. Clear a label and press Enter to switch to automatic detection.

**Check the connection** with `node dist/cli.js doctor`. Verify the names it reports, then start a new agent session. Try “Open example.com in my Personal profile in the background and tell me the page title.”

### Manual client setup

The following commands assume you have built the project. Replace `/path/to/agent-tabs` with the absolute path of your clone.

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

Run `node dist/cli.js install --t3` to print your settings. Add the `agent-tabs` stdio server in T3 Code with the printed Node executable and two separate arguments, `/path/to/agent-tabs/dist/cli.js` and `mcp`. Start a new thread. You only need this one server for browser control and diagnostics.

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

## Installing with an agent

Ask your agent to follow [AGENTS.md](AGENTS.md) for your chosen client. You still need to load the unpacked extension in Chrome yourself.

## Profiles, windows and parallel agents

`browser_status` lists connected names and normal windows. A tab’s `active` flag indicates selection within its window. The window’s `focused` flag tells you whether it is in front.

- With several profiles connected, `browser_open` rejects a missing profile. Ask the user which one to use. Never guess from the focused window.
- Call `browser_tabs({profile: "Work", scope: "all"})` to list only that profile’s web tabs. Use `browser_open({profile: "Work", windowId: 42, url: "https://example.com"})` with an actual window ID from status. An invalid window fails without opening a fallback tab.

When the field is blank, Agent Tabs looks up the primary Chrome account on connection, even if Sync is off. It checks Chrome Stable’s local profile metadata on macOS, Windows or Linux. If the account or name matches multiple profiles, the metadata is unavailable, or you use a custom Chrome data directory, set a manual name in the popup. Signed-out profiles use `default` until you give them a name. After renaming a profile in Chrome, reload the extension.

The first name is allowed automatically when the allow-list is empty. You can pre-allow names before loading the extension. Changing the name does not approve a new label. Always check the active account on the website before a consequential action.

## Parallel subagents

Two agents can use the same Chrome window. Each gets its own tab group, DevTools connection and clean browser. `browser_done` only finishes that agent’s work. Even `browser_tabs({scope: "all"})` leaves out tabs another agent owns. Agents in the same Chrome profile still share website logins and cookies.

Agent Tabs reads the caller ID from MCP request metadata (`threadId` or `claudecode/agentId`). The host must send a stable, distinct ID for each agent. No tool arguments or extra MCP servers are needed. T3 hand-back notes go to the containing thread.

**Check your host.** Compare `session.id` from `browser_status` in two subagents. If the IDs match, the host is sharing one session. Use separate threads for isolation. In a shared session, close only your own tab with `browser_close_tab` and leave `browser_done` to the parent.

## Find tabs and follow changes

- Search before navigating. `browser_tabs({query: "deploy"})` finds titles and URLs among this thread's own tabs across connected profiles. Add `profile` to narrow it. With `content: true` the extension also searches rendered text in this thread's loaded tabs. It skips discarded or inaccessible pages and returns tab metadata, never the matching text. This build does not list, search or claim tabs the thread did not open.
- After a full `browser_snapshot({tab})`, pass `changesOnly: true` on later snapshots. Line edits use the previous snapshot’s original line numbers. Apply them from the bottom up. A different URL, title or scope starts a fresh baseline. Omit the option to resynchronise at any time.
- On a stale ref, the server returns fresh interactive controls alongside the error. Verify the target before continuing. After a disconnect, the server retries supported reads once. A lost action reply can mean the action already succeeded. Check the result before deciding whether to act again.

## Monitor a deployment or dashboard

On a Chrome tab you own, call `browser_monitor({action: "start", tab, selector: "#job", text: "Complete"})`. Continue other work, then call `browser_monitor({action: "wait", tab})` once. You can also check `status` or `cancel`. Clients supporting MCP logging receive a completion notice with the tab and state.

The monitor checks the loaded page every two seconds without reloading or focusing it. Use `urlIncludes` for navigation, or `gone: true` to wait for a match to disappear. The default timeout is five minutes. Set `timeoutMs` up to one hour. Each tab has one watch. Keep the MCP process running. Closing the tab, handing control back, or ending the session stops monitoring. A static page must update itself for a new result to appear.

## Record a workflow as a skill

1. In a regular Chrome tab you control, open the Agent Tabs popup and select **Record this tab**. The toolbar badge shows **REC**.
2. Demonstrate the workflow on that site. Clicks on links and buttons and changes to form controls become steps. The recorder skips passwords, file fields and payment or one-time-code fields it recognises. It never records typed values or full URLs. It records only the top frame and stops on a site change, after 15 minutes or at 100 steps.
3. Select **Stop & review**. Check every label for private or misleading page text. Give the draft a specific name and description, add the starting path and replace any ambiguous steps. **Save SKILL.md** downloads the reviewed Markdown. Put it in a matching skill folder for your agent and choose **Discard** to clear the session draft.

Recording is started only in the popup. The draft stays in Chrome session storage until discarded or the browser session ends. Saving a skill does not execute it or authorise future actions.

## Chrome DevTools

The built-in `browser_devtools` tool starts Chrome DevTools MCP on demand with usage statistics and CrUX lookups disabled. Open a tab first. Use `browser_devtools({name: "list_pages"})`, then pass the returned page ID in `args`. For example, `browser_devtools({name: "list_console_messages", args: {pageId: 1}})`. Call it without arguments for the available schemas.

### Optional standalone server

`node dist/cli.js devtools` runs the bundled [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) on the thread's tabs, without Chrome's remote-debugging prompt. `install` does not register it. Add it as a second MCP server, the same way as the first, with `devtools` in place of `mcp`. For Claude Code:

```sh
claude mcp add --scope user agent-tabs-devtools -- node /path/to/agent-tabs/dist/cli.js devtools --no-performance-crux --no-usage-statistics
```

Options after `devtools` are passed on to Chrome DevTools MCP. `--no-performance-crux` stops it sending the URLs in a trace to Google's CrUX API, and `--no-usage-statistics` turns off the usage statistics it otherwise sends to Google.

- Use built-in `browser_devtools` for subagents. The standalone server cannot follow per-call IDs. For unscoped sessions it can share a session ID with the main server via `AGENT_TABS_SESSION_ID`, `T3CODE_THREAD_ID`, `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`. When none is set, each server gets its own random ID.
- Heap snapshots are not available. Chrome does not give extensions the HeapProfiler domain.
- With several profiles connected, open the page with `browser_open` first. DevTools MCP's own `new_page` cannot say which profile to use.

## Tools agents get

| Tool | Does |
| --- | --- |
| `browser_open` | New background tab in a Chrome `profile` and optional `windowId`, or `browser: "isolated"` for the clean browser |
| `browser_tabs` | Find this thread's own tabs by title, URL or page text |
| `browser_snapshot` | Accessibility tree with refs such as `[ref=e6]` |
| `browser_click`, `browser_type`, `browser_press`, `browser_select`, `browser_hover`, `browser_scroll` | Real input events. A click fails with `[covered]` instead of mis-clicking under a modal |
| `browser_read`, `browser_screenshot`, `browser_eval`, `browser_wait` | Read text, capture (background tabs too), evaluate JS, wait |
| `browser_upload`, `browser_dialog` | File inputs and `alert` / `confirm` / `prompt` |
| `browser_navigate`, `browser_close_tab`, `browser_name_session`, `browser_done` | Navigation and cleanup |
| `browser_monitor` | Start, wait for, check or cancel a background page condition |
| `browser_hand_over` | Give you a tab for a step only you can do (log in, 2FA, CAPTCHA) |
| `browser_devtools` | Console, network, Lighthouse and performance traces for this session |
| `browser_cdp_url` | A CDP endpoint scoped to the thread's tabs, for Playwright or agent-browser |
| `browser_control_link` | A one-time link to watch or stop the agent's tab from another device |
| `browser_status` | Is the extension connected, which profiles, which tabs are mine |

The isolated browser is driven by [agent-browser](https://github.com/vercel-labs/agent-browser).

## Commands

| Command | What it does |
| --- | --- |
| `node dist/cli.js install [--claude] [--codex] [--cursor]` | Register clients (default: all detected). Use `--t3` alone to print the T3 Code entry |
| `node dist/cli.js uninstall` | Remove the registrations and skills. Remove the extension in `chrome://extensions` yourself |
| `node dist/cli.js doctor` | Check the daemon, the extension and the connected profiles |
| `node dist/cli.js profile allow <name> [name...]` | Allow named Chrome profiles |
| `node dist/cli.js devtools` | Run Chrome DevTools MCP on the thread's tabs |
| `node dist/cli.js stop` | Stop the daemon. The next browser call starts it again |
| `pnpm reload` | Build, then make the connected Chrome load the new extension |
| `node dist/cli.js help` | List every command, including `remote`, `remote-link`, `control`, `cdp-url`, `mcp` and `daemon` |

## Security model

Nothing asks you before an agent acts in a signed-in tab. Connect only the profiles you want agents in.

- Chrome asks for `identity` and `identity.email` because [its profile API](https://developer.chrome.com/docs/extensions/reference/api/identity#method-getProfileUserInfo) requires both to read an account ID. The extension discards the email. For automatic detection it sends a SHA-256 hash of the account ID to the local daemon, which matches it against Chrome’s `Local State` file. Agent Tabs does not save or log the ID or hash. Agents see the profile label, which may itself contain personal information. A manual override skips the account lookup.
- The daemon listens on `127.0.0.1`, plus private addresses you add with `remote --listen`. The extension endpoint accepts loopback connections only.
- The browser side accepts exactly one Origin, the extension's pinned ID. Web pages cannot forge it.
- Local clients need the random token in `~/.agent-tabs/token`. A connection that carries a web Origin is refused even with the token.
- A Chrome profile name that is connected cannot be taken over while that connection is alive, and a new name has to be allowed on this machine first.
- In this build an agent can only see and act on tabs it opened itself (with `browser_open` or tabs opened from them). Browser tools reject attempts to list, search, read, claim or close the user's other tabs or another session's tabs. Caller IDs prevent accidental interference. They are supplied by the host and do not authenticate a local client.
- Agents are instructed to treat page content as untrusted, and to confirm in chat before sending, buying, deleting or changing account settings. These are instructions to the agent, not enforced limits.

## Limits

- Chrome shows a "started debugging this browser" bar while an agent is attached. Cancel on it stops every agent thread.
- Snapshots support direct cross-origin frames on Chrome 125+. Nested cross-process frames and transformed frames have limited support.
- The browser suite exercises two isolated Chrome for Testing data directories, including separate cookies for the same site. It does not use anyone’s signed-in accounts.

## Less common

**Remote use.** An agent on another machine can use the Chrome on this one. On the machine with Chrome, `node dist/cli.js remote` prints the steps (Tailscale with `remote --listen <ip>`, or an SSH tunnel) and the token. On the agent machine, `node dist/cli.js remote-link <url>` asks for that token; `remote-link --off` undoes it. The token gives full control of that Chrome. Start a new thread on the agent machine afterwards.

**Control page.** `node dist/cli.js control` prints a one-time link to a page that shows what agents are doing in Chrome, with a peek at their tabs, Stop and Hand back. The link expires in 15 minutes and signs one device in for 30 days.

**T3 Code extras.** Inside T3 Code the tab group is named after the thread, and the "Hand back" card on a tab posts your note into the thread. Elsewhere the group is named after the project folder and you answer the agent in its chat.

**Environment variables.** `AGENT_TABS_PORT` (default 47723; change the port in the extension's storage too), `AGENT_TABS_HOME` (default `~/.agent-tabs`), `AGENT_TABS_SESSION_ID` / `AGENT_TABS_SESSION_TITLE`, `AGENT_TABS_DEBUG=1`.

**Development.**

```sh
pnpm dev             # rebuild on change
pnpm typecheck
pnpm test:fast       # quick local loop, skips daemon and T3 CLI integration files
pnpm test            # full unit and integration suite
pnpm dlx @puppeteer/browsers install chrome@stable --path .cache/browsers
pnpm test:e2e        # real Chrome for Testing + extension + daemon + MCP (HEADED=1 to watch)
```

Run `pnpm run package:release` on macOS or Linux with npm and zip installed. See [release preparation](docs/release.md) for package checks and the store ID requirement.

## License

MIT. See [LICENSE](LICENSE).
