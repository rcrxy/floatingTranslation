import * as vscode from "vscode";
import { TranslationFailure, requestJson } from "../Utils/TranslationFailure";
import type { TranslationProvider } from "../@types/TranslationProvider";
import type { OpenAiCompatibleTranslationOptions } from "../@types/TranslationProviderOptions";
import { getConcurrentRequestCount, mapWithConcurrency, normalizePositiveInteger } from "../Utils/ConcurrentRequestExecutor";

const defaultRequestTimeoutMilliseconds = 30_000;
const defaultConcurrency = 3;

interface ChatCompletionMessage {
   readonly content?: unknown;
   readonly refusal?: unknown;
   /** Ollama 原生 Chat API 使用的思考内容字段。 */
   readonly thinking?: unknown;
   /** 部分 OpenAI 兼容服务使用的推理内容字段。 */
   readonly reasoning_content?: unknown;
}

interface ChatCompletionResponse {
   readonly choices?: readonly {
      readonly message?: ChatCompletionMessage;
      readonly finish_reason?: string | null;
   }[];
}

/** 调用 OpenAI 兼容 Chat Completions HTTP 接口的翻译适配器。 */
export class OpenAiCompatibleTranslation implements TranslationProvider {
   public readonly serviceName = vscode.l10n.t("OpenAI-compatible service");
   private readonly abortController = new AbortController();
   private readonly endpoint: string;
   private readonly apiKey: string;
   private readonly model: string;
   private readonly parameters: OpenAiCompatibleTranslationOptions["parameters"];
   private readonly schema: OpenAiCompatibleTranslationOptions["schema"];
   private readonly systemPrompt: string;
   private readonly requestTimeoutMilliseconds: number;
   private readonly concurrency: number;

   public constructor(
      options: OpenAiCompatibleTranslationOptions,
      private readonly fetchImplementation: typeof fetch = fetch,
   ) {
      this.endpoint = normalizeEndpoint(options.endpoint);
      this.apiKey = options.apiKey.trim();
      this.model = options.model.trim();
      this.parameters = options.parameters;
      this.schema = options.schema;
      this.systemPrompt = options.prompt;
      this.requestTimeoutMilliseconds = normalizePositiveInteger(
         options.requestTimeoutMilliseconds,
         defaultRequestTimeoutMilliseconds,
      );
      this.concurrency = normalizePositiveInteger(options.concurrency, defaultConcurrency);
   }

   /** 根据本次文本片段数返回实际会启动的并发请求数。 */
   public getConcurrentRequestCount(textCount: number): number {
      return getConcurrentRequestCount(textCount, this.concurrency);
   }

   /** 停止调度后续请求并中止当前批次的在途 HTTP 请求。 */
   public terminate(): void {
      this.abortController.abort(new Error(vscode.l10n.t("The OpenAI-compatible service request was terminated")));
   }

   /** 结构化模式由调用方传入单个序列化请求，直接模式可传入多个完整文档。 */
   public async invoke(texts: readonly string[]): Promise<string[]> {
      if (!this.apiKey) {
         throw new TranslationFailure(vscode.l10n.t("Configure the OpenAI-compatible service API key first"));
      }

      if (!this.model) {
         throw new TranslationFailure(vscode.l10n.t("Configure the OpenAI-compatible service model identifier first"));
      }

      return mapWithConcurrency(texts, this.concurrency, (text, signal) => this.translate(text, signal), {
         signal: this.abortController.signal,
      });
   }

   /** 将单段不可信原文放入独立 user 消息并请求非流式译文。 */
   private async translate(text: string, signal: AbortSignal): Promise<string> {
      if (!text.trim()) {
         throw new TranslationFailure(vscode.l10n.t("Text submitted to the OpenAI-compatible service cannot be empty"));
      }

      const mode = this.parameters?.think ?? "off";
      const think = mode !== "off";
      const responseBody = await requestJson<ChatCompletionResponse>(
         "openaiCompatible",
         this.fetchImplementation,
         this.endpoint,
         {
            method: "POST",
            headers: {
               Authorization: `Bearer ${this.apiKey}`,
               "Content-Type": "application/json",
            },
            body: JSON.stringify({
               model: this.model,
               messages: [
                  { role: "system", content: this.systemPrompt },
                  { role: "user", content: text },
               ],

               stream: false,
               ...(this.schema
                  ? {
                       response_format: {
                          type: "json_schema",
                          json_schema: {
                             name: "translation",
                             strict: true,
                             schema: this.schema,
                          },
                       },
                    }
                  : {}),
               ...this.parameters?.sampling,
               ...(mode === "default"
                  ? {}
                  : {
                       think,
                       thinking: { type: think ? "enabled" : "disabled" },
                       extra_body: {
                          enable_thinking: think,
                          thinking_budget: think ? undefined : 0,
                       },
                       reasoning_effort: mode === "off" ? "none" : mode === "on" ? undefined : mode,
                    }),
            }),
         },
         signal,
         this.requestTimeoutMilliseconds,
      );

      const message = responseBody.choices?.[0]?.message;
      const content = message?.content;
      const finishReason = responseBody.choices?.[0]?.finish_reason;

      if (
         typeof content !== "string" ||
         !content.trim() ||
         (typeof message?.refusal === "string" && message.refusal.trim()) ||
         (finishReason !== undefined && finishReason !== null && finishReason !== "stop")
      ) {
         throw new TranslationFailure(
            vscode.l10n.t("The OpenAI-compatible service response did not contain a valid translation"),
         );
      }

      return content;
   }
}

/** 只接受用户明确填写的 HTTP(S) 完整端点。 */
function normalizeEndpoint(value: string): string {
   const endpoint = value.trim();

   if (!endpoint) {
      throw new TranslationFailure(vscode.l10n.t("Configure the complete OpenAI-compatible service endpoint first"));
   }

   let url: URL;

   try {
      url = new URL(endpoint);
   } catch (error) {
      throw new TranslationFailure(vscode.l10n.t("The OpenAI-compatible service endpoint is invalid"), { cause: error });
   }

   if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new TranslationFailure(vscode.l10n.t("The OpenAI-compatible service endpoint supports only HTTP or HTTPS"));
   }

   return url.toString();
}
