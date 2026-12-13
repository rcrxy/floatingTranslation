import * as vscode from "vscode";
import type { TranslationProvider } from "./@types/TranslationProvider";
import type { TranslationInvoker, TranslationTask } from "./@types/TranslationTask";
import type { TranslationMode } from "./@types/TranslationConfiguration";
import type { TranslatableContent, TranslatableContentValue, TranslationPlaceholder } from "./@types/TranslatableContent";
import { AliyunTranslation } from "./modules/aliyun";
import { BaiduTranslation } from "./modules/baidu";
import { ConfigTool, defaultTranslationMode, normalizeTranslationMode } from "./Utils/ConfigTool";
import { TranslationFailure } from "./Utils/TranslationFailure";
import type { TranslationTrace } from "./Utils/TranslationTrace";
import { restoreTranslationPlaceholders, thematicBreakPattern } from "./Utils/TranslatableContentAnalyzer";

export const inlineCodePattern = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;

type TranslationPlanPart =
   | {
        readonly kind: "literal";
        readonly text: string;
     }
   | {
        readonly kind: "translated";
        readonly translationIndex: number;
     };

type TranslationPlan = {
   readonly parts: readonly TranslationPlanPart[];
};

/** 传统翻译平台保留原有的批处理和并发控制。 */
export function translateBatch(
   texts: readonly string[],
   configTool: ConfigTool,
   trace?: TranslationTrace,
): TranslationTask<string[]> {
   let provider: TranslationProvider | undefined;
   let terminated = false;
   const terminate = (): void => {
      terminated = true;
      provider?.terminate();
   };
   const promise = startTranslation();

   return { promise, terminate };

   async function startTranslation(): Promise<string[]> {
      const configuration = await configTool.getTraditionalConfiguration();

      if (terminated) {
         throw new TranslationFailure(vscode.l10n.t("The translation request was terminated"));
      }

      const { sourceLanguage, targetLanguage, id, secret } = configuration;

      switch (configuration.translationTool) {
         case "aliyun": {
            const aliyun = new AliyunTranslation({
               sourceLanguage,
               targetLanguage,
               accessKeyId: id,
               accessKeySecret: secret,
               concurrency: configuration.QPS,
            });
            provider = aliyun;

            return invokeTranslation(texts, createTranslationInvoker(aliyun, trace));
         }
         case "baidu": {
            const baidu = new BaiduTranslation({
               sourceLanguage,
               targetLanguage,
               appId: id,
               appKey: secret,
               concurrency: configuration.QPS,
            });
            provider = baidu;

            return invokeTranslation(texts, createTranslationInvoker(baidu, trace));
         }
         default:
            throw new TranslationFailure(
               vscode.l10n.t("Unsupported translation service: {service}", {
                  service: vscode.l10n.t("unknown"),
               }),
            );
      }
   }
}

function createTranslationInvoker(provider: TranslationProvider, trace?: TranslationTrace): TranslationInvoker {
   return async (sourceTexts) => {
      trace?.invocation(provider, sourceTexts);
      trace?.step("translate");
      const result = await provider.invoke(sourceTexts);
      trace?.step("restore");
      return result;
   };
}

/** 按配置的内容尺度翻译片段，并按原顺序重建最终 Markdown。 */
export async function translateContents(
   contents: readonly TranslatableContent[],
   translate: TranslationInvoker,
   mode: TranslationMode = defaultTranslationMode,
): Promise<string> {
   const plan = prepareTranslation(contents, mode);
   return plan.restore(await invokeTranslation(plan.texts, translate));
}

export interface PreparedTranslation {
   readonly texts: readonly string[];
   readonly restore: (results: readonly string[]) => string;
}

export function hasTranslatableContent(contents: readonly TranslatableContent[], mode: TranslationMode): boolean {
   return prepareTranslation(contents, mode).texts.length > 0;
}

/** 传统平台按用户选择的保护模式生成请求和还原计划。 */
export function prepareTranslation(contents: readonly TranslatableContent[], mode: TranslationMode): PreparedTranslation {
   const texts: string[] = [];
   switch (mode) {
      case "fullText":
         return {
            texts: contents.map((c) => c.sourceText).filter((text) => text.trim()),
            restore: (results) => results.join("\n\n"),
         };
      case "codeBlocks": {
         const plans = contents.map((c) => createCodeBlockProtectionPlan(c.sourceText, texts));
         return { texts, restore: (results) => plans.map((plan) => restoreTranslationPlan(plan, results)).join("\n\n") };
      }
      case "remotePlaceholders":
         return {
            texts: contents.flatMap((c) => c.value.filter((v) => v.isTranslatable).map((v) => v.text)),
            restore: (results) =>
               restoreStructuredContents(contents, results, (value, translated) =>
                  restoreTranslationPlaceholders(value.text, translated, value.placeholders),
               ),
         };
      case "localPlaceholders": {
         const plans = contents.flatMap((c) =>
            c.value.filter((v) => v.isTranslatable).map((v) => createTranslationPlan(v.text, v.placeholders, texts)),
         );
         return {
            texts,
            restore: (results) =>
               restoreStructuredContents(contents, plans, (value, plan) =>
                  restoreTranslationPlaceholders(value.text, restoreTranslationPlan(plan, results), value.placeholders),
               ),
         };
      }
   }
}

/** 块级代码由本地原样恢复。AI 只在完整上下文中接收这些代码。 */
export function createCodeBlockProtectionPlan(sourceText: string, sourceTexts: string[], ai = false): TranslationPlan {
   const parts: TranslationPlanPart[] = [];
   const lines = sourceText.match(/[^\r\n]*(?:\r\n|\n|$)/g)?.filter((line) => line.length > 0) ?? [];
   let translatableText = "";
   let fence: { readonly marker: "`" | "~"; readonly length: number } | undefined;

   const flushTranslatableText = (): void => {
      appendPlannedText(parts, translatableText, sourceTexts, ai);
      translatableText = "";
   };

   for (const line of lines) {
      const lineContent = line.replace(/\r?\n$/, "");

      if (fence) {
         appendLiteralPart(parts, line);

         const closingFence = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lineContent);

         if (closingFence && closingFence[1][0] === fence.marker && closingFence[1].length >= fence.length) {
            fence = undefined;
         }

         continue;
      }

      const openingFence = /^ {0,3}(`{3,}|~{3,})[^\r\n]*$/.exec(lineContent);

      if (openingFence) {
         flushTranslatableText();
         appendLiteralPart(parts, line);
         fence = {
            marker: openingFence[1][0] as "`" | "~",
            length: openingFence[1].length,
         };
         continue;
      }

      if (/^(?: {4}|\t)/.test(lineContent) || (ai && (!lineContent.trim() || thematicBreakPattern.test(lineContent)))) {
         flushTranslatableText();
         appendLiteralPart(parts, line);
         continue;
      }

      translatableText += line;
   }

   flushTranslatableText();
   return { parts };
}

/** 调用平台并统一校验批量响应数量。 */
async function invokeTranslation(sourceTexts: readonly string[], translate: TranslationInvoker): Promise<string[]> {
   if (sourceTexts.length === 0) {
      throw new TranslationFailure(vscode.l10n.t("There is no translatable content"));
   }

   const translatedTexts = await translate(sourceTexts);

   if (translatedTexts.length !== sourceTexts.length) {
      throw new TranslationFailure(
         vscode.l10n.t("The number of translations returned by the service does not match the source text count"),
      );
   }

   return translatedTexts;
}

/** 按分析器原有结构合并可翻译值和代码块等字面值。 */
function restoreStructuredContents<TResult>(
   contents: readonly TranslatableContent[],
   translatedResults: readonly TResult[],
   restore: (value: TranslatableContentValue, result: TResult) => string,
): string {
   const translatedContents: string[] = [];
   let translatedValueIndex = 0;

   for (const content of contents) {
      const translatedValues = content.value.map((value) => {
         if (!value.isTranslatable) {
            return value.text;
         }

         const result = restore(value, translatedResults[translatedValueIndex]);

         translatedValueIndex += 1;
         return result;
      });

      if (translatedValues.length > 0) {
         translatedContents.push(translatedValues.join("\n\n"));
      }
   }

   return translatedContents.join("\n\n");
}

/**
 * 将占位符保留为本地字面片段，只登记占位符之间真正需要翻译的文本。
 * 翻译服务从未接触 token，因此无法插入空格、删除括号或修改其中的数字。
 */
function createTranslationPlan(
   sourceText: string,
   placeholders: readonly TranslationPlaceholder[],
   sourceTexts: string[],
): TranslationPlan {
   const parts: TranslationPlanPart[] = [];
   const positionedPlaceholders = placeholders
      .map((placeholder) => ({ placeholder, index: sourceText.indexOf(placeholder.token) }))
      .filter((item) => item.index >= 0)
      .sort((left, right) => left.index - right.index);
   let sourceIndex = 0;

   for (const { placeholder, index } of positionedPlaceholders) {
      appendPlannedText(parts, sourceText.slice(sourceIndex, index), sourceTexts);
      appendLiteralPart(parts, placeholder.token);
      sourceIndex = index + placeholder.token.length;
   }

   appendPlannedText(parts, sourceText.slice(sourceIndex), sourceTexts);

   return { parts };
}

/** 登记一个可能包含首尾空白的自然语言片段。 */
function appendPlannedText(parts: TranslationPlanPart[], text: string, sourceTexts: string[], ai = false): void {
   const trimmedText = text.trim();

   if (!trimmedText || !/\p{L}/u.test(ai ? trimmedText.replace(inlineCodePattern, "") : trimmedText)) {
      appendLiteralPart(parts, text);
      return;
   }

   const trimmedTextIndex = text.indexOf(trimmedText);

   appendLiteralPart(parts, text.slice(0, trimmedTextIndex));
   parts.push({ kind: "translated", translationIndex: sourceTexts.push(trimmedText) - 1 });
   appendLiteralPart(parts, text.slice(trimmedTextIndex + trimmedText.length));
}

/** 合并相邻字面片段，避免翻译计划产生无意义的碎片。 */
function appendLiteralPart(parts: TranslationPlanPart[], text: string): void {
   if (!text) {
      return;
   }

   const previousPart = parts.at(-1);

   if (previousPart?.kind === "literal") {
      parts[parts.length - 1] = { kind: "literal", text: previousPart.text + text };
      return;
   }

   parts.push({ kind: "literal", text });
}

/** 按翻译计划合并平台返回的自然语言片段和本地保存的精确占位符。 */
export function restoreTranslationPlan(plan: TranslationPlan, translatedTexts: readonly string[]): string {
   return plan.parts.map((part) => (part.kind === "literal" ? part.text : translatedTexts[part.translationIndex])).join("");
}
