'use client';

import { useSyncExternalStore } from 'react';
import { nativeTheme } from '@/lib/native';

/**
 * Two themes only (light by default, dark on demand). The choice lives in the `theme` cookie,
 * shared by all *.mcc.klemid.ru sites, so the server renders the right class — no flash.
 */
export type Theme = 'light' | 'dark';

const listeners = new Set<() => void>();

function current(): Theme {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

export function setTheme(t: Theme) {
  const root = document.documentElement;
  root.classList.toggle('dark', t === 'dark');
  root.style.colorScheme = t;
  // status bar color right away; manifest colors (launch screen, Android bottom bar) on Chrome's next update check
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', t === 'dark' ? '#0a0a0a' : '#ffffff');
  document.querySelector('link[rel="manifest"]')?.setAttribute('href', t === 'dark' ? '/manifest.webmanifest?theme=dark' : '/manifest.webmanifest');
  const host = window.location.hostname;
  const domain = host.endsWith('.mcc.klemid.ru') || host === 'mcc.klemid.ru' ? '; domain=.mcc.klemid.ru' : '';
  const secure = window.location.protocol === 'https:' ? '; secure' : '';
  document.cookie = `theme=${t}; path=/; max-age=31536000; samesite=lax${domain}${secure}`;
  nativeTheme(t); // Android app: status bar, navigation bar, launch screen
  for (const l of listeners) l();
}

export function useTheme(): [Theme, (t: Theme) => void] {
  const t = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    current,
    () => 'light' as Theme,
  );
  return [t, setTheme];
}
