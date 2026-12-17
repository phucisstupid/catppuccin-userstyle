// @vitest-environment happy-dom
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { createNonThemeableDocumentDiagnostics, disarmPrepaintIfNonThemeableHtmlWrapper } from '../src/content/diagnostics';

import { registerNonThemeableDocumentResponder } from '../src/content/index';
import { CONTENT_BOOTSTRAPPED_KEY } from '../src/content/file-icons-bridge';

import {
  ADAPTIVE_RUNTIME_KEY,
  MAX_REPOSITIONS_PER_WINDOW,
  REPOSITION_WINDOW_MS,
  ROOT_ATTR_ACCENT,
  ROOT_ATTR_DARK,
  ROOT_ATTR_DISABLED,
  ROOT_ATTR_ENGINE,
  ROOT_ATTR_FLAVOR,
  STYLE_ELEMENT_ID,
  STYLE_MANAGED_ATTR,
  StyleInjector,
  detectPageNonce,
  mountAdaptiveRuntime,
  type FallbackTransport,
} from '../src/content/testing';
import { PageEnvironmentObserver } from '../src/content/observer';

import { installHappyDomObserverPin, resetDom } from './helpers/engine-harness';

installHappyDomObserverPin();

describe('StyleInjector, PageEnvironmentObserver & non-themeable documents', () => {
  beforeEach(() => {
    resetDom();
    mountAdaptiveRuntime(window);
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>)[ADAPTIVE_RUNTIME_KEY];
    resetDom();
  });

  it('mounts <style id="ctp-ext-style"> onto document.documentElement at document_start BEFORE document.head exists', () => {
    // Simulate document_start where <head> and <body> do not exist yet
    while (document.documentElement.firstChild) {
      document.documentElement.removeChild(document.documentElement.firstChild);
    }
    expect(document.head).toBeNull();

    const injector = new StyleInjector({ doc: document, disableOrderGuard: true });
    const css = ':root{--ctp-base:#1e1e2e;}body{background:var(--ctp-base);}';
    const res = injector.applyCss(css, {
      flavor: 'mocha',
      accent: 'mauve',
      engine: 'curated',
      isDark: true,
    });

    const styleEl = document.getElementById(STYLE_ELEMENT_ID);
    expect(styleEl).not.toBeNull();
    expect(styleEl?.tagName).toBe('STYLE');
    expect(styleEl?.getAttribute(STYLE_MANAGED_ATTR)).toBe('1');
    expect(styleEl?.parentNode).toBe(document.documentElement);
    expect(styleEl?.textContent).toBe(css);
    expect(res.changed).toBe(true);
    expect(res.blockedByCsp).toBe(false);
    expect(res.usingFallback).toBe(false);
    expect(res.bytes).toBe(new TextEncoder().encode(css).byteLength);

    // Root theme metadata attributes stamped
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('mocha');
    expect(document.documentElement.getAttribute(ROOT_ATTR_ACCENT)).toBe('mauve');
    expect(document.documentElement.getAttribute(ROOT_ATTR_ENGINE)).toBe('curated');
    expect(document.documentElement.getAttribute(ROOT_ATTR_DARK)).toBe('true');

    // Once <head> mounts and author styles appear, ensureIntact() places #ctp-ext-style at end of <head>
    const head = document.createElement('head');
    const authorStyle = document.createElement('style');
    authorStyle.textContent = 'body{background:#fff;}';
    head.appendChild(authorStyle);
    document.documentElement.insertBefore(head, document.documentElement.firstChild);

    injector.ensureIntact();
    expect(styleEl?.parentNode).toBe(document.head);
    expect(document.head?.lastElementChild).toBe(styleEl);

    injector.teardown();
  });

  it('copies existing page CSP nonce, hot-swaps in place, and tears down cleanly with zero residue', () => {
    const pageStyle = document.createElement('style');
    pageStyle.setAttribute('nonce', 'csp-nonce-xyz');
    document.head.appendChild(pageStyle);
    expect(detectPageNonce(document)).toBe('csp-nonce-xyz');

    const injector = new StyleInjector({ doc: document, disableOrderGuard: true });
    const css1 = ':root{--ctp-base:#1e1e2e;}';
    const css2 = ':root{--ctp-base:#eff1f5;}';

    const first = injector.applyCss(css1, {
      flavor: 'mocha',
      accent: 'mauve',
      engine: 'curated',
      isDark: true,
    });
    expect(first.changed).toBe(true);

    const styleEl = document.getElementById(STYLE_ELEMENT_ID);
    expect(styleEl?.getAttribute('nonce')).toBe('csp-nonce-xyz');

    // Identical apply is a fast no-op
    const same = injector.applyCss(css1);
    expect(same.changed).toBe(false);

    // Hot-swap updates same <style> element without duplicates
    const second = injector.applyCss(css2, {
      flavor: 'latte',
      accent: 'blue',
      engine: 'adaptive',
      isDark: false,
    });
    expect(second.changed).toBe(true);
    expect(document.querySelectorAll(`#${STYLE_ELEMENT_ID}`)).toHaveLength(1);
    expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe(css2);
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('latte');
    expect(document.documentElement.getAttribute(ROOT_ATTR_DARK)).toBe('false');

    // Teardown removes <style> AND all data-ctp-* attributes
    injector.teardown();
    expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();
    expect(document.querySelector(`[${STYLE_MANAGED_ATTR}]`)).toBeNull();
    expect(document.documentElement.hasAttribute(ROOT_ATTR_FLAVOR)).toBe(false);
    expect(document.documentElement.hasAttribute(ROOT_ATTR_ACCENT)).toBe(false);
    expect(document.documentElement.hasAttribute(ROOT_ATTR_ENGINE)).toBe(false);
    expect(document.documentElement.hasAttribute(ROOT_ATTR_DARK)).toBe(false);
    expect(injector.getStyleBytes()).toBe(0);
  });

  it('triggers background CSP fallback when <style> sheet is blocked, omits previousCss on steady-state hot-swap, and cleans up orphaned CSS after SW restart', async () => {
    const ops: string[] = [];
    const insertCalls: Array<{
      css: string;
      previousCss?: string;
      expectedWorkerSessionId?: string;
    }> = [];
    const removeCalls: Array<{ previousCss?: string }> = [];
    let simulateSwRestart = false;

    const transport: FallbackTransport = {
      async insertCss(css, previousCss, expectedWorkerSessionId) {
        ops.push(`insert:${css}`);
        insertCalls.push({ css, previousCss, expectedWorkerSessionId });
        if (simulateSwRestart) {
          simulateSwRestart = false;
          return {
            ok: true,
            bytes: new TextEncoder().encode(css).byteLength,
            workerSessionId: 'sw-session-2',
            previousCssUnknown: true,
          };
        }
        return {
          ok: true,
          bytes: new TextEncoder().encode(css).byteLength,
          workerSessionId: 'sw-session-1',
        };
      },
      async removeCss(previousCss) {
        ops.push(`remove:${previousCss ?? ''}`);
        removeCalls.push({ previousCss });
        return { ok: true, removed: true };
      },
    };

    // Simulate a strict CSP blocking <style> by returning null for styleEl.sheet
    const origCreateElement = document.createElement.bind(document);
    const createSpy = vi
      .spyOn(document, 'createElement')
      .mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
        const el = origCreateElement(tagName, options);
        if (tagName.toLowerCase() === 'style') {
          Object.defineProperty(el, 'sheet', {
            configurable: true,
            get: () => null,
          });
        }
        return el;
      }) as typeof document.createElement);

    try {
      const injector = new StyleInjector({
        doc: document,
        fallbackTransport: transport,
        disableOrderGuard: true,
      });

      const css1 = ':root{--ctp-base:#1e1e2e;}';
      const css2 = ':root{--ctp-base:#24273a;}';
      const css3 = ':root{--ctp-base:#303446;}';

      const r1 = injector.applyCss(css1, {
        flavor: 'mocha',
        accent: 'mauve',
        engine: 'curated',
        isDark: true,
      });
      await injector.flushFallback();

      expect(r1.blockedByCsp).toBe(true);
      expect(r1.usingFallback).toBe(true);
      expect(injector.isUsingCspFallback()).toBe(true);
      expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();
      expect(insertCalls).toEqual([
        { css: css1, previousCss: undefined, expectedWorkerSessionId: undefined },
      ]);

      // Steady-state hot-swap omits previousCss and passes expectedWorkerSessionId (cuts IPC payload in half)
      const r2 = injector.applyCss(css2);
      await injector.flushFallback();
      expect(r2.usingFallback).toBe(true);
      expect(insertCalls).toEqual([
        { css: css1, previousCss: undefined, expectedWorkerSessionId: undefined },
        { css: css2, previousCss: undefined, expectedWorkerSessionId: 'sw-session-1' },
      ]);
      expect(removeCalls).toEqual([]);

      // Simulated Service Worker restart returns previousCssUnknown: true ->
      // triggers single follow-up removeCss(css2) strictly AFTER insertCss(css3)!
      ops.length = 0;
      simulateSwRestart = true;
      injector.applyCss(css3);
      await injector.flushFallback();
      expect(ops).toEqual([`insert:${css3}`, `remove:${css2}`]);
      expect(removeCalls).toEqual([{ previousCss: css2 }]);

      // Teardown removes active fallback CSS
      injector.teardown();
      await injector.flushFallback();
      expect(removeCalls).toEqual([{ previousCss: css2 }, { previousCss: css3 }]);
      expect(injector.getLastFallbackCss()).toBeNull();
    } finally {
      createSpy.mockRestore();
    }
  });

  it('cancels and cleans up in-flight async CSP fallback inserts on applyCss(""), setSupplementaryFallbackCss(""), and non-CSP inline recovery', async () => {
    let blockStyleSheet = true;
    const origCreateElement = document.createElement.bind(document);
    const createSpy = vi
      .spyOn(document, 'createElement')
      .mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
        const el = origCreateElement(tagName, options);
        if (tagName.toLowerCase() === 'style' && blockStyleSheet) {
          Object.defineProperty(el, 'sheet', {
            configurable: true,
            get: () => null,
          });
        }
        return el;
      }) as typeof document.createElement);

    const ops: string[] = [];
    let releaseInsert!: () => void;
    let holdNextInsert = false;

    const transport: FallbackTransport = {
      async insertCss(css) {
        ops.push(`insert:${css}`);
        if (holdNextInsert) {
          holdNextInsert = false;
          await new Promise<void>((resolve) => {
            releaseInsert = resolve;
          });
        }
        return { ok: true, bytes: css.length };
      },
      async removeCss(previousCss) {
        ops.push(`remove:${previousCss ?? ''}`);
        return { ok: true, removed: true };
      },
    };

    try {
      const injector = new StyleInjector({
        doc: document,
        fallbackTransport: transport,
        disableOrderGuard: true,
      });

      // (a) applyCss('') while transport.insertCss() is STILL in-flight -> cleans up cleanly (0 stale CSS left active)
      holdNextInsert = true;
      injector.applyCss('.inflight-theme{}', {
        flavor: 'mocha',
        accent: 'mauve',
        engine: 'curated',
        isDark: true,
      });
      await Promise.resolve();
      expect(ops).toEqual(['insert:.inflight-theme{}']);
      // Clear BEFORE insertCss settles (lastFallbackCss is still null synchronously!)
      injector.applyCss('');
      releaseInsert();
      await injector.flushFallback();
      expect(ops).toEqual(['insert:.inflight-theme{}', 'remove:.inflight-theme{}']);
      expect(injector.getLastFallbackCss()).toBeNull();
      expect(injector.isUsingCspFallback()).toBe(false);

      // (b) setSupplementaryFallbackCss('') while transport.insertCss() is in-flight -> cleans up cleanly
      ops.length = 0;
      holdNextInsert = true;
      injector.setSupplementaryFallbackCss('.inflight-icons{}');
      await Promise.resolve();
      expect(ops).toEqual(['insert:.inflight-icons{}']);
      injector.setSupplementaryFallbackCss('');
      releaseInsert();
      await injector.flushFallback();
      expect(ops).toEqual(['insert:.inflight-icons{}', 'remove:.inflight-icons{}']);
      expect(injector.getLastFallbackCss()).toBeNull();

      // (c) Non-CSP inline recovery (after clearing blocked state while insertCss is STILL in-flight) cleans up stale fallback CSS!
      ops.length = 0;
      holdNextInsert = true;
      injector.applyCss('.stale-csp-fallback{}');
      await Promise.resolve();
      expect(ops).toEqual(['insert:.stale-csp-fallback{}']);
      // Clear blocked state + recover inline <style> while fallback insertCss is STILL in flight
      injector.applyCss('');
      blockStyleSheet = false;
      const recovered = injector.applyCss('.inline-recovered{}');
      expect(recovered.usingFallback).toBe(false);
      expect(document.getElementById(STYLE_ELEMENT_ID)?.textContent).toBe('.inline-recovered{}');
      releaseInsert();
      await injector.flushFallback();
      expect(ops).toEqual(['insert:.stale-csp-fallback{}', 'remove:.stale-csp-fallback{}']);
      expect(injector.getLastFallbackCss()).toBeNull();
      expect(injector.isUsingCspFallback()).toBe(false);

      injector.teardown();
    } finally {
      createSpy.mockRestore();
    }
  });

  it('schedules a deferred StyleInjector reposition retry once the 24/s rate limit window expires', () => {
    resetDom();
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

      const injector = new StyleInjector({ doc: document, disableOrderGuard: true });
      injector.applyCss('body { color: #cdd6f4; }', {
        flavor: 'mocha',
        accent: 'mauve',
        engine: 'curated',
        isDark: true,
      });
      const styleEl = injector.getStyleElement();
      expect(styleEl).not.toBeNull();

      // Exhaust the full MAX_REPOSITIONS_PER_WINDOW budget (24/s) by appending host <style> tags
      // after #ctp-ext-style and invoking ensureIntact().
      for (let i = 0; i < MAX_REPOSITIONS_PER_WINDOW; i++) {
        const hostStyle = document.createElement('style');
        hostStyle.textContent = `.burst-${i} { color: red; }`;
        document.head.appendChild(hostStyle);
        injector.ensureIntact();
        expect(document.head.lastElementChild).toBe(styleEl);
      }

      // 25th burst within the same 1s window hits the rate cap: styleEl stays behind the new host
      // stylesheet temporarily, and a deferred retry timer is armed for the remainder of the window.
      const cappedHostStyle = document.createElement('style');
      cappedHostStyle.id = 'late-host-style';
      cappedHostStyle.textContent = '.late { color: blue; }';
      document.head.appendChild(cappedHostStyle);
      injector.ensureIntact();
      expect(document.head.lastElementChild).toBe(cappedHostStyle);

      // Once the 1000ms window expires, the deferred retry fires and restores #ctp-ext-style to the end!
      vi.advanceTimersByTime(REPOSITION_WINDOW_MS + 10);
      expect(document.head.lastElementChild).toBe(styleEl);

      // Teardown also cancels any newly armed retry timer cleanly
      injector.teardown();
      expect(document.getElementById(STYLE_ELEMENT_ID)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores no-op and self-matching data-ctp-* root attribute mutations in PageEnvironmentObserver while still catching external drift', async () => {
    resetDom();
    const injector = new StyleInjector({ doc: document, disableOrderGuard: true });
    injector.stampRootAttributes({
      flavor: 'mocha',
      accent: 'mauve',
      engine: 'curated',
      isDark: true,
    });

    const immediateChecks = vi.fn(() => {
      injector.ensureIntact();
    });
    const hydrationChecks = vi.fn();
    const observer = new PageEnvironmentObserver(
      {
        onSystemThemeChange: vi.fn(),
        onHydrationCheck: hydrationChecks,
        onImmediateIntegrityCheck: immediateChecks,
        hasRootAttributeDrift: () => injector.hasRootAttributeDrift(),
      },
      { doc: document, win: window, debounceMs: 50 },
    );
    observer.start();

    // 1. No-op write (identical value) -> 0 immediate checks
    document.documentElement.setAttribute(ROOT_ATTR_FLAVOR, 'mocha');
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(immediateChecks).toHaveBeenCalledTimes(0);

    // 2. Self write via injector.stampRootAttributes (updates expected metadata AND attribute) -> 0 drift, 0 immediate checks!
    injector.stampRootAttributes({
      flavor: 'latte',
      accent: 'blue',
      engine: 'curated',
      isDark: false,
    });
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(immediateChecks).toHaveBeenCalledTimes(0);

    // 3. External SPA wipe of data-ctp-flavor -> hasRootAttributeDrift() is true -> immediate 0ms recovery!
    document.documentElement.removeAttribute(ROOT_ATTR_FLAVOR);
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
    expect(immediateChecks).toHaveBeenCalledTimes(1);
    expect(document.documentElement.getAttribute(ROOT_ATTR_FLAVOR)).toBe('latte');

    observer.stop();
    injector.teardown();
  });

  it('disarms prepaint/*.css via data-ctp-disabled="1" on browser-synthesized media/PDF HTML wrappers while leaving text/html and XML/RSS/Atom/SVG roots unmutated', () => {
    const makeTrackedDoc = (
      contentType: string,
      namespaceURI: string,
      localName: string,
    ): { doc: Document; attrs: Map<string, string>; setAttrSpy: ReturnType<typeof vi.fn> } => {
      const attrs = new Map<string, string>();
      const setAttrSpy = vi.fn((name: string, val: string) => {
        attrs.set(name, val);
      });
      const root = {
        namespaceURI,
        localName,
        getAttribute: (name: string) => attrs.get(name) ?? null,
        setAttribute: setAttrSpy,
      };
      return {
        doc: { contentType, documentElement: root } as unknown as Document,
        attrs,
        setAttrSpy,
      };
    };

    // 1. Standalone browser media & PDF HTML wrappers -> MUST stamp data-ctp-disabled="1" and return true
    for (const ct of ['image/png', 'video/mp4', 'audio/mpeg', 'application/pdf']) {
      const { doc, attrs, setAttrSpy } = makeTrackedDoc(ct, 'http://www.w3.org/1999/xhtml', 'html');
      expect(disarmPrepaintIfNonThemeableHtmlWrapper(doc), `disarm ${ct}`).toBe(true);
      expect(attrs.get(ROOT_ATTR_DISABLED)).toBe('1');
      expect(setAttrSpy).toHaveBeenCalledTimes(1);
    }

    // 2. Normal text/html -> returns false, zero mutation
    const normalHtml = makeTrackedDoc('text/html', 'http://www.w3.org/1999/xhtml', 'html');
    expect(disarmPrepaintIfNonThemeableHtmlWrapper(normalHtml.doc)).toBe(false);
    expect(normalHtml.setAttrSpy).not.toHaveBeenCalled();

    // 3. XML / RSS / Atom / SVG roots -> returns false, 100% unmutated!
    const xmlCases: ReadonlyArray<readonly [string, string, string]> = [
      ['image/svg+xml', 'http://www.w3.org/2000/svg', 'svg'],
      ['application/atom+xml', 'http://www.w3.org/2005/Atom', 'feed'],
      ['application/rss+xml', '', 'rss'],
      ['application/xml', '', 'root'],
    ];
    for (const [ct, ns, localName] of xmlCases) {
      const { doc, setAttrSpy } = makeTrackedDoc(ct, ns, localName);
      expect(disarmPrepaintIfNonThemeableHtmlWrapper(doc), `leave ${ct} unmutated`).toBe(false);
      expect(setAttrSpy).not.toHaveBeenCalled();
    }
  });

  it('registers passive nonThemeableDocument responder with early-documentElement DOMContentLoaded retry, idempotency, and zero-mutation XML/SVG handling', () => {
    // 1. createNonThemeableDocumentDiagnostics normalizes hostname and marks nonThemeableDocument: true
    const diag = createNonThemeableDocumentDiagnostics('Example.COM');
    expect(diag).toMatchObject({
      hostname: 'example.com',
      enabled: false,
      activeEngine: 'off',
      nonThemeableDocument: true,
    });

    // 2. Early documentElement === null on synthetic media/PDF wrapper attaches deduplicated one-shot DOMContentLoaded listener
    const domReadyListeners: Array<() => void> = [];
    const attrs = new Map<string, string>();
    const addListenerSpy = vi.fn(
      (evt: string, fn: EventListenerOrEventListenerObject, _opts?: AddEventListenerOptions) => {
        if (evt === 'DOMContentLoaded' && typeof fn === 'function') {
          domReadyListeners.push(fn as () => void);
        }
      },
    );
    const earlyPdfDoc: {
      contentType: string;
      documentElement: {
        namespaceURI: string;
        localName: string;
        getAttribute: (name: string) => string | null;
        setAttribute: (name: string, val: string) => void;
      } | null;
      addEventListener: typeof addListenerSpy;
    } = {
      contentType: 'application/pdf',
      documentElement: null,
      addEventListener: addListenerSpy,
    };
    expect(disarmPrepaintIfNonThemeableHtmlWrapper(earlyPdfDoc as unknown as Document)).toBe(false);
    // Second call while still null MUST deduplicate via WeakSet (still 1 listener!)
    expect(disarmPrepaintIfNonThemeableHtmlWrapper(earlyPdfDoc as unknown as Document)).toBe(false);
    expect(domReadyListeners).toHaveLength(1);

    // Once browser constructs <html> wrapper and fires DOMContentLoaded -> stamps data-ctp-disabled="1"!
    earlyPdfDoc.documentElement = {
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      localName: 'html',
      getAttribute: (name: string) => attrs.get(name) ?? null,
      setAttribute: (name: string, val: string) => {
        attrs.set(name, val);
      },
    };
    domReadyListeners[0]!();
    expect(attrs.get(ROOT_ATTR_DISABLED)).toBe('1');

    // Early null XML/SVG document attaches 0 listeners and mutates nothing
    const xmlListenerSpy = vi.fn();
    const earlySvgDoc = {
      contentType: 'image/svg+xml',
      documentElement: null,
      addEventListener: xmlListenerSpy,
    } as unknown as Document;
    expect(disarmPrepaintIfNonThemeableHtmlWrapper(earlySvgDoc)).toBe(false);
    expect(xmlListenerSpy).not.toHaveBeenCalled();

    // 3. registerNonThemeableDocumentResponder sets CONTENT_BOOTSTRAPPED_KEY, disarms HTML wrappers,
    //    leaves SVG/XML untouched, responds cleanly to GET_TAB_DIAGNOSTICS & REAPPLY_THEME, and is idempotent!
    const svgAttrs = new Map<string, string>();
    const svgSetAttrSpy = vi.fn((k: string, v: string) => svgAttrs.set(k, v));
    const svgDoc = {
      contentType: 'image/svg+xml',
      documentElement: {
        namespaceURI: 'http://www.w3.org/2000/svg',
        localName: 'svg',
        getAttribute: (k: string) => svgAttrs.get(k) ?? null,
        setAttribute: svgSetAttrSpy,
      },
      addEventListener: vi.fn(),
    } as unknown as Document;
    const fakeWin = {
      location: { hostname: 'CDN.Example.ORG', href: 'https://CDN.Example.ORG/logo.svg' },
    } as unknown as Window & { [CONTENT_BOOTSTRAPPED_KEY]?: boolean };

    const registeredHandlers: Array<(msg: { type: string }) => unknown> = [];
    const unsubSpy = vi.fn();
    const onMessageSpy = vi.fn((handler: (msg: { type: string }) => unknown) => {
      registeredHandlers.push(handler);
      return unsubSpy;
    });

    const dispose1 = registerNonThemeableDocumentResponder(svgDoc, fakeWin, {
      onMessageFn: onMessageSpy as unknown as NonNullable<
        Parameters<typeof registerNonThemeableDocumentResponder>[2]
      >['onMessageFn'],
      isRuntimeAlive: () => true,
    });
    expect(fakeWin[CONTENT_BOOTSTRAPPED_KEY]).toBe(true);
    expect(svgSetAttrSpy).not.toHaveBeenCalled();
    expect(onMessageSpy).toHaveBeenCalledTimes(1);

    // Repeat invocation is idempotent (does NOT register a second listener)
    const dispose2 = registerNonThemeableDocumentResponder(svgDoc, fakeWin, {
      onMessageFn: onMessageSpy as unknown as NonNullable<
        Parameters<typeof registerNonThemeableDocumentResponder>[2]
      >['onMessageFn'],
      isRuntimeAlive: () => true,
    });
    expect(onMessageSpy).toHaveBeenCalledTimes(1);
    dispose2();
    expect(unsubSpy).not.toHaveBeenCalled();

    // Responds passively to GET_TAB_DIAGNOSTICS and REAPPLY_THEME with nonThemeableDocument: true
    expect(registeredHandlers).toHaveLength(1);
    const responder = registeredHandlers[0]!;
    expect(responder({ type: 'GET_TAB_DIAGNOSTICS' })).toEqual({
      ok: true,
      diagnostics: expect.objectContaining({
        hostname: 'cdn.example.org',
        enabled: false,
        activeEngine: 'off',
        nonThemeableDocument: true,
      }),
    });
    expect(responder({ type: 'REAPPLY_THEME' })).toEqual({
      ok: true,
      diagnostics: expect.objectContaining({
        hostname: 'cdn.example.org',
        enabled: false,
        activeEngine: 'off',
        nonThemeableDocument: true,
      }),
    });
    expect(responder({ type: 'URL_CHANGED' })).toBeUndefined();

    dispose1();
    expect(unsubSpy).toHaveBeenCalledTimes(1);
    expect(fakeWin[CONTENT_BOOTSTRAPPED_KEY]).toBeUndefined();
  });

  it('reuses #ctp-ext-style and enforces last-in-<head> style order when element tagName is lowercase (application/xhtml+xml)', async () => {
    // 1. Pre-existing #ctp-ext-style with lowercase tagName ('style') is reused in-place (0 duplicate nodes)
    //    and <head> order guard repositions it after late lowercase 'style' and 'link' insertions!
    resetDom();
    const preStyle = document.createElement('style');
    preStyle.id = STYLE_ELEMENT_ID;
    Object.defineProperty(preStyle, 'tagName', { configurable: true, value: 'style' });
    document.head.appendChild(preStyle);

    const injector = new StyleInjector({ doc: document, disableOrderGuard: false });
    try {
      injector.applyCss('body { background: #1e1e2e; }');
      expect(document.querySelectorAll(`#${STYLE_ELEMENT_ID}`)).toHaveLength(1);
      expect(document.getElementById(STYLE_ELEMENT_ID)).toBe(preStyle);
      expect(preStyle.getAttribute(STYLE_MANAGED_ATTR)).toBe('1');
      expect(preStyle.textContent).toBe('body { background: #1e1e2e; }');

      // Late lowercase <style> appended to <head> -> order observer MUST move preStyle back to lastElementChild!
      const lateStyle = document.createElement('style');
      lateStyle.id = 'late-xhtml-style';
      lateStyle.textContent = 'body { background: #fff; }';
      Object.defineProperty(lateStyle, 'tagName', { configurable: true, value: 'style' });
      document.head.appendChild(lateStyle);

      await vi.waitFor(
        () => {
          expect(document.head.lastElementChild).toBe(preStyle);
        },
        { timeout: 2000, interval: 5 },
      );

      // Late lowercase <link> appended to <head> -> order observer MUST move preStyle back to lastElementChild!
      const lateLink = document.createElement('link');
      lateLink.id = 'late-xhtml-link';
      lateLink.setAttribute('rel', 'stylesheet');
      Object.defineProperty(lateLink, 'tagName', { configurable: true, value: 'link' });
      document.head.appendChild(lateLink);

      await vi.waitFor(
        () => {
          expect(document.head.lastElementChild).toBe(preStyle);
        },
        { timeout: 2000, interval: 5 },
      );
    } finally {
      injector.teardown();
    }

    // 2. Document starting without <head>: late lowercase <head> inserted into <html> triggers
    //    order observer to migrate #ctp-ext-style into the new <head>!
    resetDom();
    document.head.remove();
    expect(document.head).toBeNull();

    const earlyInjector = new StyleInjector({ doc: document, disableOrderGuard: false });
    try {
      earlyInjector.applyCss('body { color: #cdd6f4; }');
      const earlyStyle = document.getElementById(STYLE_ELEMENT_ID)!;
      expect(earlyStyle).not.toBeNull();
      expect(earlyStyle.parentNode).toBe(document.documentElement);

      const newHead = document.createElement('head');
      Object.defineProperty(newHead, 'tagName', { configurable: true, value: 'head' });
      document.documentElement.insertBefore(newHead, document.body);

      await vi.waitFor(
        () => {
          expect(earlyStyle.parentNode).toBe(newHead);
          expect(newHead.lastElementChild).toBe(earlyStyle);
        },
        { timeout: 2000, interval: 5 },
      );
    } finally {
      earlyInjector.teardown();
    }
  });
});
