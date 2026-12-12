import { setTimeout as delay } from "node:timers/promises";

interface Watch {
  controller: AbortController;
  state: "watching" | "matched" | "expired" | "cancelled" | "failed";
  error?: string;
  done?: Promise<void>;
}

// One watch per owned tab. Neither the condition nor any page text goes into
// MCP notifications. A waiting tool can join the same check without polling.
export class Monitors {
  private watches = new Map<number, Watch>();

  cancel(tab: number) {
    const watch = this.watches.get(tab);
    if (watch?.state === "watching") {
      watch.state = "cancelled";
      watch.controller.abort();
    }
    this.watches.delete(tab);
  }

  clear() {
    for (const tab of this.watches.keys()) this.cancel(tab);
  }

  async run(tab: number, action: string, timeoutMs: number, check: () => Promise<boolean>, notify: (state: string) => void, signal: AbortSignal) {
    let watch = this.watches.get(tab);
    if (action === "start") {
      if (watch?.state === "watching") throw new Error("Cancel the existing monitor on this tab first.");
      watch = { controller: new AbortController(), state: "watching" };
      this.watches.set(tab, watch);
      watch.done = this.observe(watch, timeoutMs, check, notify);
    }
    if (!watch) throw new Error("No monitor on this tab.");
    if (action === "cancel") this.cancel(tab);
    if (action === "wait" && watch.state === "watching") {
      const stop = () => this.cancel(tab);
      signal.addEventListener("abort", stop, { once: true });
      try { await watch.done; } finally { signal.removeEventListener("abort", stop); }
    }
    return { tab, state: watch.state, error: watch.error };
  }

  private async observe(watch: Watch, timeout: number, check: () => Promise<boolean>, notify: (state: string) => void) {
    const deadline = Date.now() + timeout;
    const { signal } = watch.controller;
    try {
      while (!signal.aborted && Date.now() < deadline) {
        const matched = await check();
        if (signal.aborted) return;
        if (matched && Date.now() <= deadline) {
          watch.state = "matched";
          break;
        }
        // Keep background work below one read every two seconds per tab.
        await delay(Math.min(2000, deadline - Date.now()), undefined, { signal });
      }
      if (watch.state === "watching") watch.state = "expired";
    } catch (error) {
      if (signal.aborted) return;
      watch.state = "failed";
      watch.error = (error as Error).message;
    }
    if (!signal.aborted) notify(watch.state);
  }
}
