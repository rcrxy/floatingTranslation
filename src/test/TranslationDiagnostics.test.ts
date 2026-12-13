import * as assert from "node:assert/strict";
import { TranslationTrace } from "../Utils/TranslationTrace";
import {
   aliyunFailure,
   describeFailure,
   requestJson,
   serviceFailure,
   UnsupportedStructuredOutput,
} from "../Utils/TranslationFailure";
import { BaiduTranslation } from "../modules/baidu";
import { OpenAiCompatibleTranslation } from "../modules/openaiCompatible";
import { OllamaLifecycle } from "../modules/OllamaLifecycle";
import { OllamaTranslation } from "../modules/ollama";

suite("Translation diagnostics", () => {
   test("阶段耗时和总耗时按任务计算，不记录正文、凭据或 URL 路径", () => {
      let now = 50;
      const trace = new TranslationTrace("openaiCompatible", () => now);
      trace.step("cache");
      now += 2;
      trace.cache = "miss";
      trace.mode = "fullText";
      trace.step("prepare");
      trace.invocation(
         new BaiduTranslation({ appId: "dummy", appKey: "dummy", sourceLanguage: "en", targetLanguage: "zh" }),
         ["private-content", "more"],
         "https://username:password@example.org/token?key=secret",
         "demo",
      );
      now += 3;
      trace.step("translate");
      now += 40;
      trace.step("restore");
      now += 1;
      const summary = trace.summary("success");
      assert.match(summary, /Cache lookup: 2.0 ms/);
      assert.match(summary, /Segments: 2/);
      assert.match(summary, /Translate: 40.0 ms/);
      assert.match(summary, /Total: 46.0 ms/);
      assert.match(summary, /example.org/);
      assert.doesNotMatch(summary, /private-content|username|password|token|secret/);
   });

   test("缓存命中、强制刷新和取消独立显示", () => {
      const trace = new TranslationTrace("ollama");
      trace.step("cache");
      const hit = trace.summary("hit");
      assert.match(hit, /Cache hit/);
      assert.doesNotMatch(hit, /Load model|Translate:/);
      const refresh = new TranslationTrace("ollama");
      refresh.cache = "refresh";
      refresh.step("queue");
      assert.match(refresh.summary("cancelled"), /Forced refresh.*Cancelled/);
   });

   test("Ollama 加载失败记录状态查询、加载阶段及模型诊断，不把加载计作推理", async () => {
      const manager = new OllamaLifecycle(
         () => undefined,
         async (url) =>
            String(url).endsWith("/ps")
               ? Response.json({ models: [] })
               : Response.json({ error: "model 'private-model' not found" }, { status: 404 }),
      );
      manager.configure({ endpoint: "http://localhost:11434", model: "example", keepAlive: false, warmupOnStartup: false });
      const trace = new TranslationTrace("ollama");
      trace.step("queue");
      const provider = new OllamaTranslation(manager, "private-prompt", undefined, trace);
      await assert.rejects(provider.invoke(["private-text"]), (error) => {
         const summary = trace.summary("failed", describeFailure(error));
         assert.match(summary, /Model status:.*Load model:.*Failure stage: Load model.*HTTP 404.*Model unavailable/s);
         assert.doesNotMatch(summary, /private-|Translate:/);
         return true;
      });
      await manager.shutdown();
   });

   test("普通 HTTP 错误保留状态与建议，不推断 404 必然是模型缺失", async () => {
      for (const [status, pattern] of [
         [401, /Authentication/],
         [403, /Access denied/],
         [404, /Resource not found/],
         [429, /Rate or quota/],
         [503, /Service error/],
      ] as const) {
         await assert.rejects(
            requestJson(
               "ollama",
               async () => new Response("private-html", { status }),
               "https://example.org",
               {},
               new AbortController().signal,
               1000,
            ),
            (error) => {
               const message = describeFailure(error);
               assert.ok(message.includes(String(status)));
               assert.match(message, pattern);
               assert.doesNotMatch(message, /private|Model unavailable/);
               return true;
            },
         );
      }
   });

   test("兼容接口只回显受支持的诊断字段，保留参数线索", async () => {
      const provider = new OpenAiCompatibleTranslation(
         {
            endpoint: "https://example.org",
            apiKey: "dummy",
            model: "demo",
            prompt: "Translate.",
         },
         async () =>
            Response.json(
               { error: { code: "unsupported_parameter", message: "Unsupported parameter: top_k; private-secret" } },
               { status: 400 },
            ),
      );
      await assert.rejects(provider.invoke(["Text"]), (error) => {
         assert.match(describeFailure(error), /HTTP 400.*top_k.*Unsupported request option/);
         assert.doesNotMatch(describeFailure(error), /private-secret/);
         return true;
      });
      assert.match(
         describeFailure(serviceFailure("openaiCompatible", 429, { code: "insufficient_quota" })),
         /Insufficient quota/,
      );
      assert.ok(
         serviceFailure("openaiCompatible", 400, {
            message: "response_format json_schema is not supported",
         }) instanceof UnsupportedStructuredOutput,
      );
      assert.ok(
         !(
            serviceFailure("openaiCompatible", 400, {
               code: "unsupported_parameter",
               message: "Unsupported parameter: top_k",
            }) instanceof UnsupportedStructuredOutput
         ),
      );
   });

   test("百度和阿里云业务错误显示业务码，不回显服务端消息", async () => {
      const provider = new BaiduTranslation(
         { appId: "dummy", appKey: "dummy", sourceLanguage: "en", targetLanguage: "zh" },
         async () => Response.json({ error_code: "54003", error_msg: "request rate limit private-input" }),
      );
      await assert.rejects(provider.invoke(["test"]), (error) => {
         assert.match(describeFailure(error), /54003.*Rate or quota/);
         assert.doesNotMatch(describeFailure(error), /private-input/);
         return true;
      });
      assert.match(
         describeFailure(serviceFailure("baidu", undefined, { error_code: "54001", error_msg: "Invalid Sign" })),
         /Authentication/,
      );
      assert.match(describeFailure(serviceFailure("baidu", undefined, { error_code: "54003" })), /54003.*rejected/);
      assert.match(describeFailure(serviceFailure("aliyun", undefined, { code: 10005 })), /10005.*language pair/);
      const message = describeFailure(
         aliyunFailure({ statusCode: 400, code: "SignatureDoesNotMatch", message: "private-input" }),
      );
      assert.match(message, /HTTP 400.*SignatureDoesNotMatch.*Authentication/);
      assert.doesNotMatch(message, /private-input/);
      assert.doesNotMatch(describeFailure(new Error("private-input")), /private-input/);
   });

   test("区分网络故障、超时、取消及响应异常", async () => {
      const run = (send: typeof fetch, signal = new AbortController().signal) =>
         requestJson("openaiCompatible", send, "https://example.org", {}, signal, 1000);
      for (const [code, pattern] of [
         ["ECONNREFUSED", /Connection refused/],
         ["ENOTFOUND", /DNS/],
         ["ETIMEDOUT", /timed out/],
         ["CERT_HAS_EXPIRED", /TLS/],
      ] as const) {
         await assert.rejects(
            run(async () => {
               throw new Error("private", { cause: { code } });
            }),
            pattern,
         );
      }
      await assert.rejects(
         run(async () => new Response("private-html")),
         /Invalid JSON/,
      );
      await assert.rejects(
         run(async () => Response.json(null)),
         /Invalid response structure/,
      );
      await assert.rejects(
         run(async () => {
            throw new DOMException("timeout", "TimeoutError");
         }),
         /timed out/,
      );
      const abort = new AbortController();
      abort.abort(new Error("cancelled"));
      await assert.rejects(
         run(async () => assert.fail("cancelled"), abort.signal),
         /cancelled/,
      );
   });
});
