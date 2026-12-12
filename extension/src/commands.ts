// Implementation of every method the daemon can call. Each handler receives the calling
// thread's Session and validated-ish params, and returns JSON (screenshots as base64).

import type { ResponseMessage, SessionInfo, TabInfo } from "../../src/protocol";
import { attach, busyCount, detach, detachIdle, isAttached, markBusy, onBeforeDetach, onCdpEvent, onDocumentReplaced, send } from "./cdp";
import { currentRecording } from "./recording";
import { phoneScreen, type PhoneScreen } from "./phone";
import { parseKey } from "./keys";
import {
  ActionError,
  addTab,
  allSessions,
  assertOwnsTab,
  assertUsableTab,
  assertWebUrl,
  clearHandback,
  dropSession,
  handedBack,
  getSession,
  persist,
  placeForNewTab,
  renameSession,
  sessionForTab,
  setHandback,
  takeInterrupt,
  threadColorHex,
  threadInk,
  unmarkTab,
  type Session,
} from "./sessions";
import { handbackMessage, NOTE_MAX } from "./handback";
import { threadGroupTitle } from "./identity";
import { createQueue } from "./serial";
import { formatAXTree, RefAllocator, type AXNode, type RefTarget } from "./snapshot";
import { isWebUrl, normalizeUrl, notWebPageMessage } from "./urls";

type Params = Record<string, any>;

// ---------------------------------------------------------------------------------------
// Per-tab runtime state (refs, dialogs). Lost on service-worker restart; refs then simply
// need a fresh snapshot, which the error message says.

const refAllocators = new Map<number, RefAllocator>();
// Chrome gives each out-of-process iframe its own debugger session and node IDs.
const childFrames = new Map<number, Map<string, string>>();
onCdpEvent((tab, method, params: any, child) => {
  if (child) return;
  if (method === "Target.attachedToTarget" && params.targetInfo.type === "iframe") {
    if (!childFrames.has(tab)) childFrames.set(tab, new Map());
    childFrames.get(tab)!.set(params.targetInfo.targetId, params.sessionId);
  } else if (method === "Target.detachedFromTarget") {
    for (const [id, session] of childFrames.get(tab) ?? []) {
      if (session === params.sessionId) childFrames.get(tab)?.delete(id);
    }
  }
});
onBeforeDetach(async tab => { childFrames.delete(tab); });

const dialogs = new Map<number, { type: string; message: string; defaultPrompt?: string; url?: string }>();

export function refsFor(tabId: number): RefAllocator {
  let r = refAllocators.get(tabId);
  if (!r) refAllocators.set(tabId, (r = new RefAllocator()));
  return r;
}

export function onTabNavigated(tabId: number): void {
  refAllocators.get(tabId)?.reset();
}
onDocumentReplaced(onTabNavigated);

const dialogWaiters = new Map<number, Set<() => void>>();

export function onDialog(tabId: number, opening: boolean, params?: any): void {
  if (opening) {
    dialogs.set(tabId, { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt, url: params.url });
    const waiters = dialogWaiters.get(tabId);
    dialogWaiters.delete(tabId);
    waiters?.forEach((w) => w());
  } else dialogs.delete(tabId);
}

/**
 * Input that opens alert()/confirm() blocks its CDP call until the dialog closes. Resolve as
 * soon as a dialog appears instead, so the agent sees it and can answer with browser_dialog.
 */
async function unlessDialog<T>(tabId: number, work: Promise<T>): Promise<T | undefined> {
  let remove = () => {};
  const opened = new Promise<undefined>((resolve) => {
    const set = dialogWaiters.get(tabId) ?? new Set();
    const w = () => resolve(undefined);
    set.add(w);
    dialogWaiters.set(tabId, set);
    remove = () => set.delete(w);
  });
  work.catch(() => {}); // a late rejection after the dialog won the race is not an error
  try {
    return await Promise.race([work, opened]);
  } finally {
    remove();
  }
}

export function forgetTab(tabId: number): void {
  childFrames.delete(tabId);
  refAllocators.delete(tabId);
  pointers.delete(tabId);
  dialogs.delete(tabId);
}

// ---------------------------------------------------------------------------------------
// Helpers

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Settle with `work`, or reject after `ms`: no Chrome API call may hang a command. */
async function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  work.catch(() => {}); // a late rejection after the deadline is not an error
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ActionError(`${what} did not finish within ${ms / 1000}s.`, "timeout")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}


function tabInfo(tab: chrome.tabs.Tab, s?: Session): TabInfo {
  return {
    tabId: tab.id!,
    url: tab.pendingUrl || tab.url || "",
    title: tab.title ?? "",
    active: !!tab.active,
    status: tab.status,
    inSession: !!s && s.tabIds.includes(tab.id!),
    windowId: tab.windowId,
  };
}

async function waitForLoad(tabId: number, timeoutMs = 15_000, opening?: string): Promise<void> {
  // A click may not navigate at all. A newly created tab already has a
  // destination, so let Chrome tell us as soon as it finishes loading.
  if (!opening) await sleep(150);
  let done: () => void;
  const loaded = new Promise<void>(resolve => { done = resolve; });
  const check = (tab: chrome.tabs.Tab) => {
    if (tab.status !== "complete" || tab.pendingUrl) return;
    if (opening && opening !== "about:blank" && (!tab.url || tab.url === "about:blank")) return;
    done();
  };
  const updated = (id: number, _change: object, tab: chrome.tabs.Tab) => { if (id === tabId) check(tab); };
  const removed = (id: number) => { if (id === tabId) done(); };
  chrome.tabs.onUpdated.addListener(updated);
  chrome.tabs.onRemoved.addListener(removed);
  try {
    check(await chrome.tabs.get(tabId));
    await withDeadline(loaded, timeoutMs, "Page load");
  } finally {
    chrome.tabs.onUpdated.removeListener(updated);
    chrome.tabs.onRemoved.removeListener(removed);
  }
}

type OverlayFn = "show" | "hide" | "moveTo" | "click" | "activity" | "agentActing" | "yourTurn" | "handedBack";

async function overlay(tabId: number, fn: OverlayFn, ...args: unknown[]): Promise<void> {
  // Chrome runs extension scripts in hidden tabs (background tabs, or the whole window covered
  // by another app) very slowly: 1.5-3s per call measured in Chrome 157, on every agent action.
  // So in hidden tabs nothing here makes the agent wait; syncOverlay() puts the cursor where it
  // belongs when the tab comes into view.
  const visible = await maybeVisible(tabId);
  // The user's turn (and its "sent" confirmation) must reach the page even in a hidden tab.
  const always = fn === "show" || fn === "yourTurn" || fn === "handedBack";
  if (fn === "hide" || (always && !visible)) {
    // Never wait for these in a hidden tab, but always do them: "show" puts the Esc listener in
    // place (the user may look at the tab without any event telling us), "hide" removes a
    // stale overlay. The overlay itself ignores Escape and lets clicks through while hidden.
    void withDeadline(overlayNow(tabId, fn, args), 3_000, "Updating the overlay").catch(() => {});
    return;
  }
  // The cursor, its tag and the click ripple only matter to someone watching.
  if (!visible) return;
  // executeScript waits for the document to become idle, which a slow page (a dev server
  // compiling its first request) may not reach for a long time. The overlay is shown again
  // when the page finishes loading, so give up quickly here.
  await withDeadline(overlayNow(tabId, fn, args), 3_000, "Showing the overlay").catch(() => {});
}

/** Can the user see this tab? Asks the page when we are attached (fast), else Chrome. */
async function maybeVisible(tabId: number): Promise<boolean> {
  if (isAttached(tabId)) return pageVisible(tabId);
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab?.active) return false;
  const win = await chrome.windows.get(tab.windowId).catch(() => undefined);
  return win?.state !== "minimized";
}

/**
 * The tab came into view (the user switched to it, or brought the window back): show the
 * overlay as it should be and put the cursor where the agent last acted.
 */
export async function syncOverlay(tabId: number, s: Session): Promise<void> {
  if (s.handback?.tabId === tabId) return showYourTurn(tabId, s);
  if (!overlayShown.has(tabId) || s.interrupted) return;
  await showOverlay(tabId, s);
  const at = pointers.get(tabId);
  if (at) await overlay(tabId, "moveTo", at.x, at.y, at, null);
}

async function overlayNow(tabId: number, fn: string, args: unknown[]): Promise<void> {
  try {
    if (fn === "show" || fn === "yourTurn") {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["overlay.js"] });
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (f: string, a: unknown[]) => {
        const o = (window as any).__agentTabsOverlay;
        // moveTo returns a promise; executeScript waits for it, so the glide finishes first.
        if (o && typeof o[f] === "function") return o[f](...a);
      },
      args: [fn, args],
    });
  } catch {
    // Overlays are cosmetic; restricted pages and mid-navigation documents just skip them.
  }
}

// ---- The agent's visible cursor ------------------------------------------------------------
// Where the cursor last was in each tab, so after a navigation it continues from there.
const pointers = new Map<number, { x: number; y: number }>();

/** Glide the agent cursor to (x, y) and wait until it arrives (instant in background tabs). */
async function glideTo(tabId: number, x: number, y: number, activity: string | null = null): Promise<void> {
  const from = pointers.get(tabId) ?? null;
  pointers.set(tabId, { x, y });
  await overlay(tabId, "moveTo", x, y, from, activity);
}

async function scrollToRef(tabId: number, target: RefTarget) {
  if (target.frame) await send(tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: target.frame.ownerId });
  await send(tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: target.backendNodeId }, target.frame?.sessionId);
}

/** The element's on-screen centre, without hit-testing (for typing and selecting). */
async function centerOf(tabId: number, target: RefTarget): Promise<{ x: number; y: number } | undefined> {
  try {
    const { quads } = await send<{ quads: number[][] }>(tabId, "DOM.getContentQuads", { backendNodeId: target.backendNodeId }, target.frame?.sessionId);
    const q = quads?.[0];
    if (!q) return undefined;
    return { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 };
  } catch {
    return undefined;
  }
}

/** Tabs where the overlay is (meant to be) showing. */
const overlayShown = new Set<number>();

export async function showOverlay(tabId: number, s: Session): Promise<void> {
  overlayShown.add(tabId);
  await overlay(tabId, "show", overlayLabel(s), !!s.link, threadColorHex(s), s.num ? `Agent #${s.num}` : "Agent", threadInk(s));
}

/**
 * The user has the tab (Esc, Stop, or the agent handed it over): no frame or cursor, just a card
 * with what the agent asked for, a note box and Hand back, and the link to the thread.
 */
export async function showYourTurn(tabId: number, s: Session): Promise<void> {
  overlayShown.delete(tabId);
  await overlay(tabId, "yourTurn", {
    label: `Agent${s.num ? ` #${s.num}` : ""} · ${s.title}`,
    hasLink: !!s.link,
    color: threadColorHex(s),
    ink: threadInk(s),
    ask: s.handback?.ask ?? "",
    // Without a T3 Code thread there is nowhere to post the note.
    canSend: !!s.link,
  });
}

let daemonAsk: ((info: SessionInfo, method: string, params: Record<string, unknown>) => Promise<ResponseMessage>) | undefined;
/** The background registers how to ask the daemon something (through the offscreen socket). */
export function onDaemonAsk(fn: typeof daemonAsk): void {
  daemonAsk = fn;
}

/**
 * Give the tab back to the agent: post the note to its T3 Code thread, then let it carry on
 * (it is not told it was stopped: the note says what to do). Used by the page and the phone.
 */
export async function handBack(s: Session, note: string): Promise<{ sent: true }> {
  const hb = s.handback;
  if (!hb) throw new ActionError("The agent already has this tab back.", "no_handback");
  if (!daemonAsk) throw new ActionError("Agent Tabs is not connected to its bridge.", "no_daemon");
  const tab = await chrome.tabs.get(hb.tabId).catch(() => undefined);
  const message = handbackMessage(hb.tabId, tab?.title, tab?.url, String(note ?? "").slice(0, NOTE_MAX));
  const r = await daemonAsk({ id: s.id, title: s.title, link: s.link, threadId: s.threadId }, "thread.send", { message });
  if (r.error) throw new ActionError(r.error.message, r.error.code);
  await handedBack(s);
  await overlay(hb.tabId, "handedBack", `Sent to agent${s.num ? ` #${s.num}` : ""}. It takes it from here.`);
  return { sent: true };
}

function overlayLabel(s: Session): string {
  return `Agent${s.num ? ` #${s.num}` : ""} is using this tab · ${s.title}`;
}

/** A dialog is open on the tab (keep the debugger attached so its events keep flowing). */
export function hasDialog(tabId: number): boolean {
  return dialogs.has(tabId);
}

let stopHandler: ((s: Session, reason: string, onTab?: number) => Promise<void>) | undefined;
/** The background registers how to interrupt a thread (Esc / Stop use the same path). */
export function onStopRequest(fn: (s: Session, reason: string, onTab?: number) => Promise<void>): void {
  stopHandler = fn;
}

export async function hideOverlay(tabId: number): Promise<void> {
  overlayShown.delete(tabId);
  await overlay(tabId, "hide");
}

/** Common entry for anything that touches a page: ownership, interrupts, web pages only, debugger. */
async function prepare(s: Session, tabId: number): Promise<chrome.tabs.Tab> {
  await takeInterrupt(s);
  assertOwnsTab(s, tabId);
  // The agent acts in a tab the user had: it took the tab back (the user answered in chat).
  const tookBack = s.handback?.tabId === tabId;
  if (tookBack) await clearHandback(s);
  const tab = await chrome.tabs.get(tabId).catch(() => {
    throw new ActionError(`Tab ${tabId} no longer exists.`, "tab_closed");
  });
  assertUsableTab(tab);
  const dialog = dialogs.get(tabId);
  if (dialog) {
    throw new ActionError(
      `A ${dialog.type} dialog is open on this tab: ${JSON.stringify(dialog.message)}. Handle it with browser_dialog first.`,
      "dialog_open",
    );
  }
  if (!isAttached(tabId)) {
    await attach(tabId);
    await showOverlay(tabId, s);
  } else if (tookBack) {
    await showOverlay(tabId, s);
  }
  return tab;
}

function resolveRef(tabId: number, ref: string) {
  const key = ref.replace(/^@/, "").replace(/^ref=/, "");
  const target = refsFor(tabId).targets.get(key);
  if (!target) {
    throw new ActionError(`Unknown ref "${ref}". Refs expire when the page changes; take a new browser_snapshot.`, "stale_ref");
  }
  return target;
}

async function callOn<T = any>(tabId: number, target: RefTarget, fn: string, args: unknown[] = []): Promise<T> {
  let objectId: string;
  try {
    const { object } = await send(tabId, "DOM.resolveNode", { backendNodeId: target.backendNodeId }, target.frame?.sessionId);
    objectId = object.objectId;
  } catch {
    throw new ActionError("That element is gone from the page. Take a new browser_snapshot.", "stale_ref");
  }
  const res = await send(tabId, "Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: fn,
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
    awaitPromise: true,
  }, target.frame?.sessionId);
  if (res.exceptionDetails) throw new ActionError(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
  return res.result?.value as T;
}

/** Scroll into view, find the element's centre, and verify nothing covers it. */
interface PointerPoint {
  x: number;
  y: number;
  frame?: { sessionId: string; x: number; y: number };
}

async function clickablePoint(tabId: number, target: RefTarget): Promise<PointerPoint> {
  await scrollToRef(tabId, target).catch(() => {});
  const point = await centerOf(tabId, target);
  if (!point) throw new ActionError("That element is not visible (it has no on-screen box).", "not_visible");
  const { x, y } = point;
  const blocker = await callOn<string | null>(
    tabId,
    target,
    `function (x, y, childSession) {
      if (this.ownerDocument !== document || (window !== window.top && !childSession)) return null; // same-process iframe uses page coordinates
      let hit = document.elementFromPoint(x, y);
      while (hit && hit.shadowRoot) {
        const inner = hit.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      if (!hit) return "the edge of the viewport";
      if (hit.tagName === "AGENT-TABS-OVERLAY") return null;
      const self = this.nodeType === 1 ? this : this.parentElement;
      if (!self || self === hit || self.contains(hit) || hit.contains(self)) return null;
      if (self.getRootNode() instanceof ShadowRoot && self.getRootNode().host.contains(hit)) return null;
      if (hit.closest && self.closest && hit.closest("label") && hit.closest("label").control === self) return null;
      const d = hit.tagName.toLowerCase() + (hit.id ? "#" + hit.id : "") +
        (typeof hit.className === "string" && hit.className.trim() ? "." + hit.className.trim().split(/\\s+/).slice(0, 2).join(".") : "");
      const text = (hit.innerText || "").trim().replace(/\\s+/g, " ").slice(0, 80);
      return d + (text ? ' "' + text + '"' : "");
    }`,
    [x, y, !!target.frame],
  );
  if (blocker) {
    throw new ActionError(
      `The element is covered by ${blocker}. Dismiss it (e.g. a cookie banner or modal), take a new snapshot, and retry.`,
      "covered",
    );
  }
  if (!target.frame) return { x, y };
  const { model } = await send(tabId, "DOM.getBoxModel", { backendNodeId: target.frame.ownerId });
  const [left, top, right, topRight, , , bottomLeft, bottom] = model.content;
  if (left !== bottomLeft || top !== topRight || right <= left || bottom <= top) {
    throw new ActionError("Cannot click a transformed frame safely.", "not_visible");
  }
  const absolute = { x: left + x, y: top + y };
  const clear = await callOn<boolean>(tabId, { ...target, frame: undefined, backendNodeId: target.frame.ownerId },
    `function (x, y) { return document.elementFromPoint(x, y) === this; }`, [absolute.x, absolute.y]);
  if (!clear) throw new ActionError("The frame is covered. Take a new snapshot.", "covered");
  return { ...absolute, frame: { sessionId: target.frame.sessionId, x, y } };
}

// Draw the overlay in page coordinates, but dispatch the input in its owning frame.
function dispatchMouse(tabId: number, point: PointerPoint, event: Record<string, unknown>) {
  const { x, y } = point.frame ?? point;
  return send(tabId, "Input.dispatchMouseEvent", { ...event, x, y }, point.frame?.sessionId);
}

async function mouseClick(tabId: number, point: PointerPoint, button = "left", clickCount = 1, activity: string | null = null): Promise<void> {
  const { x, y } = point;
  // Show the move first, then the click, then send the real input: the user sees what the
  // agent is about to do instead of a jump.
  await glideTo(tabId, x, y, activity);
  await overlay(tabId, "agentActing", 800);
  await overlay(tabId, "click", x, y);
  // In a tab the user can see, move the mouse there first like a person would (hover styles,
  // pointerenter). In a hidden tab Chrome holds mouse moves for 1-5s (they wait for a frame
  // that never comes), while presses and releases go straight through and carry the position.
  if (await pageVisible(tabId)) await dispatchMouse(tabId, point, { type: "mouseMoved" });
  for (let i = 1; i <= clickCount; i++) {
    await unlessDialog(tabId, dispatchMouse(tabId, point, { type: "mousePressed", button, clickCount: i }));
    if (dialogs.has(tabId)) return;
    await unlessDialog(tabId, dispatchMouse(tabId, point, { type: "mouseReleased", button, clickCount: i }));
    if (dialogs.has(tabId)) return;
  }
}

async function pressKey(tabId: number, chord: string): Promise<void> {
  const k = parseKey(chord);
  if (k.key === "Escape") await overlay(tabId, "agentActing", 800);
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers: k.modifiers };
  await unlessDialog(tabId, send(tabId, "Input.dispatchKeyEvent", { ...base, type: k.text ? "keyDown" : "rawKeyDown", text: k.text, unmodifiedText: k.text }));
  if (dialogs.has(tabId)) return;
  await unlessDialog(tabId, send(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" }));
}

/** Longest the visible typing animation may take, however long the text. */
const TYPING_MAX_MS = 1_500;

/**
 * Type `text` into the focused element. When the user can see the tab, it appears a few
 * characters at a time (like a person typing, quickly); in a background tab nobody is watching,
 * so it goes in at once. Very long text always goes in at once.
 */
async function typeText(tabId: number, s: Session, text: string): Promise<void> {
  const chars = Array.from(text); // code points, so emoji are never split in half
  const visible = await send<{ result: { value?: boolean } }>(tabId, "Runtime.evaluate", { expression: "document.visibilityState === 'visible'", returnByValue: true })
    .then((r) => r.result.value === true)
    .catch(() => false);
  if (!visible || chars.length > 2_000) {
    await unlessDialog(tabId, send(tabId, "Input.insertText", { text }));
    return;
  }
  const steps = Math.min(chars.length, 60);
  const size = Math.ceil(chars.length / steps);
  const pause = Math.min(28, Math.floor(TYPING_MAX_MS / steps));
  for (let i = 0; i < chars.length; i += size) {
    if (s.interrupted) return;
    await unlessDialog(tabId, send(tabId, "Input.insertText", { text: chars.slice(i, i + size).join("") }));
    if (dialogs.has(tabId)) return;
    if (i + size < chars.length) await sleep(pause);
  }
}

async function pageState(tabId: number) {
  const tab = await chrome.tabs.get(tabId);
  const dialog = dialogs.get(tabId);
  return { tabId, url: tab.url, title: tab.title, ...(dialog ? { dialog } : {}) };
}

/** Act, then report where we ended up (navigations from clicks are common). */
async function afterAction(tabId: number, before: string | undefined) {
  if (!dialogs.has(tabId)) await waitForLoad(tabId, 10_000).catch(() => {});
  const state = await pageState(tabId);
  return { ...state, navigated: !!before && state.url !== before };
}

/**
 * Chrome does not paint background tabs, so a capture there never completes. Try anyway
 * (it works when the tab is visible, e.g. in its own window), then briefly bring the tab to
 * the front of its window, capture, and put the user's tab back.
 */
async function pageVisible(tabId: number): Promise<boolean> {
  return send<{ result: { value?: boolean } }>(tabId, "Runtime.evaluate", { expression: "document.visibilityState === 'visible'", returnByValue: true }, undefined, 1_000)
    .then((r) => r.result.value === true)
    .catch(() => false);
}

/** One capture at a time: two threads screenshotting at once must not trade the user's tab. */
const oneAtATime = createQueue();

/**
 * Tabs the extension itself is bringing to the front (screenshots), so the popup guard in the
 * background does not mistake that for a popup jumping in front of the user.
 */
export const ownActivations = new Set<number>();

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(p: Promise<T>): Promise<Settled<T>> => p.then((value) => ({ ok: true as const, value }), (error) => ({ ok: false as const, error }));

/** Hide or show the overlay's element through CDP: instant even in a hidden tab, unlike executeScript. */
async function overlayElementHidden(tabId: number, hidden: boolean): Promise<void> {
  const expression = `document.querySelectorAll("agent-tabs-overlay").forEach((e) => ${hidden ? 'e.style.setProperty("visibility", "hidden", "important")' : 'e.style.removeProperty("visibility")'})`;
  await send(tabId, "Runtime.evaluate", { expression }, undefined, 1_000).catch(() => {});
}

/**
 * A screenshot of a background tab without bringing it to the front.
 *
 * Measured in Chrome 157 on Windows: Page.captureScreenshot alone on a hidden tab takes ~2s in
 * Chrome stable and never answers while the window is minimized. With a screencast running on
 * the tab, the same capture answers in ~90ms, minimized too, with the current page. The
 * screencast's own frames are not used: they can show what the tab drew long ago (seen in the
 * user's Chrome: a page from before the agent changed it, with the overlay still on it).
 *
 * Resolves `data` with the capture's answer if it comes in time; `done` once the screencast is
 * cleaned up. Without an answer in time, `data` is undefined and `pending` is still in flight.
 */
async function captureHidden(
  tabId: number,
  params: Record<string, unknown>,
): Promise<{ data?: string; pending: Promise<Settled<string>>; done: Promise<void> }> {
  // A CDP client on the relay (agent-browser) may run its own screencast on this tab: ours would
  // replace and then stop it, and its frames would reach that client. Plain capture there.
  // The live view's screencast already keeps captures fast, and stopping it here would end it.
  const useScreencast = !relayTabs.has(tabId) && !watched.get(tabId)?.casting;
  // Frames must be acknowledged or Chrome stops sending them (and the screencast stops helping).
  const stopListening = useScreencast
    ? onCdpEvent((id, method, p: any, child) => {
        if (id === tabId && !child && method === "Page.screencastFrame") {
          void send(tabId, "Page.screencastFrameAck", { sessionId: p.sessionId }, undefined, 1_000).catch(() => {});
        }
      })
    : () => {};
  // Tiny frames: only the screencast running matters, not what it sends.
  const casting = useScreencast
    ? await send(tabId, "Page.startScreencast", { format: "jpeg", quality: 10, maxWidth: 64, maxHeight: 64, everyNthFrame: 1 }, undefined, 2_000)
        .then(() => true)
        .catch(() => false)
    : false;
  const pending = settle(send<{ data: string }>(tabId, "Page.captureScreenshot", params, undefined, 15_000).then((r) => r.data));

  const first = await Promise.race([pending, sleep(2_000).then(() => undefined)]);
  const data = first?.ok ? first.value : undefined;

  // Keep the screencast until the capture answers (it may be what lets the capture finish),
  // bounded: a capture Chrome never answers must not hold the screenshot queue for long.
  const done = (async () => {
    await Promise.race([pending, sleep(3_000)]);
    stopListening();
    if (casting) await send(tabId, "Page.stopScreencast", {}, undefined, 2_000).catch(() => {});
  })();
  return { data, pending, done };
}

async function captureEvenIfHidden(tabId: number, params: Record<string, unknown>): Promise<string> {
  // Everything goes through the queue, also a tab that is already in front: another thread's
  // queued capture could otherwise switch it away mid-capture. The caller gets the picture as
  // soon as there is one; the queue moves on once the capture is cleaned up.
  return new Promise<string>((resolve, reject) => {
    void oneAtATime(async () => {
      try {
        if (await pageVisible(tabId)) return resolve((await send<{ data: string }>(tabId, "Page.captureScreenshot", params, undefined, 15_000)).data);
        // In a background tab the overlay is updated lazily (see overlay()): hide it right now.
        await overlayElementHidden(tabId, true);
        let hidden: Awaited<ReturnType<typeof captureHidden>>;
        try {
          hidden = await captureHidden(tabId, params);
        } finally {
          await overlayElementHidden(tabId, false);
        }
        try {
          resolve(hidden.data ?? (await captureByActivating(tabId, params, hidden.pending)));
        } finally {
          // Before the next capture: a late stopScreencast would end that one's screencast.
          await hidden.done;
        }
      } catch (err) {
        reject(err);
      }
    });
  });
}

// ---- Live view (the control page's Watch) ------------------------------------------------------
// The page asks for one frame at a time while someone watches. Between frames a screencast keeps
// running on the tab, which is what makes Page.captureScreenshot answer in ~100ms for a hidden
// tab (see captureHidden). The screencast stops once nobody has asked for a frame for a while.

const WATCH_IDLE_MS = 4_000;

/** How long a frame waits for Chrome's capture. After that the capture is still in flight. */
const FRAME_WAIT_MS = 3_000;

interface Watch {
  casting: boolean;
  attachedByUs: boolean;
  timer?: ReturnType<typeof setTimeout>;
  stopAcks: () => void;
  /** The phone layout the tab has now ("430x932"), if any. */
  emulated?: string;
  /** The layout the last frame asked for: a change is applied when asked twice in a row. */
  asked?: string;
  /** The tab's own inner size before the phone layout, to check that it came back. */
  own?: { width: number; height: number };
  /**
   * A capture Chrome has not answered yet. While emulating, Chrome saves the tab's size when a
   * capture starts and puts it back when it ends (PageHandler::CaptureScreenshot). Changing or
   * clearing the layout in between leaves the hidden tab at the wrong size until it is shown.
   */
  capture?: Promise<Settled<string>>;
  /** Shown as visible to the page while streaming (focus emulation), so Chrome draws it at full rate. */
  focused?: boolean;
  /** The live stream: frames are pushed to the daemon while it keeps asking (page.stream). */
  stream?: {
    key: string;
    sessionId: string;
    quality: number;
    maxWidth: number;
    /** Chrome sends the next frame only after an ack: acks this far apart cap the frame rate. */
    minGapMs: number;
    nextAck: number;
    /** When the screencast last sent a frame. Silent for a while: take a key frame. */
    lastCast: number;
    lastKey?: string;
    keyTimer?: ReturnType<typeof setTimeout>;
    css: { width: number; height: number };
  };
}
const watched = new Map<number, Watch>();

const innerSize = (tabId: number) =>
  send<{ result: { value?: [number, number] } }>(tabId, "Runtime.evaluate", { expression: "[innerWidth, innerHeight]", returnByValue: true }, undefined, 2_000)
    .then((r) => (r.result.value ? { width: r.result.value[0], height: r.result.value[1] } : undefined))
    .catch(() => undefined);

/** True once no capture is in flight on the tab (waits up to `ms` for the one that is). */
async function captureSettled(w: Watch, ms: number): Promise<boolean> {
  const c = w.capture;
  if (!c) return true;
  const done = await Promise.race([c.then(() => true), sleep(ms).then(() => false)]);
  if (done && w.capture === c) w.capture = undefined;
  return done;
}

function restartIdle(tabId: number, w: Watch): void {
  clearTimeout(w.timer);
  // Through the capture queue: never under a frame that is being taken.
  w.timer = setTimeout(() => void oneAtATime(() => stopWatching(tabId)).catch(() => {}), WATCH_IDLE_MS);
}

async function startWatching(tabId: number): Promise<Watch> {
  let w = watched.get(tabId);
  // Detached meanwhile (the agent finished, a take-over): that ended screencast and layout too.
  if (w && !isAttached(tabId)) {
    forgetWatch(tabId);
    w = undefined;
  }
  if (w) return w;
  const attachedByUs = !isAttached(tabId);
  if (attachedByUs) await attach(tabId);
  // Frames must be acknowledged or Chrome stops sending them. While streaming, each frame goes to
  // the viewers and is acknowledged no faster than they take frames.
  const stopAcks = onCdpEvent((id, method, p: any, child) => {
    if (id !== tabId || child || method !== "Page.screencastFrame") return;
    const st = watched.get(tabId)?.stream;
    let wait = 0;
    if (st) {
      st.lastCast = Date.now();
      frameSink(st.sessionId, { tabId, jpeg: p.data, cssWidth: st.css.width, cssHeight: st.css.height });
      wait = Math.max(0, st.nextAck - Date.now());
      st.nextAck = Date.now() + wait + st.minGapMs;
    }
    setTimeout(() => void send(tabId, "Page.screencastFrameAck", { sessionId: p.sessionId }, undefined, 1_000).catch(() => {}), wait);
  });
  w = { casting: false, attachedByUs, stopAcks };
  watched.set(tabId, w);
  // Not on a tab agent-browser drives through the relay: see captureHidden.
  if (!relayTabs.has(tabId)) {
    w.casting = await send(tabId, "Page.startScreencast", { format: "jpeg", quality: 10, maxWidth: 64, maxHeight: 64, everyNthFrame: 1 }, undefined, 2_000)
      .then(() => true)
      .catch(() => false);
  }
  return w;
}

/**
 * Watched from a phone: lay the page out at the phone's size, so the site shows its mobile layout.
 * The device scale factor stays the window's own (0): with another one, every capture resizes the
 * tab to the scaled size and back, which costs seconds on a hidden tab. Never under agent-browser,
 * which sets its own viewport. Only called with no capture in flight.
 */
async function layOut(tabId: number, w: Watch, phone?: PhoneScreen): Promise<void> {
  const want = phone && !relayTabs.has(tabId) ? `${phone.width}x${phone.height}` : "";
  const fresh = w.asked === undefined;
  const again = w.asked === want;
  w.asked = want;
  if ((w.emulated ?? "") === want) return;
  // A screen still settling, or two viewers of different sizes, must not lay the page out anew
  // on every frame: a change counts when two frames in a row ask for it.
  if (!fresh && !again) return;
  if (!phone || !want) return clearLayout(tabId, w);
  w.own ??= await innerSize(tabId);
  liveLog(`tab ${tabId}: phone layout ${want}`);
  // Recorded before sending: if the answer is lost, stopping still clears it (a no-op otherwise).
  w.emulated = want;
  await send(tabId, "Emulation.setDeviceMetricsOverride", { width: phone.width, height: phone.height, deviceScaleFactor: 0, mobile: true }, undefined, 10_000);
  // Phones draw no scrollbars over the page; a desktop one would eat 15px of a 430px screen.
  await send(tabId, "Emulation.setScrollbarsHidden", { hidden: true }, undefined, 2_000).catch(() => {});
}

/**
 * A page that says width=device-width but will not go as narrow as the phone (desktop YouTube
 * stops around 400px) gets a layout wider than the screen, and Chrome shows its left part at
 * scale 1: on a phone you would pinch out. Do that: zoom the page out until its whole width is
 * in the picture. Nothing is laid out again, and taps follow through cssVisualViewport. Asked
 * again with every lease: sites settle after the layout changes, and a navigation resets it.
 */
async function fitWidth(tabId: number, w: Watch): Promise<void> {
  if (!w.emulated) return;
  const m = await send<{ cssLayoutViewport: { clientWidth: number }; cssVisualViewport: { clientWidth: number; scale: number } }>(tabId, "Page.getLayoutMetrics", {}, undefined, 2_000).catch(() => undefined);
  if (!m || !m.cssLayoutViewport.clientWidth) return;
  // Both ways: a page that was wide for a moment (sites settle after the switch) must not stay
  // zoomed out once it got narrower. Never above 1: that would crop again.
  const now = m.cssVisualViewport.scale || 1;
  const scale = Math.max(0.25, Math.min(1, now * (m.cssVisualViewport.clientWidth / m.cssLayoutViewport.clientWidth)));
  if (Math.abs(scale - now) < 0.005) return;
  liveLog(`tab ${tabId}: page is ${m.cssLayoutViewport.clientWidth}px wide, shown at ${scale.toFixed(3)}`);
  await send(tabId, "Emulation.setPageScaleFactor", { pageScaleFactor: scale }, undefined, 2_000).catch(() => {});
}

/**
 * Chrome multiplies input coordinates by the tab's browser zoom (InputHandler::ScaleFactor), but
 * a page in the phone layout is drawn without that zoom: at 110% every tap would land 10% too
 * far right and down. Measured in Chrome 157.
 */
async function tapScale(tabId: number): Promise<number> {
  if (!watched.get(tabId)?.emulated) return 1;
  return chrome.tabs.getZoom(tabId).then((z) => (z > 0 ? 1 / z : 1), () => 1);
}

/** Back to the window's own size. Stays "emulated" if Chrome did not confirm, so it is tried again. */
async function clearLayout(tabId: number, w: Watch): Promise<void> {
  if (!w.emulated) return;
  liveLog(`tab ${tabId}: own layout again (was ${w.emulated})`);
  await send(tabId, "Emulation.setPageScaleFactor", { pageScaleFactor: 1 }, undefined, 2_000).catch(() => {});
  await send(tabId, "Emulation.clearDeviceMetricsOverride", {}, undefined, 10_000);
  await send(tabId, "Emulation.setScrollbarsHidden", { hidden: false }, undefined, 2_000).catch(() => {});
  w.emulated = undefined;
  const now = await innerSize(tabId);
  if (w.own && now && (Math.abs(now.width - w.own.width) > 1 || Math.abs(now.height - w.own.height) > 1)) {
    console.warn(`agent-tabs: tab ${tabId} is ${now.width}x${now.height} after the live view, was ${w.own.width}x${w.own.height}`);
  }
  w.own = undefined;
}

/** The tab was detached under the live view: start over on the next frame, without detaching. */
function forgetWatch(tabId: number): void {
  const w = watched.get(tabId);
  if (!w) return;
  watched.delete(tabId);
  clearTimeout(w.timer);
  clearTimeout(w.stream?.keyTimer);
  w.stream = undefined;
  w.stopAcks();
}

// Whoever detaches (a take-over, browser_done, the idle sweep): the tab gets its own size back
// first. Not through the queue: a take-over must not wait for a frame.
onBeforeDetach(async (tabId) => {
  const w = watched.get(tabId);
  if (!w) return;
  liveLog(`tab ${tabId}: detached while watched${w.emulated ? ` (phone layout ${w.emulated} cleared)` : ""}`);
  forgetWatch(tabId);
  if (w.focused) await send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: false }, undefined, 2_000).catch(() => {});
  if (!w.emulated) return;
  await send(tabId, "Emulation.setPageScaleFactor", { pageScaleFactor: 1 }, undefined, 2_000).catch(() => {});
  await send(tabId, "Emulation.clearDeviceMetricsOverride", {}, undefined, 2_000).catch(() => {});
  await send(tabId, "Emulation.setScrollbarsHidden", { hidden: false }, undefined, 2_000).catch(() => {});
});

/** Nobody asked for a frame for a while. Runs in the capture queue. */
async function stopWatching(tabId: number): Promise<void> {
  const w = watched.get(tabId);
  if (!w) return;
  if (!isAttached(tabId)) return forgetWatch(tabId);
  const mayDetach = busyCount(tabId) === 0 && !relayTabs.has(tabId) && !dialogs.has(tabId);
  if (!(await captureSettled(w, FRAME_WAIT_MS))) {
    // Clearing under a capture would leave the tab small (see Watch.capture). Detaching drops
    // the capture and restores the size; when the tab is in use, try again later.
    if (mayDetach) await detachIdle(tabId);
    else restartIdle(tabId, w);
    return;
  }
  try {
    await clearLayout(tabId, w);
  } catch {
    return restartIdle(tabId, w);
  }
  await showAsVisible(tabId, w, false);
  forgetWatch(tabId);
  if (w.casting) await send(tabId, "Page.stopScreencast", {}, undefined, 2_000).catch(() => {});
  // Only undo our own attach, and never under a command or a CDP client using the tab.
  if (w.attachedByUs && mayDetach) await detachIdle(tabId);
}

/** A JPEG at most `maxWidth` pixels wide (unchanged when it already fits). */
async function shrinkJpeg(b64: string, maxWidth: number): Promise<{ data: string; width: number; height: number }> {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const full = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
  // Read before close(): a closed bitmap says it is 0x0.
  const from = { width: full.width, height: full.height };
  const width = Math.min(from.width, Math.round(maxWidth));
  if (width === from.width) {
    full.close();
    return { data: b64, ...from };
  }
  const height = Math.max(1, Math.round((from.height * width) / from.width));
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(full, 0, 0, width, height);
  full.close();
  const out = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.7 })).arrayBuffer());
  let bin = "";
  for (let i = 0; i < out.length; i += 0x8000) bin += String.fromCharCode(...out.subarray(i, i + 0x8000));
  return { data: btoa(bin), width, height };
}

/** One frame of the visible part of the tab, at most `maxWidth` pixels wide. Never brings it forward. */
async function liveFrame(tabId: number, maxWidth: number, phone?: PhoneScreen): Promise<{ data: string; width: number; height: number; cssWidth: number; cssHeight: number }> {
  // Through the capture queue: another thread's capture must not end this screencast midway.
  return oneAtATime(async () => {
    const w = await startWatching(tabId);
    const notDrawing = () => new ActionError("Chrome is not drawing this tab right now.", "not_visible");
    try {
      // The previous frame's capture is still in flight: wait for it, never start one on top.
      if (!(await captureSettled(w, FRAME_WAIT_MS))) throw notDrawing();
      // While the tab is streamed, the stream decides its layout. A frame-by-frame viewer (an
      // older control page, the fallback) asking for another one would flip it back and forth.
      if (!w.stream) {
        await layOut(tabId, w, phone);
        await fitWidth(tabId, w);
      }
      const { cssVisualViewport: v } = await send<{ cssVisualViewport: { clientWidth: number; clientHeight: number } }>(tabId, "Page.getLayoutMetrics", {}, undefined, 2_000);
      // A plain capture, never a clip: a clip makes Chrome resize the tab for the capture.
      const capture = settle(send<{ data: string }>(tabId, "Page.captureScreenshot", { format: "jpeg", quality: 80 }, undefined, 60_000).then((r) => r.data));
      w.capture = capture;
      if (!(await captureSettled(w, FRAME_WAIT_MS))) throw notDrawing();
      const shot = await capture;
      if (!shot.ok) throw notDrawing();
      return { ...(await shrinkJpeg(shot.value, maxWidth)), cssWidth: v.clientWidth, cssHeight: v.clientHeight };
    } finally {
      // Counted from the end of the frame: a slow frame must not end the watch under itself.
      if (watched.get(tabId) === w) restartIdle(tabId, w);
    }
  });
}

// ---- Live stream -----------------------------------------------------------------------------
// Measured in Chrome 157: a screencast sends frames at the display's rate, under 20ms old, but
// only while the page counts as visible; captures top out near 18 a second. A truly hidden tab
// sends none, so the tab is shown as visible to its page (focus emulation: Chrome then draws it
// like a mirrored tab, without bringing it forward). A screencast only sends what changes.

const STREAM_KEY_MS = 400;
type StreamFrame = { tabId: number; jpeg: string; cssWidth: number; cssHeight: number };
let frameSink: (sessionId: string, frame: StreamFrame) => void = () => {};
/** One line in the daemon's log about the live view (layout and stream changes, which are rare). */
let liveLog: (text: string) => void = () => {};
export function onLiveLog(sink: typeof liveLog): void {
  liveLog = sink;
}
export function onStreamFrame(sink: typeof frameSink): void {
  frameSink = sink;
}

const cssViewport = (tabId: number) =>
  send<{ cssVisualViewport: { clientWidth: number; clientHeight: number } }>(tabId, "Page.getLayoutMetrics", {}, undefined, 2_000).then((m) => ({
    width: m.cssVisualViewport.clientWidth,
    height: m.cssVisualViewport.clientHeight,
  }));

/** The page sees itself as visible and focused: timers and animations run as if it were in front. */
async function showAsVisible(tabId: number, w: Watch, on: boolean): Promise<void> {
  if (!!w.focused === on || relayTabs.has(tabId)) return;
  w.focused = on;
  await send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: on }, undefined, 2_000).catch(() => {});
}

function scheduleKey(tabId: number, w: Watch, ms: number): void {
  const st = w.stream;
  if (!st) return;
  clearTimeout(st.keyTimer);
  // Through the capture queue, like every capture.
  st.keyTimer = setTimeout(() => void oneAtATime(() => keyFrame(tabId, w)).catch(() => {}), ms);
}

/**
 * The screencast has been silent: the page is still, or Chrome is not drawing it for the
 * screencast. One capture says which; a picture that changed is sent, and captures then follow
 * each other until the screencast speaks again.
 */
async function keyFrame(tabId: number, w: Watch): Promise<void> {
  const st = w.stream;
  if (!st || watched.get(tabId) !== w || !isAttached(tabId)) return;
  const quiet = Date.now() - st.lastCast;
  if (quiet < STREAM_KEY_MS) return scheduleKey(tabId, w, STREAM_KEY_MS - quiet);
  let changed = false;
  if (!dialogs.has(tabId) && (await captureSettled(w, 0))) {
    st.css = await cssViewport(tabId).catch(() => st.css);
    const capture = settle(send<{ data: string }>(tabId, "Page.captureScreenshot", { format: "jpeg", quality: st.quality, optimizeForSpeed: true }, undefined, 60_000).then((r) => r.data));
    w.capture = capture;
    if (await captureSettled(w, FRAME_WAIT_MS)) {
      const shot = await capture;
      if (shot.ok && shot.value !== st.lastKey && w.stream === st) {
        st.lastKey = shot.value;
        changed = true;
        const small = await shrinkJpeg(shot.value, st.maxWidth);
        frameSink(st.sessionId, { tabId, jpeg: small.data, cssWidth: st.css.width, cssHeight: st.css.height });
      }
    }
  }
  scheduleKey(tabId, w, changed ? st.minGapMs : STREAM_KEY_MS);
}

/** Start the stream, or keep it going: the daemon asks again every 1.5s while someone watches. */
async function leaseStream(tabId: number, sessionId: string, want: { maxWidth: number; fps: number; quality: number }, phone?: PhoneScreen) {
  const w = await startWatching(tabId);
  try {
    if (!(await captureSettled(w, FRAME_WAIT_MS))) throw new ActionError("Chrome is not drawing this tab right now.", "not_visible");
    await layOut(tabId, w, phone);
    await fitWidth(tabId, w);
    await showAsVisible(tabId, w, true);
    const key = `${want.maxWidth}@${want.quality}|${w.emulated ?? ""}`;
    let st = w.stream;
    if (st?.key !== key) {
      liveLog(`tab ${tabId}: stream ${st ? `${st.key} -> ` : ""}${key}`);
      clearTimeout(st?.keyTimer);
      // One screencast per tab: ours replaces the small one that only kept the tab drawing.
      if (w.casting) await send(tabId, "Page.stopScreencast", {}, undefined, 2_000).catch(() => {});
      st = w.stream = { key, sessionId, quality: want.quality, maxWidth: want.maxWidth, minGapMs: 40, nextAck: 0, lastCast: 0, css: await cssViewport(tabId) };
      // Not on a tab agent-browser drives through the relay (see captureHidden): key frames only.
      w.casting = relayTabs.has(tabId)
        ? false
        : await send(tabId, "Page.startScreencast", { format: "jpeg", quality: want.quality, maxWidth: want.maxWidth, maxHeight: 4_096, everyNthFrame: 1 }, undefined, 2_000).then(
            () => true,
            () => false,
          );
      // The first picture: a screencast of a still page sends nothing.
      scheduleKey(tabId, w, 0);
    }
    st.sessionId = sessionId;
    // The picture's CSS size changes when the fit does (taps are mapped with it).
    st.css = await cssViewport(tabId).catch(() => st!.css);
    st.minGapMs = Math.round(1_000 / want.fps);
    return { streaming: true, cssWidth: st.css.width, cssHeight: st.css.height };
  } finally {
    if (watched.get(tabId) === w) restartIdle(tabId, w);
  }
}

/**
 * Last resort: bring the tab to the front for the capture, then hand the user's tab back.
 * `pending` is the capture already sent while the tab was hidden: showing the tab lets it finish.
 */
async function captureByActivating(tabId: number, params: Record<string, unknown>, pending: Promise<Settled<string>>): Promise<string> {
  const tab = await chrome.tabs.get(tabId);
  const [previous] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  ownActivations.add(tabId);
  setTimeout(() => ownActivations.delete(tabId), 2_000);
  await chrome.tabs.update(tabId, { active: true });
  try {
    // Bounded by the clock, not by attempts: a frozen page must not hold the queue for long.
    // The capture sent earlier may answer meanwhile; then that is the picture.
    let answered: Settled<string> | undefined;
    void pending.then((r) => (answered = r));
    let visible = false;
    const until = Date.now() + 1_500;
    while (!visible && Date.now() < until) {
      await sleep(100);
      if (answered?.ok) return answered.value;
      visible = await pageVisible(tabId);
    }
    if (answered?.ok) return answered.value;
    if (!visible) {
      throw new ActionError(
        "Chrome is not drawing this tab (its window is minimized or covered), so it cannot be screenshotted right now. Use browser_snapshot or browser_read instead.",
        "not_visible",
      );
    }
    const first = await Promise.race([pending, sleep(3_000).then(() => undefined)]);
    if (first?.ok) return first.value;
    return (await send<{ data: string }>(tabId, "Page.captureScreenshot", params, undefined, 15_000)).data;
  } finally {
    // Hand the user's tab back, unless they moved on to another tab meanwhile.
    const [now] = await chrome.tabs.query({ active: true, windowId: tab.windowId }).catch(() => []);
    if (previous?.id !== undefined && previous.id !== tabId && now?.id === tabId) await chrome.tabs.update(previous.id, { active: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------------------
// Handlers

export const handlers: Record<string, (s: Session, p: Params) => Promise<unknown>> = {
  async status(s) {
    const windows = await chrome.windows.getAll({ windowTypes: ["normal"] });
    const tabs = await Promise.all(s.tabIds.map((id) => chrome.tabs.get(id).catch(() => undefined)));
    const group = s.groupId === undefined ? undefined : await chrome.tabGroups.get(s.groupId).catch(() => undefined);
    return {
      session: { id: s.id, title: s.title, link: s.link, num: s.num, color: s.color, groupId: group?.id, handback: s.handback ?? null, ...(group ? { group: { title: group.title, color: group.color, windowId: group.windowId } } : {}) },
      tabs: tabs.filter(Boolean).map((t) => tabInfo(t!, s)),
      windows: windows.filter(w => !w.incognito).map(w => ({ windowId: w.id, focused: w.focused, state: w.state })),
      userAgent: navigator.userAgent,
    };
  },

  async "session.name"(s, p) {
    s.named = true;
    await renameSession(s, String(p.title));
    for (const id of s.tabIds) if (isAttached(id)) await showOverlay(id, s);
    return { title: s.title };
  },

  async "tabs.list"(s, p) {
    await takeInterrupt(s);
    const all = p.scope === "all";
    const tabs = all ? await chrome.tabs.query({ windowType: "normal" })
      : await Promise.all(s.tabIds.map(id => chrome.tabs.get(id).catch(() => undefined)));
    const reserved = new Set((await allSessions()).filter(owner => owner.id !== s.id).flatMap(owner => owner.tabIds));
    const recording = await currentRecording();
    if (recording?.active) reserved.add(recording.tabId);
    const available = tabs.filter((t): t is chrome.tabs.Tab => !!t && !reserved.has(t.id!) && (!all || isWebUrl(t.pendingUrl || t.url || "")));
    const query = String(p.query ?? "").toLowerCase();
    if (!query) return available.map(t => tabInfo(t, s));

    // Search titles and URLs first. Only inject on request, in small batches, and
    // return a boolean from the page so its text never leaves the tab.
    const matches: TabInfo[] = [];
    const remaining: chrome.tabs.Tab[] = [];
    for (const t of available) {
      const info = tabInfo(t, s);
      if (info.title.toLowerCase().includes(query) || info.url.toLowerCase().includes(query)) matches.push(info);
      else if (p.content && !t.discarded && t.status === "complete" && !t.pendingUrl && isWebUrl(info.url)) remaining.push(t);
    }
    for (let i = 0; i < remaining.length; i += 4) {
      await takeInterrupt(s);
      const batch = remaining.slice(i, i + 4);
      const found = await Promise.all(batch.map(async t => {
        const owner = await sessionForTab(t.id!);
        if (owner && owner !== s) return false;
        const [hit] = await chrome.scripting.executeScript({
          target: { tabId: t.id! },
          func: (needle, url) => location.href === url && document.body?.innerText.toLowerCase().includes(needle),
          args: [query, t.url!],
        }).catch(() => []);
        return hit?.result;
      }));
      batch.forEach((t, index) => { if (found[index]) matches.push(tabInfo(t, s)); });
    }
    return matches;
  },

  // No permission prompt: if the extension is connected, the tab simply opens, inside this
  // thread's tab group. Every wait below is bounded, so the agent gets an answer well before
  // the daemon gives up on the call.
  async "tabs.open"(s, p) {
    await takeInterrupt(s);
    const url = normalizeUrl(String(p.url ?? "about:blank"));
    assertWebUrl(url);
    const active = !!p.active;
    const { windowId, index } = await placeForNewTab(s, p.windowId);
    const tab = await chrome.tabs.create({ url, active, windowId, ...(index !== undefined ? { index } : {}) });
    const tabId = tab.id!;
    await addTab(s, tabId, { opened: true });
    if (active) {
      await chrome.windows.update(windowId, { focused: true }).catch(() => {});
      if (s.groupId !== undefined) await chrome.tabGroups.update(s.groupId, { collapsed: false }).catch(() => {});
    }
    await waitForLoad(tabId, 15_000, url).catch(() => {});
    // Attaching now lets the agent act at once. A failure is not fatal: the first action
    // attaches again and reports a precise error.
    await attach(tabId).catch(() => {});
    if (isAttached(tabId)) await showOverlay(tabId, s);
    const now = await chrome.tabs.get(tabId);
    assertUsableTab(now);
    return tabInfo(now, s);
  },

  async "tabs.claim"(s, p) {
    await takeInterrupt(s);
    const tabId = Number(p.tabId);
    const tab = await chrome.tabs.get(tabId).catch(() => {
      throw new ActionError(`Tab ${tabId} does not exist.`, "tab_closed");
    });
    const url = tab.url || tab.pendingUrl || "";
    if (!isWebUrl(url)) throw new ActionError(notWebPageMessage(url), "restricted");
    const recording = await currentRecording();
    if (recording?.active && recording.tabId === tabId) throw new ActionError("The user is recording this tab.", "ownership_conflict");
    await addTab(s, tabId);
    await attach(tabId);
    await showOverlay(tabId, s);
    return tabInfo(await chrome.tabs.get(tabId), s);
  },

  async "tabs.close"(s, p) {
    const tabId = Number(p.tabId);
    assertOwnsTab(s, tabId);
    await chrome.tabs.remove(tabId).catch(() => {});
    return { closed: tabId };
  },

  async "tabs.navigate"(s, p) {
    const tabId = Number(p.tabId);
    await prepare(s, tabId);
    const action = p.action ?? "goto";
    if (action === "goto") {
      const url = normalizeUrl(String(p.url));
      assertWebUrl(url);
      await chrome.tabs.update(tabId, { url });
    } else if (action === "back") await chrome.tabs.goBack(tabId);
    else if (action === "forward") await chrome.tabs.goForward(tabId);
    else if (action === "reload") await chrome.tabs.reload(tabId);
    else throw new ActionError(`Unknown navigation action "${action}".`);
    onTabNavigated(tabId);
    await waitForLoad(tabId);
    // Going back can leave the web (e.g. to a browser page the tab showed earlier).
    assertUsableTab(await chrome.tabs.get(tabId));
    return pageState(tabId);
  },

  async "page.snapshot"(s, p) {
    const tabId = Number(p.tabId);
    const tab = await prepare(s, tabId);
    await send(tabId, "Accessibility.enable").catch(() => {});
    const { nodes } = await send<{ nodes: AXNode[] }>(tabId, "Accessibility.getFullAXTree", {});

    // Chrome 125+ supports child debugger sessions for cross-process frames.
    const frames = new Map<number, AXNode[]>();
    for (const n of nodes) {
      if (n.role?.value !== "Iframe" || n.backendDOMNodeId === undefined) continue;
      try {
        const { node } = await send(tabId, "DOM.describeNode", { backendNodeId: n.backendDOMNodeId });
        if (!node.frameId) continue;
        if (!node.contentDocument && !childFrames.get(tabId)?.has(node.frameId) && !relayTabs.has(tabId)) {
          await send(tabId, "Target.setAutoAttach", {
            autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: "iframe" }],
          });
        }
        const sessionId = childFrames.get(tabId)?.get(node.frameId);
        const sub = await send<{ nodes: AXNode[] }>(tabId, "Accessibility.getFullAXTree", { frameId: node.frameId }, sessionId);
        if (sessionId) {
          for (const item of sub.nodes) item.frame = { sessionId, ownerId: n.backendDOMNodeId };
        }
        frames.set(n.backendDOMNodeId, sub.nodes);
      } catch {
        // A frame may have navigated away or be unavailable to the debugger.
      }
    }

    let scoped = nodes;
    if (p.selector) {
      const { result } = await send(tabId, "Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(p.selector)})` });
      if (!result?.objectId) throw new ActionError(`No element matches selector ${p.selector}.`);
      const { node } = await send(tabId, "DOM.describeNode", { objectId: result.objectId });
      const rootAx = nodes.find((n) => n.backendDOMNodeId === node.backendNodeId);
      if (!rootAx) throw new ActionError(`The element matching ${p.selector} is not in the accessibility tree.`);
      const byId = new Map(nodes.map((n) => [n.nodeId, n]));
      const subtree: AXNode[] = [];
      const stack = [rootAx.nodeId];
      while (stack.length) {
        const n = byId.get(stack.pop()!);
        if (!n) continue;
        subtree.push(n.nodeId === rootAx.nodeId ? { ...n, parentId: undefined } : n);
        stack.push(...(n.childIds ?? []));
      }
      scoped = subtree;
    }

    const refs = refsFor(tabId);
    const result = formatAXTree(scoped, refs, { interactive: !!p.interactive, maxDepth: p.maxDepth, maxChars: p.maxChars }, frames);
    if (!p.selector) refs.retainOnly(result.refs);
    const dialog = dialogs.get(tabId);
    return {
      tabId,
      url: tab.url,
      title: tab.title,
      snapshot: result.text || "(empty page)",
      refCount: result.refs.size,
      ...(dialog ? { dialog } : {}),
    };
  },

  async "page.click"(s, p) {
    const tabId = Number(p.tabId);
    const tab = await prepare(s, tabId);
    let point: PointerPoint;
    if (p.ref) point = await clickablePoint(tabId, resolveRef(tabId, p.ref));
    else if (typeof p.x === "number" && typeof p.y === "number") point = { x: p.x, y: p.y };
    else throw new ActionError("Pass a ref from browser_snapshot (or x/y coordinates).");
    await mouseClick(tabId, point, p.button ?? "left", p.doubleClick ? 2 : 1);
    return afterAction(tabId, tab.url);
  },

  async "page.hover"(s, p) {
    const tabId = Number(p.tabId);
    await prepare(s, tabId);
    const point = await clickablePoint(tabId, resolveRef(tabId, p.ref));
    await glideTo(tabId, point.x, point.y);
    // Here the move is the action itself. In a hidden tab Chrome delivers it late (1-5s, see
    // mouseClick): wait for it, but not for ever.
    const moved = dispatchMouse(tabId, point, { type: "mouseMoved" });
    moved.catch(() => {});
    if (await pageVisible(tabId)) await moved;
    else await Promise.race([moved, sleep(1_500)]);
    return pageState(tabId);
  },

  async "page.type"(s, p) {
    const tabId = Number(p.tabId);
    const tab = await prepare(s, tabId);
    const text = String(p.text ?? "");
    if (p.ref) {
      const target = resolveRef(tabId, p.ref);
      await scrollToRef(tabId, target).catch(() => {});
      const field = target.frame ? undefined : await centerOf(tabId, target);
      if (field) await glideTo(tabId, field.x, field.y, "Typing");
      try {
        await send(tabId, "DOM.focus", { backendNodeId: target.backendNodeId }, target.frame?.sessionId);
      } catch {
        // Some widgets only take focus from a click.
        await mouseClick(tabId, await clickablePoint(tabId, target), "left", 1, "Typing");
      }
      if (p.clear !== false) {
        await callOn(
          tabId,
          target,
          `function () {
            const el = this;
            if (typeof el.select === "function" && "value" in el) { el.select(); return; }
            if (el.isContentEditable) {
              const r = document.createRange(); r.selectNodeContents(el);
              const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
            }
          }`,
        );
        if (!text) await pressKey(tabId, "Delete");
      }
    }
    if (!p.ref) await overlay(tabId, "activity", "Typing");
    try {
      if (text) await typeText(tabId, s, text);
      // Esc while typing: stop here, and certainly do not press Enter.
      await takeInterrupt(s);
      if (p.submit && !dialogs.has(tabId)) await pressKey(tabId, "Enter");
    } finally {
      await overlay(tabId, "activity", null);
    }
    return afterAction(tabId, tab.url);
  },

  async "page.press"(s, p) {
    const tabId = Number(p.tabId);
    const tab = await prepare(s, tabId);
    const keys: string[] = Array.isArray(p.keys) ? p.keys : [String(p.key ?? p.keys)];
    for (const k of keys) await pressKey(tabId, k);
    return afterAction(tabId, tab.url);
  },

  async "page.scroll"(s, p) {
    const tabId = Number(p.tabId);
    await prepare(s, tabId);
    if (p.ref && !p.direction) {
      const target = resolveRef(tabId, p.ref);
      await scrollToRef(tabId, target);
    } else {
      const amount = Number(p.amount ?? 600);
      const dir = String(p.direction ?? "down");
      const dx = dir === "left" ? -amount : dir === "right" ? amount : 0;
      const dy = dir === "up" ? -amount : dir === "down" ? amount : 0;
      // Scroll the nearest scrollable container under the ref (or the page). Programmatic
      // scrolling works in background tabs, where synthetic wheel events are never delivered.
      const fn = `function (dx, dy) {
        const canScroll = (el) => {
          if (!el || el === document.body || el === document.documentElement) return false;
          const st = getComputedStyle(el);
          return (/(auto|scroll|overlay)/.test(st.overflowY) && el.scrollHeight > el.clientHeight) ||
                 (/(auto|scroll|overlay)/.test(st.overflowX) && el.scrollWidth > el.clientWidth);
        };
        let el = this && this.nodeType ? (this.nodeType === 1 ? this : this.parentElement) : null;
        while (el && !canScroll(el)) el = el.parentElement;
        const target = el || document.scrollingElement || document.documentElement;
        target.scrollBy({ left: dx, top: dy, behavior: "instant" });
        return true;
      }`;
      if (p.ref) await callOn(tabId, resolveRef(tabId, p.ref), fn, [dx, dy]);
      else await send(tabId, "Runtime.evaluate", { expression: `(${fn}).call(null, ${dx}, ${dy})`, returnByValue: true });
      await sleep(150);
    }
    const { result } = await send(tabId, "Runtime.evaluate", {
      expression: "({x: scrollX, y: scrollY, maxY: document.documentElement.scrollHeight - innerHeight})",
      returnByValue: true,
    });
    return { ...(await pageState(tabId)), scroll: result.value };
  },

  async "page.select"(s, p) {
    const tabId = Number(p.tabId);
    await prepare(s, tabId);
    const values: string[] = Array.isArray(p.values) ? p.values.map(String) : [String(p.values ?? p.value)];
    const target = resolveRef(tabId, p.ref);
    await scrollToRef(tabId, target).catch(() => {});
    const box = target.frame ? undefined : await centerOf(tabId, target);
    if (box) {
      await glideTo(tabId, box.x, box.y, "Selecting");
      await overlay(tabId, "click", box.x, box.y);
      await overlay(tabId, "activity", null);
    }
    const selected = await callOn<string[] | string>(
      tabId,
      target,
      `function (wanted) {
        if (!(this instanceof HTMLSelectElement)) return "not-a-select";
        const opts = [...this.options];
        const picked = [];
        for (const o of opts) {
          const hit = wanted.some(w => o.value === w || o.label.trim() === w || o.text.trim() === w);
          if (hit && (this.multiple || picked.length === 0)) { o.selected = true; picked.push(o.label || o.value); }
          else if (this.multiple) o.selected = false;
        }
        if (!picked.length) return "no-match:" + opts.map(o => o.label || o.value).slice(0, 30).join(" | ");
        this.dispatchEvent(new Event("input", { bubbles: true }));
        this.dispatchEvent(new Event("change", { bubbles: true }));
        return picked;
      }`,
      [values],
    );
    if (selected === "not-a-select") throw new ActionError("That element is not a native <select>. Click it to open the menu, then click an option.");
    if (typeof selected === "string") throw new ActionError(`No option matches. Options: ${selected.slice("no-match:".length)}`);
    return { ...(await pageState(tabId)), selected };
  },

  async "page.screenshot"(s, p) {
    const tabId = Number(p.tabId);
    await prepare(s, tabId);
    const format = p.format === "png" ? "png" : "jpeg";
    const params: Record<string, unknown> = { format, ...(format === "jpeg" ? { quality: 80 } : {}) };
    if (p.fullPage) {
      const m = await send(tabId, "Page.getLayoutMetrics");
      const width = Math.ceil(m.cssContentSize.width);
      const height = Math.min(Math.ceil(m.cssContentSize.height), 12_000);
      params.captureBeyondViewport = true;
      params.clip = { x: 0, y: 0, width, height, scale: 1 };
    }
    await overlay(tabId, "hide");
    try {
      const data = await captureEvenIfHidden(tabId, params);
      return { ...(await pageState(tabId)), mimeType: `image/${format}`, data };
    } finally {
      await showOverlay(tabId, s);
    }
  },

  /**
   * The control page's Peek button. Unlike page.screenshot it never consumes an Esc/Stop
   * notice meant for the agent, and it refuses once the thread is stopped.
   */
  async "page.peek"(s, p) {
    const tabId = Number(p.tabId);
    if (s.interrupted) throw new ActionError("This thread is stopped.", "interrupted");
    assertOwnsTab(s, tabId);
    assertUsableTab(await chrome.tabs.get(tabId));
    if (dialogs.has(tabId)) throw new ActionError("A dialog is open on this tab; the agent has to answer it first.", "dialog_open");
    // Leave the tab exactly as it was: overlay only if it was showing, debugger only if attached.
    const wasAttached = isAttached(tabId);
    const hadOverlay = overlayShown.has(tabId);
    if (!wasAttached) await attach(tabId);
    if (hadOverlay) await overlay(tabId, "hide");
    try {
      return { mimeType: "image/jpeg", data: await captureEvenIfHidden(tabId, { format: "jpeg", quality: 70 }) };
    } finally {
      if (hadOverlay) await showOverlay(tabId, s);
      // Only undo our own attach, and never under an agent command that started meanwhile
      // (this peek counts as one busy command itself). The idle sweep tidies up otherwise.
      if (!wasAttached && busyCount(tabId) <= 1 && !relayTabs.has(tabId) && !dialogs.has(tabId)) await detachIdle(tabId);
    }
  },

  /**
   * The control page's live view: one current frame of the tab, small enough for a phone. The
   * page asks again as soon as a frame arrives; see liveFrame. Like page.peek it leaves the
   * agent's Esc/Stop notices alone and never brings the tab forward. Unlike Peek it keeps
   * working once the user has the tab: they may be driving it from the phone (page.input).
   */
  async "page.frame"(s, p) {
    const tabId = Number(p.tabId);
    assertOwnsTab(s, tabId);
    const tab = await chrome.tabs.get(tabId);
    assertUsableTab(tab);
    if (dialogs.has(tabId)) throw new ActionError("A dialog is open on this tab; the agent has to answer it first.", "dialog_open");
    const maxWidth = Math.min(3840, Math.max(160, Number(p.maxWidth) || 960));
    return { mimeType: "image/jpeg", ...(await liveFrame(tabId, maxWidth, phoneScreen(p.phone))), title: tab.title ?? "", url: String(tab.url ?? "").split(/[?#]/)[0] };
  },

  /**
   * The control page's live stream: frames are pushed as "frame" events while the daemon keeps
   * asking (every 1.5s, with the size and rate its viewers want). Stops by itself when it no
   * longer asks. Like page.frame it never brings the tab forward.
   */
  async "page.stream"(s, p) {
    const tabId = Number(p.tabId);
    assertOwnsTab(s, tabId);
    assertUsableTab(await chrome.tabs.get(tabId));
    if (p.stop) {
      await oneAtATime(() => stopWatching(tabId));
      return { streaming: false };
    }
    if (dialogs.has(tabId)) throw new ActionError("A dialog is open on this tab; the agent has to answer it first.", "dialog_open");
    const within = (v: unknown, lo: number, hi: number, d: number) => Math.min(hi, Math.max(lo, Number(v) || d));
    const want = { maxWidth: within(p.maxWidth, 160, 3840, 960), fps: within(p.fps, 2, 30, 24), quality: within(p.quality, 20, 80, 50) };
    return oneAtATime(() => leaseStream(tabId, s.id, want, phoneScreen(p.phone)));
  },

  /**
   * The user driving the tab from the control page's live view. x/y are CSS pixels in the
   * tab's viewport. The first input takes the thread over, exactly like Esc on the tab: the agent
   * is told to stop and ask, and the page offers Hand back. So the two never fight over a tab.
   */
  async "page.input"(s, p) {
    const tabId = Number(p.tabId);
    assertOwnsTab(s, tabId);
    assertUsableTab(await chrome.tabs.get(tabId));
    if (dialogs.has(tabId)) throw new ActionError("A dialog is open on this tab; the agent has to answer it first.", "dialog_open");
    let tookOver = false;
    let editable = false;
    if (s.handback?.tabId !== tabId) {
      await stopHandler?.(s, "took over from the Agent Tabs control page", tabId);
      tookOver = true;
    }
    if (!isAttached(tabId)) {
      // The take-over (or the idle sweep) detached the tab, which ended any screencast on it.
      forgetWatch(tabId);
      await attach(tabId);
    }
    const x = Number(p.x) || 0;
    const y = Number(p.y) || 0;
    switch (p.kind) {
      case "tap": {
        // Presses and releases carry the position and reach hidden tabs at once (see mouseClick).
        // Scaled for the tab's zoom under the phone layout (see tapScale); scrolls are not.
        const k = await tapScale(tabId);
        const at = { x: x * k, y: y * k };
        await unlessDialog(tabId, send(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", ...at, button: "left", clickCount: 1 }));
        if (!dialogs.has(tabId)) await unlessDialog(tabId, send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", ...at, button: "left", clickCount: 1 }));
        if (dialogs.has(tabId)) break;
        // Did the tap land in a text field? Then the phone should bring up its keyboard.
        await sleep(60);
        editable = await send<{ result: { value?: boolean } }>(tabId, "Runtime.evaluate", {
          expression: `(() => { let e = document.activeElement; while (e && e.shadowRoot && e.shadowRoot.activeElement) e = e.shadowRoot.activeElement;
            return !!e && (e.isContentEditable || e.tagName === "TEXTAREA" || (e.tagName === "INPUT" && !/^(button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/i.test(e.type))); })()`,
          returnByValue: true,
        }, undefined, 1_000).then((r) => r.result.value === true).catch(() => false);
        break;
      }
      case "take":
        // Only the take-over above: the "Take over" button.
        break;
      case "text":
        await unlessDialog(tabId, send(tabId, "Input.insertText", { text: String(p.text ?? "").slice(0, 10_000) }));
        break;
      case "key":
        await pressKey(tabId, String(p.key ?? ""));
        break;
      case "scroll": {
        // Programmatic: synthetic wheel events never reach a background tab (see page.scroll).
        const fn = `function (x, y, dx, dy) {
          const canScroll = (el) => {
            if (!el || el === document.body || el === document.documentElement) return false;
            const st = getComputedStyle(el);
            return (/(auto|scroll|overlay)/.test(st.overflowY) && el.scrollHeight > el.clientHeight) ||
                   (/(auto|scroll|overlay)/.test(st.overflowX) && el.scrollWidth > el.clientWidth);
          };
          let el = document.elementFromPoint(x, y);
          while (el && !canScroll(el)) el = el.parentElement;
          (el || document.scrollingElement || document.documentElement).scrollBy({ left: dx, top: dy, behavior: "instant" });
        }`;
        const n = (v: unknown) => Math.max(-5_000, Math.min(5_000, Number(v) || 0));
        await send(tabId, "Runtime.evaluate", { expression: `(${fn})(${x}, ${y}, ${n(p.dx)}, ${n(p.dy)})` });
        break;
      }
      default:
        throw new ActionError(`Unknown input ${JSON.stringify(p.kind)}`, "bad_request");
    }
    return { ok: true, tookOver, editable };
  },

  async "page.read"(s, p) {
    const tabId = Number(p.tabId);
    await prepare(s, tabId);
    const offset = Number(p.offset ?? 0);
    const maxChars = Number(p.maxChars ?? 20_000);
    const { result, exceptionDetails } = await send(tabId, "Runtime.evaluate", {
      expression: `(() => {
        const root = ${p.selector ? `document.querySelector(${JSON.stringify(p.selector)})` : "document.body"};
        return root ? root.innerText : null;
      })()`,
      returnByValue: true,
    });
    if (exceptionDetails) throw new ActionError(exceptionDetails.text);
    if (result.value === null) throw new ActionError(`No element matches selector ${p.selector}.`);
    const text = String(result.value ?? "").replace(/\n{3,}/g, "\n\n");
    return {
      ...(await pageState(tabId)),
      text: text.slice(offset, offset + maxChars),
      totalChars: text.length,
      ...(offset + maxChars < text.length ? { nextOffset: offset + maxChars } : {}),
    };
  },

  async "page.eval"(s, p) {
    const tabId = Number(p.tabId);
    await prepare(s, tabId);
    const res = await unlessDialog(
      tabId,
      send(tabId, "Runtime.evaluate", { expression: String(p.expression), awaitPromise: true, returnByValue: true, userGesture: true, timeout: 30_000 }),
    );
    if (!res) return { value: null, dialog: dialogs.get(tabId) };
    const { result, exceptionDetails } = res;
    if (exceptionDetails) throw new ActionError(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return { value: result.value ?? (result.type === "undefined" ? null : result.description) };
  },

  // A monitor is read-only. It must not attach the debugger, take back a
  // handed-over tab, or consume the interrupt meant for the next user action.
  async "page.condition"(s, p) {
    const tabId = Number(p.tabId);
    assertOwnsTab(s, tabId);
    if (s.interrupted || s.handback?.tabId === tabId) throw new ActionError("User took control.", "interrupted");
    const tab = await chrome.tabs.get(tabId);
    assertUsableTab(tab);
    if (tab.status !== "complete") return false;
    const [check] = await chrome.scripting.executeScript({
      target: { tabId },
      func: ({ text, selector, urlIncludes, gone }) => {
        if (document.readyState !== "complete") return false;
        const node = selector ? document.querySelector(selector) : document.body;
        const present = !!node && (!selector || !!node.getClientRects().length)
          && (!text || (node as HTMLElement).innerText?.includes(text))
          && (!urlIncludes || location.href.includes(urlIncludes));
        return gone ? !present : !!present;
      },
      args: [{ text: p.text, selector: p.selector, urlIncludes: p.urlIncludes, gone: p.gone }],
    });
    if (typeof check?.result !== "boolean") throw new ActionError("Could not check the page. Verify the CSS selector.");
    return check.result;
  },

  async "page.wait"(s, p) {
    const tabId = Number(p.tabId);
    await prepare(s, tabId);
    const timeout = Math.min(Number(p.timeoutMs ?? 10_000), 60_000);
    const start = Date.now();
    if (!p.text && !p.selector && !p.urlIncludes) {
      if (p.ms) {
        await sleep(Math.min(Number(p.ms), 30_000));
        return pageState(tabId);
      }
      await waitForLoad(tabId, timeout);
      return pageState(tabId);
    }
    const expr = `(() => {
      ${p.text ? `if (!document.body || !document.body.innerText.includes(${JSON.stringify(p.text)})) return ${!!p.gone};` : ""}
      ${p.selector ? `{ const el = document.querySelector(${JSON.stringify(p.selector)}); if (!el || !(el.offsetWidth || el.offsetHeight || el.getClientRects().length)) return ${!!p.gone}; }` : ""}
      ${p.urlIncludes ? `if (!location.href.includes(${JSON.stringify(p.urlIncludes)})) return ${!!p.gone};` : ""}
      return ${!p.gone};
    })()`;
    while (Date.now() - start < timeout) {
      await takeInterrupt(s);
      const { result } = await send(tabId, "Runtime.evaluate", { expression: expr, returnByValue: true }).catch(() => ({ result: { value: false } }));
      if (result.value === true) return { ...(await pageState(tabId)), waitedMs: Date.now() - start };
      await sleep(250);
    }
    throw new ActionError(`Timed out after ${timeout}ms waiting for ${JSON.stringify({ text: p.text, selector: p.selector, urlIncludes: p.urlIncludes, gone: !!p.gone })}.`, "timeout");
  },

  async "page.upload"(s, p) {
    const tabId = Number(p.tabId);
    const tab = await prepare(s, tabId);
    const files: string[] = (Array.isArray(p.files) ? p.files : [p.files]).map(String);
    const target = resolveRef(tabId, p.ref);
    await send(tabId, "DOM.setFileInputFiles", { files, backendNodeId: target.backendNodeId }, target.frame?.sessionId);
    return { ...(await pageState(tabId)), uploaded: files };
  },

  async "page.dialog"(s, p) {
    const tabId = Number(p.tabId);
    await takeInterrupt(s);
    assertOwnsTab(s, tabId);
    const dialog = dialogs.get(tabId);
    if (!dialog) {
      // A dialog that opened while the debugger was detached (idle) was never reported: try anyway.
      if (!isAttached(tabId)) await attach(tabId);
      try {
        await send(tabId, "Page.handleJavaScriptDialog", { accept: !!p.accept, promptText: p.promptText });
      } catch {
        throw new ActionError("No dialog is open on this tab.");
      }
      return { handled: { type: "dialog" }, accepted: !!p.accept };
    }
    await send(tabId, "Page.handleJavaScriptDialog", { accept: !!p.accept, promptText: p.promptText });
    dialogs.delete(tabId);
    return { handled: dialog, accepted: !!p.accept };
  },

  // browser_done: close the agent's tabs except keepTabIds, which leave the group.
  // keepGroup (the thread ended without browser_done): keep every tab, in its group, collapsed,
  // so the user still finds what the agent was doing, but with the debugger and overlay gone.
  async "session.release"(s, p) {
    const keep = new Set<number>((p.keepTabIds ?? []).map(Number));
    const keepGroup = p.keepGroup === true;
    const closeTabs = !keepGroup && p.closeTabs !== false;
    for (const tabId of [...s.tabIds]) {
      await hideOverlay(tabId);
      await detach(tabId);
      // The in-memory attach state is lost if the service worker restarted; detach anyway so
      // tabs that stay open never keep Chrome's "debugging this browser" bar.
      await chrome.debugger.detach({ tabId }).catch(() => {});
      forgetTab(tabId);
      relayTabs.delete(tabId);
      if (closeTabs && !keep.has(tabId)) await chrome.tabs.remove(tabId).catch(() => {});
      else {
        if (!keepGroup) await chrome.tabs.ungroup(tabId).catch(() => {});
        // The tab is the user's again: no thread badge (the next thread may get this number).
        await unmarkTab(tabId);
      }
    }
    const kept = keepGroup ? s.tabIds.length : closeTabs ? s.tabIds.filter((id) => keep.has(id)).length : s.tabIds.length;
    if (keepGroup && s.groupId !== undefined) {
      // A finished thread's group gives up its number and colour, which a new thread may get.
      // Unlink it from the thread first: recolouring fires the "user recoloured a group"
      // listener, which must not adopt grey and badge the tabs again.
      const groupId = s.groupId;
      s.groupId = undefined;
      await persist();
      // Collapsing would pull the user off a tab they are looking at; leave the group open then.
      const watched = await chrome.tabs.query({ groupId, active: true }).catch(() => []);
      await chrome.tabGroups.update(groupId, { title: threadGroupTitle(undefined, s.title), color: "grey", ...(watched.length ? {} : { collapsed: true }) }).catch(() => {});
    }
    await dropSession(s.id);
    return { released: true, kept };
  },

  /**
   * The agent gives the user a tab for a step only they can do (log in, 2FA, a CAPTCHA). The
   * debugger lets go, and the page shows the agent's request with Hand back.
   */
  async "session.handover"(s, p) {
    await takeInterrupt(s);
    const tabId = Number(p.tabId);
    assertOwnsTab(s, tabId);
    assertUsableTab(await chrome.tabs.get(tabId));
    const ask = String(p.message ?? "").trim().slice(0, 300);
    await setHandback(s, tabId, ask);
    await detach(tabId);
    relayTabs.delete(tabId);
    if (s.groupId !== undefined) await chrome.tabGroups.update(s.groupId, { collapsed: false }).catch(() => {});
    await showYourTurn(tabId, s);
    return {
      tab: tabId,
      canHandBack: !!s.link,
      next: s.link
        ? "The tab shows your request with a Hand back button. Tell the user in chat what you need, then end your turn: when they hand the tab back, their note arrives in this thread as a new message."
        : "The tab shows your request. This agent is not in a T3 Code thread, so the user will answer in chat.",
    };
  },

  /** The control page's Hand back (the page's own button goes through the background). */
  async "session.handback"(s, p) {
    return handBack(s, String(p.note ?? ""));
  },

  /** Stop the thread as if the user pressed Stop (used by the remote control page). */
  async "session.stop"(s, p) {
    await stopHandler?.(s, String(p.reason ?? "pressed Stop on the Agent Tabs control page"));
    return { stopped: s.id };
  },

  /** Load the build that is on disk now (used by `agent-tabs reload-extension` after a rebuild). */
  async "extension.reload"() {
    setTimeout(() => chrome.runtime.reload(), 150);
    return { reloading: true, version: chrome.runtime.getManifest().version };
  },

  // ---- CDP relay (agent-browser `connect`) --------------------------------------------

  async "cdp.attach"(s, p) {
    const tabId = Number(p.tabId);
    await prepare(s, tabId);
    relayTabs.add(tabId);
    return { attached: tabId };
  },

  async "cdp.detach"(_s, p) {
    relayTabs.delete(Number(p.tabId));
    return {};
  },

  async "cdp.send"(s, p) {
    const tabId = Number(p.tabId);
    await takeInterrupt(s);
    assertOwnsTab(s, tabId);
    const method = String(p.method);
    if (method === "Page.navigate" && p.params?.url) assertWebUrl(String(p.params.url));
    // Agents work in the background; only browser_open with focus brings a tab forward.
    if (method === "Page.bringToFront") return {};
    if (!isAttached(tabId)) await attach(tabId);
    try {
      return await send(tabId, method, p.params, p.childSessionId);
    } catch (err) {
      throw new ActionError(String((err as Error).message ?? err), "cdp_error");
    }
  },
};

/** Tabs whose CDP events are streamed to the daemon for the relay. */
export const relayTabs = new Set<number>();

export async function dispatch(info: SessionInfo, method: string, params: Params = {}): Promise<unknown> {
  const handler = handlers[method];
  if (!handler) throw new ActionError(`Unknown method ${method}`, "unknown_method");
  const s = await getSession(info);
  const tabId = Number(params.tabId);
  if (!Number.isInteger(tabId)) return handler(s, params);
  const done = markBusy(tabId);
  try {
    return await handler(s, params);
  } finally {
    done();
  }
}
