'use client';

import { useRef } from 'react';

/**
 * Long press for touch (not mouse): `onLong` after `ms` if the finger stays put. Scrolling cancels it (the browser sends
 * pointercancel), and the click that follows a long press is swallowed — check `consumed()` in onClick.
 */
export function useLongPress(onLong: () => void, ms = 450) {
  const timer = useRef(0);
  const start = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const cancel = () => {
    clearTimeout(timer.current);
    start.current = null;
  };
  return {
    handlers: {
      onPointerDown: (e: React.PointerEvent) => {
        if (e.pointerType === 'mouse') return;
        fired.current = false;
        start.current = { x: e.clientX, y: e.clientY };
        clearTimeout(timer.current);
        timer.current = window.setTimeout(() => {
          start.current = null;
          fired.current = true;
          onLong();
        }, ms);
      },
      onPointerMove: (e: React.PointerEvent) => {
        const s = start.current;
        if (s && Math.hypot(e.clientX - s.x, e.clientY - s.y) > 10) cancel();
      },
      onPointerUp: cancel,
      onPointerCancel: cancel,
      onPointerLeave: cancel,
      // Android: long press = contextmenu (text selection / link menu) — ours instead
      onContextMenu: (e: React.MouseEvent) => {
        if (start.current || fired.current) e.preventDefault();
      },
    },
    /** True once right after a long press: the click it produced must not open the chat. */
    consumed() {
      const f = fired.current;
      fired.current = false;
      return f;
    },
  };
}
