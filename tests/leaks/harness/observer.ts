/** @fileoverview Async-resource retention from file collection through worker teardown. */
import { AsyncLocalStorage, createHook } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { setImmediate, setTimeout } from 'node:timers/promises';

interface RecordEntry {
  id: number;
  owner: string | null;
  ref: WeakRef<object>;
  stack: Error | string;
  type: string;
}
/** Serializable evidence; startup identities remain separate from operation findings. */
export interface ResourceFinding {
  id: number;
  owner: string | null;
  stack: string;
  type: string;
}

/** Owner of what the framework's shared expiry sweep holds for as long as its module is loaded. */
export const EXPIRY_SWEEP_OWNER = 'src/utils/internal/expirySweep.ts';

/**
 * {@link EXPIRY_SWEEP_OWNER} for the two resources that module allocates itself: the async context
 * it takes when it loads, and the unref'd interval it runs while a store holds an entry that can
 * expire. Decided by the frame that allocated the resource, so a timer started inside a sweep it
 * runs is still an operation.
 */
export function expirySweepOwner(type: string, stack: string): string | null {
  if (type !== 'Timeout' && type !== 'bound-anonymous-fn') return null;
  const allocatedBy = stack
    .split('\n')
    .find((line) => /^\s*at /.test(line) && !/node:|\/tests\/leaks\/harness\//.test(line));
  return allocatedBy?.includes(`/${EXPIRY_SWEEP_OWNER}:`) ? EXPIRY_SWEEP_OWNER : null;
}

/** Observe a file without retaining promises or counting the collector's own async work. */
export class ResourceObserver {
  private readonly records = new Map<number, RecordEntry>();
  private readonly instrumentation = new AsyncLocalStorage<boolean>();
  private readonly hook: ReturnType<typeof createHook>;
  private readonly gc: () => void;
  private readonly stackLimit = Error.stackTraceLimit;
  private startupOwner: string | null = null;
  private captured = 0;
  private collecting = false;

  constructor() {
    if (process.versions.bun || typeof globalThis.gc !== 'function') {
      throw new Error('Resource observation requires real Node with --expose-gc');
    }
    this.gc = globalThis.gc;
    Error.stackTraceLimit = 100;
    this.hook = createHook({
      init: (id, type, _trigger, resource: object) => {
        if (this.instrumentation.getStore()) return;
        this.records.set(id, {
          id,
          type,
          ref: new WeakRef(resource),
          // Capture at allocation, but avoid formatting stacks for short-lived resources.
          stack: this.collecting ? new Error().stack! : new Error(),
          owner: this.startupOwner,
        });
        this.captured++;
      },
      destroy: (id) => this.records.delete(id),
      promiseResolve: (id) => this.records.delete(id),
    }).enable();
  }

  /** Inventory exact allocations of a synchronous native-module load, never test operations. */
  bootstrap<T>(owner: string, load: () => T): T {
    this.startupOwner = owner;
    try {
      return load();
    } finally {
      this.startupOwner = null;
    }
  }

  /** Exclude only the observer's own collection and reporting continuations. */
  instrument<T>(work: () => T): T {
    return this.instrumentation.run(true, work);
  }

  /** Yield actual event-loop turns and collect unreachable promises before reporting retention. */
  collect() {
    return this.instrumentation.run(true, async () => {
      try {
        /**
         * V8's lazy stack frames can retain the allocating closure. Release every
         * frame before testing reachability, including new allocations during GC.
         */
        this.collecting = true;
        for (const record of this.records.values()) {
          if (typeof record.stack !== 'string') record.stack = record.stack.stack!;
          record.owner ??= expirySweepOwner(record.type, record.stack);
        }
        for (let turn = 0; turn < 8; turn++) {
          await setImmediate();
          this.gc();
        }
        // Some runtimes retire cleared socket timer wheels on their next maintenance tick.
        // A bounded quiescence window allows actual destruction, never type/stack suppression.
        const deadline = performance.now() + 2_000;
        while (
          [...this.records.values()].some((r) => !r.owner && r.type !== 'PROMISE') &&
          performance.now() < deadline
        ) {
          await setTimeout(25);
          this.gc();
        }
        await setImmediate();
        await setImmediate();
        const findings: ResourceFinding[] = [];
        const startup: ResourceFinding[] = [];
        for (const { id, type, ref, stack, owner } of this.records.values()) {
          // A collected promise cannot retain its losing race graph. Native resources
          // require a destroy callback: a collected wrapper alone proves nothing.
          if (type === 'PROMISE' && !ref.deref()) continue;
          if (typeof stack !== 'string') throw new Error('Unformatted stack after collection');
          (owner ? startup : findings).push({ id, type, stack, owner });
        }
        return { captured: this.captured, findings, startup };
      } finally {
        this.hook.disable();
        this.instrumentation.disable();
        this.records.clear();
        Error.stackTraceLimit = this.stackLimit;
      }
    });
  }
}
