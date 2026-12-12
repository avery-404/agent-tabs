import { createQueue } from "./serial";
import { sessionForTab } from "./sessions";
import { isWebUrl } from "./urls";

export interface Recording {
  tabId: number;
  origin: string;
  steps: string[];
  active: boolean;
}

const queue = createQueue();
const alarm = "end-recording";

// Only injected by the extension popup into the chosen main frame. Never read
// input values, keyboard events, link destinations, cookies or document text.
function demonstrate(origin: string) {
  if (location.origin !== origin) return false;
  const controller = new AbortController();
  function stop(message: { kind: string }) {
    if (message.kind !== "end-demo") return;
    controller.abort();
    chrome.runtime.onMessage.removeListener(stop);
  }
  chrome.runtime.onMessage.addListener(stop);
  const record = (event: Event) => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const click = event.type === "click";
    const el = event.target.closest<HTMLElement>(click ? 'a[href],button,[role="button"],[role="tab"]' : 'input,select,textarea');
    if (!el || el.closest('[contenteditable],agent-tabs-overlay')) return;
    if (el instanceof HTMLInputElement && /^(password|hidden|file)$/i.test(el.type)) return;
    if (/password|one-time-code|cc-|secret|token|card|otp|cvv|pin\b/i.test([el.getAttribute("autocomplete"), el.getAttribute("name"), el.id].join(" "))) return;
    const label = el.getAttribute("aria-label") || (click ? el.innerText : el.getAttribute("name")) || el.localName;
    const target = label.replace(/\S+@\S+|https?:\/\/\S+|\d{4,}/g, "[redacted]").replace(/\s+/g, " ").trim().slice(0, 64);
    const action = click ? "Click" : el instanceof HTMLSelectElement ? "Choose an option for"
      : el instanceof HTMLInputElement && /^(checkbox|radio)$/.test(el.type) ? "Set" : "Fill";
    void chrome.runtime.sendMessage({ kind: "demo-step", step: `${action} ${JSON.stringify(target)}${click ? "" : " using the user’s requested value"}` }).catch(() => stop({ kind: "end-demo" }));
  };
  for (const type of ["click", "change"]) document.addEventListener(type, record, { capture: true, signal: controller.signal });
  window.addEventListener("pagehide", () => stop({ kind: "end-demo" }), { once: true, signal: controller.signal });
  return true;
}

export async function currentRecording(): Promise<Recording | undefined> {
  return (await chrome.storage.session.get("recording")).recording as Recording | undefined;
}

async function attach(rec: Recording) {
  const [result] = await chrome.scripting.executeScript({ target: { tabId: rec.tabId }, func: demonstrate, args: [rec.origin] });
  if (!result?.result) throw new Error("Tab changed site.");
}

async function finish(rec: Recording) {
  rec.active = false;
  await chrome.storage.session.set({ recording: rec });
  await chrome.alarms.clear(alarm);
  await chrome.tabs.sendMessage(rec.tabId, { kind: "end-demo" }).catch(() => {});
  await chrome.action.setBadgeText({ tabId: rec.tabId, text: null as unknown as string }).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.kind !== "demo" && msg?.kind !== "demo-step") return;
  const popup = sender.url === chrome.runtime.getURL("popup.html");
  if (msg.kind === "demo" && !popup) return;
  queue(async () => {
    const rec = await currentRecording();
    if (msg.kind === "demo-step") {
      if (!rec?.active || sender.tab?.id !== rec.tabId || sender.frameId !== 0 || sender.origin !== rec.origin) return;
      rec.steps.push(msg.step);
      if (rec.steps.length >= 100) await finish(rec);
      else await chrome.storage.session.set({ recording: rec });
    } else if (msg.action === "start") {
      if (rec) throw new Error("Finish or discard the previous recording first.");
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab?.id || !tab.url || !isWebUrl(tab.url) || tab.incognito || await sessionForTab(tab.id)) {
        throw new Error("Choose a regular web tab that no agent controls.");
      }
      const draft = { tabId: tab.id, origin: new URL(tab.url).origin, steps: [], active: true };
      await attach(draft);
      await chrome.storage.session.set({ recording: draft });
      await chrome.alarms.create(alarm, { delayInMinutes: 15 });
      await chrome.action.setBadgeText({ tabId: tab.id, text: "REC" });
    } else if (rec) {
      if (rec.active) await finish(rec);
      if (msg.action === "discard") await chrome.storage.session.remove("recording");
    }
  }).then(() => reply({}), e => reply({ error: e.message }));
  return true;
});

function update(tabId?: number, url?: string) {
  void queue(async () => {
    const rec = await currentRecording();
    if (!rec?.active || (tabId !== undefined && rec.tabId !== tabId)) return;
    if (url && isWebUrl(url) && new URL(url).origin === rec.origin && !(await sessionForTab(rec.tabId))) {
      await attach(rec).catch(() => finish(rec));
    } else await finish(rec);
  });
}

chrome.alarms.onAlarm.addListener(a => { if (a.name === alarm) update(); });
chrome.tabs.onRemoved.addListener(id => update(id));
chrome.webNavigation.onCommitted.addListener(e => {
  if (e.frameId === 0) update(e.tabId, e.url);
});
