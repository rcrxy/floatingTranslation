import * as assert from "node:assert/strict";
import { mapWithConcurrency, normalizePositiveInteger, RequestLimiter } from "../Utils/ConcurrentRequestExecutor";

suite("ConcurrentRequestExecutor", () => {
   test("限制峰值并发并保持结果顺序", async () => {
      const releaseRequests: Array<() => void> = [];
      let activeRequestCount = 0;
      let peakRequestCount = 0;

      const resultPromise = mapWithConcurrency(
         [1, 2, 3, 4, 5],
         2,
         async (value) => {
            activeRequestCount += 1;
            peakRequestCount = Math.max(peakRequestCount, activeRequestCount);

            await new Promise<void>((resolve) => releaseRequests.push(resolve));
            activeRequestCount -= 1;

            return value * 10;
         },
      );

      await new Promise<void>((resolve) => setImmediate(resolve));

      assert.equal(releaseRequests.length, 2);

      while (releaseRequests.length > 0) {
         releaseRequests.shift()?.();
         await new Promise<void>((resolve) => setImmediate(resolve));
      }

      assert.deepEqual(await resultPromise, [10, 20, 30, 40, 50]);
      assert.equal(peakRequestCount, 2);
   });

   test("首次失败后不再领取尚未开始的任务", async () => {
      const startedValues: number[] = [];
      let rejectFirstRequest: (error: Error) => void = () => undefined;
      let secondRequestSignal: AbortSignal | undefined;
      const expectedError = new Error("request failed");

      const resultPromise = mapWithConcurrency(
         [1, 2, 3, 4],
         2,
         async (value, signal) => {
            startedValues.push(value);

            if (value === 1) {
               await new Promise<void>((_resolve, reject) => {
                  rejectFirstRequest = reject;
               });
            } else {
               secondRequestSignal = signal;
               await new Promise(() => undefined);
            }

            return value;
         },
      );

      await new Promise<void>((resolve) => setImmediate(resolve));

      assert.deepEqual(startedValues, [1, 2]);

      rejectFirstRequest(expectedError);

      await assert.rejects(resultPromise, expectedError);
      assert.deepEqual(startedValues, [1, 2]);
      assert.equal(secondRequestSignal?.aborted, true);
      assert.equal(secondRequestSignal?.reason, expectedError);
   });

   test("同一批次的片段也按 QPS 间隔启动", async () => {
      const starts: number[] = [];
      await mapWithConcurrency(
         [1, 2, 3],
         20,
         async () => {
            starts.push(performance.now());
         },
         { limiter: new RequestLimiter() },
      );
      assert.equal(starts.length, 3);
      assert.ok(starts[1] - starts[0] >= 49 && starts[2] - starts[1] >= 49);
   });

   test("不同批次共享并发名额，取消等待不会提前释放仍在运行的请求", async function () {
      this.timeout(5000);
      const limiter = new RequestLimiter();
      const controller = new AbortController();
      const started: number[] = [];
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => (release = resolve));
      let notify!: () => void;
      const full = new Promise<void>((resolve) => (notify = resolve));
      const invoke = async (value: number) => {
         started.push(value);
         if (started.length === 2) notify();
         await blocked;
         return value;
      };
      const first = mapWithConcurrency([1], 2, invoke, { limiter, signal: controller.signal });
      const second = mapWithConcurrency([2, 3], 2, invoke, { limiter });
      await full;
      controller.abort();
      await assert.rejects(first);
      await new Promise((resolve) => setTimeout(resolve, 550));
      assert.deepEqual(started, [1, 2]);
      release();
      assert.deepEqual(await second, [2, 3]);
   });

   test("批次失败或排队时取消不会发出后续请求，也不影响其他批次", async () => {
      const limiter = new RequestLimiter();
      const controller = new AbortController();
      const started: number[] = [];
      const invoke = async (value: number) => {
         started.push(value);
         if (value === 1) throw new Error("failed");
         return value;
      };
      const failed = mapWithConcurrency([1, 2], 20, invoke, { limiter });
      const cancelled = mapWithConcurrency([3], 20, invoke, { limiter, signal: controller.signal });
      const other = mapWithConcurrency([4], 20, invoke, { limiter });
      controller.abort();
      await assert.rejects(cancelled);
      await assert.rejects(failed, /failed/);
      assert.deepEqual(await other, [4]);
      assert.deepEqual(started, [1, 4]);
   });

   test("外部终止信号停止排队及在途任务", async () => {
      const abortController = new AbortController();
      const startedValues: number[] = [];
      const terminateError = new Error("terminated");
      let receivedSignal: AbortSignal | undefined;

      const resultPromise = mapWithConcurrency(
         [1, 2, 3],
         1,
         async (value, signal) => {
            startedValues.push(value);
            receivedSignal = signal;
            await new Promise(() => undefined);
            return value;
         },
         { signal: abortController.signal },
      );

      await new Promise<void>((resolve) => setImmediate(resolve));
      abortController.abort(terminateError);

      await assert.rejects(resultPromise, terminateError);
      assert.deepEqual(startedValues, [1]);
      assert.equal(receivedSignal?.aborted, true);
      assert.equal(receivedSignal?.reason, terminateError);
   });

   test("无效并发数回退到默认值", () => {
      assert.equal(normalizePositiveInteger(5, 50), 5);
      assert.equal(normalizePositiveInteger(0, 50), 50);
      assert.equal(normalizePositiveInteger(1.5, 50), 50);
      assert.equal(normalizePositiveInteger("5", 50), 50);
   });
});
