// The control page: what each agent thread is doing in the user's Chrome, with Stop, from any
// device that can reach the daemon (this machine, the T3 Code mobile app through T3 Code's
// localhost tunnel, or a phone over Tailscale). Served by the daemon at /control; signed in once
// with a one-time link (or the daemon token), then an HttpOnly cookie.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { SessionInfo } from "./protocol.js";

// ---- What happened, in words safe to show on a page ------------------------------------------

export interface ActivityEntry {
  at: number;
  text: string;
  ok: boolean;
  ms: number;
}

/** A URL without query or fragment: those often carry tokens or personal data. */
function where(url: unknown): string {
  try {
    const u = new URL(String(url));
    return u.origin + (u.pathname === "/" ? "" : u.pathname);
  } catch {
    return String(url ?? "").split(/[?#]/)[0].slice(0, 120);
  }
}

/**
 * One line per action the agent took, or undefined for reads that would only add noise.
 * Never includes typed text, eval code, file paths or URL queries.
 */
export function describeCall(method: string, p: Record<string, unknown> = {}): string | undefined {
  const n = (v: unknown) => (Array.isArray(v) ? v.length : v === undefined ? 0 : 1);
  switch (method) {
    case "tabs.open":
      return `opened ${where(p.url)}`;
    case "tabs.navigate":
      return p.action && p.action !== "goto" ? `went ${p.action}` : `went to ${where(p.url)}`;
    case "tabs.claim":
      return "took over one of your tabs";
    case "tabs.close":
      return "closed a tab";
    case "page.click":
      return `clicked ${p.ref ?? "a point"}`;
    case "page.type":
      return `typed ${String(p.text ?? "").length} characters${p.submit ? " and pressed Enter" : ""}`;
    case "page.press":
      return `pressed ${(Array.isArray(p.keys) ? p.keys : [p.keys]).map(String).join(" ").slice(0, 60)}`;
    case "page.select":
      return `chose ${n(p.values)} option(s)`;
    case "page.hover":
      return `hovered ${p.ref ?? ""}`.trim();
    case "page.scroll":
      return `scrolled ${p.direction ?? "to an element"}`;
    case "page.screenshot":
      return "took a screenshot";
    case "page.snapshot":
      return "read the page";
    case "page.read":
      return "read the page text";
    case "page.eval":
      return "ran a script on the page";
    case "page.wait":
      return "waited";
    case "page.upload":
      return `uploaded ${n(p.files) || n(p.inlineFiles)} file(s)`;
    case "page.dialog":
      return p.accept ? "accepted a dialog" : "dismissed a dialog";
    case "session.release":
      return "finished and handed the tabs back";
    case "session.stop":
      return p.from === "phone" ? "you took over from the control page" : "stopped from the control page";
    case "session.handover":
      return "handed you a tab";
    case "thread.send":
      return "you handed the tab back";
    case "cdp.send":
      return `agent-browser: ${String(p.method ?? "")}`;
    default:
      return undefined;
  }
}

const PER_THREAD = 40;
const THREADS = 20;

export class ActivityLog {
  private threads = new Map<string, { info: SessionInfo; entries: ActivityEntry[]; last: number }>();

  record(info: SessionInfo, method: string, params: Record<string, unknown> | undefined, ok: boolean, ms: number, at = Date.now()): void {
    const text = describeCall(method, params);
    if (!text) return;
    let t = this.threads.get(info.id);
    if (!t) {
      if (this.threads.size >= THREADS) {
        const oldest = [...this.threads].sort((a, b) => a[1].last - b[1].last)[0];
        this.threads.delete(oldest[0]);
      }
      this.threads.set(info.id, (t = { info, entries: [], last: at }));
    }
    // Relay calls carry the id as the title; keep the better name.
    if (info.title && info.title !== info.id) t.info = { ...t.info, ...info };
    t.last = at;
    t.entries.unshift({ at, text, ok, ms });
    if (t.entries.length > PER_THREAD) t.entries.length = PER_THREAD;
  }

  threadsByRecency(): Array<{ info: SessionInfo; entries: ActivityEntry[]; last: number }> {
    return [...this.threads.values()].sort((a, b) => b.last - a.last);
  }
}

// ---- Auth -------------------------------------------------------------------------------------

export const CONTROL_COOKIE = "t3b_control";

/** Cookie value derived from the token, so it survives daemon restarts but not a new token. */
export function controlCookieValue(token: string): string {
  return createHash("sha256").update(`agent-tabs control:${token}`).digest("hex");
}

export function sameSecret(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

export const SIGN_IN_TTL_MS = 15 * 60_000;
const MAX_SIGN_IN_CODES = 20;

/**
 * One-time sign-in codes for the control page. A link carrying one can sit in a T3 Code thread
 * (and be tapped on the phone) without exposing the daemon token: it signs in once, then expires.
 */
export class SignInCodes {
  private codes = new Map<string, number>();

  constructor(private readonly ttlMs = SIGN_IN_TTL_MS) {}

  issue(now = Date.now()): string {
    this.prune(now);
    // The oldest codes give way first; nobody is waiting on twenty links at once.
    while (this.codes.size >= MAX_SIGN_IN_CODES) this.codes.delete(this.codes.keys().next().value as string);
    const code = randomBytes(18).toString("base64url");
    this.codes.set(code, now + this.ttlMs);
    return code;
  }

  /** True once per code, and only before it expires. */
  redeem(code: string | null | undefined, now = Date.now()): boolean {
    this.prune(now);
    if (!code || !this.codes.has(code)) return false;
    this.codes.delete(code);
    return true;
  }

  private prune(now: number): void {
    for (const [code, until] of this.codes) if (until <= now) this.codes.delete(code);
  }
}

/** What a visitor without the cookie sees: how to get in, not a bare 401. */
export function signInPage(problem?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Agent Tabs</title>
<link rel="stylesheet" href="/control/app.css">
</head>
<body>
<header><strong>Agent Tabs</strong></header>
<main><div class="thread">
${problem ? `<p><strong>${problem}</strong></p>` : ""}<p>To open this page, ask the agent in any T3 Code thread for <em>a link to the browser control page</em>, then tap it. That works on your phone too, in the T3 Code app.</p>
<p class="muted">Or run <code>agent-tabs control</code> on the computer with Chrome. Each link signs in once and works for 15 minutes; after that this device stays signed in for 30 days.</p>
</div></main>
</body>
</html>`;
}

// ---- The page -------------------------------------------------------------------------------------

// The control page is the agent's tab itself, edge to edge, with nothing else: a live view of the
// real Chrome tab, framed in purple while the agent has it. A tap acts in the real tab and takes
// it over (like Esc); a tap in a text field brings up the phone's keyboard. Handing the tab back
// is the tab's own "Your turn" card, which is part of the picture.
export const CONTROL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<title>Agent Tabs</title>
<link rel="stylesheet" href="/control/app.css">
</head>
<body class="live">
<div id="view"><canvas id="screen" role="img" aria-label="The agent's tab in your Chrome" hidden></canvas></div>
<div id="frame" hidden></div>
<button id="stop-all" type="button" hidden>Stop all</button>
<select id="pick" aria-label="Which tab to show" hidden></select>
<div id="msg" hidden></div>
<input id="kbd" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="go" aria-label="Type into the page">
<script src="/control/app.js"></script>
</body>
</html>`;

export const CONTROL_CSS = `:root{color-scheme:light dark;--bg:#fff;--fg:#18151f;--muted:#6b6578;--line:#e7e3ee;--card:#f7f5fa;--accent:#6d4aff;font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
@media (prefers-color-scheme:dark){:root{--bg:#141219;--fg:#ece9f3;--muted:#9a93a8;--line:#2a2633;--card:#1c1924;--accent:#8b6cff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg)}[hidden]{display:none!important}
header{display:flex;gap:10px;align-items:center;padding:12px 16px;border-bottom:1px solid var(--line)}header strong{flex:1}
main{padding:12px 16px;max-width:760px;margin:0 auto}.thread{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px}.muted{color:var(--muted)}
body.live{position:fixed;inset:0;overflow:hidden;background:#000}
#view{position:absolute;inset:0;overflow:auto;display:flex;scrollbar-width:none}#view::-webkit-scrollbar{display:none}
#screen{margin:auto;display:block;max-width:100%;max-height:100%;touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}
#view.fill #screen{max-width:none;max-height:none;height:100%;width:auto;touch-action:pan-x}
#frame{position:fixed;inset:0;border:3px solid var(--accent);pointer-events:none}
#stop-all{position:fixed;top:max(8px,env(safe-area-inset-top));left:8px;background:#a32030;color:white;border:0;border-radius:16px;padding:7px 12px;cursor:pointer}
#pick{position:fixed;top:max(8px,env(safe-area-inset-top));right:8px;max-width:70%;font:inherit;font-size:13px;padding:4px 8px;border-radius:999px;border:1px solid #2a2633;background:rgba(20,18,25,.85);color:#ece9f3}
#msg{position:fixed;left:50%;bottom:max(16px,env(safe-area-inset-bottom));transform:translateX(-50%);max-width:90%;background:rgba(20,18,25,.92);color:#ece9f3;padding:6px 12px;border-radius:999px;font-size:13px;text-align:center}
#kbd{position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0;font-size:16px;border:0;padding:0}`;

export const CONTROL_JS = `(() => {
  const $ = (s) => document.querySelector(s);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const post = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-agent-tabs": "1" }, body: JSON.stringify(body) }).then((r) => r.json());
  const UNREACHABLE = { error: "Could not reach Agent Tabs on your computer." };
  const view = $("#view"), img = $("#screen"), msg = $("#msg"), pick = $("#pick"), frameEl = $("#frame"), kbd = $("#kbd");

  const stopAll = $("#stop-all");
  let running = [];
  stopAll.onclick = async () => {
    const targets = running;
    stopAll.disabled = true;
    try {
      const result = await post("/control/stop", {});
      const missed = targets.filter((t) => !result.stopped?.includes(t.id));
      if (missed.length || result.error) {
        alert("Could not stop " + missed.map((t) => "“" + t.title + "”").join(", ") + ". " + (result.error || ""));
      }
    } catch {
      alert(UNREACHABLE.error);
    } finally {
      stopAll.disabled = false;
      refresh();
    }
  };

  let cur = null; // { session, tabId }
  let frame = null; // the last frame: { cssWidth, cssHeight, ... }
  const keyOf = (c) => (c ? c.session + "|" + c.tabId : "");
  const parse = (v) => { const i = v.lastIndexOf("|"); return { session: v.slice(0, i), tabId: Number(v.slice(i + 1)) }; };
  const say = (text) => { msg.textContent = text || ""; msg.hidden = !text; };
  /** An error from the computer, in words for the person holding the phone. */
  function trouble(r) {
    // The agent let go of the tab (it finished, or the thread ended): show what is left instead.
    if (r.code === "not_owned" || r.code === "tab_closed") { say("The agent no longer has this tab."); cur = null; refresh(); return; }
    say(r.error);
  }

  // ---- Which tab, and who has it (purple frame: the agent) -------------------------------------------
  async function refresh() {
    let state;
    try { state = await (await fetch("/control/state")).json(); } catch { say("Could not reach Agent Tabs on your computer."); return; }
    if (state.error) { location.reload(); return; }
    const threads = state.threads.filter((t) => t.tabs.length);
    running = threads;
    stopAll.hidden = !threads.length;
    const options = threads.flatMap((t) => t.tabs.map((tab) => ({ value: t.id + "|" + tab.tabId, label: tab.title || tab.url })));
    if (!options.some((o) => o.value === keyOf(cur))) {
      cur = options.length ? parse(options[0].value) : null;
      frame = null;
      img.hidden = true;
    }
    const sig = JSON.stringify(options);
    if (pick.dataset.sig !== sig) { pick.dataset.sig = sig; pick.replaceChildren(...options.map((o) => new Option(o.label, o.value))); }
    pick.value = keyOf(cur);
    pick.hidden = options.length < 2;
    const t = threads.find((x) => cur && x.id === cur.session);
    frameEl.hidden = !t || !!t.yourTurn;
    if (!state.extensionConnected) say("Chrome is not connected to Agent Tabs.");
    else if (!cur) say("No agent is using your Chrome right now.");
    else if (msg.textContent.startsWith("No agent") || msg.textContent.startsWith("Chrome is not")) say("");
    loop();
  }
  pick.onchange = () => { cur = parse(pick.value); frame = null; img.hidden = true; refresh(); };

  // ---- The live view: one frame at a time, as fast as the computer answers -------------------------
  // A tab much wider than the screen fills its height and opens on its middle (pan sideways);
  // otherwise it fits whole.
  let fill = false, centered = "";
  function layout() {
    if (!frame) return;
    const wide = frame.cssWidth / frame.cssHeight > (view.clientWidth / view.clientHeight) * 1.6;
    if (wide !== fill) { fill = wide; view.className = fill ? "fill" : "fit"; centered = ""; }
  }
  // Frames are drawn on a canvas: the old picture stays until the new one is decoded, where
  // swapping an <img> source can show a blank moment between frames.
  const ctx = img.getContext("2d");
  async function paint(blob) {
    const bmp = await createImageBitmap(blob);
    if (img.width !== bmp.width || img.height !== bmp.height) { img.width = bmp.width; img.height = bmp.height; }
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
    img.hidden = false;
    if (fill && centered !== keyOf(cur)) { centered = keyOf(cur); view.scrollLeft = (view.scrollWidth - view.clientWidth) / 2; }
  }
  const fromBase64 = (b64, type) => new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type });
  const wanted = () => {
    const dpr = window.devicePixelRatio || 1;
    if (!fill || !frame) return Math.round(view.clientWidth * dpr);
    return Math.round(view.clientHeight * dpr * (frame.cssWidth / frame.cssHeight));
  };

  // On a phone, the tab is laid out at the phone's size, so sites show their mobile layout: this
  // screen's size once it has settled (the app's webview opens wide and is sized a moment later),
  // and not the smaller one while the keyboard is up.
  let phone, sized = "";
  function measure() {
    const w = view.clientWidth, h = view.clientHeight;
    if (w >= 800) { phone = undefined; return; }
    phone = { width: w, height: phone && phone.width === w ? Math.max(phone.height, h) : h, dpr: window.devicePixelRatio || 1 };
  }

  // ---- The live stream: Chrome pushes frames over a WebSocket, as fast as this screen takes them.
  // If it never delivers (a tunnel without WebSockets), the frame-by-frame loop below takes over.
  let ws = null, streamOk = true, sentView = "";
  function tune() {
    if (!ws || ws.readyState !== 1 || !cur) return;
    measure();
    const view = JSON.stringify({ type: "view", session: cur.session, tabId: cur.tabId, maxWidth: Math.min(3840, wanted()), phone });
    if (view !== sentView) ws.send((sentView = view));
  }
  function stream() {
    if (!cur || document.hidden) return;
    if (ws) return tune();
    const s = ws = new WebSocket("ws://" + location.host + "/control/stream");
    let got = 0;
    sentView = "";
    const giveUp = setTimeout(() => { if (!got) s.close(); }, 4000);
    s.onopen = tune;
    s.onmessage = (e) => {
      if (typeof e.data === "string") {
        const m = JSON.parse(e.data);
        if (m.type === "meta") { frame = m; layout(); } else if (m.error) trouble(m);
        return;
      }
      if (!got++) say("");
      // Confirmed once it is on screen: the computer sends the next frame only then.
      const ack = () => { if (s.readyState === 1) s.send('{"type":"ack"}'); };
      paint(e.data).then(ack, ack);
    };
    s.onclose = () => {
      clearTimeout(giveUp);
      if (ws === s) ws = null;
      // Never a frame: fall back to asking frame by frame, and try the stream again later.
      if (!got) { streamOk = false; setTimeout(() => { streamOk = true; }, 30000); }
      loop();
    };
    s.onerror = () => s.close();
  }

  let looping = false, misses = 0;
  async function loop() {
    if (looping) return;
    if (streamOk) return stream();
    looping = true;
    try {
      while (cur && !document.hidden) {
        const size = view.clientWidth + "x" + view.clientHeight;
        if (size !== sized) { sized = size; await sleep(250); continue; }
        measure();
        const c = cur, started = Date.now();
        const r = await post("/control/frame", { session: c.session, tabId: c.tabId, maxWidth: Math.min(3840, wanted()), phone }).catch(() => UNREACHABLE);
        if (keyOf(c) !== keyOf(cur)) continue;
        // One miss (say, the tab was detached by a take-over) is not worth a message.
        if (r.error) { if (++misses > 1 || r.code === "not_owned") trouble(r); await sleep(misses > 1 ? 1500 : 200); continue; }
        if (misses > 1) say("");
        misses = 0;
        frame = r;
        layout();
        await paint(fromBase64(r.data, r.mimeType)).catch(() => {});
        await sleep(Math.max(0, 120 - (Date.now() - started)));
      }
    } finally {
      looping = false;
    }
  }
  document.addEventListener("visibilitychange", () => { if (document.hidden) { if (ws) ws.close(); } else loop(); });
  addEventListener("resize", () => { layout(); tune(); });

  // ---- Driving the real tab: one input at a time, in order ------------------------------------------
  let queue = Promise.resolve();
  function input(body) {
    if (!cur) return Promise.resolve({});
    const c = cur;
    return (queue = queue.then(async () => {
      const r = await post("/control/input", { session: c.session, tabId: c.tabId, ...body }).catch(() => UNREACHABLE);
      if (r.error) say(r.error);
      if (r.tookOver) refresh();
      return r;
    }));
  }
  /** Where on the real tab (CSS pixels) a point on the picture is. */
  const at = (clientX, clientY) => {
    const b = img.getBoundingClientRect();
    return { x: ((clientX - b.left) / b.width) * frame.cssWidth, y: ((clientY - b.top) / b.height) * frame.cssHeight, per: frame.cssHeight / b.height };
  };
  let down = null;
  img.addEventListener("pointerdown", (e) => { down = { x: e.clientX, y: e.clientY, t: Date.now() }; });
  img.addEventListener("pointercancel", () => { down = null; }); // the view is panning sideways
  img.addEventListener("pointerup", async (e) => {
    const d = down;
    down = null;
    if (!d || !frame) return;
    const p = at(d.x, d.y);
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 10 && Date.now() - d.t < 700) {
      const r = await input({ kind: "tap", x: p.x, y: p.y });
      if (r.editable) { kbd.value = typed = ""; kbd.focus(); } else kbd.blur();
      return;
    }
    // A swipe scrolls the page (sideways ones pan the picture when it is wider than the screen).
    scroll(p.x, p.y, fill ? 0 : (d.x - e.clientX) * p.per, (d.y - e.clientY) * p.per);
  });
  // Wheels and drags arrive as dozens of small steps (the T3 Code app sends a drag as wheel
  // events): add them up and scroll the real page at most every 50ms, one input at a time.
  let pending = null;
  function scroll(x, y, dx, dy) {
    if (pending) { pending.dx += dx; pending.dy += dy; return; }
    pending = { x, y, dx, dy };
    setTimeout(() => { const s = pending; pending = null; input({ kind: "scroll", ...s }); }, 50);
  }
  img.addEventListener("wheel", (e) => {
    if (!frame) return;
    e.preventDefault();
    const p = at(e.clientX, e.clientY);
    // Lines or pages instead of pixels (deltaMode 1 or 2): roughly what a browser scrolls for them.
    const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? frame.cssHeight : 1;
    scroll(p.x, p.y, e.deltaX * k, e.deltaY * k);
  }, { passive: false });

  // The phone's keyboard types into a hidden field; what changes there is sent to the tab.
  let typed = "";
  kbd.addEventListener("input", () => {
    const v = kbd.value;
    let i = 0;
    while (i < typed.length && i < v.length && typed[i] === v[i]) i++;
    for (let n = typed.length - i; n > 0; n--) input({ kind: "key", key: "Backspace" });
    if (v.length > i) input({ kind: "text", text: v.slice(i) });
    typed = v;
  });
  kbd.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); input({ kind: "key", key: "Enter" }); kbd.value = typed = ""; }
    else if (e.key === "Backspace" && !kbd.value) input({ kind: "key", key: "Backspace" });
    else if (e.key === "Tab") { e.preventDefault(); input({ kind: "key", key: "Tab" }); }
  });

  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, 2000);
})();`;
