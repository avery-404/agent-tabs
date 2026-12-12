// The daemon is the security boundary: only the pinned extension may connect as the browser,
// and only local processes holding the token (and no web Origin) may drive it.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";

const PORT = 48100 + Math.floor(Math.random() * 500);
process.env.AGENT_TABS_HOME = mkdtempSync(join(tmpdir(), "agent-tabs-unit-"));
process.env.AGENT_TABS_PORT = String(PORT);
/** How long a thread may be gone before the daemon releases its tabs (shortened for tests). */
// Only local loopback events must fit inside the grace period. Production keeps
// its two-minute default. Negative checks still wait two full periods plus slack.
const GRACE_MS = 120;
/** Long enough that a release would have happened by now if one were coming. */
const PAST_GRACE_MS = GRACE_MS * 2 + 100;
process.env.AGENT_TABS_RELEASE_AFTER_MS = String(GRACE_MS);
// A second loopback address stands in for a Tailscale IP; the public one must be refused.
// macOS does not assign 127.0.0.2 to lo0 by default. Use its IPv6 loopback instead.
const secondAddress = process.platform === "darwin" ? "::1" : "127.0.0.2";
const secondHost = secondAddress === "::1" ? "[::1]" : secondAddress;
process.env.AGENT_TABS_LISTEN = `${secondAddress},8.8.8.8`;

const { Daemon } = await import("../../src/daemon");
const { recordingCli } = await import("./fake-cli");
const { EXTENSION_ID } = await import("../../src/protocol");

let daemon: InstanceType<typeof Daemon>;

function connect(path: string, headers: Record<string, string> = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}${path}`, { headers });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
    ws.once("unexpected-response", () => reject(new Error("rejected")));
  });
}

/** The next message on ws that matches, or undefined after ms. */
function waitFor(ws: WebSocket, match: (m: any) => boolean, ms = 2_000): Promise<any> {
  return new Promise((resolve) => {
    const onMessage = (raw: WebSocket.RawData) => {
      const m = JSON.parse(raw.toString());
      if (!match(m)) return;
      cleanup();
      resolve(m);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(undefined);
    }, ms);
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("message", onMessage);
    };
    ws.on("message", onMessage);
  });
}

/** Close ws and resolve once the closing handshake is done (the daemon has seen it). */
function closeAndWait(ws: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    ws.once("close", () => resolve());
    ws.close();
  });
}

/** Resolve once the daemon's public health check reports no Chrome extension. */
async function extensionGone(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const health = await (await fetch(`http://127.0.0.1:${PORT}/health`)).json();
    if (!health.extensionConnected) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("the daemon never noticed the extension disconnect");
}

function next(ws: WebSocket): Promise<any> {
  return new Promise((resolve) => ws.once("message", (raw) => resolve(JSON.parse(raw.toString()))));
}

const OLD_UPLOAD = join(process.env.AGENT_TABS_HOME!, "uploads", "from-last-run", "cv.pdf");

beforeAll(async () => {
  // A file a remote agent uploaded before the daemon restarted.
  mkdirSync(join(OLD_UPLOAD, ".."), { recursive: true });
  writeFileSync(OLD_UPLOAD, "old");
  daemon = new Daemon(PORT, process.env.AGENT_TABS_HOME!);
  await daemon.start();
});

describe("daemon auth", () => {
  it("rejects an extension connection from a web origin", async () => {
    await expect(connect("/extension", { origin: "https://evil.example" })).rejects.toThrow();
  });

  it("rejects an extension connection from another extension", async () => {
    await expect(connect("/extension", { origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" })).rejects.toThrow();
  });

  it("rejects clients without the token", async () => {
    await expect(connect("/client")).rejects.toThrow();
    await expect(connect("/client", { authorization: "Bearer nope" })).rejects.toThrow();
  });

  it("rejects clients that carry a web Origin even with the token", async () => {
    await expect(connect("/client", { authorization: `Bearer ${daemon.token}`, origin: "http://localhost:3000" })).rejects.toThrow();
    await expect(connect(`/cdp/x?token=${daemon.token}`, { origin: "https://evil.example" })).rejects.toThrow();
  });

  it("health reveals nothing secret", async () => {
    const body = await (await fetch(`http://127.0.0.1:${PORT}/health`)).text();
    expect(body).not.toContain(daemon.token);
    expect(JSON.parse(body).name).toBe("agent-tabs");
  });
});

describe("routing", () => {
  it("forwards a client request to the extension and the answer back", async () => {
    const ext = await connect("/extension", { origin: `chrome-extension://${EXTENSION_ID}` });
    ext.send(JSON.stringify({ type: "hello", role: "extension", protocol: 1, version: "test" }));
    const client = await connect("/client", { authorization: `Bearer ${daemon.token}` });

    const seen = next(ext);
    client.send(JSON.stringify({ type: "request", id: 7, session: { id: "s1", title: "T" }, method: "tabs.list", params: { scope: "session" } }));
    const req = await seen;
    expect(req).toMatchObject({ type: "request", method: "tabs.list", session: { id: "s1" } });

    const answer = next(client);
    ext.send(JSON.stringify({ type: "response", id: req.id, result: [{ tabId: 1 }] }));
    expect(await answer).toEqual({ type: "response", id: 7, result: [{ tabId: 1, profile: "default" }] });

    const status = next(client);
    client.send(JSON.stringify({ type: "request", id: 8, session: { id: "s1", title: "T" }, method: "daemon.status" }));
    expect((await status).result).toMatchObject({ extensionConnected: true, extension: { version: "test" } });

    // An extension that disconnects mid-request fails the request instead of hanging it.
    const pending = next(client);
    const lost = next(ext);
    client.send(JSON.stringify({ type: "request", id: 9, session: { id: "s1", title: "T" }, method: "page.read", params: {} }));
    await lost;
    ext.close();
    expect((await pending).error).toMatchObject({ code: "no_extension" });
    client.close();
  });
});

describe("threads that go away", () => {
  const releaseFor = (id: string) => (m: any) => m.type === "request" && m.method === "session.release" && m.session?.id === id;

  async function fakeExtension() {
    const ext = await connect("/extension", { origin: `chrome-extension://${EXTENSION_ID}` });
    ext.send(JSON.stringify({ type: "hello", role: "extension", protocol: 1, version: "test" }));
    // Answer every request so calls complete.
    ext.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === "request") ext.send(JSON.stringify({ type: "response", id: m.id, result: { ok: true } }));
    });
    return ext;
  }

  async function request(ws: WebSocket, session: string, method: string, params: Record<string, unknown> = {}) {
    const answered = next(ws);
    ws.send(JSON.stringify({ type: "request", id: 1, session: { id: session, title: "T" }, method, params }));
    return answered;
  }

  async function client(session: string, method = "tabs.open") {
    const ws = await connect("/client", { authorization: `Bearer ${daemon.token}` });
    await request(ws, session, method);
    return ws;
  }

  it("releases a thread's tabs, keeping them in their group, once its MCP server is gone", async () => {
    const ext = await fakeExtension();
    const c = await client("gone-1");
    const release = waitFor(ext, releaseFor("gone-1"));
    c.close();
    expect((await release)?.params).toEqual({ closeTabs: false, keepGroup: true });
    ext.close();
  });

  it("does not release while another connection still serves the thread", async () => {
    const ext = await fakeExtension();
    const a = await client("gone-2");
    const b = await client("gone-2", "daemon.status");
    a.close();
    expect(await waitFor(ext, releaseFor("gone-2"), PAST_GRACE_MS)).toBeUndefined();
    const release = waitFor(ext, releaseFor("gone-2"));
    b.close();
    expect(await release).toBeDefined();
    ext.close();
  });

  it("does not release a thread that reconnects in time", async () => {
    const ext = await fakeExtension();
    (await client("gone-3")).close();
    const back = await client("gone-3", "status");
    expect(await waitFor(ext, releaseFor("gone-3"), PAST_GRACE_MS)).toBeUndefined();
    back.close();
    expect(await waitFor(ext, releaseFor("gone-3"))).toBeDefined();
    ext.close();
  });

  it("does not release again after the agent called browser_done", async () => {
    const ext = await fakeExtension();
    const c = await client("gone-4");
    await request(c, "gone-4", "session.release", { keepTabIds: [] });
    c.close();
    expect(await waitFor(ext, (m) => releaseFor("gone-4")(m) && m.params?.keepGroup, PAST_GRACE_MS)).toBeUndefined();
    ext.close();
  });

  it("retries a release that could not reach Chrome once the extension is back", async () => {
    const ext = await fakeExtension();
    const c = await client("gone-5");
    ext.close();
    await extensionGone();
    await closeAndWait(c);
    // Deliberately outwait the grace period: the release must come due while Chrome is away,
    // or this would pass without any retry logic.
    await new Promise((r) => setTimeout(r, PAST_GRACE_MS));
    const back = await fakeExtension();
    expect(await waitFor(back, releaseFor("gone-5"))).toBeDefined();
    back.close();
  });

  it("ignores CDP relay clients when deciding whether a thread is still there", async () => {
    const ext = await fakeExtension();
    const c = await client("gone-6");
    const relay = await connect(`/cdp/gone-6?token=${daemon.token}`);
    const release = waitFor(ext, releaseFor("gone-6"));
    c.close();
    expect(await release).toBeDefined();
    relay.close();
    ext.close();
  });

  it("still releases when a relay makes calls after the agent is gone", async () => {
    const ext = await fakeExtension();
    const c = await client("gone-7");
    const relay = await connect(`/cdp/gone-7?token=${daemon.token}`);
    await closeAndWait(c);
    // The relay keeps talking to Chrome after the agent is gone (Target.getTargets makes the
    // daemon call tabs.list for the thread). That must not cancel the pending release.
    const answered = next(relay);
    relay.send(JSON.stringify({ id: 1, method: "Target.getTargets" }));
    await answered;
    expect(await waitFor(ext, releaseFor("gone-7"))).toBeDefined();
    relay.close();
    ext.close();
  });

  it("times every call into Chrome", async () => {
    const ext = await fakeExtension();
    const c = await client("timed", "page.snapshot");
    const status = await request(c, "timed", "daemon.status");
    expect(status.result.stats["page.snapshot"]).toMatchObject({ count: 1, errors: 0 });
    c.close();
    ext.close();
  });
});

describe("remote agents", () => {
  it("also listens on the configured private address, and never on a public one", async () => {
    expect(daemon.listen).toEqual([secondAddress]);
    const health = await (await fetch(`http://${secondHost}:${PORT}/health`)).json();
    expect(health.name).toBe("agent-tabs");
  });

  it("turns a remote agent's upload into files on this machine", async () => {
    const ext = await connect("/extension", { origin: `chrome-extension://${EXTENSION_ID}` });
    ext.send(JSON.stringify({ type: "hello", role: "extension", protocol: 1, version: "test" }));
    const client = await connect("/client", { authorization: `Bearer ${daemon.token}` });
    const forwarded = waitFor(ext, (m) => m.method === "page.upload");
    client.send(
      JSON.stringify({
        type: "request",
        id: 1,
        session: { id: "remote-up", title: "T" },
        method: "page.upload",
        params: { tabId: 3, ref: "e2", inlineFiles: [{ name: "cv.pdf", data: Buffer.from("%PDF hello").toString("base64") }] },
      }),
    );
    const req = await forwarded;
    expect(req.params.inlineFiles).toBeUndefined();
    expect(req.params.files).toHaveLength(1);
    expect(readFileSync(req.params.files[0], "utf8")).toBe("%PDF hello");
    client.close();
    ext.close();
  });
});

describe("control page", () => {
  /** Raw HTTP so tests can send any Host header (fetch does not allow setting it). */
  function http(path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
    return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: PORT, path, method: opts.method ?? "GET", headers: opts.headers }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.end(opts.body);
    });
  }

  async function signIn(): Promise<string> {
    const res = await http(`/control?token=${daemon.token}`);
    return String(res.headers["set-cookie"]).split(";")[0];
  }

  /** An extension that owns one tab for every thread and records what it is asked. */
  async function fakeExtensionWithTab(session: Record<string, unknown> = {}) {
    const ext = await connect("/extension", { origin: `chrome-extension://${EXTENSION_ID}` });
    ext.send(JSON.stringify({ type: "hello", role: "extension", protocol: 1, version: "test" }));
    ext.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type !== "request") return;
      const result = m.method === "status" ? { session, tabs: [{ tabId: 5, title: "Inbox", url: "https://mail.example/inbox?auth=SECRET" }] } : { ok: true };
      ext.send(JSON.stringify({ type: "response", id: m.id, result }));
    });
    return ext;
  }

  it("refuses visitors without the token", async () => {
    expect((await http("/control")).status).toBe(401);
    expect((await http("/control?token=wrong")).status).toBe(401);
    expect((await http("/control/state")).status).toBe(401);
  });

  it("swaps the token for an HttpOnly, SameSite=Lax cookie", async () => {
    const res = await http(`/control?token=${daemon.token}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/control");
    const cookie = String(res.headers["set-cookie"]);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).not.toContain(daemon.token);
    const page = await http("/control", { headers: { cookie: cookie.split(";")[0] } });
    expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toMatch(/default-src 'self'/);
  });

  it("shows how to get in instead of a bare error, and sends a bare address to the page", async () => {
    const page = await http("/control");
    expect(page.status).toBe(401);
    expect(page.headers["content-type"]).toMatch(/text\/html/);
    expect(page.body).toContain("agent-tabs control");
    const root = await http("/", { headers: { host: `localhost:${PORT}` } });
    expect(root.status).toBe(302);
    expect(root.headers.location).toBe("/control");
    expect((await http("/", { headers: { host: "evil.example" } })).status).toBe(404);
  });

  it("signs a device in once with a one-time link from an agent, without the token in it", async () => {
    const client = await connect("/client", { authorization: `Bearer ${daemon.token}` });
    const answer = next(client);
    client.send(JSON.stringify({ type: "request", id: 1, session: { id: "s-link", title: "Link" }, method: "control.link" }));
    const link = await answer;
    await closeAndWait(client);
    expect(link.result.expiresInMinutes).toBe(15);
    expect(link.result.path).toMatch(/^\/control\?code=[\w-]{20,}$/);
    expect(link.result.path).not.toContain(daemon.token);
    // What the T3 Code mobile app sends: it loads the page as localhost through T3 Code's tunnel.
    const host = `localhost:${PORT}`;
    const first = await http(link.result.path, { headers: { host } });
    expect(first.status).toBe(302);
    const cookie = String(first.headers["set-cookie"]).split(";")[0];
    expect((await http("/control/state", { headers: { cookie, host } })).status).toBe(200);
    // Used up: another device cannot sign in with it, but the signed-in one may tap it again.
    expect((await http(link.result.path, { headers: { host } })).status).toBe(401);
    expect((await http(link.result.path, { headers: { host, cookie } })).status).toBe(302);
    expect((await http("/control?code=made-up")).status).toBe(401);
  });

  it("answers only to the addresses it listens on (no DNS rebinding)", async () => {
    const cookie = await signIn();
    expect((await http("/control/state", { headers: { cookie, host: "evil.example:47723" } })).status).toBe(421);
    expect((await http("/control/state", { headers: { cookie, host: `${secondHost}:${PORT}` } })).status).toBe(200);
  });

  it("shows each thread's tabs and actions, without URL queries", async () => {
    const ext = await fakeExtensionWithTab();
    const client = await connect("/client", { authorization: `Bearer ${daemon.token}` });
    const answered = next(client);
    client.send(JSON.stringify({ type: "request", id: 1, session: { id: "ctl-1", title: "Book dentist", link: "https://app.t3.codes/threads/x" }, method: "tabs.open", params: { url: "https://dentist.example/?ref=ads" } }));
    await answered;

    const state = JSON.parse((await http("/control/state", { headers: { cookie: await signIn() } })).body);
    const thread = state.threads.find((t: any) => t.id === "ctl-1");
    expect(thread).toMatchObject({ title: "Book dentist", link: "https://app.t3.codes/threads/x", connected: true, controlling: true });
    expect(thread.tabs).toEqual([{ tabId: 5, title: "Inbox", url: "https://mail.example/inbox" }]);
    expect(thread.activity[0].text).toBe("opened https://dentist.example");
    client.close();
    ext.close();
  });

  it("answers Stop all at once, stopping nothing, when Chrome is not connected", async () => {
    const ext = await fakeExtensionWithTab();
    const client = await connect("/client", { authorization: `Bearer ${daemon.token}` });
    const answered = next(client);
    client.send(JSON.stringify({ type: "request", id: 1, session: { id: "ctl-off", title: "T" }, method: "tabs.open", params: { url: "https://x.example" } }));
    await answered;
    ext.close();
    await extensionGone();
    const cookie = await signIn();
    const started = Date.now();
    const res = await http("/control/stop", { method: "POST", headers: { cookie, "x-agent-tabs": "1", origin: `http://127.0.0.1:${PORT}`, host: `127.0.0.1:${PORT}` }, body: "{}" });
    expect(Date.now() - started).toBeLessThan(1_000); // not the 20s wait for Chrome, per thread
    expect(JSON.parse(res.body)).toEqual({ stopped: [], error: "Chrome is not connected to Agent Tabs, so nothing was stopped." });
    client.close();
  });

  it("stops a thread, but only for a same-origin request from the page", async () => {
    const ext = await fakeExtensionWithTab();
    const client = await connect("/client", { authorization: `Bearer ${daemon.token}` });
    const answered = next(client);
    client.send(JSON.stringify({ type: "request", id: 1, session: { id: "ctl-2", title: "T" }, method: "tabs.open", params: { url: "https://x.example" } }));
    await answered;
    const cookie = await signIn();
    const body = JSON.stringify({ session: "ctl-2" });

    expect((await http("/control/stop", { method: "POST", headers: { cookie }, body })).status).toBe(403);
    expect((await http("/control/stop", { method: "POST", headers: { cookie, "x-agent-tabs": "1", origin: "https://evil.example" }, body })).status).toBe(403);

    const stopped = waitFor(ext, (m) => m.method === "session.stop" && m.session.id === "ctl-2");
    const res = await http("/control/stop", { method: "POST", headers: { cookie, "x-agent-tabs": "1", origin: `http://127.0.0.1:${PORT}`, host: `127.0.0.1:${PORT}` }, body });
    expect(JSON.parse(res.body)).toEqual({ stopped: ["ctl-2"] });
    expect(await stopped).toBeDefined();
    client.close();
    ext.close();
  });

  it("asks Chrome for live frames and passes the phone's taps on, and nothing else", async () => {
    const ext = await fakeExtensionWithTab();
    const client = await connect("/client", { authorization: `Bearer ${daemon.token}` });
    const answered = next(client);
    client.send(JSON.stringify({ type: "request", id: 1, session: { id: "ctl-live", title: "Live" }, method: "tabs.open", params: { url: "https://x.example" } }));
    await answered;
    const cookie = await signIn();
    const headers = { cookie, "x-agent-tabs": "1", origin: `http://localhost:${PORT}`, host: `localhost:${PORT}` };

    const frame = waitFor(ext, (m) => m.method === "page.frame");
    await http("/control/frame", { method: "POST", headers, body: JSON.stringify({ session: "ctl-live", tabId: 5, maxWidth: 1170 }) });
    expect((await frame).params).toEqual({ tabId: 5, maxWidth: 1170 });

    const tap = waitFor(ext, (m) => m.method === "page.input");
    const body = JSON.stringify({ session: "ctl-live", tabId: 5, kind: "tap", x: 10, y: 20, expression: "steal()" });
    expect((await http("/control/input", { method: "POST", headers: { cookie }, body })).status).toBe(403);
    await http("/control/input", { method: "POST", headers, body });
    const sent = (await tap).params;
    expect(sent).toMatchObject({ tabId: 5, kind: "tap", x: 10, y: 20 });
    expect(sent).not.toHaveProperty("expression");
    client.close();
    ext.close();
  });

  it("streams Chrome's frames to a signed-in viewer, newest first, dropping what it cannot take", async () => {
    const ext = await fakeExtensionWithTab();
    const client = await connect("/client", { authorization: `Bearer ${daemon.token}` });
    const answered = next(client);
    client.send(JSON.stringify({ type: "request", id: 1, session: { id: "ctl-stream", title: "S" }, method: "tabs.open", params: { url: "https://x.example" } }));
    await answered;
    const cookie = await signIn();
    const origin = `http://127.0.0.1:${PORT}`;

    // No cookie, or a page from elsewhere: no stream.
    await expect(connect("/control/stream", { origin })).rejects.toThrow();
    await expect(connect("/control/stream", { cookie, origin: "https://evil.example" })).rejects.toThrow();

    const viewer = await connect("/control/stream", { cookie, origin });
    const leased = waitFor(ext, (m) => m.method === "page.stream" && !m.params.stop);
    viewer.send(JSON.stringify({ type: "view", session: "ctl-stream", tabId: 5, maxWidth: 430, phone: { width: 430, height: 932, dpr: 3 } }));
    expect((await leased).params).toMatchObject({ tabId: 5, maxWidth: 430, fps: 24, phone: { width: 430, height: 932 } });

    const got: Array<string | Buffer> = [];
    viewer.on("message", (data, isBinary) => got.push(isBinary ? (data as Buffer) : data.toString()));
    const frame = (n: number) => ext.send(JSON.stringify({ type: "event", sessionId: "ctl-stream", event: "frame", data: { tabId: 5, jpeg: Buffer.from(`jpeg-${n}`).toString("base64"), cssWidth: 430, cssHeight: 932 } }));
    frame(1);
    frame(2); // the viewer has not confirmed frame 1: this one waits
    frame(3); // and is replaced by the newest
    await new Promise((r) => setTimeout(r, 100));
    viewer.send(JSON.stringify({ type: "ack" }));
    await new Promise((r) => setTimeout(r, 100));
    const pictures = got.filter((m): m is Buffer => typeof m !== "string").map(String);
    expect(pictures).toEqual(["jpeg-1", "jpeg-3"]);
    expect(JSON.parse(got.find((m): m is string => typeof m === "string")!)).toEqual({ type: "meta", cssWidth: 430, cssHeight: 932 });

    // The agent's process ends between turns (in T3 Code it does after each one): while someone
    // watches the thread's tab, the thread keeps it.
    const released = waitFor(ext, (m) => m.method === "session.release" && m.session.id === "ctl-stream", PAST_GRACE_MS);
    await closeAndWait(client);
    expect(await released).toBeUndefined();
    const releasedAfter = waitFor(ext, (m) => m.method === "session.release" && m.session.id === "ctl-stream", PAST_GRACE_MS * 3);

    // The last viewer leaves: the stream stops at once.
    const stopped = waitFor(ext, (m) => m.method === "page.stream" && m.params.stop === true);
    await closeAndWait(viewer);
    expect(await stopped).toBeDefined();
    // ...and only then does the usual grace period hand the tabs back.
    expect(await releasedAfter).toBeDefined();
    ext.close();
  });
});

describe("control page: hand back", () => {
  function http(path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: PORT, path, method: opts.method ?? "GET", headers: opts.headers }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", reject);
      req.end(opts.body);
    });
  }

  it("shows a thread waiting on the user, and hands its tab back with the note", async () => {
    const ext = await connect("/extension", { origin: `chrome-extension://${EXTENSION_ID}` });
    ext.send(JSON.stringify({ type: "hello", role: "extension", protocol: 1, version: "test" }));
    ext.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type !== "request") return;
      const result =
        m.method === "status"
          ? { session: { handback: m.session.id === "ctl-hb" ? { tabId: 5, ask: "Log in, then hand the tab back." } : null }, tabs: [{ tabId: 5, title: "Login", url: "https://x.example/login" }] }
          : { sent: true };
      ext.send(JSON.stringify({ type: "response", id: m.id, result }));
    });
    const client = await connect("/client", { authorization: `Bearer ${daemon.token}` });
    const opened = next(client);
    client.send(JSON.stringify({ type: "request", id: 1, session: { id: "ctl-hb", title: "Log in", link: "https://app.t3.codes/threads/p/ctl-hb" }, method: "tabs.open", params: { url: "https://x.example/login" } }));
    await opened;
    const cookie = await new Promise<string>((resolve) => {
      request({ host: "127.0.0.1", port: PORT, path: `/control?token=${daemon.token}` }, (res) => resolve(String(res.headers["set-cookie"]).split(";")[0])).end();
    });

    const state = JSON.parse((await http("/control/state", { headers: { cookie } })).body);
    const thread = state.threads.find((t: { id: string }) => t.id === "ctl-hb");
    expect(thread).toMatchObject({ yourTurn: { ask: "Log in, then hand the tab back." }, canHandBack: true });

    const body = JSON.stringify({ session: "ctl-hb", note: "Done, logged in." });
    expect((await http("/control/handback", { method: "POST", headers: { cookie }, body })).status).toBe(403);
    const asked = waitFor(ext, (m) => m.method === "session.handback" && m.session.id === "ctl-hb");
    const res = await http("/control/handback", { method: "POST", headers: { cookie, "x-agent-tabs": "1", origin: `http://127.0.0.1:${PORT}`, host: `127.0.0.1:${PORT}` }, body });
    expect(JSON.parse(res.body)).toEqual({ sent: true });
    expect((await asked).params).toEqual({ note: "Done, logged in." });
    client.close();
    await closeAndWait(ext);
  });
});

describe("hand back", () => {
  const LINK = "https://app.t3.codes/threads/p/mcp%3Ahb-1";
  const sentFile = () => join(mkdtempSync(join(process.env.AGENT_TABS_HOME!, "sent-")), "sent.json");

  async function extension() {
    const ext = await connect("/extension", { origin: `chrome-extension://${EXTENSION_ID}` });
    ext.send(JSON.stringify({ type: "hello", role: "extension", protocol: 1, version: "test" }));
    return ext;
  }
  /** The extension asks the daemon to post a note, as the page's Hand back does. */
  async function ask(ext: WebSocket, id: number, session: Record<string, unknown>, message: string) {
    const answer = waitFor(ext, (m) => m.type === "response" && m.id === id, 10_000);
    ext.send(JSON.stringify({ type: "request", id, session, method: "thread.send", params: { message } }));
    return answer;
  }

  it("posts the user's note to the thread with T3 Code's own CLI", async () => {
    const out = sentFile();
    process.env.T3CODE_CLI_PATH = recordingCli(out);
    try {
      const ext = await extension();
      const note = '[Agent Tabs] Handing tab 5 back to you.\n\nLogged in "as me" & 100% done';
      expect(await ask(ext, 41, { id: "mcp:hb-1", title: "T", link: LINK }, note)).toEqual({ type: "response", id: 41, result: { sent: true } });
      expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ args: ["thread", "send", "mcp:hb-1", "-"], stdin: note });
      await closeAndWait(ext);
    } finally {
      delete process.env.T3CODE_CLI_PATH;
    }
  });

  it("refuses a note for an agent outside T3 Code, without running anything", async () => {
    const out = sentFile();
    process.env.T3CODE_CLI_PATH = recordingCli(out);
    try {
      const ext = await extension();
      const res = await ask(ext, 42, { id: "claude-session", title: "T" }, "hi");
      expect(res.error).toMatchObject({ code: "not_t3" });
      expect(existsSync(out)).toBe(false);
      await closeAndWait(ext);
    } finally {
      delete process.env.T3CODE_CLI_PATH;
    }
  });

  it("says what went wrong when T3 Code cannot take the note", async () => {
    process.env.T3CODE_CLI_PATH = recordingCli(sentFile(), 1, "Thread mcp:hb-1 is no longer available.");
    try {
      const ext = await extension();
      const res = await ask(ext, 43, { id: "mcp:hb-1", title: "T", link: LINK }, "hi");
      expect(res.error).toEqual({ code: "send_failed", message: "Could not post to the thread: Thread mcp:hb-1 is no longer available." });
      await closeAndWait(ext);
    } finally {
      delete process.env.T3CODE_CLI_PATH;
    }
  });
});

describe("remote client", () => {
  it("talks to a daemon by URL and token, without starting one of its own", async () => {
    const { BridgeClient } = await import("../../src/client");
    const client = new BridgeClient({ id: "far", title: "far" }, { base: `http://${secondHost}:${PORT}`, token: daemon.token, remote: true });
    expect(client.remote).toBe(true);
    const status = await client.call<{ version: string; cdpUrl: string }>("daemon.status");
    expect(status.version).toBeTruthy();
    // The CDP URL the daemon makes points at 127.0.0.1; the remote agent needs its own route.
    expect(client.reachable(status.cdpUrl)).toBe(`ws://${secondHost}:${PORT}/cdp/far?token=${daemon.token}`);
    client.close();
  });

  it("comes back by itself when the daemon drops it, so its thread is not taken for gone", async () => {
    const { BridgeClient } = await import("../../src/client");
    const client = new BridgeClient({ id: "stays", title: "stays" }, { base: `http://127.0.0.1:${PORT}`, token: daemon.token, remote: false });
    client.stayConnected();
    await client.call("daemon.status");
    const sessions = () => [...((daemon as any).connectionSession as Map<unknown, string>).values()];
    expect(sessions()).toContain("stays");
    // What a daemon restart looks like from the client: its socket closes under it.
    for (const ws of (daemon as any).clients as Set<WebSocket>) if (sessions().includes("stays")) ws.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(sessions()).not.toContain("stays");
    // No tool call in between: the bridge rejoins on its own.
    for (let i = 0; i < 40 && !sessions().includes("stays"); i++) await new Promise((r) => setTimeout(r, 100));
    expect(sessions()).toContain("stays");
    client.close();
  });

  it("explains an unreachable remote daemon instead of starting a local one", async () => {
    const { BridgeClient } = await import("../../src/client");
    const client = new BridgeClient({ id: "far", title: "far" }, { base: "http://127.0.0.1:1", token: daemon.token, remote: true });
    await expect(client.call("daemon.status")).rejects.toMatchObject({ code: "no_daemon", message: expect.stringMatching(/another machine/) });
  });
});

describe("hostile or broken peers", () => {
  /** Send raw bytes and wait for the server to answer or hang up. */
  function raw(bytes: string): Promise<string> {
    return new Promise((resolve) => {
      const sock = tcpConnect(PORT, "127.0.0.1", () => sock.write(bytes));
      let got = "";
      sock.on("data", (d) => (got += d));
      sock.on("close", () => resolve(got));
      sock.on("error", () => resolve(got));
      setTimeout(() => sock.destroy(), 1_000);
    });
  }

  it("survives a request line it cannot parse", async () => {
    expect(await raw("GET // HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")).toMatch(/^HTTP\/1\.1 400/);
    await raw("GET // HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n");
    expect((await (await fetch(`http://127.0.0.1:${PORT}/health`)).json()).name).toBe("agent-tabs");
  });

  it("ignores messages that are not objects", async () => {
    const client = await connect("/client", { authorization: `Bearer ${daemon.token}` });
    client.send("null");
    client.send("42");
    const status = next(client);
    client.send(JSON.stringify({ type: "request", id: 1, session: { id: "x", title: "x" }, method: "daemon.status" }));
    expect((await status).result.version).toBeTruthy();
    client.close();
  });

  it("keeps the extension it has while that one is alive", async () => {
    const real = await connect("/extension", { origin: `chrome-extension://${EXTENSION_ID}` });
    real.send(JSON.stringify({ type: "hello", role: "extension", protocol: 1, version: "real" }));
    await new Promise((r) => setTimeout(r, 50));
    // E.g. a process on the agent machine coming in through an SSH tunnel.
    const impostor = await connect("/extension", { origin: `chrome-extension://${EXTENSION_ID}` });
    const closed = new Promise<number>((resolve) => impostor.once("close", (code) => resolve(code)));
    impostor.send(JSON.stringify({ type: "hello", role: "extension", protocol: 1, version: "impostor" }));
    expect(await closed).toBe(4001);
    const client = await connect("/client", { authorization: `Bearer ${daemon.token}` });
    const status = next(client);
    client.send(JSON.stringify({ type: "request", id: 1, session: { id: "x", title: "x" }, method: "daemon.status" }));
    expect((await status).result.extension.version).toBe("real");
    client.close();
    real.close();
  });

  it("lets a new extension take over from one that stopped answering", async () => {
    const stuck = await connect("/extension", { origin: `chrome-extension://${EXTENSION_ID}` });
    stuck.send(JSON.stringify({ type: "hello", role: "extension", protocol: 1, version: "stuck" }));
    await new Promise((r) => setTimeout(r, 50));
    stuck.pause(); // stops reading, so it never answers the daemon's ping
    const fresh = await connect("/extension", { origin: `chrome-extension://${EXTENSION_ID}` });
    const admitted = waitFor(fresh, m => m.type === "profile.name", 4_000);
    fresh.send(JSON.stringify({ type: "profile.hello", role: "extension", protocol: 1, version: "fresh" }));
    expect(await admitted).toMatchObject({ allowed: true });
    const client = await connect("/client", { authorization: `Bearer ${daemon.token}` });
    const status = next(client);
    client.send(JSON.stringify({ type: "request", id: 1, session: { id: "x", title: "x" }, method: "daemon.status" }));
    expect((await status).result.extension.version).toBe("fresh");
    client.close();
    fresh.close();
    stuck.terminate();
  });

  it("clears uploads left over from before a restart", () => {
    expect(existsSync(OLD_UPLOAD)).toBe(false);
  });
});

describe("CDP endpoints for remote agents", () => {
  it("describes the relay with the address the client used", async () => {
    const info = await (await fetch(`http://${secondHost}:${PORT}/cdp/far/json/version?token=${daemon.token}`)).json();
    expect(info.webSocketDebuggerUrl).toBe(`ws://${secondHost}:${PORT}/cdp/far?token=${daemon.token}`);
  });

  it("rewrites daemon URLs for a daemon behind a proxy on the default port", async () => {
    const { BridgeClient } = await import("../../src/client");
    const client = new BridgeClient({ id: "far", title: "far" }, { base: "https://chrome.example.ts.net", token: daemon.token, remote: true });
    expect(client.reachable(`ws://127.0.0.1:47723/cdp/far?token=t`)).toBe("wss://chrome.example.ts.net/cdp/far?token=t");
  });

  it("refuses a remote URL without a token instead of sending its own", async () => {
    const { BridgeClient } = await import("../../src/client");
    const client = new BridgeClient({ id: "far", title: "far" }, { base: `http://${secondHost}:${PORT}`, token: "", remote: true });
    await expect(client.call("daemon.status")).rejects.toMatchObject({ code: "no_token" });
  });
});

describe("Chrome profiles", () => {
  const ORIGIN = { origin: `chrome-extension://${EXTENSION_ID}` };
  const session = { id: "p1", title: "P" };

  /** An extension in the Chrome profile the user named `profile`. Resolves with the close code if the daemon turns it away. */
  async function profileExtension(profile?: string) {
    const ext = await connect("/extension", ORIGIN);
    const closed = new Promise<number>((resolve) => ext.once("close", (code) => resolve(code)));
    const response = next(ext);
    ext.send(JSON.stringify({ type: "profile.hello", role: "extension", protocol: 1, version: "test", profile }));
    const turnedAway = (await response).allowed ? undefined : await closed;
    return { ext, turnedAway };
  }

  /** Send a client request and return what comes back for it. */
  async function ask(client: WebSocket, id: number, method: string, params?: Record<string, unknown>) {
    const answer = waitFor(client, (m) => m.type === "response" && m.id === id);
    client.send(JSON.stringify({ type: "request", id, session, method, params }));
    return answer;
  }

  /** Answer the next request the extension gets for `method` with `result`, and return that request. */
  function answerNext(ext: WebSocket, method: string, result: unknown) {
    return waitFor(ext, (m) => m.type === "request" && m.method === method).then((req) => {
      if (req) ext.send(JSON.stringify({ type: "response", id: req.id, result }));
      return req;
    });
  }

  it("turns a new profile name away until the user allows it, then lets it connect", async () => {
    const { allowProfile } = await import("../../src/profiles");
    const first = await profileExtension();
    expect(first.turnedAway).toBeUndefined();

    // E.g. a process on the agent machine, through an SSH tunnel, calling itself one more profile.
    expect((await profileExtension("work")).turnedAway).toBe(4003);
    const client = await connect("/client", { authorization: `Bearer ${daemon.token}` });
    expect((await ask(client, 1, "daemon.status")).result).toMatchObject({ profiles: ["default"], refusedProfiles: ["work"] });

    allowProfile("work");
    const work = await profileExtension("work");
    expect(work.turnedAway).toBeUndefined();
    expect((await ask(client, 2, "daemon.status")).result).toMatchObject({ profiles: ["default", "work"], refusedProfiles: [] });

    client.close();
    await closeAndWait(work.ext);
    await closeAndWait(first.ext);
    await extensionGone();
  });

  it("detects the local name, applies the allow-list and only reports the label to agents", async () => {
    const { allowProfile } = await import("../../src/profiles");
    const id = "100000000000000000001";
    const accountHash = createHash("sha256").update(id).digest("hex");
    const path = join(process.env.AGENT_TABS_HOME!, "Local State");
    const info_cache = {
      Default: { gaia_id: "100000000000000000002", name: "Unrelated" },
      "Profile 2": { gaia_id: id, name: "Design", user_name: "test@example.org" },
    };
    writeFileSync(path, JSON.stringify({ profile: { info_cache } }));
    const hello = JSON.stringify({ type: "profile.hello", role: "extension", protocol: 1, accountHash });
    const denied = await connect("/extension", ORIGIN);
    const rejected = new Promise<number>(resolve => denied.once("close", resolve));
    const reply = next(denied);
    denied.send(hello);
    expect(await reply).toEqual({ type: "profile.name", name: "Design", allowed: false });
    expect(await rejected).toBe(4003);

    allowProfile("Design");
    const ext = await connect("/extension", ORIGIN);
    const client = await connect("/client", { authorization: `Bearer ${daemon.token}` });
    try {
      const accepted = next(ext);
      ext.send(hello);
      expect(await accepted).toEqual({ type: "profile.name", name: "Design", allowed: true });
      const { result } = await ask(client, 1, "daemon.status");
      expect(result.profiles).toEqual(["Design"]);
      const opened = answerNext(ext, "tabs.open", { tabId: 814, title: "Draft" });
      const tab = await ask(client, 2, "tabs.open", { profile: "Design", url: "https://example.org/" });
      await opened;
      expect(tab.result.profile).toBe("Design");
      for (const secret of [id, accountHash, "test@example.org", "Unrelated"]) {
        expect(JSON.stringify([result, tab])).not.toContain(secret);
      }
    } finally {
      client.close();
      await closeAndWait(ext);
    }
  });

  it("requires a manual label when a signed-in account or name cannot be matched uniquely", async () => {
    const path = join(process.env.AGENT_TABS_HOME!, "Local State");
    const first = { name: "Shared", gaia_id: "100000000000000000003" };
    const accountHash = createHash("sha256").update(first.gaia_id).digest("hex");
    const other = { name: "Other", gaia_id: "100000000000000000004" };
    for (const info_cache of [
      { Default: first, "Profile 1": { ...first, name: "Second" } },
      { Default: first, "Profile 1": { ...other, name: first.name } },
      { Default: other },
      null,
    ]) {
      writeFileSync(path, info_cache ? JSON.stringify({ profile: { info_cache } }) : "{");
      const ext = await connect("/extension", ORIGIN);
      const rejected = new Promise<number>(resolve => ext.once("close", resolve));
      ext.send(JSON.stringify({ type: "profile.hello", role: "extension", protocol: 1, accountHash }));
      expect(await rejected).toBe(4004);
    }
    writeFileSync(path, "{");
    const manual = await connect("/extension", ORIGIN);
    const reply = next(manual);
    manual.send(JSON.stringify({ type: "profile.hello", role: "extension", protocol: 1, profile: "default" }));
    expect(await reply).toEqual({ type: "profile.name", name: "default", allowed: true });
    await closeAndWait(manual);
  });

  it("asks which profile to open a tab in when several are connected, and keeps each tab's calls in its profile", async () => {
    const { allowProfile } = await import("../../src/profiles");
    allowProfile("work");
    const personal = (await profileExtension()).ext;
    const work = (await profileExtension("work")).ext;
    const client = await connect("/client", { authorization: `Bearer ${daemon.token}` });

    // No profile named: nothing is opened anywhere, and the agent is told to ask.
    const unnamed = await ask(client, 1, "tabs.open", { url: "https://github.com/notifications" });
    expect(unnamed.error).toMatchObject({ code: "which_profile" });
    expect(unnamed.error.message).toContain("default, work");

    // Named: the tab opens in that profile, and says so.
    const opened = answerNext(work, "tabs.open", { tabId: 41, url: "https://github.com/notifications", title: "Notifications", active: false, inSession: true });
    expect((await ask(client, 2, "tabs.open", { url: "https://github.com/notifications", profile: "work" })).result).toMatchObject({ tabId: 41, profile: "work" });
    expect((await opened).params).toMatchObject({ profile: "work" });

    // Later calls on that tab go to its profile without naming it again.
    const clicked = answerNext(work, "page.click", { clicked: true });
    expect((await ask(client, 3, "page.click", { tabId: 41, ref: "e1" })).result).toEqual({ clicked: true });
    expect(await clicked).toMatchObject({ method: "page.click" });

    // Listing shows every profile's tabs, each with its profile.
    const listedWork = answerNext(work, "tabs.list", [{ tabId: 41, url: "https://github.com/notifications", title: "Notifications", active: false, inSession: true }]);
    const listedPersonal = answerNext(personal, "tabs.list", [{ tabId: 7, url: "https://mail.example/", title: "Mail", active: true, inSession: false }]);
    const listed = (await ask(client, 4, "tabs.list", { scope: "all" })).result as Array<{ tabId: number; profile: string }>;
    await Promise.all([listedWork, listedPersonal]);
    expect(listed.map((t) => `${t.profile}:${t.tabId}`).sort()).toEqual(["default:7", "work:41"]);

    // A tab nobody reported cannot be placed: say so instead of guessing a profile.
    expect((await ask(client, 5, "page.read", { tabId: 999 })).error).toMatchObject({ code: "unknown_tab" });
    expect((await ask(client, 6, "tabs.open", { url: "https://example.com", profile: "school" })).error).toMatchObject({ code: "unknown_profile" });

    // When a profile goes away, only its tabs are forgotten and only its requests fail.
    const pendingWork = ask(client, 7, "page.read", { tabId: 41 });
    await waitFor(work, (m) => m.type === "request" && m.method === "page.read");
    await closeAndWait(work);
    expect((await pendingWork).error).toMatchObject({ code: "no_extension" });
    expect((await ask(client, 9, "page.read", { tabId: 41 })).error.code).toBe("unknown_profile");
    const reused = answerNext(personal, "tabs.list", [{ tabId: 41, title: "Different tab" }]);
    await ask(client, 10, "tabs.list", { scope: "all" });
    await reused;
    expect((await ask(client, 11, "page.read", { tabId: 41 })).error.code).toBe("ambiguous_tab");
    const readPersonal = answerNext(personal, "page.read", { text: "inbox" });
    expect((await ask(client, 8, "page.read", { tabId: 7 })).result).toEqual({ text: "inbox" });
    await readPersonal;

    client.close();
    await closeAndWait(personal);
    await extensionGone();
  });
});
