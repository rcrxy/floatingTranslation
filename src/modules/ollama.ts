import * as vscode from "vscode";
import { TranslationFailure, requestJson } from "../Utils/TranslationFailure";
import type { TranslationTrace } from "../Utils/TranslationTrace";
import type { TranslationProvider } from "../@types/TranslationProvider";
import type { ModelParameters, OllamaConfiguration } from "../@types/TranslationConfiguration";
import type { OllamaLifecycle } from "./OllamaLifecycle";
import { getConcurrentRequestCount, waitWithSignal } from "../Utils/ConcurrentRequestExecutor";

interface OllamaResponse {
   readonly done?: boolean;
   readonly done_reason?: string;
   readonly message?: { readonly content?: unknown };
   readonly models?: unknown;
}

export function normalizeBase(value: string): string {
   const url = URL.parse(value);
   if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || /[?#]/.test(value)) {
      throw new TranslationFailure(vscode.l10n.t("Invalid Ollama base URL"));
   }
   return url.href.replace(/\/+$/, "");
}

export class OllamaApi {
   public readonly endpoint: string;
   public readonly model: string;
   public readonly contextLength?: number;
   public readonly useMmap?: boolean;

   public constructor(
      config: OllamaConfiguration,
      private readonly send: typeof fetch = fetch,
   ) {
      this.endpoint = normalizeBase(config.endpoint);
      this.model = config.model;
      this.contextLength = config.contextLength;
      this.useMmap = config.useMmap;
      if (!this.model) throw new TranslationFailure(vscode.l10n.t("Configure the Ollama model first"));
   }

   /** 未写标签时，Ollama 返回的运行名称通常包含 :latest。 */
   public async isLoaded(signal: AbortSignal): Promise<boolean> {
      const { models } = await this.request("ps", signal);
      if (!Array.isArray(models)) throw invalidResponse();
      const expected = canonicalName(this.model);
      return models.some((item) => {
         const names: unknown[] = [item?.model, item?.name].filter(Boolean);
         if (!names.length) throw invalidResponse();
         return names.some((name) => {
            if (typeof name !== "string" || !name.trim()) throw invalidResponse();
            return canonicalName(name) === expected;
         });
      });
   }

   private options(parameters?: ModelParameters) {
      const options = { ...parameters?.sampling, num_ctx: this.contextLength, use_mmap: this.useMmap };
      return Object.values(options).some((value) => value !== undefined) ? options : undefined;
   }

   public async load(signal: AbortSignal, keepAlive: boolean): Promise<void> {
      await this.request("generate", signal, { keep_alive: keepAlive ? "10m" : undefined, options: this.options() });
   }

   public async unload(signal: AbortSignal): Promise<void> {
      await this.request("generate", signal, { keep_alive: 0 });
   }

   public async chat(
      prompt: string,
      text: string,
      signal: AbortSignal,
      keepAlive: boolean,
      parameters?: ModelParameters,
      schema?: Readonly<Record<string, unknown>>,
   ): Promise<string> {
      const mode = parameters?.think ?? "off";
      const result = await this.request("chat", signal, {
         messages: [
            { role: "system", content: prompt },
            { role: "user", content: text },
         ],
         think: mode === "default" ? undefined : mode === "off" ? false : mode === "on" ? true : mode,
         options: this.options(parameters),
         format: schema,
         keep_alive: keepAlive ? "10m" : undefined,
      });
      if (result.done_reason === "length") throw invalidResponse();
      const content = result.message?.content;
      if (typeof content !== "string" || !content.trim()) throw invalidResponse();
      return content;
   }

   private async request(path: "ps" | "generate" | "chat", signal: AbortSignal, fields?: object): Promise<OllamaResponse> {
      const result = await requestJson<OllamaResponse>(
         "ollama",
         this.send,
         `${this.endpoint}/api/${path}`,
         {
            method: fields ? "POST" : "GET",
            redirect: "error",
            headers: fields ? { "Content-Type": "application/json" } : undefined,
            body: fields ? JSON.stringify({ model: this.model, stream: false, ...fields }) : undefined,
         },
         signal,
         path === "ps" ? 3000 : 120_000,
      );
      if (fields && result.done !== true) throw invalidResponse();
      return result;
   }
}

function canonicalName(value: string): string {
   const name = value
      .toLowerCase()
      .replace(/^registry\.ollama\.ai\//, "")
      .replace(/^library\//, "");
   return name.slice(name.lastIndexOf("/") + 1).includes(":") ? name : name + ":latest";
}

function invalidResponse(): Error {
   return new TranslationFailure(vscode.l10n.t("Invalid or incomplete Ollama response"));
}

export class OllamaTranslation implements TranslationProvider {
   public readonly serviceName = "Ollama";
   private readonly cancellation = new AbortController();

   public constructor(
      private readonly lifecycle: OllamaLifecycle,
      private readonly prompt: string,
      private readonly parameters?: ModelParameters,
      private readonly trace?: TranslationTrace,
      private readonly schema?: Readonly<Record<string, unknown>>,
   ) {}

   public getConcurrentRequestCount(count: number): number {
      return getConcurrentRequestCount(count, 1);
   }

   public terminate(): void {
      this.cancellation.abort(new Error(vscode.l10n.t("The translation request was terminated")));
   }

   public async invoke(texts: readonly string[]): Promise<string[]> {
      const signal = this.cancellation.signal;
      signal.throwIfAborted();
      if (!texts.length) return [];
      const segments = [...texts];
      if (segments.some((text) => !text.trim()))
         throw new TranslationFailure(vscode.l10n.t("Text submitted to Ollama cannot be empty"));
      // 等待预热时允许当前任务立即取消，后台预热仍由模型会话管理。
      return waitWithSignal(
         this.lifecycle.translate(this.prompt, segments, signal, this.parameters, this.trace, this.schema),
         signal,
      );
   }
}
