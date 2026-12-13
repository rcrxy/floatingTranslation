import * as vscode from "vscode";
import type { ConcurrentRequestOptions } from "../@types/ConcurrentRequest";

/** 将无效值回退为调用方提供的正整数默认值。 */
export function normalizePositiveInteger(value: unknown, fallback: number): number {
   return Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : fallback;
}

/** 根据任务数量和并发上限计算本次实际启动的 worker 数量。 */
export function getConcurrentRequestCount(taskCount: number, concurrency: number): number {
   return Math.min(Math.max(0, taskCount), concurrency);
}

/** 每个平台共用一个队列，按实际启动时间限速，取消排队不会占用配额。 */
export class RequestLimiter {
   private readonly queue = new Set<() => void>();
   private active = 0;
   private lastStart = -Infinity;
   private limit = 1;
   private timer?: ReturnType<typeof setTimeout>;

   public run<T>(limit: number, signal: AbortSignal, invoke: () => Promise<T>): Promise<T> {
      throwIfAborted(signal);
      if (limit !== this.limit) {
         this.limit = limit;
         clearTimeout(this.timer);
         this.timer = undefined;
      }
      return new Promise<T>((resolve, reject) => {
         const cancel = () => {
            this.queue.delete(start);
            reject(getAbortReason(signal));
         };
         const start = async () => {
            signal.removeEventListener("abort", cancel);
            this.active++;
            this.lastStart = performance.now();
            try {
               resolve(await invoke());
            } catch (error) {
               reject(error);
            } finally {
               // SDK 可能无法中止在途调用。实际结束前仍占用并发名额。
               this.active--;
               this.schedule();
            }
         };
         signal.addEventListener("abort", cancel, { once: true });
         this.queue.add(start);
         this.schedule();
      });
   }

   private schedule(): void {
      if (this.timer || !this.queue.size || this.active >= this.limit) return;
      const delay = this.lastStart + 1000 / this.limit - performance.now();
      this.timer = setTimeout(() => {
         this.timer = undefined;
         const next = this.queue.values().next().value;
         if (!next) return;
         // 定时器可能提前唤醒，事件循环阻塞后也不能集中补发。
         if (performance.now() - this.lastStart >= 1000 / this.limit) {
            this.queue.delete(next);
            next();
         }
         this.schedule();
      }, Math.max(0, Math.ceil(delay)));
   }
}

/**
 * 使用有限并发处理全部输入，保持结果顺序，并在首次失败后停止领取新任务。
 * 外部终止或任一任务失败时，终止排队等待并通知所有在途任务。
 */
export async function mapWithConcurrency<TInput, TResult>(
   inputs: readonly TInput[],
   concurrency: number,
   invoke: (input: TInput, signal: AbortSignal) => Promise<TResult>,
   options: ConcurrentRequestOptions = {},
): Promise<TResult[]> {
   const failureController = new AbortController();
   const signal = options.signal ? AbortSignal.any([options.signal, failureController.signal]) : failureController.signal;
   const results = new Array<TResult>(inputs.length);
   let nextIndex = 0;
   let failed = false;
   let firstError: unknown;
   const workerCount = getConcurrentRequestCount(inputs.length, concurrency);

   throwIfAborted(signal);

   await Promise.all(
      Array.from({ length: workerCount }, async () => {
         while (!failed && nextIndex < inputs.length) {
            const currentIndex = nextIndex;
            nextIndex += 1;

            try {
               throwIfAborted(signal);
               const request = () => invoke(inputs[currentIndex], signal);
               const result = options.limiter ? options.limiter.run(concurrency, signal, request) : request();
               results[currentIndex] = await waitWithSignal(result, signal);
            } catch (error) {
               if (!failed) {
                  failed = true;
                  firstError = error;
                  failureController.abort(error);
               }
            }
         }
      }),
   );

   if (failed) {
      throw firstError;
   }

   return results;
}

/** 在等待排队或请求完成时响应终止信号。 */
export async function waitWithSignal<TResult>(promise: Promise<TResult>, signal: AbortSignal): Promise<TResult> {
   throwIfAborted(signal);

   return new Promise<TResult>((resolve, reject) => {
      const handleAbort = (): void => {
         reject(getAbortReason(signal));
      };
      const cleanup = (): void => {
         signal.removeEventListener("abort", handleAbort);
      };

      signal.addEventListener("abort", handleAbort, { once: true });
      promise.then(
         (result) => {
            cleanup();
            resolve(result);
         },
         (error: unknown) => {
            cleanup();
            reject(error);
         },
      );
   });
}

/** 在任务已经终止时抛出统一的 Error 原因。 */
function throwIfAborted(signal: AbortSignal): void {
   if (signal.aborted) {
      throw getAbortReason(signal);
   }
}

/** 将浏览器允许的任意 abort reason 归一化为 Error。 */
function getAbortReason(signal: AbortSignal): Error {
   return signal.reason instanceof Error ? signal.reason : new Error(vscode.l10n.t("The translation request was terminated"));
}
