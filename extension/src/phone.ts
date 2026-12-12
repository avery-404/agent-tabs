// The control page tells the extension the size of the screen watching a tab. A phone (narrower
// than 800 CSS pixels) gets the tab laid out at its own size, so sites show their mobile layout.

export interface PhoneScreen {
  width: number;
  height: number;
  dpr: number;
}

/** A phone screen the page asked for, within sane bounds, or undefined (no phone: leave the tab alone). */
export function phoneScreen(v: unknown): PhoneScreen | undefined {
  const o = v as Partial<PhoneScreen> | undefined;
  const width = Math.round(Number(o?.width));
  const height = Math.round(Number(o?.height));
  if (!(width >= 240 && width < 800 && height >= 240)) return undefined;
  return { width, height: Math.min(height, 2_400), dpr: Math.min(3, Math.max(1, Number(o?.dpr) || 1)) };
}
