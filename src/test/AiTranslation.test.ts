import * as assert from "node:assert/strict";
import { AiTranslation, prepareAiTranslation } from "../AiTranslation";
import { OllamaLifecycle } from "../modules/OllamaLifecycle";
import type { ConfigTool } from "../Utils/ConfigTool";
import { TranslationTrace } from "../Utils/TranslationTrace";
import { serviceFailure, UnsupportedStructuredOutput } from "../Utils/TranslationFailure";
import { translationSchema, structuredInstruction } from "../Utils/TranslationPrompt";

function fixture(reply: (body: { format?: object; messages: { content: string }[] }) => Response | Promise<Response>) {
   const model = { endpoint: "http://localhost:11434", model: "example", keepAlive: false, warmupOnStartup: false };
   const manager = new OllamaLifecycle(
      (error) => assert.fail(String(error)),
      async (url, init) => {
         if (String(url).endsWith("/ps")) return Response.json({ models: [{ name: model.model }] });
         assert.ok(String(url).endsWith("/chat"));
         return reply(JSON.parse(String(init?.body)));
      },
   );
   manager.configure(model);
   const config = {
      getSelect: (key: string) => ({ translationTool: "ollama", sourceLanguage: "en", targetLanguage: "zh" })[key],
      getOllamaConfiguration: () => model,
      getModelConfiguration: () => ({ customPrompt: "Use short sentences.", parameters: { sampling: {}, think: "off" } }),
   } as unknown as ConfigTool;
   const ai = new AiTranslation(config, manager);
   const start = (...fields: string[]) => ai.start(prepareAiTranslation(fields)!, new TranslationTrace("ollama"));
   return { start, ai, model, manager };
}

const answer = (content: string) => Response.json({ done: true, message: { content } });
const unsupported = () => Response.json({ error: 'unknown field "format"' }, { status: 400 });

suite("AI translation", () => {
   test("完整语境只发送一次，保留重复项、参数边界、块级代码和空白", async () => {
      const fields = [
         "  First.  \r\n\r\n```ts\r\nconst x = 1;\r\n```\r\n---\r\nFirst.\n    code()\n~~~\nexample\n~~~",
         "First.",
      ];
      let calls = 0;
      const { start, manager } = fixture(({ messages, format }) => {
         calls++;
         assert.deepEqual(format, translationSchema);
         assert.deepEqual(JSON.parse(messages[1].content), { context: fields, segments: ["First.", "First.", "First."] });
         assert.match(messages[0].content, /from en to zh/);
         assert.ok(messages[0].content.includes("Use short sentences."));
         assert.ok(messages[0].content.endsWith(structuredInstruction));
         return answer(JSON.stringify({ translations: ["第一。", "第二。", "参数。"] }));
      });
      assert.deepEqual(await start(...fields).promise, [
         fields[0].replace("First.", "第一。").replace("First.", "第二。"),
         "参数。",
      ]);
      assert.equal(calls, 1);
      await manager.shutdown();
   });

   test("纯代码、空白和分隔符不发起翻译，行内代码可调整语序", () => {
      for (const text of ["\tfoo()", "    foo()", "```ts\nconst x = 1;\n```", " `value` ", "---\n\n***", "  "])
         assert.equal(prepareAiTranslation([text]), undefined);
      const plan = prepareAiTranslation(["Returns `true` if `x` equals `x`."])!;
      assert.equal(plan.segments.length, 1);
      const translated = "若 `x` 等于 `x`，返回 `true`。";
      assert.deepEqual(plan.restore(JSON.stringify({ translations: [translated] })), [translated]);
      for (const bad of ["返回 `true` 和 `x`", "返回 `false` 和 `x` `x`"])
         assert.throws(() => plan.restore(JSON.stringify({ translations: [bad] })), /inline code/);
   });

   test("响应错误不补齐、不截断、不降级", async () => {
      const invalid = [
         "not json",
         "null",
         "[]",
         "{}",
         '{"translations":null}',
         '{"translations":["ok"],"extra":1}',
         ...[[], ["a", "b"], [false], [null], ["  "]].map((translations) => JSON.stringify({ translations })),
      ];
      let calls = 0;
      const { start, manager } = fixture(({ format }) => {
         assert.ok(format);
         return answer(invalid[calls++] ?? '{"translations":["译文"]}');
      });
      for (const _ of invalid) await assert.rejects(start("Source").promise, /Invalid structured/);
      assert.deepEqual(await start("Source").promise, ["译文"]);
      assert.equal(calls, invalid.length + 1);
      await manager.shutdown();
   });

   test("明确不支持时按字段重发完整原文，保留原始响应且不重试相同模型", async () => {
      const sent: string[] = [];
      let attempts = 0;
      const { start, model, manager, ai } = fixture(({ format, messages }) => {
         if (format) {
            attempts++;
            return unsupported();
         }
         assert.ok(!messages[0].content.includes(structuredInstruction));
         sent.push(messages[1].content);
         return answer("  译文\n");
      });
      const text = "  First.\n```ts\nx\n```";
      assert.deepEqual(await start(text, "Second.", "`code`").promise, ["  译文\n", "  译文\n", "`code`"]);
      await start("Third.").promise;
      assert.deepEqual(sent, [text, "Second.", "Third."]);
      assert.equal(attempts, 1);
      model.model = "other";
      manager.configure(model);
      await start("Changed").promise;
      assert.equal(attempts, 2);
      ai.reset();
      await start("Again").promise;
      assert.equal(attempts, 3);
      await manager.shutdown();
   });

   test("明确截断的 Ollama 响应即使有合法 JSON 也失败", async () => {
      const { start, manager } = fixture(() =>
         Response.json({
            done: true,
            done_reason: "length",
            message: { content: '{"translations":["译文"]}' },
         }),
      );
      await assert.rejects(start("Source").promise, /incomplete Ollama response/);
      await manager.shutdown();
   });

   test("取消后不发送降级请求", async () => {
      let calls = 0;
      const { start, manager } = fixture(() => {
         calls++;
         task.terminate();
         return unsupported();
      });
      const task = start("Source");
      await assert.rejects(task.promise);
      await manager.shutdown();
      assert.equal(calls, 1);
   });

   test("仅拒绝结构化能力时允许降级", () => {
      for (const message of [
         "Invalid schema for response_format",
         "Unsupported parameter: response_format.json_schema.schema.minItems",
         "Unsupported parameter: top_k",
         "Invalid format",
         "Invalid schema: minItems is not supported",
         "Unknown model",
         "Input too long",
      ]) {
         assert.ok(!(serviceFailure("openaiCompatible", 400, { message }) instanceof UnsupportedStructuredOutput));
      }
      assert.ok(
         serviceFailure("openaiCompatible", 400, { message: "This model does not support response_format" }) instanceof
            UnsupportedStructuredOutput,
      );
      assert.ok(
         !(
            serviceFailure("openaiCompatible", 429, { message: "This model does not support response_format" }) instanceof
            UnsupportedStructuredOutput
         ),
      );
   });
});
