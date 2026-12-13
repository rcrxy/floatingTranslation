import * as assert from "node:assert/strict";
import { OpenAiCompatibleTranslation } from "../modules/openaiCompatible";

const options = {
   endpoint: "https://example.com/v1/chat/completions",
   apiKey: "test-api-key",
   model: "test-model",
   prompt: "Translate the document.",
};

suite("OpenAiCompatibleTranslation", () => {
   test("发送 Chat Completions 请求并保持输入顺序", async () => {
      const requests: Array<{ readonly url: string; readonly body: Record<string, unknown> }> = [];
      const fetchImplementation = (async (input: string | URL | Request, init?: RequestInit) => {
         const body = JSON.parse(String(init?.body)) as {
            readonly messages: readonly { readonly role: string; readonly content: string }[];
         };

         requests.push({ url: String(input), body });

         return new Response(
            JSON.stringify({
               choices: [{ message: { content: `译文：${body.messages[1].content}` } }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
         );
      }) as typeof fetch;
      const service = new OpenAiCompatibleTranslation(
         {
            endpoint: "https://example.com/v1/chat/completions",
            apiKey: "test-api-key",
            model: "test-model",
            prompt: "使用简洁术语。",
         },
         fetchImplementation,
      );

      const translatedTexts = await service.invoke(["First.", "Second."]);

      assert.deepEqual(translatedTexts, ["译文：First.", "译文：Second."]);
      assert.equal(requests.length, 2);
      assert.equal(requests[0].url, "https://example.com/v1/chat/completions");
      assert.equal(requests[0].body.model, "test-model");
      assert.equal(requests[0].body.stream, false);
      assert.equal(requests[0].body.think, false);
      assert.deepEqual(requests[0].body.thinking, { type: "disabled" });
      assert.equal(requests[0].body.reasoning_effort, "none");
      for (const key of ["temperature", "top_k", "top_p"]) assert.ok(!(key in requests[0].body));
      assert.equal(service.getConcurrentRequestCount(2), 2);
      assert.equal(service.getConcurrentRequestCount(5), 3);

      const firstMessages = requests[0].body.messages as readonly { readonly role: string; readonly content: string }[];

      assert.equal(firstMessages[0].role, "system");
      assert.equal(firstMessages[0].content, "使用简洁术语。");
      assert.deepEqual(firstMessages[1], { role: "user", content: "First." });
   });

   test("采样参数放在请求顶层，开启思考后不再发送关闭推理的参数", async () => {
      const service = new OpenAiCompatibleTranslation(
         {
            endpoint: "https://example.com/v1/chat/completions",
            apiKey: "test-api-key",
            model: "test-model",
            prompt: "",
            parameters: { sampling: { temperature: 0, top_k: 32, top_p: 0.9 }, think: "on" },
         },
         async (_, init) => {
            const body = JSON.parse(String(init?.body));
            assert.equal(body.temperature, 0);
            assert.equal(body.top_k, 32);
            assert.equal(body.top_p, 0.9);
            assert.equal(body.think, true);
            assert.deepEqual(body.thinking, { type: "enabled" });
            assert.deepEqual(body.extra_body, { enable_thinking: true });
            assert.ok(!("reasoning_effort" in body));
            return Response.json({ choices: [{ message: { content: "译文" } }] });
         },
      );
      assert.deepEqual(await service.invoke(["Text"]), ["译文"]);
   });

   test("指定强度时发送 reasoning_effort，服务端默认模式省略全部思考字段", async () => {
      for (const think of ["minimal", "low", "medium", "high", "xhigh", "max", "default"] as const) {
         const service = new OpenAiCompatibleTranslation(
            {
               endpoint: "https://example.com/v1/chat/completions",
               apiKey: "test-api-key",
               model: "test-model",
               prompt: "",
               parameters: { sampling: { temperature: 0 }, think },
            },
            async (_, init) => {
               const body = JSON.parse(String(init?.body));
               assert.equal(body.temperature, 0);
               if (think === "default") {
                  for (const key of ["think", "thinking", "extra_body", "reasoning_effort"]) assert.ok(!(key in body));
               } else {
                  assert.equal(body.reasoning_effort, think);
                  assert.equal(body.think, true);
                  assert.deepEqual(body.thinking, { type: "enabled" });
                  assert.deepEqual(body.extra_body, { enable_thinking: true });
               }
               return Response.json({ choices: [{ message: { content: "译文" } }] });
            },
         );
         await service.invoke(["Text"]);
      }
   });

   test("发送 JSON Schema 格式并返回模型原始译文", async () => {
      const schema = {
         type: "object",
         properties: { translations: { type: "array", items: { type: "string" } } },
         required: ["translations"],
         additionalProperties: false,
      };
      const body = await new OpenAiCompatibleTranslation({ ...options, schema }, async (_input, init) => {
         const request = JSON.parse(String(init?.body));
         assert.equal(request.messages[0].content, options.prompt);
         assert.equal(request.messages[1].content, '{"context":"full text","segments":["full text"]}');
         assert.deepEqual(request.response_format, {
            type: "json_schema",
            json_schema: { name: "translation", strict: true, schema },
         });
         return Response.json({ choices: [{ message: { content: ' {"translations":["译文"]} ' }, finish_reason: "stop" }] });
      }).invoke(['{"context":"full text","segments":["full text"]}']);

      assert.deepEqual(body, [' {"translations":["译文"]} ']);
   });

   test("直接翻译不发送 response_format 并保留译文首尾空白", async () => {
      const provider = new OpenAiCompatibleTranslation(options, async (_input, init) => {
         const body = JSON.parse(String(init?.body));
         assert.ok(!("response_format" in body));
         return Response.json({ choices: [{ message: { content: "  translated  " }, finish_reason: "stop" }] });
      });
      assert.deepEqual(await provider.invoke(["  source  "]), ["  translated  "]);
   });

   test("拒绝空内容、拒绝回答和截断响应", async () => {
      for (const message of [{ content: "" }, { content: "refused", refusal: "safety" }]) {
         const provider = new OpenAiCompatibleTranslation(options, async () =>
            Response.json({ choices: [{ message, finish_reason: "stop" }] }),
         );
         await assert.rejects(provider.invoke(["source"]), /response did not contain a valid translation/);
      }
      const truncated = new OpenAiCompatibleTranslation(options, async () =>
         Response.json({ choices: [{ message: { content: "partial" }, finish_reason: "length" }] }),
      );
      await assert.rejects(truncated.invoke(["source"]), /response did not contain a valid translation/);
   });

   test("terminate 中止在途请求", async () => {
      let requestSignal: AbortSignal | undefined;
      let markRequestStarted!: () => void;
      const requestStarted = new Promise<void>((resolve) => (markRequestStarted = resolve));
      const provider = new OpenAiCompatibleTranslation({ ...options, concurrency: 1 }, async (_input, init) => {
         requestSignal = init?.signal ?? undefined;
         markRequestStarted();
         return new Promise<Response>((_resolve, reject) => {
            requestSignal?.addEventListener("abort", () => reject(requestSignal?.reason), { once: true });
         });
      });
      const pending = provider.invoke(["first", "second"]);
      await requestStarted;
      provider.terminate();
      await assert.rejects(pending, /request was terminated/);
      assert.equal(requestSignal?.aborted, true);
   });
});
