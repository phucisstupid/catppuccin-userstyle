import { expect } from 'vitest';
import type { SiteAdapter } from '../../src/shared/types';

export function assertBalancedBraces(css: string): void {
  let depth = 0;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    expect(depth).toBeGreaterThanOrEqual(0);
  }
  expect(depth).toBe(0);
}

// Work around a happy-dom bug where MutationObserverListener stores
// `callback: new WeakRef((record) => this.report(record))` with zero strong
// references, causing V8 GC (e.g. after 2,500-node DOM tests) to silently kill
// live MutationObservers mid-test. Pinning the WeakRef target per test and
// releasing in resetDom() keeps happy-dom's real MutationObserver deterministic.
const pinnedHappyDomObserverCallbacks: unknown[] = [];
let happyDomPatchInstalled = false;

export function installHappyDomObserverPin(): void {
  if (
    happyDomPatchInstalled ||
    typeof window === 'undefined' ||
    typeof window.MutationObserver !== 'function'
  ) {
    return;
  }
  happyDomPatchInstalled = true;
  const origObserve = window.MutationObserver.prototype.observe;
  window.MutationObserver.prototype.observe = function observeWithPinnedWeakRef(
    this: MutationObserver,
    target: Node,
    options?: MutationObserverInit,
  ): void {
    const OrigWeakRef = globalThis.WeakRef;
    class PinnedWeakRef<T extends WeakKey> extends OrigWeakRef<T> {
      constructor(value: T) {
        super(value);
        pinnedHappyDomObserverCallbacks.push(value);
      }
    }
    globalThis.WeakRef = PinnedWeakRef;
    try {
      origObserve.call(this, target, options);
    } finally {
      globalThis.WeakRef = OrigWeakRef;
    }
  };
}

export function resetDom(): void {
  pinnedHappyDomObserverCallbacks.length = 0;
  document.documentElement.innerHTML = '<head></head><body></body>';
  for (const attr of Array.from(document.documentElement.attributes)) {
    document.documentElement.removeAttribute(attr.name);
  }
}

export const MOCK_CODE_ADAPTER: SiteAdapter = {
  id: 'mock-code',
  name: 'Mock Code',
  category: 'code',
  hosts: ['mockcode.dev'],
  description: 'Mock curated adapter for controller tests',
  supportsLight: true,
  css: 'body{background:var(--ctp-bg);color:var(--ctp-text-primary);}',
};
