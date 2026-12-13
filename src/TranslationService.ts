import { CancellationError } from "vscode";
import type { TranslatableContent } from "./@types/TranslatableContent";
import type { TranslationMode } from "./@types/TranslationConfiguration";
import type { TranslationTask } from "./@types/TranslationTask";
import { prepareTranslation, type PreparedTranslation } from "./AggregationTranslation";
import { prepareAiTranslation, type AiPlan } from "./AiTranslation";
import { createTranslationCacheKey, type TranslationCache } from "./Utils/TranslationCache";
import type { TranslationTrace } from "./Utils/TranslationTrace";

interface Pending {
   task: TranslationTask<string[]>;
   users: number;
}

export type TranslationRequestPlan = { key: string } & (
   { mode: TranslationMode; traditional: PreparedTranslation } | { mode: undefined; ai: AiPlan }
);

/** 一份完整原文共享一次请求和最终译文。多个独立字段保留各自的位置。 */
export class TranslationService {
   private readonly pending = new Map<string, Pending>();

   public constructor(
      private readonly cache: TranslationCache,
      private readonly namespace: (mode?: TranslationMode) => string,
      private readonly send: (plan: TranslationRequestPlan, trace: TranslationTrace) => TranslationTask<string[]>,
   ) {}

   public prepare(
      contents: readonly TranslatableContent[],
      mode: TranslationMode | undefined,
   ): TranslationRequestPlan | undefined {
      const texts = contents.map((content) => content.sourceText);
      if (!mode) return this.prepareFields([texts.join("\n\n")]);
      const traditional = prepareTranslation(contents, mode);
      if (!traditional.texts.length) return;
      return { key: createTranslationCacheKey(this.namespace(mode), JSON.stringify(texts)), mode, traditional };
   }

   public prepareFields(fields: readonly string[]): TranslationRequestPlan | undefined {
      const ai = prepareAiTranslation(fields);
      if (ai) return { key: createTranslationCacheKey(this.namespace(), JSON.stringify(fields)), mode: undefined, ai };
   }

   public cached(plan: TranslationRequestPlan): string[] | undefined {
      const fields = this.cache.get(plan.key);
      if (fields?.length === (plan.mode ? 1 : plan.ai.fields.length)) return fields;
   }

   public start(plan: TranslationRequestPlan, trace: TranslationTrace): TranslationTask<string[]> {
      const { key } = plan;
      if (trace.cache === "refresh") void this.cache.delete(key);
      let pending = this.pending.get(key);
      if (!pending) {
         const request = this.send(plan, trace);
         const promise = request.promise
            .then((results) => {
               if (this.pending.get(key) !== pending) throw new CancellationError();
               const fields = plan.mode ? [plan.traditional.restore(results)] : results;
               const incomplete =
                  plan.mode === "remotePlaceholders" &&
                  plan.traditional.texts.some((text, i) =>
                     (text.match(/\{\{\d{10}:\d{4,}\}\}/g) ?? []).some((token) => !results[i].includes(token)),
                  );
               if (!incomplete && results.every((text) => text.trim())) void this.cache.set(key, fields);
               return fields;
            })
            .finally(() => {
               if (this.pending.get(key) === pending) this.pending.delete(key);
            });
         pending = { task: { promise, terminate: request.terminate }, users: 0 };
         this.pending.set(key, pending);
      }
      const shared = pending;
      shared.users++;
      let cancelled = false;
      return {
         promise: shared.task.promise.then((fields) => {
            if (cancelled) throw new CancellationError();
            return fields;
         }),
         terminate: () => {
            if (cancelled) return;
            cancelled = true;
            if (--shared.users === 0 && this.pending.get(key) === shared) {
               this.pending.delete(key);
               shared.task.terminate();
            }
         },
      };
   }
}
