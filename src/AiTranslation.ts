import * as vscode from "vscode";
import type { TranslationTask } from "./@types/TranslationTask";
import type { TranslationProvider } from "./@types/TranslationProvider";
import { createCodeBlockProtectionPlan, inlineCodePattern, restoreTranslationPlan } from "./AggregationTranslation";
import { OllamaTranslation, normalizeBase } from "./modules/ollama";
import type { OllamaLifecycle } from "./modules/OllamaLifecycle";
import { OpenAiCompatibleTranslation } from "./modules/openaiCompatible";
import type { ConfigTool } from "./Utils/ConfigTool";
import { TranslationFailure, UnsupportedStructuredOutput } from "./Utils/TranslationFailure";
import { buildTranslationPrompt, directInstruction, structuredInstruction, translationSchema } from "./Utils/TranslationPrompt";
import type { TranslationTrace } from "./Utils/TranslationTrace";

/** 字段边界只由本地计划维护。重复片段也保留自己的位置。 */
export function prepareAiTranslation(fields: readonly string[]) {
   const segments: string[] = [];
   const plans = fields.map((field) => createCodeBlockProtectionPlan(field, segments, true));
   if (!segments.length) return;
   const active = plans.flatMap((plan, index) => (plan.parts.some((part) => part.kind === "translated") ? [index] : []));
   return {
      fields,
      segments,
      active,
      restore(content: string): string[] {
         let result: unknown;
         try {
            result = JSON.parse(content);
         } catch {
            throw invalidOutput();
         }
         if (!result || typeof result !== "object" || Object.keys(result).length !== 1 || !("translations" in result))
            throw invalidOutput();
         const values = result.translations;
         if (!Array.isArray(values) || values.length !== segments.length) throw invalidOutput();
         for (const [i, value] of values.entries()) {
            if (typeof value !== "string" || !value.trim()) throw invalidOutput();
            if (inlineCode(value) !== inlineCode(segments[i])) {
               throw new TranslationFailure(vscode.l10n.t("The translation changed inline code"));
            }
         }
         return plans.map((plan) => restoreTranslationPlan(plan, values));
      },
   };
}

function inlineCode(text: string): string {
   return JSON.stringify((text.match(inlineCodePattern) ?? []).sort());
}

function invalidOutput(): TranslationFailure {
   return new TranslationFailure(vscode.l10n.t("Invalid structured translation response"));
}

export type AiPlan = NonNullable<ReturnType<typeof prepareAiTranslation>>;

/** 能力只在本次扩展运行期间有效。一次无效输出不会改变能力记录。 */
export class AiTranslation {
   private readonly support = new Map<string, boolean>();

   public constructor(
      private readonly config: ConfigTool,
      private readonly ollama: OllamaLifecycle,
   ) {}

   public reset(): void {
      this.support.clear();
   }

   public start(plan: AiPlan, trace: TranslationTrace): TranslationTask<string[]> {
      const cancellation = new AbortController();
      const signal = cancellation.signal;
      let provider: TranslationProvider | undefined;
      const config = this.config;
      const ollama = this.ollama;
      const support = this.support;
      return {
         promise: run(),
         terminate() {
            cancellation.abort();
            provider?.terminate();
         },
      };

      async function run(): Promise<string[]> {
         const service = config.getSelect("translationTool");
         const local = service === "ollama";
         const { endpoint, model } = local
            ? config.getOllamaConfiguration()
            : {
                 endpoint: config.getSelect("openAiCompatibleEndpoint"),
                 model: config.getSelect("openAiCompatibleModel"),
              };
         const key = JSON.stringify([service, local ? normalizeBase(endpoint) : endpoint, model]);
         const { parameters, customPrompt } = config.getModelConfiguration();
         const base = buildTranslationPrompt(
            config.getSelect("sourceLanguage"),
            config.getSelect("targetLanguage") || vscode.env.language,
            customPrompt,
         );
         const apiKey = local ? "" : await config.get("openAiCompatibleApiKey");

         async function invoke(texts: string[], structured: boolean) {
            signal.throwIfAborted();
            const prompt = base + "\n" + (structured ? structuredInstruction : directInstruction);
            const schema = structured ? translationSchema : undefined;
            provider = local
               ? new OllamaTranslation(ollama, prompt, parameters, trace, schema)
               : new OpenAiCompatibleTranslation({ endpoint, model, apiKey, parameters, prompt, schema });
            trace.mode = structured ? "structured" : "direct";
            trace.invocation(provider, texts, endpoint, model);
            trace.step(local ? "queue" : "translate");
            const results = await provider.invoke(texts);
            signal.throwIfAborted();
            trace.step("restore");
            if (results.length !== texts.length) throw invalidOutput();
            return results;
         }

         if (support.get(key) !== false) {
            const context = plan.fields.length === 1 ? plan.fields[0] : plan.fields;
            try {
               const [content] = await invoke([JSON.stringify({ context, segments: plan.segments })], true);
               signal.throwIfAborted();
               const translated = plan.restore(content);
               support.set(key, true);
               return translated;
            } catch (error) {
               signal.throwIfAborted();
               if (!(error instanceof UnsupportedStructuredOutput)) throw error;
               support.set(key, false);
            }
         }
         const results = await invoke(
            plan.active.map((i) => plan.fields[i]),
            false,
         );
         const translated = [...plan.fields];
         plan.active.forEach((index, i) => (translated[index] = results[i]));
         return translated;
      }
   }
}
