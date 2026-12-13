import * as assert from "node:assert/strict";
import { BaiduTranslation } from "../modules/baidu";

suite("BaiduTranslation", () => {
   test("QPS 为 1 时两个独立适配器的请求至少间隔一秒", async function () {
      this.timeout(5000);
      const starts: number[] = [];
      const fetchImplementation = async () => {
         starts.push(performance.now());
         return Response.json({ trans_result: [{ dst: "译文" }] });
      };
      const options = {
         sourceLanguage: "en",
         targetLanguage: "zh",
         appId: "test-app-id",
         appKey: "test-app-key",
         concurrency: 1,
      };
      const signature = new BaiduTranslation(options, fetchImplementation);
      const parameter = new BaiduTranslation(options, fetchImplementation);
      await Promise.all([signature.invoke(["Returns the name."]), parameter.invoke(["The lookup key."])]);
      assert.equal(starts.length, 2);
      // 限流器计时点在签名与构造请求之前，允许少量处理时间差。
      assert.ok(starts[1] - starts[0] >= 980);
   });

   test("terminate 中止在途请求并停止后续调度", async () => {
      const startedTexts: string[] = [];
      let requestSignal: AbortSignal | undefined;
      let markRequestStarted: () => void = () => undefined;
      const requestStarted = new Promise<void>((resolve) => {
         markRequestStarted = resolve;
      });
      const fetchImplementation = (async (_input: string | URL | Request, init?: RequestInit) => {
         const requestBody = new URLSearchParams(String(init?.body));

         startedTexts.push(requestBody.get("q") ?? "");
         requestSignal = init?.signal ?? undefined;
         markRequestStarted();

         return new Promise<Response>((_resolve, reject) => {
            requestSignal?.addEventListener("abort", () => reject(requestSignal?.reason), { once: true });
         });
      }) as typeof fetch;
      const service = new BaiduTranslation(
         {
            sourceLanguage: "en",
            targetLanguage: "zh",
            appId: "test-app-id",
            appKey: "test-app-key",
            concurrency: 1,
         },
         fetchImplementation,
      );
      const resultPromise = service.invoke(["First.", "Second."]);

      await requestStarted;
      service.terminate();

      await assert.rejects(resultPromise, /The Baidu Translate request was terminated/);
      assert.deepEqual(startedTexts, ["First."]);
      assert.equal(requestSignal?.aborted, true);
   });
});
