# Agent Tabs privacy disclosure

Agent Tabs connects Chrome to a companion process on your computer. Only connect agents and profiles you trust. Once connected, an agent can open web tabs, read and change the content of tabs it opened, upload files and use existing sign-ins. This build does not let agents list, read or claim tabs the user opened themselves. The agent or its provider can receive URLs, page text, screenshots, network details and other tool results. Its data policies apply to those results.

For automatic profile names, the extension requests Chrome identity access and discards the email. A hash of the account ID goes to the local companion for matching against Chrome’s profile metadata. Agents see the resulting label. A manual label skips the lookup.

Tab search checks rendered text only on request. Monitoring checks a condition on a selected tab. Snapshot comparisons hold the latest snapshot in the MCP process. The optional recorder keeps the site origin and action labels in Chrome session storage. Field values are omitted. Labels may contain private data. Review exports and discard drafts when finished.

The extension uses Chrome storage for settings, sessions and recording drafts. The companion keeps its access token, profile approvals, settings and operational logs in the Agent Tabs home directory. Remote connections and the user control page are optional. T3 hand-back messages go to the connected thread. The built-in DevTools integration disables usage reporting and performance CrUX lookups.

To stop access, stop the agent, disable the extension in each profile and remove the MCP registration. Delete downloaded skills separately. Uninstalling the extension does not delete the companion’s local files or data previously sent to your agent.
