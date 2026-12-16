/**
 * Shared OS/browser `prefers-color-scheme: dark` query and change watcher.
 * Reused by both `PageEnvironmentObserver` (`observer.ts`) and
 * `FileIconsRuntimeController` (`file-icons-entry.ts`) with zero duplication.
 */

export interface SystemColorSchemeWatcher {
  getMatches(): boolean;
  stop(): void;
}

type LegacyMediaQueryList = MediaQueryList & {
  addListener?: (fn: (event: MediaQueryListEvent) => void) => void;
  removeListener?: (fn: (event: MediaQueryListEvent) => void) => void;
};

/**
 * Safely query `prefers-color-scheme: dark` in browsers and happy-dom/Node tests.
 */
export function getSystemPrefersDark(win?: Window): boolean {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  try {
    if (target && typeof target.matchMedia === 'function') {
      return target.matchMedia('(prefers-color-scheme: dark)').matches;
    }
  } catch {
    // Ignore in environments without matchMedia support.
  }
  return true;
}

/**
 * Subscribe to live `prefers-color-scheme: dark` changes on `win`, supporting both
 * modern `addEventListener('change')` and legacy `addListener()` safely.
 */
export function watchSystemColorScheme(
  win: Window,
  onChange: (prefersDark: boolean) => void,
): SystemColorSchemeWatcher {
  let mediaQuery: LegacyMediaQueryList | null = null;
  let listener: ((event: MediaQueryListEvent) => void) | null = null;
  let stopped = false;

  try {
    if (typeof win.matchMedia === 'function') {
      const mql = win.matchMedia(
        '(prefers-color-scheme: dark)',
      ) as LegacyMediaQueryList;
      mediaQuery = mql;
      listener = (event: MediaQueryListEvent): void => {
        if (!stopped) {
          onChange(event.matches);
        }
      };

      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', listener);
      } else if (typeof mql.addListener === 'function') {
        mql.addListener(listener);
      }
    }
  } catch {
    // Ignore matchMedia limitations in synthetic environments.
  }

  return {
    getMatches(): boolean {
      if (mediaQuery) {
        return mediaQuery.matches;
      }
      return getSystemPrefersDark(win);
    },
    stop(): void {
      if (stopped) {
        return;
      }
      stopped = true;
      if (mediaQuery && listener) {
        try {
          if (typeof mediaQuery.removeEventListener === 'function') {
            mediaQuery.removeEventListener('change', listener);
          } else if (typeof mediaQuery.removeListener === 'function') {
            mediaQuery.removeListener(listener);
          }
        } catch {
          // Ignore cleanup errors.
        }
      }
      mediaQuery = null;
      listener = null;
    },
  };
}
