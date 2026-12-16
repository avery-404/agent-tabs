// 擴充端「只能控制自己開的分頁」限制的單元測試。
// 這裡不載入 Chrome，而是用最小 stub 取代 globalThis.chrome，再直接呼叫 commands.ts 的 dispatch。
// 重點：tabs.list 不論 scope 為何都只回自己的分頁（也不對其他分頁注入腳本），
// tabs.claim 一律拒絕，其他操作別人分頁的指令也會被 not_owned 擋下。
import { beforeAll, describe, expect, it } from "vitest";

// 兩個分頁：7 是這個 session 自己的，8 是使用者自己的（不屬於任何 session）。
const ownTab = { id: 7, windowId: 1, index: 0, url: "https://own.example/a", title: "Own tab", active: false, status: "complete", discarded: false };
const userTab = { id: 8, windowId: 1, index: 1, url: "https://private.example/b", title: "User's private tab", active: false, status: "complete", discarded: false };
const tabs = new Map<number, any>([[7, ownTab], [8, userTab]]);

const injected: number[] = []; // 記錄 executeScript 碰過哪些分頁
let savedSessions: any[] = [];
let tabsQueryCalled = false;

const noopListener = { addListener() {}, removeListener() {} };

beforeAll(async () => {
  (globalThis as any).chrome = {
    debugger: { onEvent: noopListener, onDetach: noopListener, attach: async () => {}, detach: async () => {} },
    runtime: { onMessage: noopListener, onInstalled: noopListener, onStartup: noopListener },
    alarms: { onAlarm: noopListener, create: async () => {}, clear: async () => {} },
    webNavigation: { onCommitted: noopListener },
    tabs: {
      onRemoved: noopListener,
      onUpdated: noopListener,
      onActivated: noopListener,
      get: async (id: number) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab with id ${id}`);
        return t;
      },
      // 若 tabs.list 還想查詢所有視窗的分頁，這裡會立刻拋錯讓測試失敗。
      query: async () => {
        tabsQueryCalled = true;
        throw new Error("chrome.tabs.query must not be used to list user tabs");
      },
      update: async () => ({}),
      remove: async () => {},
      group: async () => 1,
      ungroup: async () => {},
      getZoom: async () => 1,
    },
    windows: { get: async () => ({ id: 1, type: "normal", incognito: false, state: "normal" }), getAll: async () => [] },
    tabGroups: { get: async () => undefined, update: async () => ({}) },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setBadgeTextColor: async () => {} },
    storage: {
      session: {
        get: async () => ({ sessions: savedSessions }),
        set: async (v: any) => { if (v.sessions) savedSessions = v.sessions; },
        remove: async () => {},
      },
      local: { get: async () => ({}), set: async () => {} },
    },
    scripting: {
      executeScript: async ({ target, args }: any) => {
        injected.push(target.tabId);
        // 模擬頁面內容搜尋：只有自己的分頁 7 含有 "ownword"。
        return [{ result: target.tabId === 7 && args?.[0] === "ownword" }];
      },
    },
  };
  savedSessions = [{ id: "s1", title: "Test thread", tabIds: [7], createdAt: 0 }];
  await import("../../extension/src/commands");
});

async function call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const { dispatch } = await import("../../extension/src/commands");
  return dispatch({ id: "s1", title: "Test thread" }, method, params);
}

async function failure(method: string, params: Record<string, unknown> = {}): Promise<{ message: string; code?: string }> {
  try {
    await call(method, params);
  } catch (err) {
    return err as { message: string; code?: string };
  }
  throw new Error(`${method} should have failed`);
}

describe("extension: only this session's own tabs", () => {
  it("tabs.list ignores scope='all' and returns only the session's tabs", async () => {
    tabsQueryCalled = false;
    const list = (await call("tabs.list", { scope: "all" })) as Array<{ tabId: number }>;
    expect(list.map((t) => t.tabId)).toEqual([7]);
    expect(tabsQueryCalled).toBe(false);
  });

  it("tabs.list search never touches the user's other tabs", async () => {
    injected.length = 0;
    // 標題搜尋：使用者的分頁標題含 private，但不該出現。
    const byTitle = (await call("tabs.list", { scope: "all", query: "private" })) as Array<{ tabId: number }>;
    expect(byTitle).toEqual([]);
    // 內容搜尋：只對自己的分頁注入腳本，使用者的分頁 8 完全沒被碰到。
    const none = (await call("tabs.list", { scope: "all", query: "secret", content: true })) as Array<{ tabId: number }>;
    expect(none).toEqual([]);
    expect(injected).toEqual([7]);
    injected.length = 0;
    const hit = (await call("tabs.list", { scope: "all", query: "ownword", content: true })) as Array<{ tabId: number }>;
    expect(hit.map((t) => t.tabId)).toEqual([7]);
    expect(injected).toEqual([7]);
  });

  it("tabs.claim is always rejected and does not add the tab", async () => {
    const err = await failure("tabs.claim", { tabId: 8 });
    expect(err.code).toBe("claim_disabled");
    expect(err.message).toMatch(/browser_open/);
    const own = savedSessions.find((s) => s.id === "s1");
    expect(own.tabIds).toEqual([7]);
  });

  it("other commands refuse tabs the session does not own", async () => {
    expect((await failure("page.snapshot", { tabId: 8 })).code).toBe("not_owned");
    expect((await failure("cdp.attach", { tabId: 8 })).code).toBe("not_owned");
    expect((await failure("tabs.close", { tabId: 8 })).code).toBe("not_owned");
    expect((await failure("session.handover", { tabId: 8, message: "hi" })).code).toBe("not_owned");
  });
});
