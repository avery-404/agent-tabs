// The bridge daemon: one per machine, shared by every agent thread.
//
//   MCP server (per thread) ──ws /client──┐
//   agent-browser connect ──ws /cdp/<id>──┼── daemon ──ws /extension── Chrome extension
//
// The extension is authenticated by its Origin (chrome-extension://<pinned id>), which a web
// page cannot forge. Local clients present the token from ~/.agent-tabs/token, and any
// connection carrying a web Origin is refused, so a page cannot drive the browser even if it
// learns the port.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { appendFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { CdpRelay } from "./cdp-relay.js";
import { CallStats } from "./stats.js";
import { ActivityLog, CONTROL_COOKIE, CONTROL_CSS, CONTROL_HTML, CONTROL_JS, SIGN_IN_TTL_MS, SignInCodes, controlCookieValue, readCookie, sameSecret, signInPage } from "./control.js";
import { checkListenAddress, isLoopbackAddress, materializeUploads, readDaemonConfig, type InlineFile } from "./remote.js";
import { DAEMON_FILE, HOME, LOG_FILE, PORT, ensureHome, readOrCreateToken } from "./paths.js";
import { DEFAULT_PROFILE, admitsProfile, chromeUserDataDir, detectProfile } from "./profiles.js";
import {
  EXTENSION_ID,
  PROTOCOL_VERSION,
  type EventMessage,
  type HelloMessage,
  type RequestMessage,
  type ResponseMessage,
  type RpcError,
  type SessionInfo,
  type TabInfo,
  type WireMessage,
} from "./protocol.js";
import { localT3Cli, sendToThread } from "./t3thread.js";
import { VERSION } from "./version.js";

const EXTENSION_WAIT_MS = 20_000;
/** Calls about a thread rather than one tab: they go to every connected Chrome profile. */
const ALL_PROFILES = new Set(["status", "tabs.list", "session.name", "session.release", "session.stop", "session.handback", "extension.reload"]);
const REQUEST_TIMEOUT_MS = 120_000;
const IDLE_EXIT_MS = 30 * 60_000;
/** Calls slower than this are written to the log (all calls are counted in the stats). */
const SLOW_CALL_MS = 5_000;
/** A thread whose MCP server and CDP clients are all gone this long gets its tabs released. */
const RELEASE_AFTER_MS = Number(process.env.AGENT_TABS_RELEASE_AFTER_MS) || 120_000;
const LOG_MAX_BYTES = 5 * 1024 * 1024;
let linesSinceSizeCheck = 0;

function log(...args: unknown[]): void {
  const line = `[${new Date().toISOString()}] ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`;
  try {
    if (++linesSinceSizeCheck >= 200) {
      linesSinceSizeCheck = 0;
      try {
        if (statSync(LOG_FILE).size > LOG_MAX_BYTES) renameSync(LOG_FILE, `${LOG_FILE}.1`);
      } catch {
        // missing or locked log file: just keep appending
      }
    }
    appendFileSync(LOG_FILE, line);
  } catch {
    // logging must never take the daemon down
  }
  if (process.env.AGENT_TABS_DEBUG) process.stderr.write(line);
}

/** Whether the peer still answers a WebSocket ping within two seconds. */
function answersPing(ws: WebSocket): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 2_000);
    ws.once("pong", () => {
      clearTimeout(timer);
      resolve(true);
    });
    try {
      ws.ping();
    } catch {
      clearTimeout(timer);
      resolve(false);
    }
  });
}

export function allowedExtensionOrigins(): Set<string> {
  const ids = [EXTENSION_ID, ...(process.env.AGENT_TABS_EXTENSION_IDS ?? "").split(",").filter(Boolean)];
  return new Set(ids.map((id) => `chrome-extension://${id.trim()}`));
}

/** Local clients must present the token and must not come from a web page. */
export function isAuthorizedClient(req: IncomingMessage, token: string): boolean {
  const origin = req.headers.origin;
  if (origin && !allowedExtensionOrigins().has(origin)) return false;
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const presented = url.searchParams.get("token") ?? req.headers.authorization?.replace(/^Bearer\s+/i, "");
  // Constant-time: the daemon may be reachable from other machines (see remote.ts).
  return sameSecret(presented ?? undefined, token);
}

interface Pending {
  resolve: (msg: ResponseMessage) => void;
  timer: NodeJS.Timeout;
  method: string;
  /** The profile the request went to. */
  profile: string;
}

/** One Chrome profile with the extension installed, connected under the label its user gave it. */
interface Profile {
  ws: WebSocket;
  version?: string;
  userAgent?: string;
}

interface ProfileStatus {
  tabs: TabInfo[];
  windows?: Array<{ windowId: number; profile?: string; focused: boolean; state: string }>;
  session?: { handback?: unknown };
}

export class Daemon {
  /** Connected Chrome profiles by label. Each has its own tabs, windows and sign-ins. */
  private profiles = new Map<string, Profile>();
  // Chrome IDs are unique within a browser process. Separate processes can reuse one.
  // Reserve seen IDs across disconnects so stale handles cannot silently change profile.
  private tabProfile = new Map<number, string | null>();
  /** Labels turned away because they are not allowed yet (`doctor` says how to allow them). */
  private refusedProfiles = new Set<string>();
  private extensionWaiters: Array<() => void> = [];
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private clients = new Set<WebSocket>();
  private relays = new Set<CdpRelay>();
  readonly stats = new CallStats();
  readonly activity = new ActivityLog();
  /** Extra private addresses the daemon also listens on (Tailscale, LAN), for remote agents. */
  readonly listen: string[] = [];
  /** Remote use is set up: stay up even with no clients, so remote agents and the phone can connect. */
  private remoteConfigured = false;
  /**
   * Which thread each MCP connection serves, to notice when a thread has gone away. CDP relay
   * clients do not count: agent-browser keeps its relay socket open after the agent is gone.
   */
  private connectionSession = new Map<WebSocket, string>();
  /** Threads that have used the user's browser and not released it yet. */
  private activeSessions = new Map<string, SessionInfo>();
  private releaseTimers = new Map<string, NodeJS.Timeout>();
  private idleTimer: NodeJS.Timeout | null = null;
  readonly token = readOrCreateToken();
  /** One-time links that sign a device in to the control page (see `control.link`). */
  readonly signInCodes = new SignInCodes();

  constructor(private readonly port = PORT, private readonly chromeDirectory = chromeUserDataDir()) {}

  async start(): Promise<void> {
    ensureHome();
    const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
    const onUpgrade = (req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => {
      const path = parsePath(req.url);
      if (path === undefined) {
        socket.destroy();
        return;
      }
      if (path === "/extension") {
        // Chrome runs next to its daemon; nothing from another machine may pose as it.
        if (!isLoopbackAddress(req.socket.remoteAddress)) {
          log("rejected extension connection from", req.socket.remoteAddress ?? "?");
          socket.destroy();
          return;
        }
        if (!allowedExtensionOrigins().has(req.headers.origin ?? "")) {
          log("rejected extension connection from origin", req.headers.origin ?? "(none)");
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => this.onExtension(ws));
        return;
      }
      if (path === "/client" || path.startsWith("/cdp/")) {
        if (!isAuthorizedClient(req, this.token)) {
          log("rejected unauthorized client on", path);
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          if (path === "/client") this.onClient(ws);
          else this.onCdp(ws, decodeURIComponent(path.slice("/cdp/".length)));
        });
        return;
      }
      if (path === "/control/stream") {
        // The same three checks as the control page's POSTs: our host, the cookie, our own origin.
        const signedIn = sameSecret(readCookie(req.headers.cookie, CONTROL_COOKIE), controlCookieValue(this.token));
        if (!this.allowedHost(req) || !signedIn || req.headers.origin !== `http://${req.headers.host}`) {
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => this.onViewer(ws));
        return;
      }
      socket.destroy();
    };
    const serve = (host: string) =>
      new Promise<void>((resolve, reject) => {
        const http = createServer((req, res) => {
          this.onHttp(req, res).catch((err) => {
            log("http handler error", String((err as Error)?.message ?? err));
            if (!res.headersSent) res.writeHead(500);
            res.end();
          });
        });
        http.on("upgrade", onUpgrade);
        http.once("error", reject);
        http.listen(this.port, host, () => resolve());
      });

    await serve("127.0.0.1");
    // Files a remote agent uploaded before a restart are no longer needed.
    rmSync(join(HOME, "uploads"), { recursive: true, force: true });
    // Remote agents: only specific private addresses, and a failure there never takes the
    // local daemon down. Tailscale may come up after the daemon, so failed ones are retried.
    const wanted = readDaemonConfig().listen.filter((host) => {
      const problem = checkListenAddress(host);
      if (problem) log("not listening on", host, problem);
      return !problem;
    });
    this.remoteConfigured = wanted.length > 0;
    const tryListen = async () => {
      for (const host of wanted) {
        if (this.listen.includes(host)) continue;
        try {
          await serve(host.replace(/^\[|\]$/g, ""));
          this.listen.push(host);
          log("now also listening on", `${host}:${this.port}`);
        } catch (err) {
          log("could not listen on", host, String((err as Error).message ?? err));
        }
      }
      writeFileSync(DAEMON_FILE, JSON.stringify({ pid: process.pid, port: this.port, version: VERSION, listen: this.listen }, null, 2));
    };
    await tryListen();
    if (wanted.some((h) => !this.listen.includes(h))) {
      const retry = setInterval(() => {
        if (wanted.every((h) => this.listen.includes(h))) clearInterval(retry);
        else void tryListen();
      }, 60_000);
      retry.unref();
    }
    log(`daemon ${VERSION} listening on ${["127.0.0.1", ...this.listen].map((h) => `${h}:${this.port}`).join(", ")}`);
    this.bumpIdle();
  }

  private async onHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    // "localhost:47723" typed into a phone's address bar should land somewhere useful.
    if (url.pathname === "/" && this.allowedHost(req)) {
      res.writeHead(302, { location: "/control", "cache-control": "no-store" });
      res.end();
      return;
    }
    if (url.pathname === "/control" || url.pathname.startsWith("/control/")) {
      await this.onControl(req, res, url).catch((err) => {
        log("control page error", String((err as Error).message ?? err));
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal error" }));
      });
      return;
    }
    if (url.pathname === "/health") {
      // Deliberately reveals nothing beyond "is this our daemon and is Chrome attached".
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name: "agent-tabs",
          version: VERSION,
          protocol: PROTOCOL_VERSION,
          extensionConnected: this.profiles.size > 0,
        }),
      );
      return;
    }
    // CDP discovery for tools that want an http:// endpoint (`/cdp/<session>/json/version`).
    const m = url.pathname.match(/^\/cdp\/([^/]+)\/json\/version$/);
    if (m && isAuthorizedClient(req, this.token)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          Browser: `Chrome/agent-tabs-relay`,
          "Protocol-Version": "1.3",
          "User-Agent": this.extensionInfo().userAgent ?? "",
          // The address the client reached us on (a remote agent cannot use our 127.0.0.1).
          webSocketDebuggerUrl: `ws://${this.allowedHost(req) ? req.headers.host : `127.0.0.1:${this.port}`}/cdp/${m[1]}?token=${this.token}`,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  }

  // ---- Control page (/control) ------------------------------------------------------------
  // Open once with a one-time ?code= link (`control.link`: `agent-tabs control` or the agent's
  // browser_control_link) or ?token=<daemon token>; that sets an HttpOnly, SameSite=Lax cookie.
  // Actions are POSTs with a custom header, which a page on another origin cannot send without a
  // CORS preflight the daemon never approves.

  private allowedHost(req: IncomingMessage): boolean {
    // Against DNS rebinding: only the addresses the daemon really listens on.
    const host = (req.headers.host ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
    return ["127.0.0.1", "localhost", "::1", ...this.listen.map((h) => h.replace(/^\[|\]$/g, "").toLowerCase())].includes(host);
  }

  private async onControl(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const send = (status: number, type: string, body: string, extra: Record<string, string> = {}) => {
      res.writeHead(status, {
        "content-type": type,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
        // The host has passed allowedHost by now, so the stream socket may name it.
        "content-security-policy": `default-src 'self'; img-src 'self' data: blob:; connect-src 'self' ws://${req.headers.host}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
        ...extra,
      });
      res.end(body);
    };
    const json = (status: number, v: unknown) => send(status, "application/json", JSON.stringify(v));
    if (!this.allowedHost(req)) return json(421, { error: "unknown host" });

    if (url.pathname === "/control/app.js") return send(200, "text/javascript; charset=utf-8", CONTROL_JS);
    if (url.pathname === "/control/app.css") return send(200, "text/css; charset=utf-8", CONTROL_CSS);

    const cookie = controlCookieValue(this.token);
    const html = "text/html; charset=utf-8";
    const hasCookie = sameSecret(readCookie(req.headers.cookie, CONTROL_COOKIE), cookie);
    // Swap the secret in the address bar for a cookie, so it does not linger in history.
    const signIn = () =>
      send(302, "text/plain", "", {
        location: "/control",
        // Lax, so the link also works when opened from chat or mail; actions need the custom
        // header and a same-origin Origin anyway.
        "set-cookie": `${CONTROL_COOKIE}=${cookie}; HttpOnly; SameSite=Lax; Path=/control; Max-Age=2592000`,
      });
    if (url.pathname === "/control" && url.searchParams.has("code")) {
      // Tapping the same link again on a signed-in device just opens the page.
      if (this.signInCodes.redeem(url.searchParams.get("code")) || hasCookie) return signIn();
      return send(401, html, signInPage("This link was already used or has expired."));
    }
    if (url.pathname === "/control" && url.searchParams.has("token")) {
      if (!sameSecret(url.searchParams.get("token") ?? undefined, this.token)) return send(401, html, signInPage("That link has the wrong token."));
      return signIn();
    }
    if (!hasCookie) return url.pathname === "/control" ? send(401, html, signInPage()) : json(401, { error: "not signed in" });

    if (req.method === "GET" && url.pathname === "/control") return send(200, "text/html; charset=utf-8", CONTROL_HTML);
    if (req.method === "GET" && url.pathname === "/control/state") return json(200, await this.controlState());

    if (req.method === "POST" && ["/control/stop", "/control/peek", "/control/frame", "/control/input", "/control/handback"].includes(url.pathname)) {
      const origin = req.headers.origin;
      if (req.headers["x-agent-tabs"] !== "1" || (origin && origin !== `http://${req.headers.host}`)) return json(403, { error: "forbidden" });
      const body = (await readJson(req)) as Record<string, unknown> & { session?: string; tabId?: number; note?: string; maxWidth?: number };
      if (url.pathname === "/control/stop") {
        // Without Chrome nothing can be stopped: say so at once instead of waiting for it per thread.
        if (this.profiles.size === 0) {
          return json(200, { stopped: [], error: "Chrome is not connected to Agent Tabs, so nothing was stopped." });
        }
        const targets = body.session ? [body.session] : [...this.activeSessions.keys()];
        const stopped: string[] = [];
        let failure: string | undefined;
        for (const id of targets) {
          const info = this.activeSessions.get(id);
          if (!info) continue;
          const r = await this.forward(info, "session.stop", {});
          this.activity.record(info, "session.stop", {}, !r.error, 0);
          if (!r.error) stopped.push(id);
          else failure ??= r.error.message;
        }
        return json(200, failure ? { stopped, error: failure } : { stopped });
      }
      const info = body.session ? this.activeSessions.get(body.session) : undefined;
      if (!info) return json(404, { error: "That thread has no tabs any more." });
      if (url.pathname === "/control/handback") {
        // The extension posts the note (thread.send above), so the page and the phone take one path.
        const r = await this.forward(info, "session.handback", { note: String(body.note ?? "").slice(0, 2_000) });
        return r.error ? json(200, { error: r.error.message }) : json(200, r.result);
      }
      if (url.pathname === "/control/frame") {
        const phone = body.phone as { width?: unknown; height?: unknown; dpr?: unknown } | undefined;
        const r = await this.forward(info, "page.frame", {
          tabId: Number(body.tabId),
          maxWidth: Number(body.maxWidth) || undefined,
          ...(phone ? { phone: { width: Number(phone.width), height: Number(phone.height), dpr: Number(phone.dpr) } } : {}),
        });
        return r.error ? json(200, { error: r.error.message, code: r.error.code }) : json(200, r.result);
      }
      if (url.pathname === "/control/input") {
        // Only the fields an input needs, so the page cannot smuggle other parameters through.
        const { kind, x, y, text, key, dx, dy } = body;
        const r = await this.forward(info, "page.input", { tabId: Number(body.tabId), kind, x, y, text, key, dx, dy });
        if (!r.error && (r.result as { tookOver?: boolean })?.tookOver) this.activity.record(info, "session.stop", { from: "phone" }, true, 0);
        return r.error ? json(200, { error: r.error.message, code: r.error.code }) : json(200, r.result);
      }
      const r = await this.forward(info, "page.peek", { tabId: Number(body.tabId) });
      return r.error ? json(200, { error: r.error.message }) : json(200, r.result);
    }
    return json(404, { error: "not found" });
  }

  private async controlState() {
    const extensionConnected = this.profiles.size > 0;
    const live = new Set(this.connectionSession.values());
    const threads = new Map<string, { info: SessionInfo; activity: unknown[] }>();
    for (const t of this.activity.threadsByRecency()) threads.set(t.info.id, { info: t.info, activity: t.entries });
    for (const [id, info] of this.activeSessions) if (!threads.has(id)) threads.set(id, { info, activity: [] });
    const out = [];
    for (const [id, { info, activity }] of threads) {
      const current = this.activeSessions.get(id) ?? info;
      let tabs: Array<{ tabId: number; title: string; url: string }> = [];
      let yourTurn: { ask?: string } | undefined;
      if (this.activeSessions.has(id) && extensionConnected) {
        const r = await this.forward(current, "status", {});
        const st = r.result as { tabs?: Array<{ tabId: number; title: string; url: string }>; session?: { handback?: { ask?: string } } } | undefined;
        tabs = (st?.tabs ?? []).map((t) => ({ tabId: t.tabId, title: t.title, url: String(t.url).split(/[?#]/)[0] }));
        // The user has one of the thread's tabs and may hand it back (with a note) from here.
        if (st?.session?.handback) yourTurn = st.session.handback.ask ? { ask: String(st.session.handback.ask) } : {};
      }
      const link = current.link && /^https?:\/\//.test(current.link) ? current.link : undefined;
      out.push({ id, title: current.title === id ? "agent-browser" : current.title, link, connected: live.has(id), controlling: tabs.length > 0, tabs, activity, ...(yourTurn ? { yourTurn, canHandBack: !!link } : {}) });
    }
    return { extensionConnected, threads: out };
  }

  /**
   * An extension connection becomes a Chrome profile once it says hello with its label; nothing
   * it sends before that counts. Through an SSH tunnel every peer looks like loopback, so a process
   * on the agent machine could pose as the extension. So a label that is connected is only replaced
   * when that connection is dead, and a new label has to be allowed first (see admitsProfile).
   */
  private onExtension(ws: WebSocket): void {
    let label: string | undefined;
    ws.on("message", (raw) => {
      let msg: WireMessage;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
      } else if (msg.type === "hello" || msg.type === "profile.hello") {
        if (label !== undefined) return;
        const hello = msg;
        const name = String(hello.profile ?? "").trim() || (hello.accountHash === undefined
          ? DEFAULT_PROFILE
          : detectProfile(hello.accountHash, this.chromeDirectory));
        if (!name) {
          ws.close(4004, "set a unique profile name in the popup");
          return;
        }
        const current = this.profiles.get(name);
        if (!current || current.ws === ws) {
          // Decided at once, so what the extension sends right after its hello already counts.
          label = this.admit(ws, hello, name);
        } else {
          void answersPing(current.ws).then((alive) => {
            if (alive) {
              log("refused a second extension connection for a profile that is connected", { profile: name });
              ws.close(4001, "this profile is already connected");
            } else {
              label = this.admit(ws, hello, name);
            }
          });
        }
      } else if (label === undefined || this.profiles.get(label)?.ws !== ws) {
        return;
      } else if (msg.type === "response") {
        const p = this.pending.get(msg.id);
        if (p?.profile === label) {
          clearTimeout(p.timer);
          this.pending.delete(msg.id);
          if (p.method === "status" && msg.result) {
            const status = msg.result as ProfileStatus;
            this.noteTabs(label, status.tabs);
            for (const win of status.windows ?? []) win.profile = label;
          } else if (p.method.startsWith("tabs.") || p.method.startsWith("page.")) {
            this.noteTabs(label, msg.result);
          }
          p.resolve(msg);
        }
      } else if (msg.type === "event") {
        const tabId = (msg.data as { tabId?: unknown } | undefined)?.tabId;
        if (typeof tabId === "number") this.rememberTab(tabId, label);
        this.onExtensionEvent(msg);
      } else if (msg.type === "request") {
        void this.onExtensionRequest(msg).then((res) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(res)));
      }
    });
    ws.on("close", () => {
      if (label === undefined || this.profiles.get(label)?.ws !== ws) return;
      this.profiles.delete(label);
      log("extension disconnected", { profile: label });
      for (const [id, p] of this.pending) {
        if (p.profile !== label) continue;
        clearTimeout(p.timer);
        this.pending.delete(id);
        p.resolve({ type: "response", id, error: { message: "Chrome extension disconnected", code: "no_extension" } });
      }
      if (this.profiles.size === 0) for (const relay of this.relays) relay.onExtensionGone();
    });
  }

  /** Makes the connection the profile `label` (replacing a dead one), unless that label is not allowed yet. */
  private admit(ws: WebSocket, hello: HelloMessage, label: string): string | undefined {
    if (ws.readyState !== WebSocket.OPEN) return undefined;
    const allowed = admitsProfile(label);
    // Older extensions expect a request immediately after hello. New ones wait for
    // a label so an old daemon cannot silently route them as "default".
    if (hello.type === "profile.hello") {
      ws.send(JSON.stringify({ type: "profile.name", name: label, allowed } satisfies WireMessage));
    }
    if (!allowed) {
      this.refusedProfiles.add(label);
      log("refused a profile that is not allowed yet", { profile: label });
      ws.close(4003, "profile not allowed");
      return undefined;
    }
    const replaced = this.profiles.get(label);
    if (replaced && replaced.ws !== ws) {
      log("a newer extension connection replaces the previous one", { profile: label });
      replaced.ws.close(4000, "replaced");
    }
    this.refusedProfiles.delete(label);
    this.profiles.set(label, { ws, version: hello.version, userAgent: hello.userAgent });
    log("extension hello", { profile: label, version: hello.version, userAgent: hello.userAgent });
    for (const waiter of this.extensionWaiters.splice(0)) waiter();
    // Releases that could not reach Chrome earlier get another go.
    for (const id of this.activeSessions.keys()) this.scheduleReleaseIfGone(id);
    return label;
  }

  /** Version and user agent of a connected extension (the first profile's), for status output. */
  private extensionInfo(): { version?: string; userAgent?: string } {
    const first = this.profiles.values().next().value;
    return first ? { version: first.version, userAgent: first.userAgent } : {};
  }

  private rememberTab(tabId: number, label: string): void {
    const owner = this.tabProfile.get(tabId);
    this.tabProfile.set(tabId, owner === undefined || owner === label ? label : null);
  }

  /** Remember which profile the tabs in an answer are in, and say so on each of them. */
  private noteTabs(label: string, result: unknown): void {
    for (const tab of Array.isArray(result) ? result : [result]) {
      if (tab && typeof tab === "object" && typeof (tab as TabInfo).tabId === "number") {
        this.rememberTab((tab as TabInfo).tabId, label);
        (tab as TabInfo).profile = label;
      }
    }
  }

  /** The profile a call goes to, or why that cannot be decided. */
  private profileFor(params?: Record<string, unknown>): { label: string } | { error: RpcError } {
    const connected = [...this.profiles.keys()];
    const tabId = typeof params?.tabId === "number" ? params.tabId : undefined;
    const owner = tabId === undefined ? undefined : this.tabProfile.get(tabId);
    if (owner === null) {
      return { error: { code: "ambiguous_tab", message: `Tab ${tabId} was reported by multiple Chrome profiles. Open a new tab in the intended profile.` } };
    }
    if (owner !== undefined) {
      if (!this.profiles.has(owner) || (params?.profile !== undefined && params.profile !== owner)) {
        return { error: { code: "unknown_profile", message: `Tab ${tabId} belongs to Chrome profile "${owner}". Check browser_status before continuing.` } };
      }
      return { label: owner };
    }
    if (typeof params?.profile === "string") {
      if (this.profiles.has(params.profile)) return { label: params.profile };
      return { error: { code: "unknown_profile", message: `Chrome profile "${params.profile}" is not connected. Connected: ${connected.join(", ")}.` } };
    }
    if (connected.length === 1) return { label: connected[0] };
    if (tabId !== undefined) {
      return { error: { code: "unknown_tab", message: `It is not known here which Chrome profile tab ${tabId} is in. List the tabs again (browser_tabs) and use an id from there.` } };
    }
    return {
      error: {
        code: "which_profile",
        message: `Several Chrome profiles are connected: ${connected.join(", ")}. Unless the user already said which one to use, ask them; then pass it as profile.`,
      },
    };
  }

  private onExtensionEvent(msg: EventMessage): void {
    if (msg.event === "frame") return this.onFrame(msg);
    if (msg.event === "log") return log("live view:", String((msg.data as { text?: unknown })?.text ?? "").slice(0, 300));
    for (const relay of this.relays) relay.onEvent(msg);
  }

  // ---- Live stream (/control/stream) -------------------------------------------------------
  // Chrome pushes frames; each viewer gets the newest one once it has confirmed the previous.
  // A slow phone or relay therefore drops frames; nothing ever queues.

  private viewers = new Set<Viewer>();
  /** The layout last asked for each watched tab, to log only its changes. */
  private leasedLayout = new Map<string, string>();
  private leaseTimer: NodeJS.Timeout | null = null;

  private onViewer(ws: WebSocket): void {
    const v: Viewer = { ws, key: "", tabId: 0, maxWidth: 960, busy: false, busySince: 0, meta: "", sent: 0, dropped: 0, since: 0 };
    this.viewers.add(v);
    this.leaseTimer ??= setInterval(() => void this.leaseAll(), 1_500).unref();
    ws.on("message", (raw, isBinary) => {
      if (isBinary) return;
      let m: { type?: string; session?: string; tabId?: number; maxWidth?: number; phone?: { width?: unknown; height?: unknown; dpr?: unknown } };
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (m?.type === "ack") {
        v.busy = false;
        return this.flush(v);
      }
      if (m?.type !== "view") return;
      const info = this.activeSessions.get(String(m.session));
      if (!info) return void ws.send(JSON.stringify({ type: "error", error: "That thread has no tabs any more." }));
      const before = v.key;
      Object.assign(v, { info, tabId: Number(m.tabId), key: `${info.id}|${Number(m.tabId)}`, maxWidth: Number(m.maxWidth) || 960, next: undefined, meta: "", since: Date.now() });
      v.phone = m.phone ? { width: Number(m.phone.width), height: Number(m.phone.height), dpr: Number(m.phone.dpr) } : undefined;
      if (before && before !== v.key) void this.lease(before);
      void this.lease(v.key);
    });
    ws.on("close", () => {
      this.viewers.delete(v);
      // The last viewer of a tab: stop its stream now and not after the idle time.
      if (v.key) void this.lease(v.key);
      // Its thread was kept while watched (see releaseGone): the usual grace period starts now.
      if (v.info && !this.watched(v.info.id)) this.scheduleReleaseIfGone(v.info.id);
      if (!this.viewers.size && this.leaseTimer) {
        clearInterval(this.leaseTimer);
        this.leaseTimer = null;
      }
    });
    ws.on("error", () => ws.close());
  }

  private async leaseAll(): Promise<void> {
    for (const key of new Set([...this.viewers].map((v) => v.key).filter(Boolean))) await this.lease(key);
  }

  /** Ask Chrome to keep streaming a tab for its viewers (or to stop: nobody is left). */
  private async lease(key: string): Promise<void> {
    const mine = [...this.viewers].filter((v) => v.key === key && v.info);
    const tabId = Number(key.slice(key.lastIndexOf("|") + 1));
    if (!mine.length) {
      const info = this.activeSessions.get(key.slice(0, key.lastIndexOf("|")));
      if (info) await this.forward(info, "page.stream", { tabId, stop: true });
      return;
    }
    // No faster than the fastest viewer takes frames: what it got since the last lease, plus
    // room to speed up again. Chrome then does not encode frames nobody can receive.
    const fps = Math.max(...mine.map((v) => (v.dropped ? Math.max(4, Math.ceil(v.sent / 1.5) + 2) : 24)));
    for (const v of mine) v.sent = v.dropped = 0;
    // Watched from a phone: the phone's layout, at the size of the phone that came last (that is
    // the one in someone's hand; an older viewer may be a forgotten tab). A desktop viewer next to
    // it sees that phone-shaped picture: a phone cannot use a shrunken desktop page.
    const phones = mine.filter((v) => v.phone);
    const phone = phones.length ? phones.reduce((a, b) => (b.since > a.since ? b : a)).phone : undefined;
    const layout = phone ? `${phone.width}x${phone.height}` : "window";
    if (this.leasedLayout.get(key) !== layout) {
      this.leasedLayout.set(key, layout);
      log("live view: viewers of", key, "want", layout, mine.map((v) => (v.phone ? `${v.phone.width}x${v.phone.height}` : `${v.maxWidth}w`)).join(", "));
    }
    const r = await this.forward(mine[0].info!, "page.stream", { tabId, maxWidth: Math.max(...mine.map((v) => v.maxWidth)), fps, phone });
    if (r.error) for (const v of mine) if (v.ws.readyState === WebSocket.OPEN) v.ws.send(JSON.stringify({ type: "error", error: r.error.message, code: r.error.code }));
  }

  private onFrame(msg: EventMessage): void {
    const d = msg.data as { tabId: number; jpeg: string; cssWidth: number; cssHeight: number };
    const key = `${msg.sessionId}|${d.tabId}`;
    let jpeg: Buffer | undefined;
    for (const v of this.viewers) {
      if (v.key !== key) continue;
      jpeg ??= Buffer.from(d.jpeg, "base64");
      if (v.next) v.dropped++;
      v.next = jpeg;
      v.nextMeta = JSON.stringify({ type: "meta", cssWidth: d.cssWidth, cssHeight: d.cssHeight });
      this.flush(v);
    }
  }

  /** Send the viewer its newest frame, unless it is still busy with the previous one. */
  private flush(v: Viewer): void {
    if (!v.next || v.ws.readyState !== WebSocket.OPEN) return;
    // An ack can get lost; after 2s the viewer is assumed ready again.
    if (v.busy && Date.now() - v.busySince < 2_000) return;
    if (v.ws.bufferedAmount > 512 * 1024) return;
    if (v.nextMeta && v.nextMeta !== v.meta) v.ws.send((v.meta = v.nextMeta));
    v.ws.send(v.next, { binary: true });
    v.next = undefined;
    v.busy = true;
    v.busySince = Date.now();
    v.sent++;
  }

  /** The extension asks something of the daemon (see EXTENSION_ASKS). */
  private async onExtensionRequest(msg: RequestMessage): Promise<ResponseMessage> {
    const fail = (message: string, code: string): ResponseMessage => ({ type: "response", id: msg.id, error: { message, code } });
    if (msg.method !== "thread.send") return fail(`Unknown request ${msg.method}`, "unknown_method");
    const id = typeof msg.session?.id === "string" ? msg.session.id : "";
    const info = this.activeSessions.get(id) ?? msg.session;
    const message = String(msg.params?.message ?? "").slice(0, 4_000);
    // Only threads the MCP server found in T3 Code have a link; anything else has no thread to post to.
    if (!info?.link) return fail("This agent is not running in a T3 Code thread, so the note cannot be sent there. Tell the agent in its chat.", "not_t3");
    // Never a path from a client or the extension: only T3 Code's own CLI on this machine.
    const cli = localT3Cli();
    if (!cli) return fail("T3 Code's `t3` command was not found on this computer. Tell the agent in its chat.", "no_t3");
    const started = Date.now();
    const r = await sendToThread(cli, info.threadId ?? id, message);
    this.activity.record(info, "thread.send", {}, r.ok, Date.now() - started);
    if (!r.ok) {
      log("thread.send failed", { session: id, error: r.error });
      return fail(`Could not post to the thread: ${r.error}`, "send_failed");
    }
    return { type: "response", id: msg.id, result: { sent: true } };
  }

  private async waitForExtension(): Promise<boolean> {
    if (this.profiles.size > 0) return true;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.extensionWaiters = this.extensionWaiters.filter((w) => w !== done);
        resolve(false);
      }, EXTENSION_WAIT_MS);
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.extensionWaiters.push(done);
    });
  }

  /** Forward one call to the extension. Used by /client connections and by CDP relays. */
  async call(session: SessionInfo, method: string, params?: Record<string, unknown>): Promise<ResponseMessage> {
    if (method !== "session.release" && method !== "extension.reload") {
      this.activeSessions.set(session.id, session);
      // Activity restarts the grace period. With an MCP connection for the thread this is a
      // no-op; relay-only activity (e.g. agent-browser cleaning up as it closes) re-arms it.
      this.cancelRelease(session.id);
      this.scheduleReleaseIfGone(session.id);
    }
    const started = Date.now();
    const res = await this.forward(session, method, params);
    const ms = Date.now() - started;
    // Forget the thread only once Chrome confirmed the release; otherwise it is retried.
    if (method === "session.release" && !res.error) this.activeSessions.delete(session.id);
    this.stats.record(method, ms, !!res.error);
    this.activity.record(session, method, params, !res.error, ms);
    if (res.error) log("call failed", { method, ms, session: session.id, code: res.error.code, error: String(res.error.message ?? "").slice(0, 200) });
    else if (ms > SLOW_CALL_MS) log("slow call", { method, ms });
    else if (process.env.AGENT_TABS_DEBUG) log("call", { method, ms });
    return res;
  }

  private async forward(session: SessionInfo, method: string, params?: Record<string, unknown>): Promise<ResponseMessage> {
    if (!(await this.waitForExtension())) {
      return {
        type: "response",
        id: 0,
        error: {
          code: "no_extension",
          message:
            "The Agent Tabs Chrome extension is not connected. Ask the user to open Chrome and make sure the " +
            "extension is installed and enabled (run `agent-tabs doctor` for setup steps).",
        },
      };
    }
    if (method === "session.release" && Array.isArray(params?.keepTabIds) && params.keepTabIds.some(id => this.tabProfile.get(id) === null)) {
      return { type: "response", id: 0, error: { code: "ambiguous_tab", message: "Two profiles reported the same tab ID. Use closeTabs=false to keep both." } };
    }
    if (ALL_PROFILES.has(method) && typeof params?.profile !== "string") {
      const answers = await Promise.all([...this.profiles.keys()].map((label) => this.send(label, session, method, params)));
      const answered = answers.filter((a) => !a.error);
      const failed = answers.find(a => a.error);
      if (failed && (method !== "session.handback" || !answered.length)) return failed;
      if (method === "status" && answered.length > 1) {
        const states = answered.map(a => a.result as ProfileStatus);
        const current = states.find(s => s.session?.handback) ?? states.find(s => s.tabs?.length) ?? states[0];
        return { type: "response", id: 0, result: {
          ...current, tabs: states.flatMap(s => s.tabs ?? []), windows: states.flatMap(s => s.windows ?? []),
        } };
      }
      if (method === "session.release" && answered.length > 1) {
        const kept = answered.reduce((n, a) => n + ((a.result as { kept?: number }).kept ?? 0), 0);
        return { type: "response", id: 0, result: { released: true, kept } };
      }
      if (method === "tabs.list") return { type: "response", id: 0, result: answered.flatMap((a) => a.result as TabInfo[]) };
      return answered[0];
    }
    const to = this.profileFor(params);
    if ("error" in to) return { type: "response", id: 0, error: to.error };
    return this.send(to.label, session, method, params);
  }

  /** One request to one profile's extension, answered or timed out. */
  private send(label: string, session: SessionInfo, method: string, params?: Record<string, unknown>): Promise<ResponseMessage> {
    const id = this.nextId++;
    const msg: RequestMessage = { type: "request", id, session, method, params };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // The extension bounds its own waits well below this, so reaching it means Chrome
        // itself stopped answering (or an old extension build is still loaded).
        resolve({ type: "response", id, error: { message: `Timed out waiting for Chrome (${method})`, code: "timeout" } });
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, timer, profile: label, method });
      this.profiles.get(label)!.ws.send(JSON.stringify(msg));
    });
  }

  private onClient(ws: WebSocket): void {
    this.clients.add(ws);
    this.bumpIdle();
    ws.on("message", async (raw) => {
      let msg: WireMessage;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }
      if (msg.type !== "request" || typeof msg.session?.id !== "string") return;
      if (msg.method === "page.upload" && Array.isArray(msg.params?.inlineFiles)) {
        // A remote agent sent file contents: put them on this machine, where Chrome can read them.
        try {
          const { inlineFiles, ...rest } = msg.params as { inlineFiles: InlineFile[] };
          msg.params = { ...rest, files: materializeUploads(inlineFiles) };
        } catch (err) {
          ws.send(JSON.stringify({ type: "response", id: msg.id, error: { message: String((err as Error).message ?? err), code: "upload_failed" } } satisfies ResponseMessage));
          return;
        }
      }
      this.connectionSession.set(ws, msg.session.id);
      this.cancelRelease(msg.session.id);
      if (msg.method === "control.link") {
        // A one-time sign-in path; the client puts its own way of reaching the daemon in front.
        const code = this.signInCodes.issue();
        ws.send(JSON.stringify({ type: "response", id: msg.id, result: { path: `/control?code=${code}`, expiresInMinutes: SIGN_IN_TTL_MS / 60_000 } } satisfies ResponseMessage));
        return;
      }
      if (msg.method === "daemon.status") {
        ws.send(
          JSON.stringify({
            type: "response",
            id: msg.id,
            result: {
              version: VERSION,
              port: this.port,
              extensionConnected: this.profiles.size > 0,
              extension: this.extensionInfo(),
              profiles: [...this.profiles.keys()],
              refusedProfiles: [...this.refusedProfiles],
              cdpUrl: `ws://127.0.0.1:${this.port}/cdp/${encodeURIComponent(msg.session.id)}?token=${this.token}`,
              stats: this.stats.summary(),
            },
          } satisfies ResponseMessage),
        );
        return;
      }
      const res = await this.call(msg.session, msg.method, msg.params);
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ...res, id: msg.id }));
    });
    ws.on("close", () => {
      this.clients.delete(ws);
      this.connectionGone(ws);
      this.bumpIdle();
    });
  }

  private onCdp(ws: WebSocket, sessionId: string): void {
    const relay = new CdpRelay(ws, this.activeSessions.get(sessionId) ?? { id: sessionId, title: sessionId }, this, log);
    this.relays.add(relay);
    this.bumpIdle();
    ws.on("close", () => {
      this.relays.delete(relay);
      relay.dispose();
      this.bumpIdle();
    });
  }

  // ---- Releasing a thread's tabs when the thread is gone ------------------------------------
  // The MCP server exits when its agent session ends (or T3 Code restarts it). If nothing for
  // that thread reconnects for a while, the agent is not coming back for its tabs: detach the
  // debugger and overlay and leave the tabs in a collapsed group for the user.

  private connectionGone(conn: WebSocket): void {
    const id = this.connectionSession.get(conn);
    this.connectionSession.delete(conn);
    if (!id) return;
    // Worth a line: a thread whose tabs are later handed back "because it went away" starts here.
    if (this.activeSessions.has(id) && ![...this.connectionSession.values()].includes(id)) log("the last connection of a thread closed", { session: id });
    this.scheduleReleaseIfGone(id);
  }

  private scheduleReleaseIfGone(id: string): void {
    if (!this.activeSessions.has(id) || this.releaseTimers.has(id) || [...this.connectionSession.values()].includes(id)) return;
    const timer = setTimeout(() => void this.releaseGone(id).catch((e) => log("release failed", String(e))), RELEASE_AFTER_MS);
    timer.unref();
    this.releaseTimers.set(id, timer);
  }

  private cancelRelease(id: string): void {
    const t = this.releaseTimers.get(id);
    if (t) clearTimeout(t);
    this.releaseTimers.delete(id);
  }

  /** Someone is watching one of the thread's tabs on the control page. */
  private watched(id: string): boolean {
    return [...this.viewers].some((v) => v.info?.id === id);
  }

  private async releaseGone(id: string): Promise<void> {
    this.releaseTimers.delete(id);
    const session = this.activeSessions.get(id);
    if (!session || [...this.connectionSession.values()].includes(id)) return;
    // In T3 Code the agent's process (and its MCP server) ends with each turn, so "no connection"
    // is normal between turns. While the user watches the thread's tab, it stays the thread's:
    // try again once they stop watching (see onViewer).
    if (this.watched(id)) return;
    if (this.profiles.size === 0) return; // retried when Chrome says hello
    const res = await this.call(session, "session.release", { closeTabs: false, keepGroup: true });
    log("released the tabs of a thread that went away", { session: id, result: res.result, error: res.error?.message });
  }

  private bumpIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    // A remote agent cannot start a daemon on this machine, so never quit when it may need one.
    if (this.clients.size || this.relays.size || this.remoteConfigured) return;
    this.idleTimer = setTimeout(() => {
      log("no clients for a while, exiting");
      process.exit(0);
    }, IDLE_EXIT_MS);
    this.idleTimer.unref();
  }
}

export async function runDaemon(): Promise<void> {
  // Last line of defence: a bug in one request handler must not take every agent's browser down.
  process.on("unhandledRejection", (err) => log("unhandled rejection", String((err as Error)?.stack ?? err)));
  process.on("uncaughtException", (err) => log("uncaught exception", String(err?.stack ?? err)));
  const daemon = new Daemon();
  try {
    await daemon.start();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") {
      log("port in use; another daemon is probably running");
      process.exit(0);
    }
    throw err;
  }
}

/** The path of a request URL, or undefined for one that does not parse (e.g. "//"). */
function parsePath(url: string | undefined): string | undefined {
  try {
    return new URL(url ?? "/", "http://127.0.0.1").pathname;
  } catch {
    return undefined;
  }
}

/** A small JSON request body (control page actions); anything large or malformed is {}. */
function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (d) => {
      body += d;
      if (body.length > 10_000) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
    req.on("close", () => resolve({}));
  });
}

/** One phone (or browser) watching a tab over /control/stream. */
interface Viewer {
  ws: WebSocket;
  info?: SessionInfo;
  key: string;
  tabId: number;
  maxWidth: number;
  phone?: { width: number; height: number; dpr: number };
  busy: boolean;
  busySince: number;
  next?: Buffer;
  nextMeta?: string;
  meta: string;
  sent: number;
  dropped: number;
  /** When it last said what it wants to see: the newest viewer's screen decides the layout. */
  since: number;
}
