# Agent Tabs

## Installing for a user

- Confirm the requested MCP client and Chrome profiles. Use Node.js 22.12+ and pnpm.
- From this checkout run `pnpm run setup --t3` for T3 Code. This prints the stdio settings. Register them through T3’s MCP settings or its authorized MCP management tool. Do not edit other client configs as a workaround.
- For Claude Code, Codex or Cursor replace `--t3` with `--claude`, `--codex` or `--cursor`. Running setup without a target changes all detected clients.
- Run `node dist/cli.js profile allow` with the exact names the user approved. Ask the user to load the printed extension folder in each chosen profile. A blank popup label uses automatic detection. Manual labels take priority.
- Verify `node dist/cli.js doctor` and `browser_status` in a fresh session. Report missing profiles. A label does not establish the account on a website.
- Use [the browser skill](skills/agent-tabs/SKILL.md) for tab ownership, confirmation and handover rules.

## Developing

Use `pnpm install --frozen-lockfile`, `pnpm run typecheck` and `pnpm test`. Run `pnpm test:e2e` with Chrome for Testing as described in the README. The suite uses temporary profiles. Never point it at a personal data directory. Keep daemon tokens, private keys, real browser captures and local account details out of commits.
