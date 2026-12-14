/**
 * QuickJS Runtime Implementation
 *
 * Implements IJSRuntime using quickjs-emscripten for sandboxed JavaScript
 * execution (workflow scripts and plugin hooks). Uses Asyncify to allow async
 * host functions to appear synchronous in the sandbox.
 */

import {
  newQuickJSAsyncWASMModuleFromVariant,
  type QuickJSAsyncContext,
  type QuickJSHandle,
} from "quickjs-emscripten-core";
import { QuickJSAsyncFFI } from "@jitl/quickjs-wasmfile-release-asyncify/ffi";
import type { IJSRuntime, IJSRuntimeFactory, RuntimeLimits } from "./runtime";
import type {
  CodeExecutionConsoleRecord,
  CodeExecutionResult,
  CodeExecutionToolCallRecord,
} from "@/common/types/codeExecution";
import { CONSOLE_CAPTURE_BUDGET_BYTES } from "@/constants/kernelOutput";

/** Capture-time console retention accounting for one eval (see setupConsole). */
interface ConsoleCaptureBudget {
  retainedBytes: number;
  droppedRecords: number;
  /** The truncation record installed when the budget tripped; its text is
   * updated in place as later drops accumulate. Null while under budget. */
  marker: CodeExecutionConsoleRecord | null;
}

/**
 * Identifiers that don't exist in QuickJS and will cause ReferenceError.
 * Used for friendly runtime error messages.
 */
const UNAVAILABLE_IDENTIFIERS = new Set([
  // Node.js globals
  "process",
  "require",
  "module",
  "exports",
  "__dirname",
  "__filename",
  // Browser globals
  "window",
  "document",
  "navigator",
  "fetch",
  "XMLHttpRequest",
]);

// Default limits
const DEFAULT_MEMORY_BYTES = 64 * 1024 * 1024; // 64MB
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

/** One QuickJS context can mint at most 65,536 host-function ids over its
 * lifetime (quickjs-emscripten stores them in a signed 16-bit slot). Past
 * that, ids silently wrap on the C side and guest calls dispatch to whatever
 * closure minted the aliased id 65,536 allocations earlier. Approaching this
 * limit means an unbounded-registration bug; fail loudly instead of letting
 * dispatch corrupt. */
const HOST_FN_ID_LIMIT = 60_000;

function newConsoleCaptureBudget(): ConsoleCaptureBudget {
  return { retainedBytes: 0, droppedRecords: 0, marker: null };
}

/**
 * QuickJS-based JavaScript runtime.
 * Uses Asyncify build for async host function support.
 */
export class QuickJSRuntime implements IJSRuntime {
  private disposed = false;
  private abortController?: AbortController;
  private abortRequested = false; // Track abort requests before eval() starts
  private limits: RuntimeLimits = {};
  private consoleSetup = false;
  /** Host-function ids minted on this context; see HOST_FN_ID_LIMIT. */
  private hostFnAllocations = 0;

  // Execution state (reset per eval)
  private toolCalls: CodeExecutionToolCallRecord[] = [];
  private consoleOutput: CodeExecutionConsoleRecord[] = [];
  private consoleBudget: ConsoleCaptureBudget = newConsoleCaptureBudget();

  private constructor(private readonly ctx: QuickJSAsyncContext) {}

  static async create(): Promise<QuickJSRuntime> {
    // Create the async variant manually due to bun's package export resolution issues.
    // The self-referential import in the variant package doesn't resolve correctly.
    const variant = {
      type: "async" as const,
      importFFI: () => Promise.resolve(QuickJSAsyncFFI),
      // eslint-disable-next-line @typescript-eslint/require-await -- sync require wrapped for interface
      importModuleLoader: async () => {
        // Use require() with the named export path since bun's dynamic import()
        // doesn't resolve package exports correctly from within node_modules
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment
        const mod = require("@jitl/quickjs-wasmfile-release-asyncify/emscripten-module");
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return
        return mod.default ?? mod;
      },
    };

    const QuickJS = await newQuickJSAsyncWASMModuleFromVariant(variant);
    const ctx = QuickJS.newContext();
    return new QuickJSRuntime(ctx);
  }

  setLimits(limits: RuntimeLimits): void {
    this.limits = limits;

    // Apply memory limit to the runtime
    const memoryBytes = limits.memoryBytes ?? DEFAULT_MEMORY_BYTES;
    this.ctx.runtime.setMemoryLimit(memoryBytes);
  }

  registerFunction(name: string, fn: (...args: unknown[]) => Promise<unknown>): void {
    this.assertNotDisposed("registerFunction");

    const handle = this.newAsyncifiedHostFunction(name, async (...argHandles) => {
      if (this.abortController?.signal.aborted) {
        throw new Error("Execution aborted");
      }

      // Convert QuickJS handles to JS values - cast to unknown at the FFI boundary
      const args: unknown[] = argHandles.map((h) => this.ctx.dump(h) as unknown);
      const startTime = Date.now();

      try {
        const result = await fn(...args);
        this.toolCalls.push({
          toolName: name,
          args: args[0],
          result,
          duration_ms: Date.now() - startTime,
        });

        // Marshal result back to QuickJS
        return this.marshal(result);
      } catch (error) {
        this.toolCalls.push({
          toolName: name,
          args: args[0],
          error: error instanceof Error ? error.message : String(error),
          duration_ms: Date.now() - startTime,
        });

        // Re-throw to propagate error to sandbox
        throw error;
      }
    });

    this.ctx.setProp(this.ctx.global, name, handle);
    handle.dispose();
  }

  async eval(code: string): Promise<CodeExecutionResult> {
    this.assertNotDisposed("eval");

    const execStartTime = Date.now();
    this.abortController = new AbortController();
    this.toolCalls = [];
    this.consoleOutput = [];
    this.consoleBudget = newConsoleCaptureBudget();

    // Honor abort requests made before eval() was called
    if (this.abortRequested) {
      this.abortController.abort();
    }

    // Set up console capturing (only once)
    if (!this.consoleSetup) {
      this.setupConsole();
      this.consoleSetup = true;
    }

    // Set up interrupt handler for cancellation and timeout
    const timeoutMs = this.limits.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;

    this.ctx.runtime.setInterruptHandler(() => {
      if (this.abortController?.signal.aborted) {
        return true; // Interrupt execution
      }
      if (Date.now() > deadline) {
        this.abortController?.abort();
        return true; // Interrupt execution due to timeout
      }
      return false; // Continue execution
    });

    // Set up a real timeout timer that fires even during async suspension.
    // The interrupt handler only runs during QuickJS execution, but when suspended
    // waiting for an async host function, it never fires.
    // This timer ensures host calls are cancelled when the deadline is exceeded.
    const timeoutId = setTimeout(() => {
      this.abortController?.abort();
    }, timeoutMs);

    // Wrap code in function to allow return statements.
    // With asyncify, async host functions appear synchronous to QuickJS,
    // so we don't need an async IIFE. Using evalCodeAsync handles the suspension.
    const wrappedCode = `(function() { ${code} })()`;

    try {
      const evalResult = await this.ctx.evalCodeAsync(wrappedCode);

      if (evalResult.error) {
        const errObj: unknown = this.ctx.dump(evalResult.error) as unknown;
        evalResult.error.dispose();

        const duration_ms = Date.now() - execStartTime;
        const errorMessage = this.getErrorMessage(errObj, deadline, timeoutMs);

        return {
          success: false,
          error: errorMessage,
          toolCalls: this.toolCalls,
          consoleOutput: this.consoleOutput,
          duration_ms,
        };
      }

      const resolvedValue = this.resolveReturnedValue(evalResult.value, deadline, timeoutMs);
      evalResult.value.dispose();

      if (!resolvedValue.success) {
        return {
          success: false,
          error: resolvedValue.error,
          toolCalls: this.toolCalls,
          consoleOutput: this.consoleOutput,
          duration_ms: Date.now() - execStartTime,
        };
      }

      return {
        success: true,
        result: resolvedValue.value,
        toolCalls: this.toolCalls,
        consoleOutput: this.consoleOutput,
        duration_ms: Date.now() - execStartTime,
      };
    } catch (error) {
      const duration_ms = Date.now() - execStartTime;
      const errorMessage = this.getErrorMessage(error, deadline, timeoutMs);

      return {
        success: false,
        error: errorMessage,
        toolCalls: this.toolCalls,
        consoleOutput: this.consoleOutput,
        duration_ms,
      };
    } finally {
      clearTimeout(timeoutId);
      // An abort applies to the eval it interrupted (or the one about to
      // start), not to future evals: persistent mounts reuse this runtime
      // across calls, and a sticky flag would poison every later eval.
      this.abortRequested = false;
      // Run the microtasks this eval enqueued so none carries over into the
      // next eval on a reused runtime. A failed guest job is dropped
      // (surfacing it would mask the eval result).
      if (!this.disposed) {
        this.drainPendingJobs();
      }
    }
  }

  abort(): void {
    this.abortRequested = true;
    this.abortController?.abort();
  }

  getAbortSignal(): AbortSignal | undefined {
    return this.abortController?.signal;
  }

  dispose(): void {
    if (!this.disposed) {
      this.ctx.dispose();
      this.disposed = true;
    }
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  // --- Private helpers ---

  /** Mint one host-function id, failing loudly at the budget: exceeding the
   * real 16-bit space silently misroutes guest calls to unrelated closures
   * (see HOST_FN_ID_LIMIT). All host-function creation must flow through this
   * and newAsyncifiedHostFunction. */
  private newHostFunction(
    name: string,
    fn: Parameters<QuickJSAsyncContext["newFunction"]>[1]
  ): QuickJSHandle {
    this.trackHostFnAllocation(name);
    return this.ctx.newFunction(name, fn);
  }

  /** Asyncified variant of newHostFunction; same id budget. */
  private newAsyncifiedHostFunction(
    name: string,
    fn: Parameters<QuickJSAsyncContext["newAsyncifiedFunction"]>[1]
  ): QuickJSHandle {
    this.trackHostFnAllocation(name);
    return this.ctx.newAsyncifiedFunction(name, fn);
  }

  private trackHostFnAllocation(name: string): void {
    this.hostFnAllocations += 1;
    if (this.hostFnAllocations > HOST_FN_ID_LIMIT) {
      throw new Error(
        `QuickJS host-function id budget exhausted registering "${name}"; dispose and recreate this runtime`
      );
    }
  }

  private assertNotDisposed(method: string): void {
    if (this.disposed) {
      throw new Error(`Cannot call ${method} on disposed QuickJSRuntime`);
    }
  }

  /** Execute pending guest jobs and dispose the disposable result in both
   * the success and error cases — dropping it leaks QuickJS handles, which
   * accumulates across evals on persistent mounts. A failed guest job here
   * has nothing to report to. */
  private drainPendingJobs(): void {
    const result = this.ctx.runtime.executePendingJobs();
    if (result.error) {
      result.error.dispose();
    } else {
      result.dispose();
    }
  }

  private resolveReturnedValue(
    handle: QuickJSHandle,
    deadline: number,
    timeoutMs: number
  ): { success: true; value: unknown } | { success: false; error: string } {
    let promiseState = this.ctx.getPromiseState(handle);
    while (promiseState.type === "pending") {
      if (this.abortController?.signal.aborted || Date.now() > deadline) {
        return {
          success: false,
          error: this.getErrorMessage("Execution interrupted", deadline, timeoutMs),
        };
      }
      // Nothing can ever settle this promise.
      if (!this.ctx.runtime.hasPendingJob()) break;
      const pendingJobs = this.ctx.runtime.executePendingJobs();
      if (pendingJobs.error) {
        const errorObj: unknown = pendingJobs.error.context.dump(pendingJobs.error) as unknown;
        const error = this.getErrorMessage(errorObj, deadline, timeoutMs);
        pendingJobs.dispose();
        return { success: false, error };
      }
      pendingJobs.dispose();
      promiseState = this.ctx.getPromiseState(handle);
    }

    if (promiseState.type === "pending") {
      return { success: false, error: "Execution returned a pending Promise" };
    }
    if (promiseState.type === "rejected") {
      const errorObj: unknown = this.ctx.dump(promiseState.error) as unknown;
      promiseState.error.dispose();
      return { success: false, error: this.getErrorMessage(errorObj, deadline, timeoutMs) };
    }

    try {
      const valueHandle = promiseState.notAPromise ? handle : promiseState.value;
      const value: unknown = this.ctx.dump(valueHandle) as unknown;
      return { success: true, value };
    } finally {
      if (!promiseState.notAPromise) {
        promiseState.value.dispose();
      }
    }
  }

  /**
   * Format a QuickJS error object into a readable error message.
   */
  private formatError(errorObj: unknown): string {
    if (typeof errorObj === "object" && errorObj !== null) {
      const err = errorObj as { name?: string; message?: string; stack?: string };
      if (err.name && err.message) {
        return `${err.name}: ${err.message}`;
      }
      if (err.message) {
        return err.message;
      }
    }
    return String(errorObj);
  }

  /**
   * Get appropriate error message, checking for timeout/abort conditions.
   * Also provides friendlier messages for common sandbox errors.
   */
  private getErrorMessage(errorObj: unknown, deadline: number, timeoutMs: number): string {
    const isAborted = this.abortController?.signal.aborted;
    const isTimedOut = Date.now() > deadline;

    if (isAborted && isTimedOut) {
      return `Execution timeout (${timeoutMs}ms exceeded)`;
    }
    if (isAborted) {
      return "Execution aborted";
    }

    // Check for QuickJS interrupt error
    const formatted = this.formatError(errorObj);
    if (formatted.includes("interrupted")) {
      if (isTimedOut) {
        return `Execution timeout (${timeoutMs}ms exceeded)`;
      }
      return "Execution interrupted";
    }

    // Provide friendlier message for unavailable globals
    const refErrorMatch = /ReferenceError: '?(\w+)'? is not defined/.exec(formatted);
    if (refErrorMatch) {
      const identifier = refErrorMatch[1];
      if (UNAVAILABLE_IDENTIFIERS.has(identifier)) {
        return `'${identifier}' is not available in the sandbox.`;
      }
    }

    return formatted;
  }

  /**
   * Set up console.log/warn/error to capture output, bounded at CAPTURE time
   * (r15): every dumped record used to be retained host-side as the guest
   * ran, so a `console.log` loop over large values could exhaust process
   * memory over the eval timeout before any post-eval cap executed — the
   * QuickJS heap limit does not bound host-side retention. Each eval gets a
   * byte budget; once exhausted, further records are neither dumped nor
   * retained (a single mutable marker record counts the drops), so retained
   * memory is O(budget), not O(guest output).
   */
  private setupConsole(): void {
    const consoleObj = this.ctx.newObject();

    for (const level of ["log", "warn", "error"] as const) {
      const fn = this.newHostFunction(level, (...argHandles) => {
        const timestamp = Date.now();
        const budget = this.consoleBudget;

        if (budget.marker !== null) {
          // Budget exhausted: do NOT dump the handles (dumping materializes
          // the values host-side — the very retention being bounded). Count
          // the drop and keep the marker's text accurate in place.
          budget.droppedRecords += 1;
          budget.marker.args[0] =
            `[console output truncated at capture: ${CONSOLE_CAPTURE_BUDGET_BYTES}-byte ` +
            `retention budget reached; ${budget.droppedRecords} record(s) dropped]`;
          return;
        }

        const args: unknown[] = argHandles.map((h) => this.ctx.dump(h) as unknown);
        // The JSON serialization of the args. An unserializable record (e.g.
        // BigInt — preserved by dump, throws in JSON.stringify) is treated as
        // OVERFLOW: charging it zero would retain it for free, so a guest
        // pairing every large payload with one BigInt could grow host memory
        // unbounded past the budget (r17).
        let size: number;
        try {
          size = Buffer.byteLength(JSON.stringify(args) ?? "", "utf8");
        } catch {
          size = Number.POSITIVE_INFINITY;
        }

        if (budget.retainedBytes + size > CONSOLE_CAPTURE_BUDGET_BYTES) {
          // Crossing record: drop it whole and install the marker.
          const marker: CodeExecutionConsoleRecord = {
            level: "warn",
            args: [
              `[console output truncated at capture: ${CONSOLE_CAPTURE_BUDGET_BYTES}-byte ` +
                `retention budget reached; 1 record(s) dropped]`,
            ],
            timestamp,
          };
          budget.marker = marker;
          budget.droppedRecords = 1;
          this.consoleOutput.push(marker);
          return;
        }

        budget.retainedBytes += size;
        this.consoleOutput.push({ level, args, timestamp });
      });
      this.ctx.setProp(consoleObj, level, fn);
      fn.dispose();
    }

    this.ctx.setProp(this.ctx.global, "console", consoleObj);
    consoleObj.dispose();
  }

  /**
   * Marshal a JavaScript value into a QuickJS handle.
   *
   * Recursively converts JS values to QuickJS handles with:
   * - Cycle detection (circular refs become "[Circular]")
   * - Native BigInt support
   * - Preserved undefined in objects/arrays
   * - Explicit markers for unserializable types (functions, symbols)
   */
  private marshal(value: unknown, seen = new WeakSet<object>()): QuickJSHandle {
    if (value === undefined) {
      return this.ctx.undefined;
    }
    if (value === null) {
      return this.ctx.null;
    }
    if (typeof value === "boolean") {
      return value ? this.ctx.true : this.ctx.false;
    }
    if (typeof value === "number") {
      return this.ctx.newNumber(value);
    }
    if (typeof value === "string") {
      return this.ctx.newString(value);
    }
    if (typeof value === "bigint") {
      return this.ctx.newBigInt(value);
    }

    // Functions and symbols can't be marshaled - return explicit marker
    if (typeof value === "function" || typeof value === "symbol") {
      return this.marshalObject({ __unserializable__: typeof value }, seen);
    }

    // Objects and arrays - recursively marshal with cycle detection
    if (typeof value === "object") {
      // Date → ISO string (matches JSON.stringify behavior)
      if (value instanceof Date) {
        return this.ctx.newString(value.toISOString());
      }

      // Check for circular reference - `seen` tracks current ancestors in the
      // traversal path, not all visited objects. This correctly handles shared
      // references (same object in multiple places) vs true cycles.
      if (seen.has(value)) {
        return this.ctx.newString("[Circular]");
      }
      seen.add(value);

      try {
        if (Array.isArray(value)) {
          return this.marshalArray(value, seen);
        }
        return this.marshalObject(value as Record<string, unknown>, seen);
      } finally {
        // Remove from path after processing - allows same object to appear
        // in multiple non-circular positions (shared references)
        seen.delete(value);
      }
    }

    // Unknown type - shouldn't happen but be defensive
    return this.ctx.undefined;
  }

  private marshalArray(arr: unknown[], seen: WeakSet<object>): QuickJSHandle {
    const handle = this.ctx.newArray();
    for (let i = 0; i < arr.length; i++) {
      const elem = this.marshal(arr[i], seen);
      this.ctx.setProp(handle, i, elem);
      elem.dispose();
    }
    return handle;
  }

  private marshalObject(obj: Record<string, unknown>, seen: WeakSet<object>): QuickJSHandle {
    const handle = this.ctx.newObject();
    for (const [key, val] of Object.entries(obj)) {
      const valHandle = this.marshal(val, seen);
      this.ctx.setProp(handle, key, valHandle);
      valHandle.dispose();
    }
    return handle;
  }
}

/**
 * Factory for creating QuickJS runtime instances.
 */
export class QuickJSRuntimeFactory implements IJSRuntimeFactory {
  async create(): Promise<QuickJSRuntime> {
    return QuickJSRuntime.create();
  }
}
