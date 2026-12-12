// Chrome DevTools MCP (performance traces, Lighthouse, network and console inspection) on the
// thread's tab group. It connects through the CDP relay instead of Chrome's remote debugging
// switch, so Chrome never asks for permission and it only sees this thread's tabs.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { BridgeClient } from "./client.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { SessionInfo } from "./protocol.js";

const require = createRequire(import.meta.url);

function devtoolsMcpBin(): string {
  const pkgPath = require.resolve("chrome-devtools-mcp/package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  return join(dirname(pkgPath), pkg.bin["chrome-devtools-mcp"]);
}

/** Runs chrome-devtools-mcp on stdio; `args` are passed on to it (e.g. --no-performance-crux). */
export async function runDevtools(args: string[], session: SessionInfo): Promise<void> {
  const client = new BridgeClient(session);
  const status = await client.call<{ cdpUrl: string }>("daemon.status");
  const cdpUrl = client.reachable(status.cdpUrl);
  client.close();

  const child = spawn(process.execPath, [devtoolsMcpBin(), "--wsEndpoint", cdpUrl, ...args], { stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 1));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
}

// Start on the first diagnostic, using this MCP connection's relay even without a host thread ID.
export async function connectDevtools(bridge: BridgeClient): Promise<Client> {
  const { cdpUrl } = await bridge.call<{ cdpUrl: string }>("daemon.status");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [devtoolsMcpBin(), "--wsEndpoint", bridge.reachable(cdpUrl), "--no-usage-statistics", "--no-performance-crux"],
    stderr: "ignore",
  });
  const client = new Client({ name: "agent-tabs", version: "1" });
  await client.connect(transport);
  return client;
}
