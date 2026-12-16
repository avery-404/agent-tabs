// A browser-level CDP endpoint backed by chrome.debugger, so CDP clients such as
// `agent-browser connect` (or Playwright's connectOverCDP) can drive the user's real Chrome.
//
// chrome.debugger only attaches to individual tabs, so the browser-level Target domain is
// emulated here and scoped to one agent thread's tab group. Everything sent on a page
// session is forwarded verbatim to that tab.

import type { WebSocket } from "ws";
import type { EventMessage, ResponseMessage, SessionInfo, TabInfo } from "./protocol.js";

interface Caller {
  call(session: SessionInfo, method: string, params?: Record<string, unknown>): Promise<ResponseMessage>;
}

interface CdpRequest {
  id: number;
  method: string;
  params?: Record<string, any>;
  sessionId?: string;
}

interface Route {
  tabId: number;
  /** Chrome's own child session (iframes, workers) when the client attached through a page. */
  childSessionId?: string;
}

const targetIdFor = (tabId: number) => `atab-${tabId}`;
const tabIdFor = (targetId: string) => {
  const m = /^atab-(\d+)$/.exec(targetId);
  return m ? Number(m[1]) : undefined;
};

export class CdpRelay {
  private discover = false;
  private autoAttach = false;
  /** CDP sessionId -> route. Page sessions are ours; child sessions are Chrome's. */
  private sessions = new Map<string, Route>();
  /** A tab's page sessions, oldest first. chrome.debugger has one attachment per tab, so they share it. */
  private pageSessions = new Map<number, string[]>();
  private knownTabs = new Map<number, TabInfo>();
  private seq = 0;
  private closed = false;

  constructor(
    private readonly ws: WebSocket,
    private readonly session: SessionInfo,
    private readonly daemon: Caller,
    private readonly log: (...a: unknown[]) => void,
  ) {
    ws.on("message", (raw) => {
      let msg: CdpRequest;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      this.handle(msg).catch((err) => this.reply(msg, undefined, String(err?.message ?? err)));
    });
  }

  dispose(): void {
    this.closed = true;
    for (const tabId of this.pageSessions.keys()) void this.daemon.call(this.session, "cdp.detach", { tabId });
  }

  onExtensionGone(): void {
    this.ws.close(1011, "Chrome extension disconnected");
  }

  private send(obj: unknown): void {
    if (!this.closed && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
  }

  private reply(req: CdpRequest, result?: unknown, error?: string): void {
    const base: Record<string, unknown> = { id: req.id };
    if (req.sessionId) base.sessionId = req.sessionId;
    if (error !== undefined) this.send({ ...base, error: { code: -32000, message: error } });
    else this.send({ ...base, result: result ?? {} });
  }

  private emit(method: string, params: unknown, sessionId?: string): void {
    this.send(sessionId ? { method, params, sessionId } : { method, params });
  }

  private async ext<T = any>(method: string, params?: Record<string, unknown>): Promise<T> {
    const res = await this.daemon.call(this.session, method, params);
    if (res.error) throw new Error(res.error.message);
    return res.result as T;
  }

  private async refreshTabs(): Promise<TabInfo[]> {
    // tabs.list 現在一律只回本 session 自己的分頁（extension 端已強制）。
    const tabs = await this.ext<TabInfo[]>("tabs.list", {});
    this.knownTabs = new Map(tabs.map((t) => [t.tabId, t]));
    return tabs;
  }

  private targetInfo(tab: TabInfo) {
    return {
      targetId: targetIdFor(tab.tabId),
      type: "page",
      title: tab.title,
      url: tab.url,
      attached: this.pageSessions.has(tab.tabId),
      canAccessOpener: false,
      browserContextId: "agent-tabs-default",
    };
  }

  /** The tab's page session. `another` opens one more on the same page, as Lighthouse does next to Puppeteer's own. */
  private async attachTab(tabId: number, another = false): Promise<string> {
    const existing = this.pageSessions.get(tabId);
    if (existing && !another) return existing[0];
    await this.ext("cdp.attach", { tabId });
    const sessionId = `ats-${tabId}-${++this.seq}`;
    this.sessions.set(sessionId, { tabId });
    this.pageSessions.set(tabId, [...(this.pageSessions.get(tabId) ?? []), sessionId]);
    const tab = this.knownTabs.get(tabId) ?? (await this.refreshTabs()).find((t) => t.tabId === tabId);
    this.emit("Target.attachedToTarget", {
      sessionId,
      targetInfo: tab ? { ...this.targetInfo(tab), attached: true } : { targetId: targetIdFor(tabId), type: "page", title: "", url: "", attached: true },
      waitingForDebugger: false,
    });
    return sessionId;
  }

  private detachTab(tabId: number, reason?: string): void {
    const sessionIds = this.pageSessions.get(tabId);
    if (!sessionIds) return;
    this.pageSessions.delete(tabId);
    for (const [sid, r] of this.sessions) if (r.tabId === tabId) this.sessions.delete(sid);
    for (const sessionId of sessionIds) this.emit("Target.detachedFromTarget", { sessionId, targetId: targetIdFor(tabId), reason });
  }

  /** One session lets go of its page; the tab's other sessions carry on. */
  private detachSession(sessionId: string, tabId: number): void {
    const others = (this.pageSessions.get(tabId) ?? []).filter((s) => s !== sessionId);
    if (others.length === 0) return this.detachTab(tabId);
    this.pageSessions.set(tabId, others);
    this.sessions.delete(sessionId);
    this.emit("Target.detachedFromTarget", { sessionId, targetId: targetIdFor(tabId) });
  }

  private async handle(req: CdpRequest): Promise<void> {
    // chrome.debugger attaches to tabs, which have no Browser domain. Clients ask for it on a page
    // session too (Lighthouse: Browser.getVersion), so those are answered below like browser-level calls.
    if (req.sessionId && !req.method.startsWith("Browser.")) {
      const route = this.sessions.get(req.sessionId);
      if (!route) return this.reply(req, undefined, `No session with given id ${req.sessionId}`);
      const result = await this.ext("cdp.send", {
        tabId: route.tabId,
        method: req.method,
        params: req.params ?? {},
        childSessionId: route.childSessionId,
      });
      return this.reply(req, result);
    }

    const p = req.params ?? {};
    switch (req.method) {
      case "Browser.getVersion": {
        const status = await this.ext<{ userAgent?: string }>("status");
        const ua = status.userAgent ?? "";
        const product = /Chrome\/[\d.]+/.exec(ua)?.[0] ?? "Chrome";
        return this.reply(req, { protocolVersion: "1.3", product, revision: "", userAgent: ua, jsVersion: "" });
      }
      case "Target.setDiscoverTargets": {
        this.discover = !!p.discover;
        if (this.discover) for (const t of await this.refreshTabs()) this.emit("Target.targetCreated", { targetInfo: this.targetInfo(t) });
        return this.reply(req, {});
      }
      case "Target.getTargets":
        return this.reply(req, { targetInfos: (await this.refreshTabs()).map((t) => this.targetInfo(t)) });
      case "Target.getTargetInfo": {
        const tabId = p.targetId ? tabIdFor(p.targetId) : undefined;
        if (tabId === undefined) {
          return this.reply(req, { targetInfo: { targetId: "agent-tabs", type: "browser", title: "", url: "", attached: true, canAccessOpener: false } });
        }
        const tab = (await this.refreshTabs()).find((t) => t.tabId === tabId);
        return tab ? this.reply(req, { targetInfo: this.targetInfo(tab) }) : this.reply(req, undefined, "No target with given id found");
      }
      case "Target.attachToTarget": {
        const tabId = tabIdFor(String(p.targetId));
        if (tabId === undefined) return this.reply(req, undefined, "No target with given id found");
        return this.reply(req, { sessionId: await this.attachTab(tabId, true) });
      }
      case "Target.detachFromTarget": {
        const route = p.sessionId ? this.sessions.get(p.sessionId) : undefined;
        if (route && !route.childSessionId) this.detachSession(p.sessionId, route.tabId);
        return this.reply(req, {});
      }
      case "Target.setAutoAttach": {
        this.autoAttach = !!p.autoAttach;
        // Puppeteer enumerates existing pages as soon as setAutoAttach resolves.
        if (this.autoAttach) for (const t of await this.refreshTabs()) await this.attachTab(t.tabId).catch((e) => this.log("auto-attach failed", String(e)));
        return this.reply(req, {});
      }
      case "Target.createTarget": {
        const tab = await this.ext<TabInfo>("tabs.open", { url: p.url || "about:blank", active: p.background === false });
        this.knownTabs.set(tab.tabId, tab);
        this.reply(req, { targetId: targetIdFor(tab.tabId) });
        if (this.discover) this.emit("Target.targetCreated", { targetInfo: this.targetInfo(tab) });
        if (this.autoAttach) await this.attachTab(tab.tabId);
        return;
      }
      case "Target.closeTarget": {
        const tabId = tabIdFor(String(p.targetId));
        if (tabId === undefined) return this.reply(req, undefined, "No target with given id found");
        await this.ext("tabs.close", { tabId });
        return this.reply(req, { success: true });
      }
      case "Target.activateTarget":
        return this.reply(req, {});
      case "Target.getBrowserContexts":
        return this.reply(req, { browserContextIds: [] });
      case "Target.createBrowserContext":
      case "Target.disposeBrowserContext":
        return this.reply(req, undefined, "Separate browser contexts are not available in the user's browser. Use the isolated browser for that.");
      case "Browser.getWindowForTarget":
        return this.reply(req, { windowId: 1, bounds: { left: 0, top: 0, width: 1280, height: 800, windowState: "normal" } });
      case "Browser.close":
        // Never close the user's own browser on behalf of an automation client.
        return this.reply(req, {});
      default:
        this.log("cdp relay: no-op browser method", req.method);
        return this.reply(req, {});
    }
  }

  onEvent(msg: EventMessage): void {
    if (msg.sessionId !== this.session.id) return;
    const data = (msg.data ?? {}) as Record<string, any>;
    switch (msg.event) {
      case "cdp": {
        const pages = this.pageSessions.get(data.tabId);
        if (!pages) return;
        // Track Chrome's child sessions (OOPIFs, workers) so the client can talk to them.
        if (data.method === "Target.attachedToTarget" && data.params?.sessionId) {
          this.sessions.set(data.params.sessionId, { tabId: data.tabId, childSessionId: data.params.sessionId });
        } else if (data.method === "Target.detachedFromTarget" && data.params?.sessionId) {
          this.sessions.delete(data.params.sessionId);
        }
        if (data.childSessionId) return this.emit(data.method, data.params, data.childSessionId);
        // Chrome reports a tab's child targets (iframes, workers) once: they go to the oldest session only.
        for (const sessionId of data.method.startsWith("Target.") ? pages.slice(0, 1) : pages) this.emit(data.method, data.params, sessionId);
        return;
      }
      case "tab.created":
        void (async () => {
          const tab = (await this.refreshTabs()).find((t) => t.tabId === data.tabId);
          if (!tab) return;
          if (this.discover) this.emit("Target.targetCreated", { targetInfo: this.targetInfo(tab) });
          if (this.autoAttach) await this.attachTab(tab.tabId).catch(() => {});
        })();
        return;
      case "tab.removed":
        this.detachTab(data.tabId, "target_closed");
        this.knownTabs.delete(data.tabId);
        if (this.discover) this.emit("Target.targetDestroyed", { targetId: targetIdFor(data.tabId) });
        return;
      case "cdp.detached":
        this.detachTab(data.tabId, data.reason);
        return;
      case "interrupted":
        for (const tabId of [...this.pageSessions.keys()]) this.detachTab(tabId, "interrupted_by_user");
        return;
    }
  }
}
