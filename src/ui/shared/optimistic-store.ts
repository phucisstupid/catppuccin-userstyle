/**
 * Shared monotonic optimistic-save & external-reconciliation coordinator for
 * Popup and Options UI stores.
 *
 * Guarantees:
 * - `saveSeq` orders outgoing writes & authoritative snapshots so stale
 *   responses never overwrite newer UI edits.
 * - `lastConfirmedSeq` ensures an older slow response settling after a newer
 *   confirmed write/import can never regress `lastConfirmedSettings`.
 * - Once all in-flight writes and debounced edits drain, the UI always
 *   converges to `lastConfirmedSettings` and reconciles any external
 *   `storage.onChanged` updates that arrived while busy.
 *
 * Intentionally imports only `storage-light` (`cloneSettings`) so `popup.js`
 * never pulls `css-sanitize.ts` into its bundle.
 */

import { requestSettings } from '../../shared/messaging';
import { cloneSettings } from '../../shared/storage-light';
import type { ExtensionSettings } from '../../shared/types';

export type SettingsWriteResponse =
  | { readonly ok: true; readonly settings?: ExtensionSettings }
  | { readonly ok: false; readonly error: string };

export interface OptimisticWriteParams {
  readonly optimistic: ExtensionSettings;
  readonly applyOptimisticBeforeAwait: boolean;
  readonly execute: () => Promise<SettingsWriteResponse>;
  readonly onOfflineApply: (optimistic: ExtensionSettings) => void;
  readonly onBeforeWrite?: () => void;
  readonly onOptimisticApply: (optimistic: ExtensionSettings) => void;
  readonly onConfirmed: (confirmed: ExtensionSettings) => Promise<void> | void;
  readonly onRollback: (
    rollback: ExtensionSettings,
    errorMessage?: string,
  ) => void;
}

export interface OptimisticCoordinatorOptions {
  readonly inExtension: boolean;
  readonly isMounted: () => boolean;
  readonly getCurrentSettings: () => ExtensionSettings;
  readonly fallbackLoadSettings: () => Promise<ExtensionSettings>;
  readonly hasExtraBusy?: () => boolean;
  readonly shouldSkipExternal?: (nextSettings: ExtensionSettings) => boolean;
  readonly onExternalApplied: (nextSettings: ExtensionSettings) => void;
  readonly onReconciled: (nextSettings: ExtensionSettings) => void;
  readonly onDrainConfirmed: (confirmed: ExtensionSettings) => void;
}

export interface OptimisticSettingsCoordinator {
  isBusy(): boolean;
  initialize(settings: ExtensionSettings): void;
  markConfirmed(settings: ExtensionSettings): void;
  applyExternalSettings(nextSettings: ExtensionSettings): void;
  reconcileAfterDrain(): void;
  clearDebouncedPatch(): void;
  takeMergedPatch(
    patch: Partial<ExtensionSettings>,
    mergeWithPending?: boolean,
  ): Partial<ExtensionSettings>;
  queueDebouncedPatch(
    patch: Partial<ExtensionSettings>,
    delayMs: number,
    onOptimisticPatch: (patch: Partial<ExtensionSettings>) => void,
    onFlush: (patch: Partial<ExtensionSettings>) => void,
  ): void;
  flushDebouncedPatch(
    onFlush: (patch: Partial<ExtensionSettings>) => void,
  ): void;
  runWrite(params: OptimisticWriteParams): Promise<boolean>;
  runTrackedExclusive<T extends { readonly ok: boolean; readonly settings?: ExtensionSettings }>(
    execute: () => Promise<T>,
    onLatestConfirmed: (result: T) => void,
  ): Promise<T>;
}

const MAX_RECONCILE_PASSES = 5;

export function createOptimisticSettingsCoordinator(
  options: OptimisticCoordinatorOptions,
): OptimisticSettingsCoordinator {
  const {
    inExtension,
    isMounted,
    getCurrentSettings,
    fallbackLoadSettings,
    hasExtraBusy,
    shouldSkipExternal,
    onExternalApplied,
    onReconciled,
    onDrainConfirmed,
  } = options;

  let saveSeq = 0;
  let lastConfirmedSeq = 0;
  let inFlightSaves = 0;
  let lastConfirmedSettings: ExtensionSettings | null = null;
  let pendingDebouncedPatch: Partial<ExtensionSettings> | null = null;
  let debounceTimer: number | undefined;
  let sawExternalChangeWhileBusy = false;
  let reconcilingExternal = false;

  function isBusy(): boolean {
    return (
      inFlightSaves > 0 ||
      pendingDebouncedPatch !== null ||
      Boolean(hasExtraBusy?.())
    );
  }

  function clearDebounceTimer(): void {
    if (debounceTimer !== undefined) {
      window.clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
  }

  function clearDebouncedPatch(): void {
    clearDebounceTimer();
    pendingDebouncedPatch = null;
  }

  function recordConfirmedSettings(
    settings: ExtensionSettings,
    seq: number,
  ): void {
    if (seq > lastConfirmedSeq) {
      lastConfirmedSeq = seq;
      lastConfirmedSettings = cloneSettings(settings);
    }
  }

  async function fetchAuthoritativeSettings(): Promise<ExtensionSettings | null> {
    try {
      const res = await requestSettings();
      if (res.ok) {
        return res.settings;
      }
    } catch {
      // Fall back to direct storage.local read below.
    }
    try {
      return await fallbackLoadSettings();
    } catch {
      return null;
    }
  }

  async function reconcileExternalSettings(): Promise<void> {
    if (!inExtension || !isMounted() || reconcilingExternal) {
      return;
    }
    reconcilingExternal = true;
    try {
      let passes = 0;
      while (sawExternalChangeWhileBusy && passes < MAX_RECONCILE_PASSES) {
        if (!isMounted() || isBusy()) {
          return;
        }
        passes++;
        sawExternalChangeWhileBusy = false;
        const seqBeforeReconcile = saveSeq;

        const fetched = await fetchAuthoritativeSettings();
        if (!isMounted()) {
          return;
        }
        if (isBusy()) {
          // A new local save or debounced edit started while reconciling;
          // preserve the dirty flag so reconciliation runs once it drains.
          sawExternalChangeWhileBusy = true;
          return;
        }
        if (saveSeq !== seqBeforeReconcile) {
          if (lastConfirmedSeq <= seqBeforeReconcile) {
            // A local write started and failed while reconciling, rolling back
            // to pre-reconcile state; re-fetch to converge with storage.local.
            sawExternalChangeWhileBusy = true;
            continue;
          }
          continue;
        }
        if (fetched !== null) {
          const nextSeq = ++saveSeq;
          recordConfirmedSettings(fetched, nextSeq);
          onReconciled(cloneSettings(fetched));
        }
      }
      if (passes >= MAX_RECONCILE_PASSES) {
        sawExternalChangeWhileBusy = false;
      }
    } finally {
      reconcilingExternal = false;
    }
  }

  function reconcileAfterDrain(): void {
    if (isBusy()) {
      return;
    }
    if (lastConfirmedSettings !== null) {
      onDrainConfirmed(cloneSettings(lastConfirmedSettings));
    }
    if (sawExternalChangeWhileBusy) {
      void reconcileExternalSettings();
    }
  }

  function initialize(settings: ExtensionSettings): void {
    const seq = ++saveSeq;
    recordConfirmedSettings(settings, seq);
  }

  function markConfirmed(settings: ExtensionSettings): void {
    clearDebouncedPatch();
    const nextSeq = ++saveSeq;
    recordConfirmedSettings(settings, nextSeq);
    if (sawExternalChangeWhileBusy && !isBusy()) {
      void reconcileExternalSettings();
    }
  }

  function applyExternalSettings(nextSettings: ExtensionSettings): void {
    if (isBusy() || reconcilingExternal) {
      sawExternalChangeWhileBusy = true;
      return;
    }
    if (shouldSkipExternal?.(nextSettings)) {
      return;
    }
    const nextSeq = ++saveSeq;
    recordConfirmedSettings(nextSettings, nextSeq);
    onExternalApplied(cloneSettings(nextSettings));
  }

  function takeMergedPatch(
    patch: Partial<ExtensionSettings>,
    mergeWithPending = true,
  ): Partial<ExtensionSettings> {
    clearDebounceTimer();
    const effective =
      mergeWithPending && pendingDebouncedPatch !== null
        ? { ...pendingDebouncedPatch, ...patch }
        : patch;
    pendingDebouncedPatch = null;
    return effective;
  }

  function flushDebouncedPatch(
    onFlush: (patch: Partial<ExtensionSettings>) => void,
  ): void {
    clearDebounceTimer();
    if (pendingDebouncedPatch === null) {
      return;
    }
    const patch = pendingDebouncedPatch;
    pendingDebouncedPatch = null;
    if (!isMounted()) {
      return;
    }
    onFlush(patch);
  }

  function queueDebouncedPatch(
    patch: Partial<ExtensionSettings>,
    delayMs: number,
    onOptimisticPatch: (patch: Partial<ExtensionSettings>) => void,
    onFlush: (patch: Partial<ExtensionSettings>) => void,
  ): void {
    pendingDebouncedPatch =
      pendingDebouncedPatch !== null
        ? { ...pendingDebouncedPatch, ...patch }
        : { ...patch };
    onOptimisticPatch(patch);

    clearDebounceTimer();
    debounceTimer = window.setTimeout(() => {
      debounceTimer = undefined;
      flushDebouncedPatch(onFlush);
    }, delayMs);
  }

  async function runWrite(params: OptimisticWriteParams): Promise<boolean> {
    const {
      optimistic,
      applyOptimisticBeforeAwait,
      execute,
      onOfflineApply,
      onBeforeWrite,
      onOptimisticApply,
      onConfirmed,
      onRollback,
    } = params;

    const prevSettings = cloneSettings(
      lastConfirmedSettings ?? getCurrentSettings(),
    );
    const mySeq = ++saveSeq;

    if (!inExtension) {
      recordConfirmedSettings(optimistic, mySeq);
      onOfflineApply(optimistic);
      return true;
    }

    onBeforeWrite?.();
    if (applyOptimisticBeforeAwait) {
      onOptimisticApply(optimistic);
    }

    inFlightSaves++;
    try {
      const res = await execute();
      if (mySeq !== saveSeq) {
        if (res.ok && res.settings) {
          recordConfirmedSettings(res.settings, mySeq);
        }
        return res.ok;
      }
      if (res.ok) {
        const confirmed = res.settings ?? optimistic;
        recordConfirmedSettings(confirmed, mySeq);
        await onConfirmed(confirmed);
        return true;
      }
      const rollback = cloneSettings(lastConfirmedSettings ?? prevSettings);
      onRollback(rollback, res.error);
      return false;
    } catch (err) {
      if (mySeq === saveSeq) {
        const rollback = cloneSettings(lastConfirmedSettings ?? prevSettings);
        onRollback(
          rollback,
          err instanceof Error ? err.message : undefined,
        );
      }
      return false;
    } finally {
      inFlightSaves = Math.max(0, inFlightSaves - 1);
      reconcileAfterDrain();
    }
  }

  async function runTrackedExclusive<
    T extends { readonly ok: boolean; readonly settings?: ExtensionSettings },
  >(
    execute: () => Promise<T>,
    onLatestConfirmed: (result: T) => void,
  ): Promise<T> {
    clearDebouncedPatch();
    const mySeq = ++saveSeq;
    inFlightSaves++;
    try {
      const res = await execute();
      if (res.ok && res.settings) {
        recordConfirmedSettings(res.settings, mySeq);
        if (mySeq === saveSeq) {
          onLatestConfirmed(res);
        }
      }
      return res;
    } finally {
      inFlightSaves = Math.max(0, inFlightSaves - 1);
      reconcileAfterDrain();
    }
  }

  return {
    isBusy,
    initialize,
    markConfirmed,
    applyExternalSettings,
    reconcileAfterDrain,
    clearDebouncedPatch,
    takeMergedPatch,
    queueDebouncedPatch,
    flushDebouncedPatch,
    runWrite,
    runTrackedExclusive,
  };
}
