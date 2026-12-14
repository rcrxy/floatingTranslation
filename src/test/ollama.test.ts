import * as assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { OllamaLifecycle } from "../modules/OllamaLifecycle";
import { OllamaTranslation } from "../modules/ollama";
import { createTranslationCacheNamespace } from "../Utils/TranslationCache";

const customPrompt = "Only translate.";
const config = {
   endpoint: "http://localhost:11434/proxy/",
   model: "example",
   warmupOnStartup: false,
   keepAlive: true,
};

function fixture() {
   const calls: { url: string; method?: string; body?: Record<string, unknown> }[] = [];
   const errors: unknown[] = [];
   const timers: { run: () => void; ms: number }[] = [];
   const server = {
      loaded: false,
      ps: undefined as unknown,
      before: async (_path: string, _signal: AbortSignal): Promise<Response | undefined> => undefined,
   };
   const manager = new OllamaLifecycle(
      (error) => errors.push(error),
      async (input, init) => {
         const url = String(input);
         const body = init?.body ? JSON.parse(String(init.body)) : undefined;
         calls.push({ url, method: init?.method, body });
         const override = await server.before(url, init!.signal!);
         if (override) return override;
         if (url.endsWith("/ps"))
            return Response.json(server.ps ?? { models: server.loaded ? [{ name: "example:latest" }] : [] });
         server.loaded = body.keep_alive !== 0;
         return Response.json({ done: true, message: { content: "  译文  ", thinking: "hidden" } });
      },
      (run, ms) => {
         timers.push({ run, ms });
         return setTimeout(run, ms).unref();
      },
   );
   const provider = new OllamaTranslation(manager, customPrompt);
   return { calls, errors, timers, server, manager, provider };
}

suite("Ollama", () => {
   test("未预热时延迟到实际翻译，独立消息、原生参数、保活和释放", async () => {
      const { manager, calls, provider, timers } = fixture();
      manager.configure(config, true);
      await flush();
      assert.equal(calls.length, 0);
      assert.deepEqual(await provider.invoke(["one", "two"]), ["  译文  ", "  译文  "]);
      assert.equal(calls[0].method, "GET");
      assert.equal(calls[0].url, "http://localhost:11434/proxy/api/ps");
      assert.deepEqual(
         calls.map(({ url }) => url.split("/").pop()),
         ["ps", "generate", "chat", "chat"],
      );
      assert.deepEqual(calls[1].body, { model: "example", stream: false, keep_alive: "10m" });
      for (const [index, text] of ["one", "two"].entries()) {
         assert.equal(calls[index + 2].url, "http://localhost:11434/proxy/api/chat");
         assert.deepEqual(calls[index + 2].body, {
            model: "example",
            stream: false,
            think: false,
            keep_alive: "10m",
            messages: [
               { role: "system", content: customPrompt },
               { role: "user", content: text },
            ],
         });
      }
      assert.equal(manager.state, "keepingAlive");
      assert.equal(timers.length, 1);
      assert.equal(timers[0].ms, 120_000);
      timers[0].run();
      await flush();
      assert.equal(calls.length, 5);
      assert.deepEqual(calls[4].body, { model: "example", stream: false, keep_alive: "10m" });
      await manager.shutdown();
      assert.deepEqual(calls.at(-1)?.body, { model: "example", stream: false, keep_alive: 0 });
   });

   test("预热与翻译串行，取消等待中的翻译不取消预热", async () => {
      const { manager, calls, provider, server } = fixture();
      let finish!: () => void;
      server.before = async (url) => {
         if (url.endsWith("/generate"))
            await new Promise<void>((resolve) => {
               finish = resolve;
            });
         return undefined;
      };
      manager.configure({ ...config, warmupOnStartup: true }, true);
      const pending = provider.invoke(["one"]);
      await flush();
      assert.equal(manager.state, "loading");
      assert.equal(calls.length, 2);
      assert.ok(calls[1].url.endsWith("/api/generate"));
      provider.terminate();
      await assert.rejects(pending);
      const next = new OllamaTranslation(manager, "prompt").invoke(["two"]);
      server.before = async () => undefined;
      finish();
      await next;
      assert.deepEqual(
         calls.map(({ url }) => url.split("/").pop()),
         ["ps", "generate", "ps", "chat"],
      );
      await manager.shutdown();
   });

   test("每批只查询一次，外部卸载后重新加载，加载通知在推理前结束", async () => {
      const { manager, server, calls, provider } = fixture();
      const events: string[] = [];
      manager.onDidStartLoading((load) => {
         assert.equal(manager.loading, load);
         events.push(load.model);
         void load.done.then(() => events.push("done"));
      });
      manager.configure(config);
      server.loaded = true;
      await provider.invoke(["one", "two"]);
      assert.deepEqual(events, []);
      server.loaded = false;
      server.before = async (url) => {
         if (url.endsWith("/chat")) {
            assert.equal(manager.loading, undefined);
            assert.deepEqual(events, ["example", "done"]);
         }
         return undefined;
      };
      await provider.invoke(["three", "four"]);
      await provider.invoke(["five"]);
      assert.deepEqual(
         calls.map(({ url }) => url.split("/").pop()),
         ["ps", "chat", "chat", "ps", "generate", "chat", "chat", "ps", "chat"],
      );
      await manager.shutdown();
   });

   test("独立加载失败时停止推理并清理加载状态，下次任务可重试", async () => {
      const { manager, server, calls, provider } = fixture();
      manager.configure(config);
      server.before = async (url) => (url.endsWith("/generate") ? new Response(null, { status: 503 }) : undefined);
      await assert.rejects(provider.invoke(["one"]), /503/);
      assert.equal(manager.loading, undefined);
      assert.equal(manager.state, "failed");
      assert.equal(calls.length, 2);
      server.before = async () => undefined;
      assert.deepEqual(await provider.invoke(["two"]), ["  译文  "]);
      await manager.shutdown();
   });

   test("取消独立加载会中止请求，不发送聊天请求", async () => {
      const { manager, server, calls, provider } = fixture();
      manager.configure(config);
      server.before = async (url, signal) => {
         if (url.endsWith("/generate"))
            await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
         return undefined;
      };
      const result = provider.invoke(["one"]);
      await flush();
      assert.equal(manager.loading?.model, "example");
      provider.terminate();
      await assert.rejects(result);
      await manager.shutdown();
      assert.equal(calls.length, 2);
      assert.equal(manager.loading, undefined);
   });

   test("已加载模型跳过预热，不卸载共享模型", async () => {
      const { manager, server, calls, timers } = fixture();
      server.loaded = true;
      manager.configure({ ...config, warmupOnStartup: true }, true);
      await flush();
      assert.equal(calls.length, 1);
      assert.equal(timers.length, 1);
      await manager.shutdown();
      assert.equal(calls.length, 1);
   });

   test("来源不明时允许翻译但不卸载", async () => {
      const { manager, server, provider, calls, errors } = fixture();
      server.ps = { models: [{}] };
      manager.configure(config);
      await provider.invoke(["one"]);
      await manager.shutdown();
      assert.equal(errors.length, 1);
      assert.equal(calls.length, 2);
   });

   test("预加载失败后实际翻译仍可成功，关闭保活只取消续期", async () => {
      const { manager, server, provider, calls, timers, errors } = fixture();
      server.before = async (url) => (url.endsWith("/generate") ? new Response(null, { status: 503 }) : undefined);
      manager.configure({ ...config, warmupOnStartup: true }, true);
      await flush();
      assert.equal(manager.state, "failed");
      assert.equal(errors.length, 1);
      server.before = async () => undefined;
      await provider.invoke(["one"]);
      manager.configure({ ...config, keepAlive: false });
      timers[0].run();
      await flush();
      assert.deepEqual(
         calls.map(({ url }) => url.split("/").pop()),
         ["ps", "generate", "ps", "generate", "chat"],
      );
      await provider.invoke(["two"]);
      assert.equal("keep_alive" in calls.at(-1)!.body!, false);
      assert.equal(timers.length, 1);
      manager.configure({ ...config, model: "other" });
      await flush();
      assert.equal(calls.at(-1)?.body?.keep_alive, 0);
      assert.equal(calls.at(-1)?.body?.model, "example");
      await manager.shutdown();
   });

   test("取消在途请求并停止调度后续片段", async () => {
      const { manager, provider, server, calls } = fixture();
      server.before = async (url, signal) => {
         if (url.endsWith("/chat"))
            await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
         return undefined;
      };
      manager.configure(config);
      const pending = provider.invoke(["one", "two"]);
      await flush();
      provider.terminate();
      await assert.rejects(pending);
      await manager.shutdown();
      assert.deepEqual(
         calls.map(({ url }) => url.split("/").pop()),
         ["ps", "generate", "chat", "ps", "generate"],
      );
      assert.equal(calls.at(-1)?.body?.keep_alive, 0);
   });

   test("拒绝无效译文、HTTP 错误及非法地址", async () => {
      const { manager, provider, server, calls } = fixture();
      manager.configure({ ...config, endpoint: "file:///tmp" });
      await assert.rejects(provider.invoke(["one"]));
      assert.equal(calls.length, 0);
      manager.configure(config);
      for (const invalid of [
         Response.json({ done: true, message: { thinking: "hidden" } }),
         new Response("invalid"),
         new Response(null, { status: 404 }),
      ]) {
         server.before = async (url) => (url.endsWith("/chat") ? invalid : undefined);
         await assert.rejects(provider.invoke(["one"]));
      }
      await manager.shutdown();
   });

   test("缓存隔离服务、地址、模型和提示词，忽略生命周期设置", () => {
      const base = {
         translationTool: "ollama",
         translationMode: "codeBlocks",
         sourceLanguage: "en",
         targetLanguage: "zh",
         ...config,
         customPrompt,
      } as const;
      const key = createTranslationCacheNamespace(base);
      const toggled = { ...config, keepAlive: false, warmupOnStartup: true };
      assert.equal(key, createTranslationCacheNamespace({ ...base, ...toggled }));
      assert.notEqual(key, createTranslationCacheNamespace({ ...base, contextLength: 8192 }));
      for (const field of ["endpoint", "model", "customPrompt"]) {
         assert.notEqual(key, createTranslationCacheNamespace({ ...base, [field]: "different" }));
      }
      assert.notEqual(key, createTranslationCacheNamespace({ ...base, translationTool: "openaiCompatible" }));
   });

   test("续期失败后只安排一次重试，切换地址后旧任务不再运行", async () => {
      const { manager, server, timers, calls, errors } = fixture();
      manager.configure({ ...config, warmupOnStartup: true }, true);
      await flush();
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[1].body, { model: "example", stream: false, keep_alive: "10m" });
      server.before = async () => new Response(null, { status: 503 });
      timers[0].run();
      await flush();
      assert.equal(manager.state, "failed");
      assert.equal(errors.length, 1);
      assert.equal(timers.length, 2);
      server.before = async () => undefined;
      timers[1].run();
      await flush();
      assert.equal(manager.state, "keepingAlive");
      manager.configure({ ...config, endpoint: "http://localhost:11435" });
      timers[2].run();
      await flush();
      assert.equal(calls.length, 6);
      assert.equal(calls[5].url, "http://localhost:11434/proxy/api/generate");
      assert.equal(calls[5].body?.keep_alive, 0);
      assert.equal(manager.state, "unloaded");
      await manager.shutdown();
   });

   test("关闭保活不取消正在进行的翻译，服务端已卸载时跳过释放", async () => {
      const { manager, server, provider, calls, timers } = fixture();
      manager.configure(config);
      let finish!: () => void;
      server.before = async (url, signal) => {
         if (url.endsWith("/chat")) {
            await new Promise<void>((resolve) => {
               finish = resolve;
            });
            signal.throwIfAborted();
         }
         return undefined;
      };
      const result = provider.invoke(["text"]);
      await flush();
      manager.configure({ ...config, keepAlive: false });
      finish();
      assert.deepEqual(await result, ["  译文  "]);
      assert.equal(timers.length, 0);
      server.loaded = false;
      await manager.shutdown();
      assert.equal(calls.length, 4);
      assert.equal(calls[3].method, "GET");
   });

   test("切换服务终止预加载，迟到的响应不能恢复定时器", async () => {
      const { manager, server, calls, timers } = fixture();
      let finish!: () => void;
      server.before = async (url) => {
         if (url.endsWith("/generate"))
            await new Promise<void>((resolve) => {
               finish = resolve;
            });
         return undefined;
      };
      manager.configure({ ...config, warmupOnStartup: true }, true);
      await flush();
      manager.configure();
      finish();
      await manager.shutdown();
      assert.equal(manager.state, "unloaded");
      assert.equal(timers.length, 0);
      assert.equal(calls.length, 2);
   });

   test("预热、翻译和续期共用上下文长度，切换和清空设置后更新请求", async () => {
      const { manager, calls, timers, provider } = fixture();
      manager.configure({ ...config, contextLength: 8192, warmupOnStartup: true }, true);
      await flush();
      assert.deepEqual(calls[1].body?.options, { num_ctx: 8192 });
      await new OllamaTranslation(manager, customPrompt, { sampling: { top_p: 0 }, think: "off" }).invoke(["one"]);
      assert.deepEqual(calls.at(-1)?.body?.options, { num_ctx: 8192, top_p: 0 });
      timers.at(-1)!.run();
      await flush();
      assert.deepEqual(calls.at(-1)?.body?.options, { num_ctx: 8192 });
      manager.configure({ ...config, contextLength: 4096 });
      await provider.invoke(["two"]);
      assert.deepEqual(calls.at(-1)?.body?.options, { num_ctx: 4096 });
      manager.configure(config);
      await provider.invoke(["three"]);
      assert.ok(!("options" in calls.at(-1)!.body!));
      await manager.shutdown();
      for (const { body } of calls) {
         if (body?.keep_alive === 0) assert.ok(!("options" in body));
      }
   });

   test("内存映射支持显式关闭、开启和恢复服务端默认值", async () => {
      const { manager, calls, timers, provider } = fixture();
      const settings = { ...config, contextLength: 4096 };
      manager.configure({ ...settings, useMmap: false, warmupOnStartup: true }, true);
      await flush();
      const options = { num_ctx: 4096, use_mmap: false };
      assert.deepEqual(calls[1].body?.options, options);
      await provider.invoke(["one"]);
      assert.deepEqual(calls.at(-1)?.body?.options, options);
      timers.at(-1)!.run();
      await flush();
      assert.deepEqual(calls.at(-1)?.body?.options, options);
      manager.configure({ ...settings, useMmap: true });
      await provider.invoke(["two"]);
      assert.deepEqual(calls.at(-1)?.body?.options, { num_ctx: 4096, use_mmap: true });
      manager.configure(settings);
      await provider.invoke(["three"]);
      assert.deepEqual(calls.at(-1)?.body?.options, { num_ctx: 4096 });
      await manager.shutdown();
      for (const { body } of calls) {
         if (body?.keep_alive === 0) assert.ok(!("options" in body));
      }
   });

   test("仅翻译携带设置的采样参数，预热与释放不携带模型参数", async () => {
      const { manager, calls } = fixture();
      manager.configure({ ...config, warmupOnStartup: true }, true);
      await new OllamaTranslation(manager, "prompt", { sampling: { top_p: 0 }, think: "off" }).invoke(["one"]);
      await manager.shutdown();
      assert.deepEqual(calls[3].body?.options, { top_p: 0 });
      for (const call of calls.filter((item) => item.url.endsWith("/generate"))) {
         assert.ok(!("think" in call.body!));
         assert.ok(!("options" in call.body!));
      }
   });

   test("思考强度直接发送，服务端默认模式省略 think", async () => {
      const { manager, calls } = fixture();
      manager.configure(config);
      for (const think of ["minimal", "low", "medium", "high", "xhigh", "max", "default"] as const) {
         await new OllamaTranslation(manager, "prompt", { sampling: {}, think }).invoke(["text"]);
         const body = calls.at(-1)!.body!;
         if (think === "default") assert.ok(!("think" in body));
         else assert.equal(body.think, think);
      }
      await manager.shutdown();
   });

   test("结构化翻译将 Schema 传给原生 chat 并仅发送一个请求", async () => {
      const { manager, calls, server } = fixture();
      const schema = { type: "object", required: ["translations"] };
      manager.configure(config);
      server.loaded = true;
      const provider = new OllamaTranslation(manager, customPrompt, undefined, undefined, schema);
      assert.deepEqual(await provider.invoke(['{"context":"whole","segments":["one","two"]}']), ["  译文  "]);
      const chatCalls = calls.filter(({ url }) => url.endsWith("/chat"));
      assert.equal(chatCalls.length, 1);
      assert.deepEqual(chatCalls[0].body?.format, schema);
      assert.deepEqual(chatCalls[0].body?.messages, [
         { role: "system", content: customPrompt },
         { role: "user", content: '{"context":"whole","segments":["one","two"]}' },
      ]);
      await manager.shutdown();
   });
});
