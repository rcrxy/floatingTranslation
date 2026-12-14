import { createHash } from "node:crypto";
import { buildTranslationPrompt, structuredInstruction, directInstruction } from "./TranslationPrompt";
import type * as vscode from "vscode";
import type { ModelParameters, TranslationMode } from "../@types/TranslationConfiguration";

export const defaultTranslationCacheCount = 300;

const cacheStorageKey = "floatingTranslation.translationCache";
const cacheVersion = 3;

export interface TranslationCacheContext {
   readonly translationTool: string;
   readonly translationMode?: TranslationMode;
   readonly sourceLanguage: string;
   readonly targetLanguage: string;
   readonly endpoint?: string;
   readonly model?: string;
   readonly contextLength?: number;
   readonly customPrompt?: string;
   readonly parameters?: ModelParameters;
}

interface StoredTranslationCache {
   readonly version: number;
   readonly entries: Record<string, string[]>;
   readonly order: readonly string[];
}

interface TranslationCacheState {
   entries: Record<string, string[]>;
   order: string[];
}

/** 配置摘要与完整原文共同标识一次翻译。 */
export function createTranslationCacheNamespace(context: TranslationCacheContext): string {
   // 内置提示词可能随扩展更新而变化。与请求共用生成逻辑，只对最终生效的内容做摘要。
   const usesPrompt = context.translationTool === "ollama" || context.translationTool === "openaiCompatible";
   const keyInput = {
      version: cacheVersion,
      translationTool: context.translationTool,
      translationMode: usesPrompt ? undefined : context.translationMode,
      sourceLanguage: context.sourceLanguage,
      targetLanguage: context.targetLanguage,
      parameters: context.parameters,
      endpoint: context.endpoint,
      model: context.model,
      contextLength: context.contextLength,
      protocol: usesPrompt ? [structuredInstruction, directInstruction] : undefined,
      customPrompt: usesPrompt
         ? buildTranslationPrompt(context.sourceLanguage, context.targetLanguage, context.customPrompt ?? "")
         : undefined,
   };

   return createHash("sha256").update(JSON.stringify(keyInput), "utf8").digest("hex");
}

export function createTranslationCacheKey(namespace: string, text: string): string {
   return createHash("sha256").update(namespace).update("\0").update(text).digest("hex");
}

/** 将完整译文保存在当前工作区，并按最近使用顺序淘汰旧条目。 */
export class TranslationCache {
   private state: TranslationCacheState;
   private writeQueue: Promise<boolean> = Promise.resolve(true);

   public constructor(
      private readonly memento: vscode.Memento,
      private readonly getMaxCacheCount: () => number,
      private readonly onPersistenceError: (error: unknown) => void = () => undefined,
   ) {
      this.state = readCacheState(memento);
   }

   public get(key: string): string[] | undefined {
      const trimmed = this.trimToCapacity(this.readMaxCacheCount());
      const value = this.state.entries[key];
      const moved = value !== undefined && this.state.order.at(-1) !== key;
      if (moved) this.state.order = [...this.state.order.filter((item) => item !== key), key];
      if (moved || trimmed) void this.persist();
      return value;
   }

   public set(key: string, value: string[]): Promise<boolean> {
      this.state.entries[key] = value;
      this.state.order = [...this.state.order.filter((item) => item !== key), key];
      this.trimToCapacity(this.readMaxCacheCount());
      return this.persist();
   }

   public delete(key: string): Promise<boolean> {
      delete this.state.entries[key];
      this.state.order = this.state.order.filter((item) => item !== key);
      return this.persist();
   }

   public async trim(): Promise<boolean> {
      if (!this.trimToCapacity(this.readMaxCacheCount())) {
         return true;
      }

      return this.persist();
   }

   public async clear(): Promise<boolean> {
      this.state = createEmptyCacheState();

      return this.persist();
   }

   private trimToCapacity(maxCacheCount: number): boolean {
      let changed = false;

      while (this.state.order.length > maxCacheCount) {
         const oldestKey = this.state.order.shift();

         if (oldestKey === undefined) {
            break;
         }

         delete this.state.entries[oldestKey];
         changed = true;
      }

      return changed;
   }

   private readMaxCacheCount(): number {
      const maxCacheCount = this.getMaxCacheCount();

      return Number.isSafeInteger(maxCacheCount) && maxCacheCount > 0 ? maxCacheCount : defaultTranslationCacheCount;
   }

   private persist(): Promise<boolean> {
      const value: StoredTranslationCache | undefined =
         this.state.order.length === 0
            ? undefined
            : {
                 version: cacheVersion,
                 entries: { ...this.state.entries },
                 order: [...this.state.order],
              };

      const operation = this.writeQueue
         .catch(() => true)
         .then(() => this.memento.update(cacheStorageKey, value))
         .then(
            () => true,
            (error: unknown) => {
               try {
                  this.onPersistenceError(error);
               } catch {
                  // Persistence diagnostics must never break Hover or translation flows.
               }

               return false;
            },
         );

      this.writeQueue = operation;
      return operation;
   }
}

function readCacheState(memento: vscode.Memento): TranslationCacheState {
   const stored = memento.get<unknown>(cacheStorageKey);

   if (!isRecord(stored) || stored.version !== cacheVersion || !isRecord(stored.entries) || !Array.isArray(stored.order)) {
      return createEmptyCacheState();
   }

   const entries: Record<string, string[]> = {};

   for (const [key, value] of Object.entries(stored.entries)) {
      if (Array.isArray(value) && value.length && value.every((item) => typeof item === "string" && item.trim())) {
         entries[key] = value;
      }
   }

   const order: string[] = [];

   for (const key of stored.order) {
      if (typeof key === "string" && Object.prototype.hasOwnProperty.call(entries, key) && !order.includes(key)) {
         order.push(key);
      }
   }

   for (const key of Object.keys(entries)) {
      if (!order.includes(key)) {
         order.push(key);
      }
   }

   return { entries, order };
}

function createEmptyCacheState(): TranslationCacheState {
   return { entries: {}, order: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
   return typeof value === "object" && value !== null && !Array.isArray(value);
}
