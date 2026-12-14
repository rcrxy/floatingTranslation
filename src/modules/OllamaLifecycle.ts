import * as vscode from "vscode";
import { describeFailure, TranslationFailure } from "../Utils/TranslationFailure";
import type { TranslationTrace } from "../Utils/TranslationTrace";
import type { ModelParameters, OllamaConfiguration } from "../@types/TranslationConfiguration";
import { OllamaApi } from "./ollama";

type State = "unloaded" | "loading" | "loaded" | "keepingAlive" | "releasing" | "failed";

export interface ModelLoad {
   readonly model: string;
   readonly done: Promise<void>;
}

interface Session {
   loading?: ModelLoad;
   readonly api: OllamaApi;
   readonly lifetime: AbortController;
   keepAlive: boolean;
   origin?: "existing" | "extension" | "unknown";
   state: State;
   claimUntil?: number;
   timer?: NodeJS.Timeout;
   renewal?: AbortController;
}

/** 一个扩展宿主只管理当前选中的模型。串行化切换、加载和推理，避免旧卸载穿过新加载。 */
export class OllamaLifecycle {
   private readonly loadStarted = new vscode.EventEmitter<ModelLoad>();
   public readonly onDidStartLoading = this.loadStarted.event;
   private current?: Session;
   private pending: Promise<void> = Promise.resolve();
   private configurationError?: unknown;
   private releasing?: Session;

   public constructor(
      private readonly report: (error: unknown) => void,
      private readonly send: typeof fetch = fetch,
      private readonly delay: (run: () => void, ms: number) => NodeJS.Timeout = setTimeout,
   ) {}

   public get loading(): ModelLoad | undefined {
      return this.current?.loading;
   }

   public get state(): State {
      return this.current?.state ?? (this.configurationError ? "failed" : (this.releasing?.state ?? "unloaded"));
   }

   public configure(config?: OllamaConfiguration, startup = false): void {
      let api: OllamaApi | undefined;
      this.configurationError = undefined;
      try {
         if (config) api = new OllamaApi(config, this.send);
      } catch (error) {
         this.configurationError = error;
         this.report(error);
      }

      const old = this.current;
      if (
         old &&
         config &&
         api &&
         old.api.endpoint === api.endpoint &&
         old.api.model === api.model &&
         old.api.contextLength === api.contextLength &&
         old.api.useMmap === api.useMmap
      ) {
         if (old.keepAlive !== config.keepAlive) {
            old.keepAlive = config.keepAlive;
            this.stopTimer(old);
            old.renewal?.abort();
            if (old.state === "keepingAlive" || (old.state === "failed" && old.claimUntil)) old.state = "loaded";
            if (old.state === "loaded" && old.keepAlive) this.schedule(old);
         }
         return;
      }

      this.current = undefined;
      if (old) {
         this.stopTimer(old);
         old.lifetime.abort();
         if (old.origin === "extension" && Date.now() < (old.claimUntil ?? 0)) {
            this.releasing = old;
            old.state = "releasing";
            void this.enqueue(async () => {
               // 退出清理共用一个短超时。模型已自然卸载时无需发卸载请求。
               const signal = AbortSignal.timeout(1200);
               if (await old.api.isLoaded(signal)) await old.api.unload(signal);
               old.state = "unloaded";
            })
               .catch((error) => this.failed(old, error))
               .finally(() => {
                  if (this.releasing === old) this.releasing = undefined;
               });
         }
      }
      if (!api || !config) return;

      const session: Session = {
         api,
         lifetime: new AbortController(),
         keepAlive: config.keepAlive,
         state: "unloaded",
      };
      this.current = session;
      if (startup && config.warmupOnStartup) {
         void this.enqueue(async () => {
            const signal = session.lifetime.signal;
            const resident = await this.inspect(session, signal);
            signal.throwIfAborted();
            if (resident === true) this.loaded(session, session.keepAlive);
            else await this.load(session, signal);
            if (session.keepAlive) this.schedule(session);
         }).catch((error) => {
            if (!session.lifetime.signal.aborted) this.failed(session, error);
         });
      }
   }

   /** 整批只查询一次驻留状态，加载与所有片段共享同一队列位置。 */
   public async translate(
      prompt: string,
      texts: readonly string[],
      signal: AbortSignal,
      parameters?: ModelParameters,
      trace?: TranslationTrace,
      schema?: Readonly<Record<string, unknown>>,
   ): Promise<string[]> {
      const session = this.current;
      if (!session) throw this.configurationError ?? new Error(vscode.l10n.t("The translation request was terminated"));
      const combined = AbortSignal.any([signal, session.lifetime.signal]);
      return this.enqueue(async () => {
         combined.throwIfAborted();
         this.stopTimer(session);
         try {
            trace?.step("inspect");
            const resident = await this.inspect(session, combined);
            if (trace) trace.resident = resident;
            combined.throwIfAborted();
            if (resident === false) {
               trace?.step("load");
               await this.load(session, combined);
            }
            trace?.step("translate");
            const results: string[] = [];
            for (const text of texts) {
               combined.throwIfAborted();
               const keepAlive = session.keepAlive;
               results.push(await session.api.chat(prompt, text, combined, keepAlive, parameters, schema));
               this.loaded(session, keepAlive);
            }
            return results;
         } catch (error) {
            if (session.state === "loading") session.state = "failed";
            throw error;
         } finally {
            if (session.claimUntil && session.keepAlive) this.schedule(session);
         }
      });
   }

   public async shutdown(): Promise<void> {
      this.configure();
      this.loadStarted.dispose();
      let timer: NodeJS.Timeout | undefined;
      try {
         await Promise.race([
            this.pending,
            new Promise<void>((resolve) => {
               timer = setTimeout(resolve, 1500);
            }),
         ]);
      } finally {
         clearTimeout(timer);
      }
   }

   private enqueue<T>(action: () => Promise<T>): Promise<T> {
      const task = this.pending.then(action);
      this.pending = task.then(
         () => undefined,
         () => undefined,
      );
      return task;
   }

   /** 实时驻留状态与加载来源分开处理。查询失败时允许直接翻译，但不认领模型。 */
   private async inspect(session: Session, signal: AbortSignal): Promise<boolean | undefined> {
      if (session.origin === "extension" && Date.now() >= (session.claimUntil ?? 0)) session.origin = undefined;
      try {
         const resident = await session.api.isLoaded(signal);
         signal.throwIfAborted();
         if (resident) {
            session.origin ??= "existing";
            session.state = "loaded";
         } else {
            session.state = "unloaded";
            session.claimUntil = undefined;
            if (session.origin === "extension") session.origin = undefined;
         }
         return resident;
      } catch (error) {
         signal.throwIfAborted();
         session.origin = "unknown";
         this.report(
            new TranslationFailure(vscode.l10n.t("Model status unknown: {reason}", { reason: describeFailure(error) })),
         );
         return undefined;
      }
   }

   private async load(session: Session, signal: AbortSignal): Promise<void> {
      signal.throwIfAborted();
      session.state = "loading";
      const keepAlive = session.keepAlive;
      const done = session.api.load(signal, keepAlive);
      session.loading = { model: session.api.model, done };
      this.loadStarted.fire(session.loading);
      try {
         await done;
         signal.throwIfAborted();
         this.loaded(session, keepAlive);
      } finally {
         session.loading = undefined;
      }
   }

   private loaded(session: Session, keepAlive: boolean): void {
      if (session.lifetime.signal.aborted) return;
      session.origin ??= "extension";
      // 未指定 keep_alive 时按官方默认 5 分钟限制认领时长，实际卸载仍由服务端决定。
      session.claimUntil = Date.now() + (keepAlive ? 10 : 5) * 60_000;
      session.state = "loaded";
   }

   private stopTimer(session: Session): void {
      clearTimeout(session.timer);
      session.timer = undefined;
   }

   private schedule(session: Session): void {
      this.stopTimer(session);
      if (!session.keepAlive || session.lifetime.signal.aborted) return;
      session.state = "keepingAlive";
      const timer = this.delay(() => {
         void this.enqueue(async () => {
            if (session.timer !== timer) return;
            const renewal = new AbortController();
            session.renewal = renewal;
            try {
               const signal = AbortSignal.any([session.lifetime.signal, renewal.signal]);
               if (session.origin === "extension" && Date.now() >= (session.claimUntil ?? 0)) {
                  await this.inspect(session, signal);
               }
               await session.api.load(signal, true);
               this.loaded(session, true);
               if (session.keepAlive) this.schedule(session);
            } catch (error) {
               if (!session.lifetime.signal.aborted && !renewal.signal.aborted) {
                  this.schedule(session);
                  this.failed(session, error);
               }
            } finally {
               session.renewal = undefined;
            }
         });
      }, 120_000);
      session.timer = timer;
   }

   private failed(session: Session, error: unknown): void {
      session.state = "failed";
      this.report(error);
   }
}
