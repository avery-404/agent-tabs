// Watched from a phone, the agent's tab is laid out at the phone's size. Anything else (a desktop
// browser on the control page, a broken request) must leave the user's tab at its own size.
import { describe, expect, it } from "vitest";
import { phoneScreen } from "../../extension/src/phone";

describe("phoneScreen", () => {
  it("takes a phone's screen as it is", () => {
    expect(phoneScreen({ width: 430, height: 932, dpr: 3 })).toEqual({ width: 430, height: 932, dpr: 3 });
  });

  it("leaves the tab alone for a desktop screen or no screen at all", () => {
    expect(phoneScreen({ width: 1280, height: 800, dpr: 1 })).toBeUndefined();
    expect(phoneScreen(undefined)).toBeUndefined();
    expect(phoneScreen({ width: "wide", height: 900 })).toBeUndefined();
    expect(phoneScreen({ width: 100, height: 900 })).toBeUndefined();
  });

  it("keeps a strange screen within bounds", () => {
    expect(phoneScreen({ width: 390.4, height: 99_999, dpr: 9 })).toEqual({ width: 390, height: 2_400, dpr: 3 });
    expect(phoneScreen({ width: 390, height: 844 })).toEqual({ width: 390, height: 844, dpr: 1 });
  });
});
