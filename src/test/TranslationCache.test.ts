import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { TranslationService } from "../TranslationService";
import { TranslationTrace } from "../Utils/TranslationTrace";
import { TranslatableContentAnalyzer } from "../Utils/TranslatableContentAnalyzer";
import type { TranslationMode } from "../@types/TranslationConfiguration";
import { createTranslationCacheKey, createTranslationCacheNamespace, TranslationCache } from "../Utils/TranslationCache";

suite("TranslationCache", () => {
   test("旧版片段缓存失效，整篇译文按最新使用顺序淘汰", async () => {
      const storage = new InMemoryMemento();
      await storage.update("floatingTranslation.translationCache", { version: 2, entries: { a: "旧译文" }, order: ["a"] });
      const cache = new TranslationCache(storage, () => 3);
      assert.equal(cache.get("a"), undefined);
      await cache.set("a", ["甲"]);
      await cache.set("b", ["乙"]);
      await cache.set("c", ["丙"]);
      assert.deepEqual(cache.get("a"), ["甲"]);
      await cache.set("d", ["丁"]);
      const restored = new TranslationCache(storage, () => 3);
      assert.deepEqual(
         ["a", "b", "c", "d"].map((key) => restored.get(key)),
         [["甲"], undefined, ["丙"], ["丁"]],
      );
   });

   test("缓存键隔离影响译文的配置且不包含原文", () => {
      const context = {
         translationTool: "aliyun",
         translationMode: "localPlaceholders",
         sourceLanguage: "en",
         targetLanguage: "zh-cn",
      } as const;
      const key = createTranslationCacheKey(createTranslationCacheNamespace(context), "content-key");

      assert.match(key, /^[0-9a-f]{64}$/);
      assert.notEqual(
         key,
         createTranslationCacheKey(createTranslationCacheNamespace({ ...context, targetLanguage: "ja" }), "content-key"),
      );
      assert.doesNotMatch(key, /content-key/);
   });

   test("AI 缓存键忽略传统模式，区分翻译偏好", () => {
      for (const translationTool of ["ollama", "openaiCompatible"]) {
         const context = { translationTool, sourceLanguage: "en", targetLanguage: "zh" };
         const key = createTranslationCacheNamespace(context);
         assert.equal(key, createTranslationCacheNamespace({ ...context, translationMode: "fullText", customPrompt: "  " }));
         assert.notEqual(key, createTranslationCacheNamespace({ ...context, customPrompt: "Use short sentences." }));
      }
   });

   test("两类模型服务的缓存键区分各个采样参数和思考模式", () => {
      for (const translationTool of ["ollama", "openaiCompatible"]) {
         const context = {
            translationTool,
            translationMode: "fullText",
            sourceLanguage: "en",
            targetLanguage: "zh",
         } as const;
         const key = createTranslationCacheNamespace({ ...context, parameters: { sampling: {}, think: "off" } });
         for (const sampling of [{ temperature: 0 }, { top_k: 0 }, { top_p: 0 }]) {
            assert.notEqual(key, createTranslationCacheNamespace({ ...context, parameters: { sampling, think: "off" } }));
         }
         const modes = ["off", "on", "minimal", "low", "medium", "high", "xhigh", "max", "default"] as const;
         const keys = modes.map((think) =>
            createTranslationCacheNamespace({ ...context, parameters: { sampling: {}, think } }),
         );
         assert.equal(new Set(keys).size, modes.length);
      }
   });

   test("跨缓存实例恢复工作区状态并按最近使用顺序淘汰", async () => {
      const memento = new InMemoryMemento();
      const cache = new TranslationCache(memento, () => 2);

      assert.equal(await cache.set("first", ["第一条最终译文"]), true);
      assert.equal(await cache.set("second", ["第二条最终译文"]), true);
      assert.deepEqual(cache.get("first"), ["第一条最终译文"]);
      assert.equal(await cache.set("third", ["第三条最终译文"]), true);

      const restoredCache = new TranslationCache(memento, () => 2);

      assert.deepEqual(restoredCache.get("first"), ["第一条最终译文"]);
      assert.equal(restoredCache.get("second"), undefined);
      assert.deepEqual(restoredCache.get("third"), ["第三条最终译文"]);
   });

   test("缩小容量时立即裁剪最旧条目", async () => {
      const memento = new InMemoryMemento();
      let maxCacheCount = 3;
      const cache = new TranslationCache(memento, () => maxCacheCount);

      await cache.set("first", ["第一条"]);
      await cache.set("second", ["第二条"]);
      await cache.set("third", ["第三条"]);

      maxCacheCount = 1;
      assert.equal(await cache.trim(), true);
      assert.equal(cache.get("first"), undefined);
      assert.equal(cache.get("second"), undefined);
      assert.deepEqual(cache.get("third"), ["第三条"]);
   });

   test("删除指定缓存会保留其他条目并更新持久化状态", async () => {
      const memento = new InMemoryMemento();
      const cache = new TranslationCache(memento, () => 2);

      await cache.set("refresh", ["待刷新的译文"]);
      await cache.set("other", ["其他译文"]);

      assert.equal(await cache.delete("refresh"), true);
      assert.equal(cache.get("refresh"), undefined);
      assert.deepEqual(cache.get("other"), ["其他译文"]);

      const restoredCache = new TranslationCache(memento, () => 2);

      assert.equal(restoredCache.get("refresh"), undefined);
      assert.deepEqual(restoredCache.get("other"), ["其他译文"]);
   });

   test("清空缓存会删除持久化状态", async () => {
      const memento = new InMemoryMemento();
      const cache = new TranslationCache(memento, () => 2);

      await cache.set("key", ["最终译文"]);
      assert.equal(await cache.clear(), true);

      const restoredCache = new TranslationCache(memento, () => 2);

      assert.equal(restoredCache.get("key"), undefined);
      assert.deepEqual(memento.keys(), []);
   });

   test("持久化失败时保留内存行为并返回失败状态", async () => {
      let persistenceErrors = 0;
      const cache = new TranslationCache(
         new FailingMemento(),
         () => 2,
         () => {
            persistenceErrors += 1;
         },
      );

      assert.equal(await cache.set("key", ["最终译文"]), false);
      assert.deepEqual(cache.get("key"), ["最终译文"]);
      assert.equal(persistenceErrors, 1);
   });
});

suite("TranslationService", () => {
   const analyze = (...texts: string[]) =>
      new TranslatableContentAnalyzer(texts.map((text) => new vscode.Hover(text))).invoke("remotePlaceholders").contents;
   const trace = () => new TranslationTrace("ollama");
   function setup() {
      const cache = new TranslationCache(new InMemoryMemento(), () => 300);
      const calls: string[][] = [];
      let cancelled = 0;
      const service = new TranslationService(
         cache,
         (mode) => mode ?? "ai",
         (plan) => {
            const texts = plan.mode ? [...plan.traditional.texts] : [...plan.ai.fields];
            calls.push(texts);
            return {
               promise: Promise.resolve(texts.map((text) => text.replace("Returns", "返回"))),
               terminate: () => cancelled++,
            };
         },
      );
      return {
         service,
         calls,
         cancelled: () => cancelled,
         plan: (text: string, mode: TranslationMode = "codeBlocks") => service.prepare(analyze(text), mode)!,
      };
   }

   test("只复用完整文档，保留重复片段，强制刷新重新请求", async () => {
      const { service, calls, plan } = setup();
      const first = plan("```cs\nA\n```\nReturns x.");
      const second = plan("```cs\nB\n```\nReturns x.");
      assert.deepEqual(await service.start(first, trace()).promise, ["```cs\nA\n```\n返回 x."]);
      assert.equal(service.cached(second), undefined);
      assert.equal(service.cached(plan("Returns x.")), undefined);
      const overlap = service.prepare(analyze("Returns x.", "Returns y.", "Returns y."), "codeBlocks")!;
      await service.start(overlap, trace()).promise;
      assert.deepEqual(calls, [["Returns x."], ["Returns x.", "Returns y.", "Returns y."]]);
      assert.deepEqual(service.cached(overlap), ["返回 x.\n\n返回 y.\n\n返回 y."]);
      const refresh = trace();
      refresh.cache = "refresh";
      await service.start(first, refresh).promise;
      assert.equal(calls.length, 3);
   });

   test("AI 文档边界参与缓存，跨展示复用相同文档", async () => {
      const { service } = setup();
      const single = service.prepareFields(["Returns x."])!;
      await service.start(single, trace()).promise;
      assert.deepEqual(service.cached(service.prepare(analyze("Returns x."), undefined)!), ["返回 x."]);
      assert.equal(service.cached(service.prepareFields(["Returns x.", "Returns y."])!), undefined);
      assert.notEqual(service.prepareFields(["A", "B"])!.key, service.prepareFields(["A\n\nB"])!.key);
   });

   test("不同重载的参数文档独立缓存，字段顺序不混用", async () => {
      const { service } = setup();
      const a = service.prepareFields(["Returns a.", "Returns parameter."])!;
      const b = service.prepareFields(["Returns b.", "Returns parameter."])!;
      await service.start(a, trace()).promise;
      assert.equal(service.cached(b), undefined);
      await service.start(b, trace()).promise;
      assert.deepEqual(service.cached(a), ["返回 a.", "返回 parameter."]);
      assert.deepEqual(service.cached(b), ["返回 b.", "返回 parameter."]);
   });

   test("已取消的旧任务迟到时不会覆盖同一原文的新任务", async () => {
      const { service, plan } = setup();
      const document = plan("Returns x.");
      const stale = service.start(document, trace());
      stale.terminate();
      const next = service.start(document, trace());
      await assert.rejects(stale.promise);
      assert.deepEqual(await next.promise, ["返回 x."]);
      assert.deepEqual(service.cached(document), ["返回 x."]);
   });

   test("平行请求取消一个不影响其他使用者，最后一个取消后不写缓存", async () => {
      const { service, calls, cancelled, plan } = setup();
      const body = plan("Returns x.");
      const first = service.start(body, trace());
      const second = service.start(body, trace());
      first.terminate();
      await assert.rejects(first.promise);
      assert.deepEqual(await second.promise, ["返回 x."]);
      assert.equal(cancelled(), 0);
      assert.equal(calls.length, 1);
      const other = plan("Returns y.");
      const a = service.start(other, trace());
      const b = service.start(other, trace());
      a.terminate();
      b.terminate();
      await Promise.all([assert.rejects(a.promise), assert.rejects(b.promise)]);
      assert.equal(cancelled(), 1);
      assert.equal(service.cached(other), undefined);
   });

   test("本地与远程占位符均使用当前文档映射，长文本不截取", async () => {
      const { service, plan } = setup();
      for (const mode of ["remotePlaceholders", "localPlaceholders"] as const) {
         const a = plan("Returns `alpha`.", mode);
         assert.deepEqual(await service.start(a, trace()).promise, ["返回 `alpha`."]);
         assert.equal(service.cached(plan("Returns `beta`.", mode)), undefined);
      }
      const prefix = "Returns " + "long ".repeat(3000);
      assert.notDeepEqual(plan(prefix + "A").key, plan(prefix + "B").key);
   });

   test("远程占位符损坏时不污染缓存，失败后可重试", async () => {
      let count = 0;
      const service = new TranslationService(
         new TranslationCache(new InMemoryMemento(), () => 300),
         (mode) => mode ?? "ai",
         (plan) => {
            assert.ok(plan.mode);
            const texts = [...plan.traditional.texts];
            return { promise: Promise.resolve(count++ ? texts : [texts[0] + texts[0]]), terminate() {} };
         },
      );
      const plan = service.prepare(analyze("Returns `alpha`."), "remotePlaceholders")!;
      await assert.rejects(service.start(plan, trace()).promise);
      assert.equal(service.cached(plan), undefined);
      assert.deepEqual(await service.start(plan, trace()).promise, ["Returns `alpha`."]);
      assert.equal(count, 2);
   });

   test("共享批次失败后所有调用方均可重试", async () => {
      let calls = 0;
      const service = new TranslationService(
         new TranslationCache(new InMemoryMemento(), () => 20),
         (mode) => mode ?? "ai",
         () => ({
            promise: calls++ === 0 ? Promise.reject(new Error("模拟错误")) : Promise.resolve(["成功"]),
            terminate() {},
         }),
      );
      const plan = service.prepare(analyze("Success"), "codeBlocks")!;
      const a = service.start(plan, trace());
      const b = service.start(plan, trace());
      await Promise.all([assert.rejects(a.promise, /模拟错误/), assert.rejects(b.promise, /模拟错误/)]);
      assert.equal(service.cached(plan), undefined);
      assert.deepEqual(await service.start(plan, trace()).promise, ["成功"]);
      assert.equal(calls, 2);
   });
});

class InMemoryMemento implements vscode.Memento {
   private readonly values = new Map<string, unknown>();

   public get<T>(key: string): T | undefined;
   public get<T>(key: string, defaultValue: T): T;
   public get<T>(key: string, defaultValue?: T): T | undefined {
      const value = this.values.get(key);

      return (value === undefined ? defaultValue : value) as T | undefined;
   }

   public keys(): readonly string[] {
      return [...this.values.keys()];
   }

   public update(key: string, value: unknown): Thenable<void> {
      if (value === undefined) {
         this.values.delete(key);
      } else {
         this.values.set(key, value);
      }

      return Promise.resolve();
   }
}

class FailingMemento extends InMemoryMemento {
   public override update(_key: string, _value: unknown): Thenable<void> {
      return Promise.reject(new Error("模拟持久化失败"));
   }
}
