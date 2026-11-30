'use client';

/**
 * Bridge to the Android app (repo `mcc-android`): the app injects `window.MCCNative` into the page and calls
 * `window.__mccNative.*`. In a normal browser there is no bridge and everything here does nothing.
 */
interface Bridge {
  version(): string;
  haptic(kind: HapticKind): void;
  setTheme(theme: 'light' | 'dark'): void;
  ready(): void;
  openExternal(url: string): void;
}

export type HapticKind = 'tick' | 'tap' | 'success' | 'warning';

declare global {
  interface Window {
    MCCNative?: Bridge;
    __mccNative?: { open(path: string, dictate?: boolean): void; dictate(): void; back(): boolean };
  }
}

function bridge(): Bridge | null {
  return typeof window !== 'undefined' ? (window.MCCNative ?? null) : null;
}

export function isNativeApp(): boolean {
  return !!bridge();
}

// ---- haptics (switch in Settings → Общие, stored on the device)

const HAPTICS_KEY = 'mccHaptics';
export function hapticsEnabled(): boolean {
  return typeof localStorage !== 'undefined' && localStorage.getItem(HAPTICS_KEY) !== '0';
}
export function setHapticsEnabled(on: boolean) {
  localStorage.setItem(HAPTICS_KEY, on ? '1' : '0');
}

export function haptic(kind: HapticKind) {
  const b = bridge();
  if (b && hapticsEnabled()) b.haptic(kind);
}

let lastTick = 0;
/** Text is streaming into the open chat: a light tick, at most ~11 per second. */
export function hapticTick() {
  const now = performance.now();
  if (now - lastTick < 90) return;
  lastTick = now;
  haptic('tick');
}

export function nativeTheme(theme: 'light' | 'dark') {
  bridge()?.setTheme(theme);
}

// ---- dictation asked by the app (Key Mapper, shortcut, assistant button)

let dictateUntil = 0;
/** Composer: start recording if the app asked for it recently (consumed once). */
export function takeDictateRequest(): boolean {
  const ok = dictateUntil > Date.now();
  dictateUntil = 0;
  return ok;
}
function requestDictate() {
  dictateUntil = Date.now() + 15_000;
  // after React has rendered the screen we navigated to; a composer mounted later checks takeDictateRequest()
  setTimeout(() => window.dispatchEvent(new Event('mcc:dictate')), 80);
}

/** Back button of the phone: close an open dialog / sheet / menu (Radix closes on Escape). */
function closeOverlay(): boolean {
  const open = document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]');
  if (!open) return false;
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
  return true;
}

export function initNative(navigate: (path: string) => void) {
  const b = bridge();
  if (!b) return;
  window.__mccNative = {
    open(path, dictate) {
      navigate(path);
      if (dictate) requestDictate();
    },
    dictate: requestDictate,
    back: closeOverlay,
  };
  b.setTheme(document.documentElement.classList.contains('dark') ? 'dark' : 'light');
  b.ready();
}
