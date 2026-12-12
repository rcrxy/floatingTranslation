import * as vscode from "vscode";
import type { TranslationProvider } from "../@types/TranslationProvider";
import { buildTranslationPrompt } from "../Utils/TranslationPrompt";
import type { OpenAiCompatibleTranslationOptions } from "../@types/TranslationProviderOptions";
import { getConcurrentRequestCount, mapWithConcurrency, normalizePositiveInteger } from "../Utils/ConcurrentRequestExecutor";

const defaultRequestTimeoutMilliseconds = 30_000;
const defaultConcurrency = 3;

interface ChatCompletionMessage {
   readonly content?: unknown;
   /** Ollama 原生 Chat API 使用的思考内容字段。 */
   readonly thinking?: unknown;
   /** 部分 OpenAI 兼容服务使用的推理内容字段。 */
   readonly reasoning_content?: unknown;
}

interface ChatCompletionResponse {
   readonly choices?: readonly {
      readonly message?: ChatCompletionMessage;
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
      this.systemPrompt = buildTranslationPrompt(
         options.translationMode,
         options.sourceLanguage,
         options.targetLanguage,
         options.customPrompt,
      );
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

   /** 使用有限并发逐段翻译，返回结果顺序与输入文本顺序一致。 */
   public async invoke(texts: readonly string[]): Promise<string[]> {
      if (!this.apiKey) {
         throw new Error(vscode.l10n.t("Configure the OpenAI-compatible service API key first"));
      }

      if (!this.model) {
         throw new Error(vscode.l10n.t("Configure the OpenAI-compatible service model identifier first"));
      }

      return mapWithConcurrency(texts, this.concurrency, (text, signal) => this.translate(text, signal), {
         signal: this.abortController.signal,
      });
   }

   /** 将单段不可信原文放入独立 user 消息并请求非流式译文。 */
   private async translate(text: string, signal: AbortSignal): Promise<string> {
      const sourceText = text.trim();

      if (!sourceText) {
         throw new Error(vscode.l10n.t("Text submitted to the OpenAI-compatible service cannot be empty"));
      }

      const mode = this.parameters?.think ?? "off";
      const think = mode !== "off";
      let response: Response;

      try {
         response = await this.fetchImplementation(this.endpoint, {
            method: "POST",
            headers: {
               Authorization: `Bearer ${this.apiKey}`,
               "Content-Type": "application/json",
            },
            body: JSON.stringify({
               model: this.model,
               messages: [
                  { role: "system", content: this.systemPrompt },
                  { role: "user", content: sourceText },
               ],

               stream: false,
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
            signal: AbortSignal.any([signal, AbortSignal.timeout(this.requestTimeoutMilliseconds)]),
         });
      } catch (error) {
         const message = error instanceof Error ? error.message : String(error);

         throw new Error(vscode.l10n.t("OpenAI-compatible service request failed: {message}", { message }), {
            cause: error,
         });
      }

      if (!response.ok) {
         throw new Error(
            vscode.l10n.t("OpenAI-compatible service request failed with HTTP status: {status}", {
               status: response.status,
            }),
         );
      }

      let responseBody: ChatCompletionResponse;

      try {
         responseBody = (await response.json()) as ChatCompletionResponse;
      } catch (error) {
         throw new Error(vscode.l10n.t("The OpenAI-compatible service response is not valid JSON"), {
            cause: error,
         });
      }

      const message = responseBody.choices?.[0]?.message;
      const content = message?.content;

      if (typeof content !== "string" || !content.trim()) {
         throw new Error(vscode.l10n.t("The OpenAI-compatible service response did not contain a valid translation"));
      }

      return content.trim();
   }
}

/** 只接受用户明确填写的 HTTP(S) 完整端点。 */
function normalizeEndpoint(value: string): string {
   const endpoint = value.trim();

   if (!endpoint) {
      throw new Error(vscode.l10n.t("Configure the complete OpenAI-compatible service endpoint first"));
   }

   let url: URL;

   try {
      url = new URL(endpoint);
   } catch (error) {
      throw new Error(vscode.l10n.t("The OpenAI-compatible service endpoint is invalid"), { cause: error });
   }

   if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error(vscode.l10n.t("The OpenAI-compatible service endpoint supports only HTTP or HTTPS"));
   }

   return url.toString();
}
