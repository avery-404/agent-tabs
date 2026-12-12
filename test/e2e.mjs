// End-to-end: real Chrome for Testing + the built extension + the daemon + the MCP server,
// driven through an MCP client exactly like an agent would. A separate DevTools connection
// plays the user (pressing Esc, opening tabs) and checks that no extension window ever pops up:
// there are no permission prompts.
//
//   pnpm dlx @puppeteer/browsers install chrome@stable --path .cache/browsers
//   pnpm test:e2e               (HEADED=1 to watch)

import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import WebSocket from "ws";
import { startFixtures } from "./fixtures.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const PORT = 47900 + Math.floor(Math.random() * 90);
const tmp = mkdtempSync(join(tmpdir(), "agent-tabs-e2e-"));
const results = [];
let failed = false;

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const base = join(root, ".cache", "browsers", "chrome");
  if (!existsSync(base)) return undefined;
  for (const v of readdirSync(base).sort().reverse()) {
    for (const exe of ["chrome-win64/chrome.exe", "chrome-linux64/chrome", "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing", "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"]) {
      const p = join(base, v, exe);
      if (existsSync(p)) return p;
    }
  }
}

async function step(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push(`✓ ${name} (${Date.now() - t}ms)`);
    console.log(`✓ ${name}`);
  } catch (err) {
    failed = true;
    results.push(`✗ ${name}: ${err.message}`);
    console.log(`✗ ${name}\n  ${err.stack?.split("\n").slice(0, 14).join("\n  ")}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- a minimal CDP client for playing "the user" --------------------------------------
class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(m.error.message)) : resolve(m.result);
      }
    });
    this.ready = new Promise((r) => this.ws.once("open", r));
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  async evalIn(targetId, expression) {
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    try {
      const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    } finally {
      await this.send("Target.detachFromTarget", { sessionId }).catch(() => {});
    }
  }
}

// ---- setup -----------------------------------------------------------------------------
const exe = findChrome();
if (!exe) {
  console.error("Chrome for Testing not found. Run: pnpm dlx @puppeteer/browsers install chrome@stable --path .cache/browsers");
  process.exit(2);
}

const fixtures = await startFixtures();
const site = `http://127.0.0.1:${fixtures.address().port}`;
const otherOrigin = `http://localhost:${fixtures.address().port}`;

// Copy the extension and point it at this test's daemon port.
const extDir = join(tmp, "extension");
cpSync(join(root, "extension", "dist"), extDir, { recursive: true });
for (const f of ["background.js", "offscreen.js"]) {
  const p = join(extDir, f);
  writeFileSync(p, readFileSync(p, "utf8").replaceAll("47723", String(PORT)));
}

async function launchChrome(profile) {
  const browser = spawn(
    exe,
    [
      `--user-data-dir=${profile}`,
      `--load-extension=${extDir}`,
      `--disable-extensions-except=${extDir}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1280,900",
      ...(process.env.HEADED ? [] : ["--headless=new"]),
      // CI runners (Ubuntu) block the user-namespace sandbox.
      ...(process.env.CI ? ["--no-sandbox"] : []),
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let chromeStderr = "";
  browser.stderr.on("data", (d) => (chromeStderr = (chromeStderr + d).slice(-4000)));

  let devtoolsPort;
  for (let i = 0; i < 300 && !devtoolsPort; i++) {
    await sleep(100);
    try {
      devtoolsPort = Number(readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
    } catch {}
  }
  assert.ok(devtoolsPort, `Chrome did not start:\n${chromeStderr}`);
  const version = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/version`)).json();
  const cdp = new Cdp(version.webSocketDebuggerUrl);
  await cdp.ready;
  return { browser, cdp };

}
const { browser: chrome, cdp: user } = await launchChrome(join(tmp, "profile"));

// Any page the extension opens itself (a prompt window) is a failure: agents never need permission.
const extensionPagesSeen = [];
let watcherOn = true;
(async () => {
  while (watcherOn) {
    try {
      const { targetInfos } = await user.send("Target.getTargets");
      for (const t of targetInfos) {
        if (t.type === "page" && t.url.startsWith("chrome-extension://") && !extensionPagesSeen.includes(t.url)) extensionPagesSeen.push(t.url);
      }
    } catch {}
    await sleep(250);
  }
})();
const assertNoPrompts = () => assert.deepEqual(extensionPagesSeen, [], "the extension must not open any prompt window");

/**
 * A stand-in for T3 Code's `t3` CLI: one thread, settled once the flag file exists. Messages
 * posted with `t3 thread send` are appended to sentFile, one JSON line each.
 */
const settledFlag = join(tmp, "thread-settled");
const sentFile = join(tmp, "thread-sent.jsonl");
function fakeT3Cli() {
  const script = join(tmp, "fake-t3.mjs");
  writeFileSync(
    script,
    `import { appendFileSync, existsSync, readFileSync } from "node:fs";
     const args = process.argv.slice(2);
     if (args[1] === "send") appendFileSync(${JSON.stringify(sentFile)}, JSON.stringify({ args, stdin: readFileSync(0, "utf8") }) + "\\n");
     else process.stdout.write(JSON.stringify({ thread: { title: "Plan the team offsite", link: "https://app.t3.codes/threads/e2e-offsite", settled: existsSync(${JSON.stringify(settledFlag)}), archived: false } }));`,
  );
  if (process.platform === "win32") {
    const cmd = join(tmp, "t3.cmd");
    writeFileSync(cmd, `@"${process.execPath}" "${script}" %*\r\n`);
    return cmd;
  }
  const sh = join(tmp, "t3");
  writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(sh, 0o755);
  return sh;
}
const t3Cli = fakeT3Cli();
const sentToThread = () => (existsSync(sentFile) ? readFileSync(sentFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

const env = {
  ...process.env,
  // The daemon posts hand-back notes with this CLI. Never the real one this test may run under.
  T3CODE_CLI_PATH: t3Cli,
  AGENT_TABS_HOME: join(tmp, "home"),
  AGENT_TABS_PORT: String(PORT),
  AGENT_TABS_SESSION_ID: "e2e-thread",
  AGENT_TABS_SESSION_TITLE: "E2E",
  AGENT_BROWSER_EXECUTABLE_PATH: exe,
  // Threads that go away are released quickly in this test.
  AGENT_TABS_RELEASE_AFTER_MS: "1500",
};


/** Another agent thread: its own MCP server process, as T3 Code would start it. */
async function startAgent(extraEnv, defaultMeta) {
  const t = new StdioClientTransport({ command: process.execPath, args: [join(root, "dist", "cli.js"), "mcp"], env: { ...env, ...extraEnv }, stderr: "inherit" });
  const c = new Client({ name: "e2e-other", version: "0" });
  await c.connect(t);
  const run = async (name, args = {}, _meta = defaultMeta) => {
    const r = await c.callTool({ name, arguments: args, _meta });
    const text = r.content.filter((x) => x.type === "text").map((x) => x.text).join("\n");
    if (r.isError) throw new Error(text);
    try {
      return JSON.parse(text);
    } catch {
      return text; // snapshots are plain text
    }
  };
  const as = meta => (name, args) => run(name, args, meta);
  return { call: run, as, close: () => c.close() };
}
const transport = new StdioClientTransport({ command: process.execPath, args: [join(root, "dist", "cli.js"), "mcp"], env, stderr: "inherit" });
const mcp = new Client({ name: "e2e", version: "0" });
await mcp.connect(transport);

async function call(name, args = {}) {
  const r = await mcp.callTool({ name, arguments: args });
  const text = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  if (r.isError) {
    const e = new Error(text);
    e.isToolError = true;
    throw e;
  }
  return { ...r, text, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() };
}

/** Ask the extension's service worker, e.g. for a tab's group. */
async function inExtension(expression, cdp = user) {
  const { targetInfos } = await cdp.send("Target.getTargets");
  // By ID: Chrome ships built-in extensions with a background.js worker too.
  // The newest one: after a worker restart Chrome may still list the old instance.
  const sw = targetInfos.filter((t) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${EXTENSION_ID}/`)).at(-1);
  assert.ok(sw, "extension service worker not found");
  return cdp.evalIn(sw.targetId, expression);
}
const groupOf = (tabId) => inExtension(`chrome.tabs.get(${tabId}).then(t => t.groupId)`);
const badgeOf = (tabId) => inExtension(`chrome.action.getBadgeText({ tabId: ${tabId} })`);

const EXTENSION_ID = "pmpopmhcfjedcelgbmllmfjomgjkemnl";

const refOf = (snapshot, pattern) => {
  const line = snapshot.split("\n").find((l) => pattern.test(l));
  const m = line && /\[ref=(e\d+)\]/.exec(line);
  if (!m) throw new Error(`no ref matching ${pattern} in:\n${snapshot}`);
  return m[1];
};

// ---- the actual tests ------------------------------------------------------------------
let tab;
let snap;

await step("lists browser tools with instructions", async () => {
  const { tools } = await mcp.listTools();
  for (const name of ["browser_open", "browser_snapshot", "browser_devtools", "browser_done"]) {
    assert.ok(tools.some(t => t.name === name), name);
  }
  assert.match(mcp.getInstructions() ?? "", /untrusted/);
});

await step("extension connects to the daemon", async () => {
  for (let i = 0; i < 60; i++) {
    const s = await call("browser_status");
    // Its hello (with the version) must arrive too: it is sent from the same handler that
    // reports "connected" to the toolbar icon.
    if (s.json.bridge.extensionConnected && s.json.bridge.extension.version) return;
    await sleep(500);
  }
  throw new Error("extension never connected");
});

await step("a signed-out Chrome profile uses default without storing an override", async () => {
  const signedOut = await inExtension(`chrome.identity.getProfileUserInfo({accountStatus: "ANY"}).then(info => !info.id)`);
  assert.ok(signedOut);
  assert.deepEqual((await call("browser_status")).json.bridge.profiles, ["default"]);
  assert.equal(await inExtension('chrome.storage.local.get("settings").then(v => v.settings?.profile || "")'), "");
});

await step("two Chrome profiles keep the same site isolated and refuse ambiguous opens", async () => {
  // Separate user data directories exercise two real extension stores and cookie jars.
  const work = await launchChrome(join(tmp, "work"));
  const agent = await startAgent({ AGENT_TABS_SESSION_ID: "profiles" });
  try {
    const { targetId } = await work.cdp.send("Target.createTarget", { url: `chrome-extension://${EXTENSION_ID}/popup.html` });
    for (let i = 0; ; i++) {
      const ready = await work.cdp.evalIn(targetId, '!!document.querySelector("#version")?.textContent').catch(() => false);
      if (ready) break;
      assert.ok(i < 100, "profile popup did not load");
      await sleep(100);
    }
    await work.cdp.evalIn(targetId, 'document.querySelector("#profile").value = "Work"; document.querySelector("#profile").dispatchEvent(new Event("change"))');
    for (let i = 0; ; i++) {
      if (await work.cdp.evalIn(targetId, '!document.querySelector("#profile-refused").hidden')) break;
      assert.ok(i < 100, "unapproved profile should be refused");
      await sleep(100);
    }
    await new Promise((resolve, reject) => execFile(process.execPath, [join(root, "dist/cli.js"), "profile", "allow", "Work"], { env }, err => err ? reject(err) : resolve()));
    for (let i = 0; ; i++) {
      if ((await agent.call("browser_status")).bridge.profiles.includes("Work")) break;
      assert.ok(i < 100, "approved profile did not reconnect");
      await sleep(100);
    }
    assert.equal(await work.cdp.evalIn(targetId, 'document.querySelector("#profile").value'), "Work");
    const url = `${site}/page2.html?profiles`;
    await assert.rejects(agent.call("browser_open", { url }), /which_profile/);
    await assert.rejects(agent.call("browser_open", { url, profile: "Missing" }), /unknown_profile/);
    const labels = ["default", "Work"];
    const tabs = await Promise.all(labels.map(profile => agent.call("browser_open", { url, profile })));
    assert.deepEqual(tabs.map(t => t.profile), labels);
    assert.notEqual(tabs[0].tab, tabs[1].tab);
    const evaluate = (t, expression) => agent.call("browser_eval", { tab: t.tab, expression }).then(r => r.value);
    const find = (query, opts = {}) => agent.call("browser_tabs", { scope: "all", query, ...opts });
    assert.deepEqual((await find("PAGE TWO")).map(t => t.profile).sort(), [...labels].sort());
    assert.deepEqual((await find("?profiles", { profile: "Work" })).map(t => t.tab), [tabs[1].tab]);
    await evaluate(tabs[1], 'document.querySelector("p").textContent = "Deployment 62 complete"');
    assert.deepEqual(await find("deployment 62"), []);
    const found = await find("deployment 62", { content: true });
    assert.deepEqual(found.map(t => t.tab), [tabs[1].tab]);
    assert.ok(!JSON.stringify(found).includes("Deployment 62 complete"));
    await Promise.all(tabs.map(t => evaluate(t, `document.cookie = "account=${t.profile}"`)));
    assert.deepEqual(await Promise.all(tabs.map(t => evaluate(t, "document.cookie"))), ["account=default", "account=Work"]);
    await assert.rejects(call("browser_claim_tab", { tab: tabs[1].tab }), /ownership_conflict/);
    assert.deepEqual((await agent.call("browser_status")).user.tabs.map(t => t.profile).sort(), labels.sort());
    assert.deepEqual((await agent.call("browser_tabs", { profile: "Work" })).map(t => t.tab), [tabs[1].tab]);
    await agent.call("browser_done");
    assert.equal((await agent.call("browser_tabs")).length, 0);
  } finally {
    await agent.call("browser_done").catch(() => {});
    await agent.close();
    work.cdp.ws.close();
    const exited = new Promise(resolve => work.browser.once("exit", resolve));
    work.browser.kill();
    await exited;
    assert.deepEqual((await call("browser_status")).json.bridge.profiles, ["default"]);
  }
});

await step("agents target windows without changing the user's selected tabs", async () => {
  const windowId = await inExtension(`chrome.windows.create({ url: "${site}/page2.html?second-window", focused: false }).then(w => w.id)`);
  const agent = await startAgent({ AGENT_TABS_SESSION_ID: "window" });
  try {
    const { windows } = (await agent.call("browser_status")).user;
    assert.ok(windows.some(w => w.windowId === windowId && w.profile === "default"));
    const first = windows.find(w => w.windowId !== windowId);
    const selected = () => inExtension('chrome.tabs.query({active:true}).then(tabs => tabs.map(t => t.id).sort())');
    const before = await selected();
    for (const id of [first.windowId, windowId]) {
      const opened = await agent.call("browser_open", { url: `${site}/page2.html`, windowId: id });
      assert.equal(opened.windowId, id);
      assert.equal(opened.active, false);
    }
    assert.deepEqual(await selected(), before);
    await assert.rejects(agent.call("browser_open", { url: site, windowId: 2147483647 }), /not available/);
    assert.equal((await agent.call("browser_tabs")).length, 2);
  } finally {
    await agent.call("browser_done");
    await agent.close();
    await inExtension(`chrome.windows.remove(${windowId})`);
  }
});

await step("a cross-origin frame exposes its own refs and routes clicks to the right document", async () => {
  const { tab } = (await call("browser_open", { url: `${site}/page2.html?iframe` })).json;
  try {
    await call("browser_eval", { tab, expression: `new Promise(resolve => {
      const f = document.createElement("iframe");
      f.onload = () => resolve(true);
      f.src = "${otherOrigin}/frame.html";
      document.body.append(f);
    })` });
    const snap = (await call("browser_snapshot", { tab, interactive: true })).text;
    const ref = refOf(snap, /Inside frame/);
    await call("browser_eval", { tab, expression: 'document.body.insertAdjacentHTML("beforeend", "<div class=modal></div>")' });
    await assert.rejects(call("browser_click", { tab, ref }), /covered/);
    await call("browser_eval", { tab, expression: 'document.querySelector(".modal").remove()' });
    await call("browser_click", { tab, ref });
    assert.match((await call("browser_snapshot", { tab })).text, /Frame clicked/);
  } finally {
    await call("browser_close_tab", { tab });
  }
});

await step("DevTools sees only its own tabs without a shared host session ID", async () => {
  const agent = await startAgent({ AGENT_TABS_SESSION_ID: "", T3CODE_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" });
  const outside = await inExtension(`chrome.tabs.create({url: "${site}/page2.html?unrelated-tab", active:false}).then(t => t.id)`);
  try {
    await assert.rejects(agent.call("browser_devtools", { name: "list_pages" }), /Open or claim/);
    await agent.call("browser_open", { url: `${site}/page2.html?diagnostic-tab` });
    const tools = await agent.call("browser_devtools");
    assert.ok(tools.some(t => t.name === "lighthouse_audit"));
    const pages = await agent.call("browser_devtools", { name: "list_pages" });
    assert.match(pages, /diagnostic-tab/);
    assert.doesNotMatch(pages, /unrelated-tab/);
    await agent.call("browser_eval", { tab: (await agent.call("browser_tabs"))[0].tab, expression: "console.log('diagnostic-marker')" });
    const pageId = Number(pages.match(/^(\d+): .*diagnostic-tab/m)?.[1]);
    assert.match(await agent.call("browser_devtools", { name: "list_console_messages", args: { pageId } }), /diagnostic-marker/);
  } finally {
    await inExtension(`chrome.tabs.remove(${outside})`);
    await agent.call("browser_done");
    await agent.close();
  }
});

await step("subagents on one MCP connection own separate groups, diagnostics and cleanup", async () => {
  const agent = await startAgent({ AGENT_TABS_SESSION_ID: "", T3CODE_THREAD_ID: "shared-thread" });
  const parent = agent.call;
  const a = agent.as({ threadId: "019bddbb-3100-7777-8888-100000000001" });
  const b = agent.as({ threadId: "019bddbb-3100-7777-8888-100000000002" });
  const claude = agent.as({ "claudecode/agentId": "a134bca01234" });
  const agents = [parent, a, b, claude, agent.as({ "claudecode/agentId": "a134bca01235" })];
  try {
    const tabs = await Promise.all(agents.map((run, i) => run("browser_open", { url: `${site}/page2.html?worker=${i}` })));
    assert.equal(new Set(tabs.map(t => t.windowId)).size, 1);
    const states = await Promise.all(agents.map(run => run("browser_status")));
    assert.ok(states.every(s => s.user.session.group));
    assert.equal(new Set(states.map(s => s.user.session.groupId)).size, agents.length);
    assert.equal(new Set(states.map(s => s.user.session.color)).size, agents.length);
    for (const [i, run] of agents.entries()) {
      assert.deepEqual((await run("browser_tabs")).map(t => t.tab), [tabs[i].tab]);
      const visible = await run("browser_tabs", { scope: "all" });
      assert.deepEqual(visible.filter(t => t.url.includes("?worker=")).map(t => t.tab), [tabs[i].tab]);
    }
    const other = { tab: tabs[2].tab };
    await assert.rejects(a("browser_claim_tab", other), /ownership_conflict/);
    await assert.rejects(a("browser_close_tab", other), /not_owned/);
    await assert.rejects(a("browser_snapshot", other), /not_owned/);
    const pages = run => run("browser_devtools", { name: "list_pages" });
    const [left, right] = await Promise.all([pages(a), pages(b)]);
    assert.deepEqual(left.match(/worker=\d/g), ["worker=1"]);
    assert.deepEqual(right.match(/worker=\d/g), ["worker=2"]);
    await a("browser_done");
    assert.deepEqual(await a("browser_tabs"), []);
    assert.match(await pages(b), /worker=2/);
    assert.deepEqual((await parent("browser_tabs")).map(t => t.tab), [tabs[0].tab]);
    assert.deepEqual((await claude("browser_tabs")).map(t => t.tab), [tabs[3].tab]);
    const unclaimed = await inExtension(`chrome.tabs.create({url: "${site}/page2.html?race", active:false}).then(t => t.id)`);
    const claims = await Promise.allSettled([a, b].map(run => run("browser_claim_tab", { tab: unclaimed })));
    assert.equal(claims.filter(r => r.status === "fulfilled").length, 1);
    assert.match(claims.find(r => r.status === "rejected").reason.message, /ownership_conflict/);
  } finally {
    await Promise.allSettled(agents.map(run => run("browser_done")));
    await agent.close();
  }
});

await step("name session", async () => {
  await call("browser_name_session", { title: "Signup test" });
});

await step("open needs no approval and lands in the thread's tab group", async () => {
  const r = await call("browser_open", { url: `${site}/form.html` });
  tab = r.json.tab;
  assert.equal(r.json.title, "Signup form");
  assertNoPrompts();
  const status = (await call("browser_status")).json;
  const groupId = status.user.session.groupId;
  assert.ok(groupId >= 0, JSON.stringify(status.user.session));
  assert.equal(await groupOf(tab), groupId, "tab is in the thread group");
  assert.equal(status.user.session.group.title, "Agent #1 · Signup test", "group is named after the thread, with its number");
});

await step("a second tab joins the same group, right after the first", async () => {
  const r = await call("browser_open", { url: `${otherOrigin}/page2.html` });
  assertNoPrompts();
  assert.equal(await groupOf(r.json.tab), await groupOf(tab));
  const [a, b] = await inExtension(`Promise.all([chrome.tabs.get(${tab}), chrome.tabs.get(${r.json.tab})]).then(ts => ts.map(t => t.index))`);
  assert.equal(b, a + 1);
  await call("browser_close_tab", { tab: r.json.tab });
});

await step("bare localhost addresses open over http", async () => {
  const r = await call("browser_open", { url: `localhost:${fixtures.address().port}/page2.html` });
  assert.equal(r.json.url, `${otherOrigin}/page2.html`);
  await call("browser_close_tab", { tab: r.json.tab });
});

await step("non-web pages are refused with a clear error", async () => {
  for (const url of ["chrome://settings", `chrome-extension://${EXTENSION_ID}/popup.html`, "file:///etc/hosts", "https://chromewebstore.google.com/"]) {
    await assert.rejects(call("browser_open", { url }), /\[restricted\].*only works with web pages/, url);
  }
  await assert.rejects(call("browser_navigate", { tab, url: "chrome://version" }), /\[restricted\]/);
  const mine = (await call("browser_tabs")).json;
  assert.ok(mine.every((t) => !String(t.url).startsWith("chrome")), JSON.stringify(mine));
});

await step("snapshot has refs, roles, iframe content", async () => {
  snap = (await call("browser_snapshot", { tab })).text;
  assert.match(snap, /textbox "Name" \[ref=e\d+\]/);
  assert.match(snap, /combobox "Country" \[ref=e\d+\]/);
  assert.match(snap, /checkbox "I agree" \[ref=e\d+\]/);
  assert.match(snap, /button "Inside frame" \[ref=e\d+\]/, "iframe content grafted in");
  assert.doesNotMatch(snap, /Agent( #\d+)? is using this tab/, "overlay must not leak into the snapshot");
});

await step("interactive snapshot is flat and short", async () => {
  const s = (await call("browser_snapshot", { tab, interactive: true })).text;
  const lines = s.split("\n").filter((l) => l.startsWith("- "));
  assert.ok(lines.every((l) => /\[ref=e\d+\]/.test(l)), s);
});

await step("snapshot changes preserve refs and omit unchanged content", async () => {
  const full = (await call("browser_snapshot", { tab })).text;
  const delta = async opts => (await call("browser_snapshot", { tab, changesOnly: true, ...opts })).text;
  const same = await delta();
  assert.match(same, /unchanged/);
  await call("browser_eval", { tab, expression: 'document.querySelector("#out").textContent = "Pending review"' });
  const changed = await delta();
  assert.match(changed, /Pending review/);
  assert.doesNotMatch(changed, /Go to page two/);
  assert.ok(changed.length < full.length);
  assert.match(await delta({ interactive: true }), /button "Send"/);
  console.log(`Snapshot response characters: full ${full.length}, unchanged ${same.length}, one change ${changed.length}`);
});

await step("monitor completes while another command runs, cancels and expires", async () => {
  const monitor = (action, args) => call("browser_monitor", { action, tab, ...args }).then(r => r.json.state);
  assert.equal(await monitor("start", { selector: "#out", text: "Published" }), "watching");
  await call("browser_eval", { tab, expression: 'document.querySelector("#out").textContent = "Published"' });
  assert.equal(await monitor("wait"), "matched");
  await monitor("start", { text: "Not ready" });
  assert.equal(await monitor("cancel"), "cancelled");
  await monitor("start", { text: "Missing job", timeoutMs: 300 });
  assert.equal(await monitor("wait"), "expired");
});

await step("type, select, check, submit", async () => {
  await call("browser_type", { tab, ref: refOf(snap, /textbox "Name"/), text: "Ada" });
  await call("browser_select", { tab, ref: refOf(snap, /combobox "Country"/), values: ["Belgium"] });
  await call("browser_click", { tab, ref: refOf(snap, /checkbox "I agree"/) });
  await call("browser_click", { tab, ref: refOf(snap, /button "Send"/) });
  const r = await call("browser_read", { tab, selector: "#out" });
  assert.equal(r.json.text, "Hello Ada from be (agreed)");
});

await step("typing replaces content; press keys works", async () => {
  const name = refOf(snap, /textbox "Name"/);
  await call("browser_type", { tab, ref: name, text: "Grace" });
  await call("browser_press", { tab, keys: ["End", "Backspace"] });
  const v = await call("browser_eval", { tab, expression: "document.querySelector('[name=name]').value" });
  assert.equal(v.json.value, "Grac");
});

await step("click inside an iframe", async () => {
  await call("browser_click", { tab, ref: refOf(snap, /button "Inside frame"/) });
  const v = await call("browser_eval", { tab, expression: "document.querySelector('iframe').contentDocument.querySelector('button').textContent" });
  assert.equal(v.json.value, "Frame clicked");
});

await step("scroll + click far down the page", async () => {
  await call("browser_scroll", { tab, direction: "down", amount: 800 });
  await call("browser_click", { tab, ref: refOf(snap, /button "Bottom button"/) });
  const s = (await call("browser_snapshot", { tab })).text;
  assert.match(s, /button "Bottom clicked"/);
});

await step("wait for late content", async () => {
  await call("browser_click", { tab, ref: refOf(snap, /button "Load later"/) });
  const r = await call("browser_wait", { tab, text: "Loaded later", timeoutMs: 5000 });
  assert.ok(r.json.waitedMs >= 0);
});

await step("alert dialog is reported and can be accepted", async () => {
  await call("browser_click", { tab, ref: refOf(snap, /button "Show alert"/) });
  await sleep(300);
  await assert.rejects(call("browser_snapshot", { tab }), /dialog/);
  await call("browser_dialog", { tab, accept: true });
  await call("browser_snapshot", { tab });
});

await step("screenshot of a background tab", async () => {
  const r = await call("browser_screenshot", { tab });
  const img = r.content.find((c) => c.type === "image");
  assert.ok(img && img.data.length > 5000, "image returned");
  assert.equal(img.mimeType, "image/jpeg");
});

await step("covered element fails loudly instead of mis-clicking", async () => {
  await call("browser_navigate", { tab, url: `${site}/covered.html` });
  const s = (await call("browser_snapshot", { tab })).text;
  await assert.rejects(call("browser_click", { tab, ref: refOf(s, /Hidden behind modal/) }), /covered/);
  await call("browser_click", { tab, ref: refOf(s, /Accept cookies/) });
  await call("browser_click", { tab, ref: refOf(s, /Hidden behind modal/) });
  const t = await call("browser_eval", { tab, expression: "document.title" });
  assert.equal(t.json.value, "clicked");
});

await step("stale refs are rejected", async () => {
  await assert.rejects(call("browser_click", { tab, ref: "e999" }), err =>
    /stale_ref/.test(err.message) && /button "Hidden behind modal" \[ref=e\d+\]/.test(err.message));
});

await step("navigating to another origin just works", async () => {
  const r = await call("browser_navigate", { tab, url: `${otherOrigin}/page2.html` });
  assert.equal(r.json.url, `${otherOrigin}/page2.html`);
  assertNoPrompts();
});

await step("listing all tabs shows web tabs only, without asking", async () => {
  await user.send("Target.createTarget", { url: "chrome://version" });
  const all = (await call("browser_tabs", { scope: "all" })).json;
  assertNoPrompts();
  assert.ok(all.length > 0 && all.every((t) => /^https?:/.test(t.url)), JSON.stringify(all));
});

await step("claiming one of the user's web tabs needs no confirmation", async () => {
  await user.send("Target.createTarget", { url: `${site}/page2.html?mine=user` });
  await sleep(500);
  const all = (await call("browser_tabs", { scope: "all" })).json;
  const theirs = all.find((t) => t.url.endsWith("?mine=user"));
  assert.ok(theirs && !theirs.mine, JSON.stringify(all));
  const claimed = (await call("browser_claim_tab", { tab: theirs.tab })).json;
  assert.equal(claimed.mine, true);
  assertNoPrompts();
  assert.equal(await groupOf(theirs.tab), (await call("browser_status")).json.user.session.groupId);
  await call("browser_close_tab", { tab: theirs.tab });
});

await step("links opening a new tab join the thread", async () => {
  await call("browser_navigate", { tab, url: `${site}/form.html` });
  const s = (await call("browser_snapshot", { tab })).text;
  await call("browser_click", { tab, ref: refOf(s, /Open page two in a new tab/) });
  await sleep(1000);
  const tabs = (await call("browser_tabs")).json;
  assert.ok(tabs.some((t) => t.url.endsWith("/page2.html") && t.mine), JSON.stringify(tabs));
});

await step("Esc hands control back; the agent is told once", async () => {
  // The user is looking at the tab (a hidden tab cannot receive their keystrokes).
  await inExtension(`chrome.tabs.update(${tab}, { active: true }).then(() => true)`);
  await sleep(300);
  const { targetInfos } = await user.send("Target.getTargets");
  const page = targetInfos.find((t) => t.type === "page" && t.url.endsWith("/form.html"));
  const { sessionId } = await user.send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
  for (const type of ["keyDown", "keyUp"]) {
    await user.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sessionId);
  }
  await user.send("Target.detachFromTarget", { sessionId });
  await sleep(500);
  await assert.rejects(call("browser_snapshot", { tab }), /interrupted|took back control/);
  // After the agent has been told, it may continue once the user asks it to.
  await call("browser_snapshot", { tab });
});

await step("CDP relay: agent-browser drives the user's tab group", async () => {
  const { json } = await call("browser_cdp_url");
  const ab = (args) =>
    new Promise((resolve, reject) =>
      execFile(process.execPath, [join(root, "node_modules", "agent-browser", "bin", "agent-browser.js"), "--session", "e2e-relay", "--json", ...args], { env, timeout: 60_000 }, (err, stdout, stderr) => {
        const line = stdout.trim().split("\n").filter((l) => l.startsWith("{")).pop();
        const res = line ? JSON.parse(line) : null;
        if (res?.success) return resolve(res.data);
        reject(new Error(`agent-browser ${args.join(" ")}: ${res?.error?.message ?? res?.error ?? stderr ?? err?.message}`));
      }),
    );
  try {
    await ab(["connect", json.cdpUrl]);
    const tabsList = await ab(["tab", "list"]);
    const formTab = (tabsList.tabs ?? tabsList).find((t) => String(t.url).endsWith("/form.html"));
    assert.ok(formTab, JSON.stringify(tabsList));
    await ab(["tab", formTab.tabId ?? formTab.id]);
    const s = await ab(["snapshot", "-i"]);
    await ab(["fill", "@" + refOf(s.snapshot, /textbox "Name"/), "Linus"]);
    await ab(["click", "@" + refOf(s.snapshot, /button "Send"/)]);
    const r = await call("browser_read", { tab, selector: "#out" });
    assert.match(r.json.text, /Hello Linus/);
  } finally {
    await ab(["close"]).catch(() => {});
  }
});

await step("CDP relay: Chrome DevTools MCP traces, audits and inspects the thread's tabs", async () => {
  const t = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, "dist", "cli.js"), "devtools", "--no-usage-statistics", "--no-performance-crux", "--no-page-id-routing", "--filesystemRoot", tmp],
    env,
    stderr: "ignore",
  });
  const devtools = new Client({ name: "e2e-devtools", version: "0" });
  await devtools.connect(t);
  const dt = async (name, args = {}) => {
    const r = await devtools.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
    const text = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
    if (r.isError) throw new Error(`${name}: ${text}`);
    return text;
  };
  let opened;
  try {
    assert.match(await dt("new_page", { url: `${site}/page2.html` }), /Page two/);
    // The same thread, so the same tab group: agent-tabs's own tools see the tab DevTools MCP opened.
    const mine = (await call("browser_tabs")).json;
    opened = mine.find((x) => x.url.endsWith("/page2.html") && x.mine)?.tab;
    assert.ok(opened, JSON.stringify(mine));

    assert.match(await dt("list_network_requests"), /\/page2\.html \[200\]/);
    await dt("evaluate_script", { function: "() => console.log('from the e2e test')" });
    assert.match(await dt("list_console_messages"), /from the e2e test/);
    assert.match(await dt("performance_start_trace", { reload: true, autoStop: true }), /trace has been stopped/);
    assert.match(await dt("lighthouse_audit", { mode: "snapshot", outputDirPath: join(tmp, "lighthouse") }), /Accessibility/i);
    assertNoPrompts();
  } finally {
    await devtools.close().catch(() => {});
    if (opened) await call("browser_close_tab", { tab: opened }).catch(() => {});
  }
});

await step("isolated browser via agent-browser", async () => {
  const r = await call("browser_open", { url: `${site}/form.html`, browser: "isolated" });
  assert.match(r.json.tab, /^iso:/);
  const s = (await call("browser_snapshot", { tab: r.json.tab, interactive: true })).text;
  await call("browser_type", { tab: r.json.tab, ref: refOf(s, /textbox "Name"/), text: "Iso" });
  await call("browser_click", { tab: r.json.tab, ref: refOf(s, /button "Send"/) });
  const out = await call("browser_read", { tab: r.json.tab, selector: "#out" });
  assert.match(out.json.text, /Hello Iso/);
  const shot = await call("browser_screenshot", { tab: r.json.tab });
  assert.ok(shot.content.some((c) => c.type === "image"));
});

await step("closing one isolated browser leaves a sibling's clean browser running", async () => {
  const agent = await startAgent({ AGENT_TABS_SESSION_ID: "isolated-workers" });
  const first = agent.as({ threadId: "clean-a", progressToken: 1 });
  const second = agent.as({ threadId: "clean-b", progressToken: 2 });
  try {
    await first("browser_open", { url: `${site}/form.html`, browser: "isolated" });
    await second("browser_open", { url: `${site}/page2.html`, browser: "isolated" });
    await agent.as({ threadId: "clean-b", progressToken: 3 })("browser_done");
    assert.deepEqual(await second("browser_tabs"), []);
    assert.deepEqual((await first("browser_tabs")).map(t => t.url), [`${site}/form.html`]);
  } finally {
    await Promise.allSettled([first("browser_done"), second("browser_done")]);
    await agent.close();
  }
});

await step("in a visible tab the cursor animates, and input still lands", async () => {
  const r = await call("browser_open", { url: `${site}/form.html`, focus: true });
  const t = r.json.tab;
  assert.equal(await inExtension(`chrome.tabs.get(${t}).then(x => x.active)`), true);
  const s = (await call("browser_snapshot", { tab: t })).text;
  const started = Date.now();
  await call("browser_type", { tab: t, ref: refOf(s, /textbox "Name"/), text: "Cursor" });
  await call("browser_select", { tab: t, ref: refOf(s, /combobox "Country"/), values: ["Belgium"] });
  await call("browser_click", { tab: t, ref: refOf(s, /checkbox "I agree"/) });
  await call("browser_click", { tab: t, ref: refOf(s, /button "Send"/) });
  const elapsed = Date.now() - started;
  const out = await call("browser_read", { tab: t, selector: "#out" });
  assert.equal(out.json.text, "Hello Cursor from be (agreed)");
  // Each glide is capped well under a second; four actions must not crawl.
  assert.ok(elapsed < 8000, `four animated actions took ${elapsed}ms`);
  await call("browser_close_tab", { tab: t });
});

await step("the tab group is named after the T3 Code thread, and settling the thread hands the tabs back", async () => {
  const agent = await startAgent({
    AGENT_TABS_SESSION_ID: "e2e-thread-2",
    T3CODE_THREAD_ID: "e2e-thread-2",
    T3CODE_CLI_PATH: t3Cli,
    AGENT_TABS_SESSION_TITLE: "",
    AGENT_TABS_THREAD_POLL_MS: "300",
  });
  try {
    const opened = await agent.call("browser_open", { url: `${site}/page2.html?thread=2` });
    let status;
    for (let i = 0; i < 25; i++) {
      status = await agent.call("browser_status");
      if (/^Agent #\d+ · Plan the team offsite$/.test(status.user.session.group?.title ?? "")) break;
      await sleep(200);
    }
    assert.match(status.user.session.group.title, /^Agent #\d+ · Plan the team offsite$/);
    assert.equal(status.user.session.link, "https://app.t3.codes/threads/e2e-offsite", "the thread link reaches the extension");
    const groupId = status.user.session.groupId;
    assert.equal(await groupOf(opened.tab), groupId);

    const child = agent.as({ threadId: "019bddbb-3100-7777-8888-100000000003" });
    const childTab = await child("browser_open", { url: `${site}/page2.html?child` });
    assert.notEqual(await groupOf(childTab.tab), groupId);
    writeFileSync(settledFlag, "");
    let after;
    for (let i = 0; i < 30; i++) {
      await sleep(200);
      after = await agent.call("browser_status");
      if (!after.user.tabs.length && !(await child("browser_tabs")).length) break;
    }
    assert.deepEqual(after.user.tabs, [], "the settled thread no longer owns the tab");
    assert.deepEqual(await child("browser_tabs"), []);
    await inExtension(`chrome.tabs.remove(${childTab.tab})`);
    assert.equal(await groupOf(opened.tab), groupId, "the tab stays open in its group");
    const attached = await inExtension(`chrome.debugger.getTargets().then(ts => ts.find(t => t.tabId === ${opened.tab})?.attached)`);
    assert.equal(attached, false, "the debugger is detached");
    await inExtension(`chrome.tabs.remove(${opened.tab})`);
  } finally {
    await agent.close().catch(() => {});
  }
});

/** The Hand back card on a tab, read and used the way the overlay itself sees it (its shadow root is closed). */
const card = {
  text: (tabId) =>
    inExtension(`chrome.scripting.executeScript({ target: { tabId: ${tabId} }, func: () => {
      const host = document.querySelector("agent-tabs-overlay");
      const turn = host && chrome.dom.openOrClosedShadowRoot(host)?.querySelector(".turn");
      return turn && !turn.classList.contains("hidden") ? turn.innerText : null;
    } }).then((r) => r[0].result)`),
  async waitFor(tabId, pattern) {
    let text;
    for (let i = 0; i < 40; i++) {
      text = await card.text(tabId).catch(() => null);
      if (text && pattern.test(text)) return text;
      await sleep(150);
    }
    assert.fail(`no Hand back card matching ${pattern} on tab ${tabId}; saw ${JSON.stringify(text)}`);
  },
  /** Type keys into the note box (as composed events, like real typing), then submit. */
  submit: (tabId, note) =>
    inExtension(`chrome.scripting.executeScript({ target: { tabId: ${tabId} }, args: [${JSON.stringify(note)}], func: (note) => {
      const root = chrome.dom.openOrClosedShadowRoot(document.querySelector("agent-tabs-overlay"));
      const input = root.querySelector(".note");
      input.focus();
      for (const key of ["s", "/"]) input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, composed: true }));
      input.value = note;
      root.querySelector(".send").requestSubmit();
      return true;
    } }).then((r) => r[0].result)`),
};
async function waitForSent(count) {
  for (let i = 0; i < 60 && sentToThread().length < count; i++) await sleep(150);
  const sent = sentToThread();
  assert.equal(sent.length, count, `messages posted to the thread: ${JSON.stringify(sent)}`);
  return sent[count - 1];
}
const pageTarget = async (urlEnd) => (await user.send("Target.getTargets")).targetInfos.find((t) => t.type === "page" && t.url.endsWith(urlEnd));

await step("the user hands a tab back from the page, and the note reaches the agent's T3 Code thread", async () => {
  const agent = await startAgent({ AGENT_TABS_SESSION_ID: "e2e-handback", T3CODE_THREAD_ID: "e2e-handback", T3CODE_CLI_PATH: t3Cli, AGENT_TABS_SESSION_TITLE: "" }, { threadId: "019bddbb-3100-7777-8888-100000000004" });
  try {
    const t = (await agent.call("browser_open", { url: `${site}/form.html?handback=1`, focus: true })).tab;
    for (let i = 0; i < 25 && !(await agent.call("browser_status")).user.session.link; i++) await sleep(200);

    // 1. The agent needs a login: it lets go of the tab and says what it needs.
    const over = await agent.call("browser_hand_over", { tab: t, message: "Log in, then hand the tab back." });
    assert.equal(over.canHandBack, true);
    const shown = await card.waitFor(t, /Log in, then hand the tab back\./);
    assert.match(shown, /Your turn/);
    assert.match(shown, /Plan the team offsite/, "the card names the thread");
    const attached = await inExtension(`chrome.debugger.getTargets().then(ts => ts.find(x => x.tabId === ${t})?.attached)`);
    assert.equal(attached, false, "the agent let go of the tab");

    // 2. The user hands it back with a note. Keys typed into the note never reach the page.
    await card.submit(t, "Logged in. Use the second account.");
    const first = await waitForSent(1);
    assert.deepEqual(first.args, ["thread", "send", "e2e-handback", "-"]);
    assert.equal(first.stdin, `[Agent Tabs] Handing tab ${t} (\u201cSignup form\u201d at ${site}/form.html) back to you.\n\nLogged in. Use the second account.`);
    const page = await pageTarget("/form.html?handback=1");
    assert.equal(await user.evalIn(page.targetId, "window.pageKeys"), "", "the page saw keys typed into the note");
    await card.waitFor(t, /Sent to agent/);

    // 3. The agent carries on in the tab: it is not told it was stopped.
    await agent.call("browser_snapshot", { tab: t });

    // 4. The user presses Esc, does something, and hands back without a note.
    const { sessionId } = await user.send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
    for (const type of ["keyDown", "keyUp"]) await user.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, sessionId);
    await user.send("Target.detachFromTarget", { sessionId });
    await card.waitFor(t, /You have the tab/);
    await card.submit(t, "");
    const second = await waitForSent(2);
    assert.ok(second.stdin.endsWith("back to you. Carry on where you left off."), second.stdin);
    await agent.call("browser_snapshot", { tab: t });

    // 5. Answering in chat works too: when the agent acts in the tab, the card goes away.
    await agent.call("browser_hand_over", { tab: t, message: "Pick a plan." });
    await card.waitFor(t, /Pick a plan\./);
    await agent.call("browser_snapshot", { tab: t });
    for (let i = 0; i < 20 && (await card.text(t)); i++) await sleep(150);
    assert.equal(await card.text(t), null, "the card is gone once the agent acts");
    assert.equal((await agent.call("browser_status")).user.session.handback, null, "the thread no longer waits on the user");
    assert.equal(sentToThread().length, 2, "nothing was posted for a card the agent took back");
    await agent.call("browser_close_tab", { tab: t });
  } finally {
    await agent.close().catch(() => {});
  }
});

await step("a thread whose agent goes away gets its tabs released", async () => {
  const agent = await startAgent({ AGENT_TABS_SESSION_ID: "e2e-thread-3", AGENT_TABS_SESSION_TITLE: "Gone soon" });
  const opened = await agent.call("browser_open", { url: `${site}/page2.html?thread=3` });
  const groupId = await groupOf(opened.tab);
  assert.ok(groupId >= 0);
  assert.equal(await inExtension(`chrome.debugger.getTargets().then(ts => ts.find(t => t.tabId === ${opened.tab})?.attached)`), true);
  await agent.close();
  let attached = true;
  for (let i = 0; i < 25 && attached; i++) {
    await sleep(200);
    attached = await inExtension(`chrome.debugger.getTargets().then(ts => ts.find(t => t.tabId === ${opened.tab})?.attached)`);
  }
  assert.equal(attached, false, "released after the grace period");
  assert.equal(await badgeOf(opened.tab), "", "the released tab no longer carries the thread's badge");
  assert.equal(await groupOf(opened.tab), groupId, "the tab stays in its group for the user");
  await inExtension(`chrome.tabs.remove(${opened.tab})`);
});

const attachedTo = (tabId) => inExtension(`chrome.debugger.getTargets().then(ts => !!ts.find(t => t.tabId === ${tabId})?.attached)`);

await step("an idle agent's tab drops the debugger (and Chrome's banner), and picks up where it left off", async () => {
  await inExtension(`chrome.storage.local.get("settings").then(v => chrome.storage.local.set({ settings: { ...(v.settings || {}), idleDetachMs: 1500 } }))`);
  try {
    const r = await call("browser_open", { url: `${site}/form.html` });
    const t = r.json.tab;
    const s = (await call("browser_snapshot", { tab: t })).text;
    assert.equal(await attachedTo(t), true);
    let attached = true;
    for (let i = 0; i < 40 && attached; i++) {
      await sleep(200);
      attached = await attachedTo(t);
    }
    assert.equal(attached, false, "detached after the idle time");
    // Refs from before the detach still work: the next command reattaches.
    await call("browser_type", { tab: t, ref: refOf(s, /textbox "Name"/), text: "After idle" });
    assert.equal((await call("browser_eval", { tab: t, expression: "document.querySelector('[name=name]').value" })).json.value, "After idle");
    assert.equal(await attachedTo(t), true);
    await call("browser_close_tab", { tab: t });
  } finally {
    await inExtension(`chrome.storage.local.get("settings").then(v => chrome.storage.local.set({ settings: { ...(v.settings || {}), idleDetachMs: 60000 } }))`);
  }
});

await step("while idle, the popup can still stop the thread, and a page that moved on never reuses old refs", async () => {
  await inExtension(`chrome.storage.local.get("settings").then(v => chrome.storage.local.set({ settings: { ...(v.settings || {}), idleDetachMs: 1500 } }))`);
  try {
    const r = await call("browser_open", { url: `${site}/form.html` });
    const t = r.json.tab;
    const s = (await call("browser_snapshot", { tab: t })).text;
    for (let i = 0; i < 40 && (await attachedTo(t)); i++) await sleep(200);
    assert.equal(await attachedTo(t), false, "detached after the idle time");

    // The popup: the thread is idle, not finished, so Stop must stay usable.
    const { targetId } = await user.send("Target.createTarget", { url: `chrome-extension://${EXTENSION_ID}/popup.html` });
    // The page is still loading right after createTarget; evaluate once it has settled.
    const evalWhenLoaded = async (id, expr) => {
      for (let i = 0; ; i++) {
        try {
          return await user.evalIn(id, expr);
        } catch (e) {
          if (i >= 20 || !/context was destroyed|Cannot find context/.test(e.message)) throw e;
          await sleep(100);
        }
      }
    };
    const rows = await evalWhenLoaded(
      targetId,
      `new Promise((r) => setTimeout(() => r([...document.querySelectorAll(".session")].map((x) => ({
        title: x.querySelector("strong").textContent,
        pill: x.querySelector(".pill").textContent,
        stopDisabled: [...x.querySelectorAll("button")].find((b) => b.textContent === "Stop").disabled,
      }))), 800))`,
    );
    await user.send("Target.closeTarget", { targetId });
    const row = rows.find((x) => x.title === "Signup test");
    assert.deepEqual(row, { title: "Signup test", pill: "idle", stopDisabled: false }, JSON.stringify(rows));

    // The page moves on without the agent (a redirect, a refresh, the user clicking), here to
    // another site: a new renderer process, whose node ids start over and can collide with old refs.
    await inExtension(`chrome.tabs.update(${t}, { url: "${otherOrigin}/covered.html" })`);
    for (let i = 0; i < 40; i++) {
      const now = await inExtension(`chrome.tabs.get(${t}).then(x => x.status + " " + x.url)`);
      if (now.startsWith("complete") && now.endsWith("localhost:" + fixtures.address().port + "/covered.html")) break;
      await sleep(100);
    }
    // The old refs are forgotten as soon as the agent comes back, before anything is looked up
    // in the new page (an id lookup could land on an unrelated element there).
    await assert.rejects(call("browser_click", { tab: t, ref: refOf(s, /button "Send"/) }), /\[stale_ref\]: Unknown ref/);
    assert.notEqual((await call("browser_eval", { tab: t, expression: "document.title" })).json.value, "clicked", "nothing on the new page was clicked");
    await call("browser_close_tab", { tab: t });
  } finally {
    await inExtension(`chrome.storage.local.get("settings").then(v => chrome.storage.local.set({ settings: { ...(v.settings || {}), idleDetachMs: 60000 } }))`);
  }
});

await step("the control page shows the thread's tabs, peeks at one, and stops the agent", async () => {
  const token = readFileSync(join(tmp, "home", "token"), "utf8").trim();
  const base = `http://127.0.0.1:${PORT}`;
  const signIn = await fetch(`${base}/control?token=${token}`, { redirect: "manual" });
  assert.equal(signIn.status, 302);
  const cookie = signIn.headers.get("set-cookie").split(";")[0];
  const state = await (await fetch(`${base}/control/state`, { headers: { cookie } })).json();
  const thread = state.threads.find((x) => x.id === "e2e-thread");
  assert.ok(thread?.tabs.some((x) => x.tabId === tab), JSON.stringify(state));
  assert.ok(thread.activity.length > 0);

  const post = (path, body) =>
    fetch(`${base}${path}`, { method: "POST", headers: { cookie, "x-agent-tabs": "1", "content-type": "application/json" }, body: JSON.stringify(body) }).then((x) => x.json());
  const peek = await post("/control/peek", { session: "e2e-thread", tabId: tab });
  assert.equal(peek.mimeType, "image/jpeg");
  assert.ok(peek.data.length > 5000, "a real screenshot");
  // Peeking must not swallow anything meant for the agent: its next call still works.
  await call("browser_snapshot", { tab });

  assert.deepEqual(await post("/control/stop", { session: "e2e-thread" }), { stopped: ["e2e-thread"] });
  await assert.rejects(call("browser_snapshot", { tab }), /interrupted|took back control/);
  await call("browser_snapshot", { tab });
});

await step("an agent on another machine uploads a file from its own disk", async () => {
  const token = readFileSync(join(tmp, "home", "token"), "utf8").trim();
  const agentHome = join(tmp, "agent-machine");
  const file = join(tmp, "notes-from-the-vps.txt");
  writeFileSync(file, "written on the agent machine");
  const agent = await startAgent({
    AGENT_TABS_SESSION_ID: "e2e-remote",
    AGENT_TABS_SESSION_TITLE: "Remote agent",
    AGENT_TABS_HOME: agentHome,
    AGENT_TABS_URL: `ws://127.0.0.1:${PORT}`,
    AGENT_TABS_TOKEN: token,
  });
  try {
    const opened = await agent.call("browser_open", { url: `${site}/upload.html` });
    const snap = await agent.call("browser_snapshot", { tab: opened.tab, interactive: true });
    await agent.call("browser_upload", { tab: opened.tab, ref: refOf(snap, /Attachment/), files: [file] });
    const out = await agent.call("browser_read", { tab: opened.tab, selector: "#out" });
    assert.equal(out.text, "notes-from-the-vps.txt: written on the agent machine");
    assert.ok(!existsSync(join(agentHome, "token")) || readFileSync(join(agentHome, "token"), "utf8").trim() !== token, "the agent used the linked token, not one of its own");
    await agent.call("browser_done", {});
  } finally {
    await agent.close().catch(() => {});
  }
});

const SENTENCE = "The quick brown fox jumps over the lazy dog 🦊";

await step("in a tab the user is watching, text is typed out rather than appearing at once", async () => {
  const r = await call("browser_open", { url: `${site}/typing.html`, focus: true });
  const t = r.json.tab;
  const s = (await call("browser_snapshot", { tab: t })).text;
  const started = Date.now();
  await call("browser_type", { tab: t, ref: refOf(s, /textbox "Message"/), text: SENTENCE });
  const took = Date.now() - started;
  const state = (await call("browser_eval", { tab: t, expression: "({ value: document.getElementById('m').value, inputs: Number(document.getElementById('count').textContent) })" })).json.value;
  assert.equal(state.value, SENTENCE, "the exact text, emoji included");
  assert.ok(state.inputs >= 10, `typed in steps, not at once (${state.inputs} input events)`);
  assert.ok(took < 6_000, `typing a sentence stays quick (${took}ms)`);
  await call("browser_close_tab", { tab: t });
});

await step("in a background tab, text goes in at once", async () => {
  const r = await call("browser_open", { url: `${site}/typing.html` });
  const t = r.json.tab;
  const s = (await call("browser_snapshot", { tab: t })).text;
  await call("browser_type", { tab: t, ref: refOf(s, /textbox "Message"/), text: SENTENCE });
  const state = (await call("browser_eval", { tab: t, expression: "({ value: document.getElementById('m').value, inputs: Number(document.getElementById('count').textContent) })" })).json.value;
  assert.deepEqual(state, { value: SENTENCE, inputs: 1 });
  await call("browser_close_tab", { tab: t });
});

await step("a lost extension response never replays an action and a read resumes on reconnect", async () => {
  const t = (await call("browser_open", { url: `${site}/page2.html?disconnect` })).json.tab;
  const pending = assert.rejects(call("browser_eval", {
    tab: t, expression: 'document.title = "Action started"; window.runs = (window.runs || 0) + 1; new Promise(resolve => window.finishAction = resolve)',
  }), /no_extension/);
  for (let i = 0; ; i++) {
    if (await inExtension(`chrome.tabs.get(${t}).then(t => t.title === "Action started")`)) break;
    assert.ok(i < 60, "action did not reach the page");
    await sleep(50);
  }
  const url = await inExtension('chrome.runtime.getContexts({contextTypes:["OFFSCREEN_DOCUMENT"]}).then(list => list[0].documentUrl)');
  await inExtension("chrome.offscreen.closeDocument()");
  try {
    await pending;
    assert.equal((await call("browser_status")).json.bridge.extensionConnected, false);
  } finally {
    await inExtension(`chrome.offscreen.createDocument({ url: ${JSON.stringify(url)}, reasons:["WORKERS"], justification:"Test reconnect" })`);
  }
  assert.match((await call("browser_read", { tab: t })).json.text, /Second page/);
  assert.equal((await call("browser_eval", { tab: t, expression: "window.finishAction(); window.runs" })).json.value, 1);
  await call("browser_close_tab", { tab: t });
});

await step("the toolbar icon shows the real connection after Chrome restarts the extension's worker", async () => {
  const badge = () => inExtension("chrome.action.getBadgeText({})");
  assert.equal(await badge(), "", "connected: no badge");
  await inExtension("self.__beforeRestart = true");
  // Chrome stops an idle service worker and starts it again on the next event, while the
  // offscreen document stays connected.
  const { targetInfos } = await user.send("Target.getTargets");
  const sw = targetInfos.find((x) => x.type === "service_worker" && x.url.startsWith(`chrome-extension://${EXTENSION_ID}/`));
  await user.send("Target.closeTarget", { targetId: sw.targetId });
  for (let i = 0; i < 50; i++) {
    const { targetInfos: now } = await user.send("Target.getTargets");
    if (!now.some((x) => x.targetId === sw.targetId)) break;
    await sleep(100);
  }
  await call("browser_status"); // any event wakes the worker
  assert.equal(await inExtension("typeof self.__beforeRestart"), "undefined", "the worker really restarted");
  let shown = "off";
  for (let i = 0; i < 30 && shown !== ""; i++) {
    await sleep(100);
    shown = await badge().catch(() => "off");
  }
  assert.equal(shown, "", "still shows as connected after the restart");
});

// ---- Several threads at once ---------------------------------------------------------------
/** The tab in front in the window that holds thread #1's tab. */
const activeTabId = () => inExtension(`chrome.tabs.get(${tab}).then((t) => chrome.tabs.query({ active: true, windowId: t.windowId })).then(([a]) => a.id)`);
let second;
let secondTab;

await step("each thread gets its own number and colour: on its group, its toolbar badge and its overlay", async () => {
  const mine = (await call("browser_status")).json.user.session;
  assert.deepEqual([mine.num, mine.color], [1, "purple"]);
  assert.equal(await badgeOf(tab), "#1");

  second = await startAgent({ AGENT_TABS_SESSION_ID: "e2e-second", AGENT_TABS_SESSION_TITLE: "Second thread" });
  secondTab = (await second.call("browser_open", { url: `${site}/page2.html?second`, focus: true })).tab;
  const theirs = (await second.call("browser_status")).user.session;
  assert.equal(theirs.num, 2);
  assert.notEqual(theirs.color, "purple", "a different colour from thread #1");
  assert.equal(theirs.group.title, "Agent #2 · Second thread");
  assert.equal(theirs.group.color, theirs.color);
  assert.equal(await badgeOf(secondTab), "#2");
  // The overlay takes the thread's colour (the host element carries it).
  const tint = await second.call("browser_eval", { tab: secondTab, expression: "document.querySelector('agent-tabs-overlay').style.getPropertyValue('--t3')" });
  assert.match(tint.value, /^#[0-9a-f]{6}$/);
  assert.notEqual(tint.value, "#7c5cff");
});

await step("two tabs opened at once by a new thread end up in one group", async () => {
  const third = await startAgent({ AGENT_TABS_SESSION_ID: "e2e-third", AGENT_TABS_SESSION_TITLE: "Third thread" });
  try {
    const [a, b] = await Promise.all([third.call("browser_open", { url: `${site}/page2.html?a` }), third.call("browser_open", { url: `${site}/page2.html?b` })]);
    const [ga, gb] = [await groupOf(a.tab), await groupOf(b.tab)];
    assert.ok(ga >= 0 && ga === gb, `one group, got ${ga} and ${gb}`);
    await third.call("browser_done", {});
  } finally {
    await third.close().catch(() => {});
  }
});

let userTab;
await step("two threads screenshotting background tabs at once never take the user's tab away", async () => {
  // The user's own tab, in front, in the same window as the agents' tabs.
  userTab = await inExtension(`chrome.tabs.get(${tab}).then((t) => chrome.tabs.create({ url: "${site}/page2.html?users-own-tab", windowId: t.windowId, active: true })).then((t) => t.id)`);
  await sleep(300);
  assert.equal(await activeTabId(), userTab);
  // Every tab switch while the screenshots run: a background tab is captured where it is.
  await inExtension(`(globalThis.__switches = [], globalThis.__onSwitch = (a) => globalThis.__switches.push(a.tabId), chrome.tabs.onActivated.addListener(globalThis.__onSwitch), true)`);
  // Four at once, two per thread, so the captures really overlap.
  const shots = await Promise.all([
    call("browser_screenshot", { tab }),
    second.call("browser_screenshot", { tab: secondTab }),
    call("browser_screenshot", { tab }),
    second.call("browser_screenshot", { tab: secondTab }),
  ]);
  assert.ok(shots[0].content.some((c) => c.type === "image") && shots[2].content.some((c) => c.type === "image"), "thread #1 got its screenshots");
  assert.ok(shots[1] && shots[3], "thread #2 got its screenshots");
  assert.equal(await activeTabId(), userTab, "the user's tab is still in front");
  const switches = await inExtension("(chrome.tabs.onActivated.removeListener(globalThis.__onSwitch), globalThis.__switches)");
  assert.deepEqual(switches, [], "no tab was brought forward for a screenshot");
});

await step("the control page names every thread that Stop all could not stop", async () => {
  const token = readFileSync(join(tmp, "home", "token"), "utf8").trim();
  const { targetId } = await user.send("Target.createTarget", { url: `http://127.0.0.1:${PORT}/control?token=${token}` });
  const evalPage = async (expr) => {
    for (let i = 0; ; i++) {
      try {
        return await user.evalIn(targetId, expr);
      } catch (e) {
        if (i >= 30 || !/context was destroyed|Cannot find context/.test(e.message)) throw e;
        await sleep(100);
      }
    }
  };
  try {
    // Wait for both running threads, then answer Stop all as if only thread #1 stopped.
    for (let i = 0; ; i++) {
      const ready = await evalPage(`new Set([...document.querySelectorAll("#pick option")].map(o => o.value.split("|")[0])).size >= 2 && !!document.querySelector("#stop-all:not([hidden])")`);
      if (ready) break;
      assert.ok(i < 100, "Stop all and two running threads should appear on the control page");
      await sleep(100);
    }
    const message = await evalPage(`new Promise((resolve) => {
      const real = window.fetch;
      window.fetch = (url, opts) => url === "/control/stop"
        ? Promise.resolve(new Response(JSON.stringify({ stopped: ["e2e-thread"], error: "Chrome did not answer." })))
        : real(url, opts);
      window.alert = (m) => resolve(m);
      setTimeout(() => resolve("(no alert)"), 5000);
      document.getElementById("stop-all").click();
    })`);
    assert.match(message, /Could not stop “Second thread”/);
    assert.doesNotMatch(message, /Signup test/, "the thread that did stop is not listed");
    assert.match(message, /Chrome did not answer\./, "the daemon's reason is shown");
    // And when the daemon cannot be reached at all, Stop all says so instead of nothing.
    const offline = await evalPage(`new Promise((resolve) => {
      window.fetch = (url, opts) => (url === "/control/stop" ? Promise.reject(new TypeError("Failed to fetch")) : Promise.resolve(new Response("{}")));
      window.alert = (m) => resolve(m);
      setTimeout(() => resolve("(no alert)"), 5000);
      document.getElementById("stop-all").disabled = false;
      document.getElementById("stop-all").click();
    })`);
    assert.match(offline, /Could not reach Agent Tabs/);
  } finally {
    await user.send("Target.closeTarget", { targetId });
  }
});

await step("a popup from an agent's background tab does not take over the user's screen", async () => {
  await call("browser_navigate", { tab, url: `${site}/form.html` });
  // Some history first: the user was on another tab X, then came to U.
  const x = await inExtension(`chrome.tabs.get(${tab}).then((t) => chrome.tabs.create({ url: "${site}/page2.html?earlier-tab", windowId: t.windowId, active: true })).then((t) => t.id)`);
  await sleep(200);
  await inExtension(`chrome.tabs.update(${userTab}, { active: true }).then(() => true)`);
  await sleep(200);
  assert.equal(await activeTabId(), userTab);
  const s = (await call("browser_snapshot", { tab })).text;
  await call("browser_click", { tab, ref: refOf(s, /Open page two in a new tab/) });
  await sleep(1_000);
  const front = await activeTabId();
  const popupId = (await call("browser_tabs")).json.find((t) => t.url.endsWith("/page2.html") && t.mine)?.tab;
  assert.equal(front, userTab, `the user's tab is in front (front=${front} user=${userTab} earlier=${x} popup=${popupId})`);
  const tabs = (await call("browser_tabs")).json;
  const popup = tabs.find((t) => t.url.endsWith("/page2.html") && t.mine);
  assert.ok(popup, "the new tab still joined the thread");
  await call("browser_close_tab", { tab: popup.tab });
  await inExtension(`chrome.tabs.remove(${x}).then(() => true)`);
});

await step("the user can switch to an agent's new tab on purpose, and the agent can screenshot it right away", async () => {
  const s = (await call("browser_snapshot", { tab })).text;
  await call("browser_click", { tab, ref: refOf(s, /Open page two in a new tab/) });
  const popup = (await call("browser_tabs")).json.find((t) => t.url.endsWith("/page2.html") && t.mine);
  // Right after it opened, the user clicks the new tab on purpose: it stays in front.
  await inExtension(`chrome.tabs.update(${popup.tab}, { active: true }).then(() => true)`);
  await sleep(400);
  assert.equal(await activeTabId(), popup.tab, "the user's own choice is not undone");
  // Back to the user's tab; the agent screenshots the new tab where it is, in the background.
  await inExtension(`chrome.tabs.update(${userTab}, { active: true }).then(() => true)`);
  const shot = await call("browser_screenshot", { tab: popup.tab });
  assert.ok(shot.content.some((c) => c.type === "image"), "the screenshot of the new tab worked");
  assert.equal(await activeTabId(), userTab, "and the user's tab stays in front");
  await call("browser_close_tab", { tab: popup.tab });
  await inExtension(`chrome.tabs.update(${userTab}, { active: true }).then(() => true)`);
  await second.call("browser_done", {});
  await second.close().catch(() => {});
});

await step("with grouping from the second tab, a quick one-tab task stays ungrouped", async () => {
  await inExtension(`chrome.storage.local.get("settings").then(v => chrome.storage.local.set({ settings: { ...(v.settings || {}), groupMode: "multi" } }))`);
  const lazy = await startAgent({ AGENT_TABS_SESSION_ID: "e2e-lazy", AGENT_TABS_SESSION_TITLE: "Quick task" });
  try {
    const one = (await lazy.call("browser_open", { url: `${site}/page2.html?one` })).tab;
    assert.equal(await groupOf(one), -1, "a single tab is not grouped");
    assert.match(await badgeOf(one), /^#\d+$/, "but it carries the thread's badge");
    const two = (await lazy.call("browser_open", { url: `${site}/page2.html?two` })).tab;
    const [g1, g2] = [await groupOf(one), await groupOf(two)];
    assert.ok(g1 >= 0 && g1 === g2, "the second tab brings the group, with the first tab in it");
    await lazy.call("browser_done", {});
  } finally {
    await lazy.close().catch(() => {});
    await inExtension(`chrome.storage.local.get("settings").then(v => chrome.storage.local.set({ settings: { ...(v.settings || {}), groupMode: "always" } }))`);
  }
});

await step("browser_done keeps chosen tabs and closes the rest", async () => {
  const before = (await call("browser_tabs")).json.filter((t) => t.browser === "user");
  assert.equal(await badgeOf(tab), "#1", "the thread's tab carries its badge");
  await call("browser_done", { keepTabs: [tab] });
  assert.equal(await badgeOf(tab), "", "a tab handed back loses the thread's badge");
  const { targetInfos } = await user.send("Target.getTargets");
  const pages = targetInfos.filter((t) => t.type === "page");
  assert.ok(pages.some((t) => t.url.endsWith("/form.html")), "kept tab survives");
  assert.ok(before.length >= 2);
  assert.ok(!pages.some((t) => t.url.endsWith("/page2.html")), "other tabs closed");
});

await step("a user can record and download a skill without recording typed values or query data", async () => {
  const { targetId: page } = await user.send("Target.createTarget", { url: `${site}/form.html?private-identifier` });
  const { targetId: popup } = await user.send("Target.createTarget", { url: `chrome-extension://${EXTENSION_ID}/popup.html`, background: true });
  const ui = expr => user.evalIn(popup, expr);
  const until = async predicate => {
    for (let i = 0; i < 80; i++) {
      if (await predicate().catch(() => false)) return;
      await sleep(75);
    }
    throw new Error("Recorder did not reach expected state: " + await ui('document.querySelector("#record-error").textContent'));
  };
  try {
    await user.send("Target.activateTarget", { targetId: page });
    await until(() => ui('document.querySelector("#record").dataset.action === "start"'));
    await ui('document.querySelector("#record").click()');
    await until(() => ui('document.querySelector("#record").dataset.action === "stop"'));
    const { sessionId } = await user.send("Target.attachToTarget", { targetId: page, flatten: true });
    await user.evalIn(page, 'document.querySelector("[name=name]").focus()');
    await user.send("Input.insertText", { text: "private-value" }, sessionId);
    const point = await user.evalIn(page, '(() => { const r = document.querySelector("button").getBoundingClientRect(); return {x:r.left+5,y:r.top+5}; })()');
    for (const type of ["mousePressed", "mouseReleased"]) await user.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 }, sessionId);
    await user.send("Target.detachFromTarget", { sessionId });
    await until(() => ui('document.querySelector("#record-status").textContent.includes("2 steps")'));
    await ui('document.querySelector("#record").click()');
    await until(() => ui('!document.querySelector("#review").hidden'));
    await user.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: tmp });
    await ui('document.querySelector("#download").click()');
    await until(async () => existsSync(join(tmp, "SKILL.md")));
    const skill = readFileSync(join(tmp, "SKILL.md"), "utf8");
    assert.match(skill, /^---\nname: workflow-/);
    assert.match(skill, /Fill "name"/);
    assert.match(skill, /Click "Send"/);
    assert.doesNotMatch(skill, /private-value|private-identifier/);
    await ui('document.querySelector("#discard").click()');
    await until(() => ui('document.querySelector("#record").dataset.action === "start"'));
  } finally {
    await user.send("Target.closeTarget", { targetId: popup });
    await user.send("Target.closeTarget", { targetId: page });
  }
});

// ---- teardown --------------------------------------------------------------------------
watcherOn = false;
await mcp.close().catch(() => {});
chrome.kill();
fixtures.close();
try {
  const { pid } = JSON.parse(readFileSync(join(tmp, "home", "daemon.json"), "utf8"));
  process.kill(pid);
} catch {}
await sleep(500);
rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });

console.log(`\n${results.length - results.filter((r) => r.startsWith("✗")).length}/${results.length} passed`);
process.exit(failed ? 1 : 0);
