import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { TranslationService } from "../TranslationService";
import { TranslationTrace } from "../Utils/TranslationTrace";
import { TranslatableContentAnalyzer } from "../Utils/TranslatableContentAnalyzer";
import type { TranslationMode } from "../@types/TranslationConfiguration";
import { buildTranslationPrompt } from "../Utils/TranslationPrompt";
import { createTranslationCacheKey, createTranslationCacheNamespace, TranslationCache } from "../Utils/TranslationCache";

suite("TranslationCache", () => {
   test("旧版整段译文不能冒充片段，批量读取后按最新使用顺序淘汰", async () => {
      const storage = new InMemoryMemento();
      await storage.update("floatingTranslation.translationCache", { version: 1, entries: { a: "旧译文" }, order: ["a"] });
      const cache = new TranslationCache(storage, () => 3);
      assert.equal(await cache.get("a"), undefined);
      await cache.update(
         new Map([
            ["a", "甲"],
            ["b", "乙"],
            ["c", "丙"],
         ]),
      );
      assert.deepEqual(cache.getMany(["a", "missing", "b", "a"]), ["甲", undefined, "乙", "甲"]);
      await cache.set("d", "丁");
      const restored = new TranslationCache(storage, () => 3);
      assert.deepEqual(restored.getMany(["a", "b", "c", "d"]), ["甲", "乙", undefined, "丁"]);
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

   test("AI 缓存键按最终系统提示词计算，内置提示词变化后不复用旧译文", () => {
      for (const translationTool of ["ollama", "openaiCompatible"]) {
         for (const translationMode of ["fullText", "codeBlocks", "remotePlaceholders", "localPlaceholders"] as const) {
            const context = {
               translationTool,
               translationMode,
               sourceLanguage: "en",
               targetLanguage: "zh",
            };
            const key = (customPrompt: string) => createTranslationCacheNamespace({ ...context, customPrompt });
            const builtin = buildTranslationPrompt(translationMode, "en", "zh", "");
            assert.equal(key(""), key(builtin));
            assert.equal(key("  "), key(builtin));
            assert.notEqual(key(""), key(builtin + "\nDifferent instruction."));
         }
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

      assert.equal(await cache.set("first", "第一条最终译文"), true);
      assert.equal(await cache.set("second", "第二条最终译文"), true);
      assert.equal(await cache.get("first"), "第一条最终译文");
      assert.equal(await cache.set("third", "第三条最终译文"), true);

      const restoredCache = new TranslationCache(memento, () => 2);

      assert.equal(await restoredCache.get("first"), "第一条最终译文");
      assert.equal(await restoredCache.get("second"), undefined);
      assert.equal(await restoredCache.get("third"), "第三条最终译文");
   });

   test("缩小容量时立即裁剪最旧条目", async () => {
      const memento = new InMemoryMemento();
      let maxCacheCount = 3;
      const cache = new TranslationCache(memento, () => maxCacheCount);

      await cache.set("first", "第一条");
      await cache.set("second", "第二条");
      await cache.set("third", "第三条");

      maxCacheCount = 1;
      assert.equal(await cache.trim(), true);
      assert.equal(await cache.get("first"), undefined);
      assert.equal(await cache.get("second"), undefined);
      assert.equal(await cache.get("third"), "第三条");
   });

   test("删除指定缓存会保留其他条目并更新持久化状态", async () => {
      const memento = new InMemoryMemento();
      const cache = new TranslationCache(memento, () => 2);

      await cache.set("refresh", "待刷新的译文");
      await cache.set("other", "其他译文");

      assert.equal(await cache.delete("refresh"), true);
      assert.equal(await cache.get("refresh"), undefined);
      assert.equal(await cache.get("other"), "其他译文");

      const restoredCache = new TranslationCache(memento, () => 2);

      assert.equal(await restoredCache.get("refresh"), undefined);
      assert.equal(await restoredCache.get("other"), "其他译文");
   });

   test("清空缓存会删除持久化状态", async () => {
      const memento = new InMemoryMemento();
      const cache = new TranslationCache(memento, () => 2);

      await cache.set("key", "最终译文");
      assert.equal(await cache.clear(), true);

      const restoredCache = new TranslationCache(memento, () => 2);

      assert.equal(await restoredCache.get("key"), undefined);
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

      assert.equal(await cache.set("key", "最终译文"), false);
      assert.equal(await cache.get("key"), "最终译文");
      assert.equal(persistenceErrors, 1);
   });
});

suite("TranslationService", () => {
   const analyze = (...texts: string[]) =>
      new TranslatableContentAnalyzer(texts.map((text) => new vscode.Hover(text))).invoke().contents;
   const trace = () => new TranslationTrace("ollama");
   function setup() {
      const cache = new TranslationCache(new InMemoryMemento(), () => 300);
      const calls: string[][] = [];
      let cancelled = 0;
      const service = new TranslationService(
         cache,
         (mode) => mode,
         (texts) => {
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

   test("共享正文，按当前签名还原，重复片段只请求一次，部分命中只请求缺失部分", async () => {
      const { service, calls, plan } = setup();
      const first = plan("```cs\nA\n```\nReturns x.");
      const second = plan("```cs\nB\n```\nReturns x.");
      const task = service.start(first, trace());
      const overlap = service.start(service.prepare(analyze("Returns x.", "Returns y.", "Returns y."), "codeBlocks")!, trace());
      assert.equal(await task.promise, "```cs\nA\n```\n返回 x.");
      assert.equal(await overlap.promise, "返回 x.\n\n返回 y.\n\n返回 y.");
      assert.equal(service.cached(second), "```cs\nB\n```\n返回 x.");
      assert.equal(service.cached(plan("Returns x.")), "返回 x.");
      const partial = service.prepare(analyze("Returns x.", "Returns z."), "codeBlocks")!;
      assert.equal(await service.start(partial, trace()).promise, "返回 x.\n\n返回 z.");
      assert.deepEqual(calls, [["Returns x."], ["Returns y."], ["Returns z."]]);
      assert.equal(service.cached(plan("Returns x.", "fullText")), undefined);
      const refresh = trace();
      refresh.cache = "refresh";
      await service.start(second, refresh).promise;
      assert.deepEqual(calls[3], ["Returns x."]);
   });

   test("平行请求取消一个不影响其他使用者，最后一个取消后不写缓存", async () => {
      const { service, calls, cancelled, plan } = setup();
      const body = plan("Returns x.");
      const first = service.start(body, trace());
      const second = service.start(body, trace());
      first.terminate();
      await assert.rejects(first.promise);
      assert.equal(await second.promise, "返回 x.");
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
         assert.equal(await service.start(a, trace()).promise, "返回 `alpha`.");
         assert.equal(service.cached(plan("Returns `beta`.", mode)), "返回 `beta`.");
      }
      const prefix = "Returns " + "long ".repeat(3000);
      assert.notDeepEqual(plan(prefix + "A").keys, plan(prefix + "B").keys);
   });

   test("远程占位符损坏时不污染缓存，失败后可重试", async () => {
      let count = 0;
      const service = new TranslationService(
         new TranslationCache(new InMemoryMemento(), () => 300),
         (mode) => mode,
         (texts) => ({
            promise: Promise.resolve(count++ ? texts : [texts[0] + texts[0]]),
            terminate: () => {},
         }),
      );
      const plan = service.prepare(analyze("Returns `alpha`."), "remotePlaceholders")!;
      await assert.rejects(service.start(plan, trace()).promise);
      assert.equal(service.cached(plan), undefined);
      assert.equal(await service.start(plan, trace()).promise, "Returns `alpha`.");
      assert.equal(count, 2);
   });

   test("共享批次失败后所有调用方均可重试", async () => {
      let calls = 0;
      const service = new TranslationService(
         new TranslationCache(new InMemoryMemento(), () => 20),
         (mode) => mode,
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
      assert.equal(await service.start(plan, trace()).promise, "成功");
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
