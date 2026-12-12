import * as vscode from "vscode";
import type { TranslationMode, TriggerModifier } from "./@types/TranslationConfiguration";
import type { TranslatableContent } from "./@types/TranslatableContent";
import type { ModelLoad, OllamaLifecycle } from "./modules/OllamaLifecycle";
import { AggregationTranslation, hasTranslatableContent } from "./AggregationTranslation";
import { ConfigTool, normalizeTranslationMode } from "./Utils/ConfigTool";
import { TranslationTrace } from "./Utils/TranslationTrace";
import { describeFailure } from "./Utils/TranslationFailure";
import { output, outputChannelName } from "./Utils/output";
import { createTranslationCacheKey, TranslationCache } from "./Utils/TranslationCache";
import { TranslatableContentAnalyzer } from "./Utils/TranslatableContentAnalyzer";

const triggerCommandId = "floatingTranslation.trigger";
const toggleCommandId = "floatingTranslation.toggleAutoTranslation";
// 限制查询其他 Hover Provider 的等待时间。
const hoverSourceReadTimeout = 60_000;

interface HoverSource {
   readonly contents: readonly TranslatableContent[];
   readonly contentKey: string;
   readonly cacheKey: string;
}

interface HoverSession {
   readonly key: string;
   readonly editor: vscode.TextEditor;
   readonly documentVersion: number;
   readonly position: vscode.Position;
   readonly configurationRevision: number;
   readonly lifetime: AbortController;
   captured?: HoverSource;
   translationToken?: vscode.CancellationToken;
   requested?: TranslationRequest;
}

interface TranslationRequest {
   readonly id: number;
   readonly key: string;
   readonly contentKey: string;
   readonly configurationRevision: number;
   readonly promise: Promise<string | undefined>;
   readonly cancel: () => void;
   pending: boolean;
   automatic: boolean;
   notifiedLoad?: ModelLoad;
}

interface ReopeningHover {
   readonly request: TranslationRequest;
   readonly source: HoverSource;
   phase: "hiding" | "showing" | "shown";
}

export function registerHoverTranslation(
   context: vscode.ExtensionContext,
   configTool: ConfigTool,
   cache: TranslationCache,
   isModifierPressed: (modifier: TriggerModifier) => boolean,
   ollama: OllamaLifecycle,
): () => void {
   const sourceReads = new Set<string>();
   const extensionLifetime = new AbortController();
   let currentHover: HoverSession | undefined;
   let currentRequest: TranslationRequest | undefined;
   let reopening: ReopeningHover | undefined;
   let nextRequestId = 0;
   let configurationRevision = 0;
   let automatic = false;

   const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right);
   status.name = vscode.l10n.t("Floating Translation");
   status.command = toggleCommandId;
   updateStatus();
   status.show();

   context.subscriptions.push(
      status,
      ollama.onDidStartLoading(showModelLoad),
      vscode.languages.registerHoverProvider({ scheme: "*" }, { provideHover: provideTranslation }),
      vscode.commands.registerCommand(triggerCommandId, triggerTranslation),
      vscode.commands.registerCommand(toggleCommandId, () => {
         automatic = !automatic;
         if (!automatic && currentRequest?.automatic && currentRequest.pending) {
            cancelRequest();
         } else {
            updateStatus();
         }
      }),
      vscode.window.onDidChangeActiveTextEditor(resetHover),
      vscode.workspace.onDidChangeTextDocument((event) => {
         if (currentHover?.editor.document === event.document && event.contentChanges.length > 0) {
            resetHover();
         }
      }),
      {
         dispose() {
            resetHover();
            extensionLifetime.abort();
         },
      },
   );

   return () => {
      configurationRevision += 1;
      resetHover();
   };

   function getSession(
      document: vscode.TextDocument,
      position: vscode.Position,
      token: vscode.CancellationToken,
   ): HoverSession | undefined {
      const editor = vscode.window.activeTextEditor;
      if (editor?.document !== document || token.isCancellationRequested) return;

      const key = JSON.stringify([document.uri.toString(), document.version, position.line, position.character]);
      if (reopening?.phase === "hiding" || (reopening?.phase === "showing" && reopening.request.key !== key)) {
         // 关闭、移动光标和重开之间的临时 Hover 不接管正在交接的任务。
         return;
      }
      // executeHoverProvider 会再次调用本扩展，跳过当前正在读取的位置。
      if (sourceReads.has(key)) return;

      const handoff = reopening?.request.key === key ? reopening : undefined;
      currentHover?.lifetime.abort();
      if (currentRequest && currentRequest.key !== key) cancelRequest();

      const session: HoverSession = {
         key,
         editor,
         documentVersion: document.version,
         position,
         configurationRevision,
         lifetime: new AbortController(),
         captured: handoff?.source,
         requested: handoff?.request,
      };
      reopening = undefined;
      currentHover = session;
      return session;
   }

   async function readSource(session: HoverSession, trace: TranslationTrace): Promise<HoverSource | undefined> {
      sourceReads.add(session.key);
      try {
         // 即使界面已移开，也保留递归保护直到查询返回或到达上限。
         const hovers = await waitForHover(
            vscode.commands.executeCommand<vscode.Hover[]>(
               "vscode.executeHoverProvider",
               session.editor.document.uri,
               session.position,
            ),
            extensionLifetime.signal,
            undefined,
            hoverSourceReadTimeout,
         );
         if (!isCurrentHover(session) || extensionLifetime.signal.aborted) return;
         if (!hovers) {
            output.appendLine(trace.summary("failed", vscode.l10n.t("Hover lookup timed out or returned no result")));
            return;
         }

         trace.step("analyze");
         const analysis = new TranslatableContentAnalyzer(hovers).invoke();
         const mode = normalizeTranslationMode(configTool.getSelect("translationMode"));
         if (currentRequest && currentRequest.contentKey !== analysis.key) cancelRequest();
         if (!hasTranslatableContent(analysis.contents, mode)) return;

         return {
            contents: analysis.contents,
            contentKey: analysis.key,
            cacheKey: getCacheKey(analysis.key, mode),
         };
      } catch {
         if (extensionLifetime.signal.aborted) return;
         output.appendLine(trace.summary("failed", vscode.l10n.t("Could not read or analyze Hover content")));
      } finally {
         sourceReads.delete(session.key);
      }
   }

   async function provideTranslation(
      document: vscode.TextDocument,
      position: vscode.Position,
      token: vscode.CancellationToken,
   ): Promise<vscode.Hover | undefined> {
      const session = getSession(document, position, token);
      if (!session) return;
      const modifierWasPressed = isModifierPressed(configTool.getTriggerModifier());
      session.translationToken = token;
      const trace = new TranslationTrace(configTool.getSelect("translationTool"));

      try {
         // 备用命令重开同一位置时接续已捕获的原文和任务。
         if (!session.captured) trace.step("hover");
         const source = session.captured ?? (await waitForHover(readSource(session, trace), session.lifetime.signal, token));
         if (!source || !canAppend(session)) return;
         session.captured = source;

         trace.mode = normalizeTranslationMode(configTool.getSelect("translationMode"));
         trace.step("cache");
         const cached = await waitForHover(cache.get(source.cacheKey), session.lifetime.signal, token);
         if (!canAppend(session)) return;

         let request = matchingRequest(session, source);
         if (!request?.pending && request !== session.requested) request = undefined;

         if (!request) {
            if (cached !== undefined) {
               output.appendLine(trace.summary("hit"));
               return createTranslationHover(cached);
            }
            if (!modifierWasPressed && !automatic) return;
            trace.cache = "miss";
            request = startTranslation(session, source, !modifierWasPressed, trace);
         }

         const translated = await waitForHover(request.promise, session.lifetime.signal, token);
         if (translated !== undefined && canAppend(session) && currentRequest === request) {
            return createTranslationHover(translated);
         }
      } finally {
         session.translationToken = undefined;
      }
   }

   async function triggerTranslation(): Promise<void> {
      const session = currentHover;
      const source = session?.captured;
      if (!session || !source || !isCurrentHover(session)) {
         void vscode.window.showInformationMessage(vscode.l10n.t("No text requiring translation was detected"));
         return;
      }
      if (reopening && reopening.phase !== "shown") return;

      let request = matchingRequest(session, source);
      if (!request?.pending) {
         void cache
            .delete(source.cacheKey)
            .catch((error) => logError("Failed to delete translation cache entry: {error}", error));
         const trace = new TranslationTrace(configTool.getSelect("translationTool"));
         trace.mode = normalizeTranslationMode(configTool.getSelect("translationMode"));
         trace.cache = "refresh";
         request = startTranslation(session, source, false, trace);
      }
      request.automatic = false;
      showModelLoad(ollama.loading);

      if (canAppend(session)) {
         const token = session.translationToken;
         session.requested = request;
         // 快捷键关闭 Hover 时，取消消息和命令可能不在同一次扩展宿主回调到达。
         await nextEventLoop();
         if (!token?.isCancellationRequested) return;
      }
      if (!isCurrentHover(session) || currentRequest !== request) return;

      const handoff: ReopeningHover = { request, source, phase: "hiding" };
      reopening = handoff;
      try {
         await vscode.commands.executeCommand("editor.action.hideHover");
         await nextEventLoop();
         if (!isCurrentHover(session) || currentRequest !== request || reopening !== handoff) return;

         const editor = session.editor;
         const position = editor.document.validatePosition(session.position);
         editor.selection = new vscode.Selection(position, position);
         editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
         handoff.phase = "showing";
         await vscode.commands.executeCommand("editor.action.showHover", { focus: "noAutoFocus" });
         handoff.phase = "shown";
      } catch (error) {
         logError("Failed to reopen Hover: {error}", error);
      } finally {
         if (reopening === handoff && handoff.phase !== "shown") reopening = undefined;
      }
   }

   // 手动翻译也可能在后台预加载期间加入，或复用自动翻译任务。
   function showModelLoad(load: ModelLoad | undefined): void {
      const request = currentRequest;
      if (!load || !request?.pending || request.automatic || request.notifiedLoad === load) return;
      request.notifiedLoad = load;
      const finished = Promise.race([load.done, request.promise]).then(
         () => undefined,
         () => undefined,
      );
      const timer = setTimeout(() => {
         if (currentRequest !== request || !request.pending || ollama.loading !== load) return;
         void vscode.window.withProgress(
            {
               location: vscode.ProgressLocation.Notification,
               title: vscode.l10n.t("Loading Ollama model {model}…", { model: load.model }),
            },
            () => finished,
         );
      }, 500);
      void finished.then(() => clearTimeout(timer));
   }

   function startTranslation(
      session: HoverSession,
      source: HoverSource,
      fromAutomaticMode: boolean,
      trace: TranslationTrace,
   ): TranslationRequest {
      cancelRequest();
      const id = ++nextRequestId;
      const cancellation = new AbortController();
      trace.step("prepare");
      const task = AggregationTranslation(source.contents, configTool, ollama, trace);
      const request: TranslationRequest = {
         id,
         key: session.key,
         contentKey: source.contentKey,
         configurationRevision: session.configurationRevision,
         pending: true,
         automatic: fromAutomaticMode,
         promise: finishTranslation(),
         cancel: () => {
            cancellation.abort();
            task.terminate();
         },
      };
      currentRequest = request;
      showModelLoad(ollama.loading);
      updateStatus();
      return request;

      async function finishTranslation(): Promise<string | undefined> {
         let outcome: "success" | "failed" | "cancelled" | "unchanged" = "cancelled";
         let failure: string | undefined;
         try {
            const translated = await waitForHover(task.promise, cancellation.signal);
            if (translated === undefined || currentRequest?.id !== id || !isLocationValid(session)) return;

            if (translated === source.contents.map((content) => content.sourceText).join("\n\n")) {
               outcome = "unchanged";
               if (!request.automatic) {
                  void vscode.window.showInformationMessage(
                     vscode.l10n.t("The translation is identical to the source text, so no translated result was shown."),
                  );
               }
               return;
            }

            void cache
               .set(source.cacheKey, translated)
               .catch((error) => logError("Failed to write translation cache: {error}", error));
            outcome = "success";
            return translated;
         } catch (error) {
            if (currentRequest?.id !== id) return;
            outcome = "failed";
            failure = describeFailure(error);
            if (!request.automatic) {
               void vscode.window.showErrorMessage(
                  vscode.l10n.t("Translation failed: {reason}. See the {outputChannel} output for details.", {
                     reason: failure,
                     outputChannel: outputChannelName,
                  }),
               );
            }
         } finally {
            request.pending = false;
            if (!extensionLifetime.signal.aborted) output.appendLine(trace.summary(outcome, failure));
            if (currentRequest === request) updateStatus();
         }
      }
   }

   function matchingRequest(session: HoverSession, source: HoverSource): TranslationRequest | undefined {
      if (
         currentRequest?.key === session.key &&
         currentRequest.contentKey === source.contentKey &&
         currentRequest.configurationRevision === session.configurationRevision
      ) {
         return currentRequest;
      }
   }

   function canAppend(session: HoverSession): boolean {
      return isCurrentHover(session) && Boolean(session.translationToken && !session.translationToken.isCancellationRequested);
   }

   function isCurrentHover(session: HoverSession): boolean {
      return currentHover === session && isLocationValid(session);
   }

   function isLocationValid(session: HoverSession): boolean {
      return (
         vscode.window.activeTextEditor === session.editor &&
         session.editor.document.version === session.documentVersion &&
         session.configurationRevision === configurationRevision
      );
   }

   function cancelRequest(): void {
      const request = currentRequest;
      currentRequest = undefined;
      reopening = undefined;
      if (request?.pending) {
         request.cancel();
         updateStatus();
      }
   }

   function resetHover(): void {
      currentHover?.lifetime.abort();
      currentHover = undefined;
      cancelRequest();
   }

   function updateStatus(): void {
      const mode = automatic ? vscode.l10n.t("Auto translation") : vscode.l10n.t("Manual translation");
      const toggleHint = vscode.l10n.t("Toggle automatic Hover translation");
      if (currentRequest?.pending) {
         status.text = `$(loading~spin) ${vscode.l10n.t("Translating…")}`;
         status.tooltip = `${mode}\n${toggleHint}`;
      } else {
         status.text = `$(globe) ${mode}`;
         status.tooltip = toggleHint;
      }
   }

   function getCacheKey(contentKey: string, translationMode: TranslationMode): string {
      const translationTool = configTool.getSelect("translationTool");
      const context = {
         contentKey,
         translationTool,
         translationMode,
         sourceLanguage: configTool.getSelect("sourceLanguage") || "auto",
         targetLanguage: configTool.getSelect("targetLanguage") || vscode.env.language,
      };
      if (translationTool === "ollama") {
         const { endpoint, model } = configTool.getOllamaConfiguration();
         return createTranslationCacheKey({
            ...context,
            endpoint,
            model,
            ...configTool.getModelConfiguration(translationMode),
         });
      }
      if (translationTool === "openaiCompatible") {
         return createTranslationCacheKey({
            ...context,
            endpoint: configTool.getSelect("openAiCompatibleEndpoint"),
            model: configTool.getSelect("openAiCompatibleModel"),
            ...configTool.getModelConfiguration(translationMode),
         });
      }
      return createTranslationCacheKey(context);
   }
}

function createTranslationHover(translatedText: string): vscode.Hover {
   return new vscode.Hover(new vscode.MarkdownString(translatedText));
}

function waitForHover<T>(
   value: PromiseLike<T>,
   signal?: AbortSignal,
   token?: vscode.CancellationToken,
   timeout?: number,
): Promise<T | undefined> {
   return new Promise((resolve, reject) => {
      let subscription: vscode.Disposable | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
         signal?.removeEventListener("abort", cancel);
         subscription?.dispose();
         clearTimeout(timer);
      };
      const cancel = () => {
         finish();
         resolve(undefined);
      };
      subscription = token?.onCancellationRequested(cancel);
      timer = timeout === undefined ? undefined : setTimeout(cancel, timeout);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted || token?.isCancellationRequested) cancel();

      void value.then(
         (result) => {
            finish();
            resolve(result);
         },
         (error: unknown) => {
            finish();
            reject(error);
         },
      );
   });
}

function nextEventLoop(): Promise<void> {
   return new Promise((resolve) => setImmediate(resolve));
}

function logError(message: string, error: unknown): void {
   output.appendLine(
      vscode.l10n.t(message, { error: error instanceof Error ? (error.stack ?? error.message) : String(error) }),
   );
}
