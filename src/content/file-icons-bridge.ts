/**
 * Zero-side-effect shared constants, bridge interface, and typed `Window`
 * augmentation between `content.js` and the dynamically registered `file-icons.js`
 * content script.
 *
 * Kept separate from `file-icons-entry.ts` so importing these keys in
 * `src/content/index.ts` NEVER pulls `file-explorer-icons.ts` or the 7-platform
 * selector tables into `content.js`.
 */

import type {
  ExtensionSettings,
  FileExplorerProviderId,
} from '../shared/types';

export const FILE_ICONS_RUNTIME_KEY = '__ctpFileIconsRuntime' as const;
export const FILE_ICONS_CSP_FALLBACK_KEY = '__ctpFileIconsCspFallback' as const;
export const CONTENT_OBSERVERS_ACTIVE_KEY =
  '__ctpContentObserversActive' as const;
export const CONTENT_SETTINGS_ACTIVE_KEY =
  '__ctpContentSettingsActive' as const;
export const CONTENT_BOOTSTRAPPED_KEY = '__ctpContentLoaded' as const;

export interface FileIconsRuntimeBridge {
  getStyledCount(): number;
  getActiveProvider(): FileExplorerProviderId | 'custom' | null;
  hasPending(): boolean;
  flushPending(): Promise<void>;
  rescanSync(): number;
  ensureIntact?(): void;
  syncFromSettings(settings: ExtensionSettings, prefersDark: boolean): void;
  teardown(): void;
}

export interface NavigationEventTargetLike {
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}

export interface IdleDeadlineLike {
  readonly didTimeout: boolean;
  timeRemaining(): number;
}

declare global {
  interface Window {
    __ctpFileIconsRuntime?: FileIconsRuntimeBridge;
    __ctpFileIconsCspFallback?: (css: string) => void;
    __ctpContentObserversActive?: boolean;
    __ctpContentSettingsActive?: boolean;
    __ctpContentLoaded?: boolean;
    navigation?: NavigationEventTargetLike;
    MutationObserver?: typeof MutationObserver;
  }
}
