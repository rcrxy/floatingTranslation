import { CancellationError } from "vscode";
import type { TranslatableContent } from "./@types/TranslatableContent";
import type { TranslationMode } from "./@types/TranslationConfiguration";
import type { TranslationTask } from "./@types/TranslationTask";
import { prepareTranslation, type PreparedTranslation } from "./AggregationTranslation";
import { createTranslationCacheKey, type TranslationCache } from "./Utils/TranslationCache";
import type { TranslationTrace } from "./Utils/TranslationTrace";

interface Batch {
   task: TranslationTask<string[]>;
   users: number;
   keys: string[];
}

export interface TranslationRequestPlan extends PreparedTranslation {
   keys: string[];
   mode: TranslationMode;
}

/** 三种展示共享请求片段和正在执行的批次，各自保留原文的还原方式。 */
export class TranslationService {
   private readonly pending = new Map<string, { batch: Batch; index: number }>();

   public constructor(
      private readonly cache: TranslationCache,
      private readonly namespace: (mode: TranslationMode) => string,
      private readonly send: (texts: string[], trace: TranslationTrace) => TranslationTask<string[]>,
   ) {}

   public prepare(contents: readonly TranslatableContent[], mode: TranslationMode): TranslationRequestPlan | undefined {
      const plan = prepareTranslation(contents, mode);
      if (!plan.texts.length) return;
      const context = this.namespace(mode);
      const keys = plan.texts.map((text) => createTranslationCacheKey(context, text));
      return { ...plan, keys, mode };
   }

   public cached(plan: TranslationRequestPlan): string | undefined {
      const values = this.cache.getMany(plan.keys);
      if (values.every((value): value is string => value !== undefined)) return plan.restore(values);
   }

   public start(plan: TranslationRequestPlan, trace: TranslationTrace): TranslationTask {
      if (trace.cache === "refresh") void this.cache.update(new Map(plan.keys.map((key) => [key, undefined])));
      const cached = this.cache.getMany(plan.keys);
      const missing = new Map<string, string>();
      plan.keys.forEach((key, i) => {
         if (cached[i] === undefined && !this.pending.has(key)) missing.set(key, plan.texts[i]);
      });
      if (missing.size) {
         const task = this.send([...missing.values()], trace);
         const batch: Batch = { task, users: 0, keys: [...missing.keys()] };
         batch.keys.forEach((key, index) => this.pending.set(key, { batch, index }));
      }

      const batches = new Set<Batch>();
      const parts = plan.keys.map((key, i) => {
         if (cached[i] !== undefined) return cached[i];
         const { batch, index } = this.pending.get(key)!;
         batches.add(batch);
         return batch.task.promise.then((results) => results[index]);
      });
      for (const batch of batches) batch.users++;
      let released = false;
      const release = (cancel: boolean) => {
         if (released) return;
         released = true;
         for (const batch of batches) {
            if (--batch.users) continue;
            for (const key of batch.keys) this.pending.delete(key);
            if (cancel) batch.task.terminate();
         }
      };
      const promise = Promise.all(parts)
         .then((values) => {
            if (released) throw new CancellationError();
            // 先校验并还原，避免把失效的占位符写回其他区域共用的缓存。
            const translated = plan.restore(values);
            const entries = new Map<string, string>();
            values.forEach((value, i) => {
               if (cached[i] !== undefined || !value.trim()) return;
               if (plan.mode === "remotePlaceholders" && !hasAllTokens(plan.texts[i], value)) return;
               entries.set(plan.keys[i], value);
            });
            void this.cache.update(entries);
            release(false);
            return translated;
         })
         .finally(() => release(true));
      return { promise, terminate: () => release(true) };
   }
}

function hasAllTokens(source: string, translated: string): boolean {
   return (source.match(/\{\{\d{10}:\d{4,}\}\}/g) ?? []).every((token) => translated.includes(token));
}
