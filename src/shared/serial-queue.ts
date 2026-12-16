/**
 * Reusable FIFO promise serialization primitives (single-lane and keyed
 * per-resource queues) shared across storage, warm-cache, dynamic script sync,
 * and per-frame CSP fallback handlers.
 */

export interface SerialQueue {
  /** Enqueue an async task to run strictly after all previously enqueued tasks settle. */
  enqueue<T>(task: () => Promise<T>): Promise<T>;
  /** Resolves once all currently queued tasks have settled. */
  idle(): Promise<void>;
}

export interface KeyedSerialQueue {
  /** Enqueue an async task scoped to `key`; self-cleans the map entry when drained. */
  enqueue<T>(key: string, task: () => Promise<T>): Promise<T>;
  /** Clear all tracked queue tails (intended for state resets). */
  clear(): void;
  /** Number of keys with currently active/pending work. */
  size(): number;
}

export function createSerialQueue(): SerialQueue {
  let tail: Promise<void> = Promise.resolve();
  return {
    enqueue<T>(task: () => Promise<T>): Promise<T> {
      const next = tail.then(task, task);
      tail = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    idle(): Promise<void> {
      return tail;
    },
  };
}

export function createKeyedSerialQueue(): KeyedSerialQueue {
  const queues = new Map<string, Promise<void>>();
  return {
    enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
      const prev = queues.get(key) ?? Promise.resolve();
      const next = prev.then(task, task);
      const tail = next.then(
        () => undefined,
        () => undefined,
      );
      queues.set(key, tail);
      void tail.then(() => {
        if (queues.get(key) === tail) {
          queues.delete(key);
        }
      });
      return next;
    },
    clear(): void {
      queues.clear();
    },
    size(): number {
      return queues.size;
    },
  };
}
