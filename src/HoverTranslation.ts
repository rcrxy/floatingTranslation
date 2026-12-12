import * as vscode from "vscode";
import type { TranslationMode } from "./@types/TranslationConfiguration";
import type { TranslatableContent } from "./@types/TranslatableContent";
import { AggregationTranslation, hasTranslatableContent } from "./AggregationTranslation";
import { ConfigTool, normalizeTranslationMode } from "./Utils/ConfigTool";
import { output, outputChannelName } from "./Utils/output";
import { createTranslationCacheKey, TranslationCache } from "./Utils/TranslationCache";
import { TranslatableContentAnalyzer } from "./Utils/TranslatableContentAnalyzer";

const triggerCommandId = "floatingTranslation.trigger";
const toggleCommandId = "floatingTranslation.toggleAutoTranslation";
// 限制查询其他 Hover Provider 的等待时间。
const hoverSourceReadTimeout = 60_000;

type HoverPart = "interaction" | "translation";

interface HoverSource {
   readonly contents: readonly TranslatableContent[];
   readonly contentKey: string;
   readonly cacheKey: string;
}

interface HoverSession {
   readonly id: number;
   readonly key: string;
   readonly editor: vscode.TextEditor;
   readonly documentVersion: number;
   readonly position: vscode.Position;
   readonly configurationRevision: number;
   readonly lifetime: AbortController;
   readonly parts: Set<HoverPart>;
   readonly source: Promise<HoverSource | undefined>;
   reading: boolean;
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
): () => void {
   const sourceReads = new Map<string, HoverSession>();
   const observedHoverLanguages = new Set<string>();
   const extensionLifetime = new AbortController();
   let currentHover: HoverSession | undefined;
   let currentRequest: TranslationRequest | undefined;
   let reopening: ReopeningHover | undefined;
   let nextHoverId = 0;
   let nextRequestId = 0;
   let configurationRevision = 0;
   let automatic = false;

   const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right);
   status.name = vscode.l10n.t("Floating Translation");
   status.command = toggleCommandId;
   status.tooltip = vscode.l10n.t("Toggle automatic Hover translation");
   updateStatus();
   status.show();

   const selector = { scheme: "*" };
   const translationProvider = vscode.languages.registerHoverProvider(selector, { provideHover: provideTranslation });
   let interactionProvider = registerInteractionProvider();
   context.subscriptions.push(
      status,
      translationProvider,
      vscode.commands.registerCommand(triggerCommandId, triggerTranslation),
      vscode.commands.registerCommand(toggleCommandId, () => {
         automatic = !automatic;
         updateStatus();

         if (!automatic && currentRequest?.automatic && currentRequest.pending) {
            cancelRequest();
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
            interactionProvider.dispose();
         },
      },
   );

   return () => {
      configurationRevision += 1;
      resetHover();
   };

   function registerInteractionProvider(): vscode.Disposable {
      // 路径匹配使入口与语言专用 Provider 同分。通配 scheme 保留原有文档覆盖范围。
      return vscode.languages.registerHoverProvider([{ pattern: "**" }, selector], {
         async provideHover(document, position, token) {
            const session = getSession(document, position, token, "interaction");
            if (!session) return;

            const source = await waitForHover(session.source, session.lifetime.signal, token);
            if (source && isCurrentHover(session) && !token.isCancellationRequested) {
               return createTranslationAction(session.id);
            }
         },
      });
   }

   function getSession(
      document: vscode.TextDocument,
      position: vscode.Position,
      token: vscode.CancellationToken,
      part: HoverPart,
   ): HoverSession | undefined {
      const editor = vscode.window.activeTextEditor;
      if (editor?.document !== document || token.isCancellationRequested) return;

      const key = JSON.stringify([document.uri.toString(), document.version, position.line, position.character]);
      if (reopening?.phase === "hiding" || (reopening?.phase === "showing" && reopening.request.key !== key)) {
         // 关闭、移动光标和重开之间的临时 Hover 不接管正在交接的任务。
         return;
      }
      const read = sourceReads.get(key);
      if (read) {
         // 原生 Hover 的两个 Provider 先加入同一轮，随后才查询其他 Provider。
         // 两个 Provider 都跳过内部 executeHoverProvider 的回调。
         if (read.reading || read !== currentHover || read.parts.has(part)) return;
         read.parts.add(part);
         return read;
      }

      const handoff = reopening?.request.key === key ? reopening : undefined;
      currentHover?.lifetime.abort();
      if (currentRequest && currentRequest.key !== key) cancelRequest();

      const session: HoverSession = {
         id: ++nextHoverId,
         key,
         editor,
         documentVersion: document.version,
         position,
         configurationRevision,
         lifetime: new AbortController(),
         parts: new Set([part]),
         source: nextEventLoop().then(() => readSource(session, handoff?.source)),
         reading: false,
         requested: handoff?.request,
      };
      reopening = undefined;
      currentHover = session;
      sourceReads.set(key, session);
      return session;
   }

   async function readSource(session: HoverSession, reopenedSource?: HoverSource): Promise<HoverSource | undefined> {
      try {
         if (!isCurrentHover(session)) return;
         // 同一文档版本、位置和配置的重开使用点击时的原文，避免二次查询改写任务身份。
         if (reopenedSource) {
            session.captured = reopenedSource;
            return reopenedSource;
         }
         session.reading = true;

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
         if (!hovers || !isCurrentHover(session)) return;

         const analysis = new TranslatableContentAnalyzer(hovers).invoke();
         const mode = normalizeTranslationMode(configTool.getSelect("translationMode"));
         if (currentRequest && currentRequest.contentKey !== analysis.key) cancelRequest();
         if (!hasTranslatableContent(analysis.contents, mode)) return;

         const source: HoverSource = {
            contents: analysis.contents,
            contentKey: analysis.key,
            cacheKey: getCacheKey(analysis.key, mode),
         };
         session.captured = source;

         // 语言服务可能在扩展启动后才注册。同分时后注册的入口靠前，
         // 因此每种语言首次确认有可翻译内容后调整一次，供后续 Hover 使用。
         const { languageId } = session.editor.document;
         if (!observedHoverLanguages.has(languageId)) {
            observedHoverLanguages.add(languageId);
            const previousProvider = interactionProvider;
            interactionProvider = registerInteractionProvider();
            previousProvider.dispose();
         }

         return source;
      } catch (error) {
         logError("Failed to read Hover: {error}", error);
      } finally {
         if (sourceReads.get(session.key) === session) sourceReads.delete(session.key);
      }
   }

   async function provideTranslation(
      document: vscode.TextDocument,
      position: vscode.Position,
      token: vscode.CancellationToken,
   ): Promise<vscode.Hover | undefined> {
      const session = getSession(document, position, token, "translation");
      if (!session) return;
      session.translationToken = token;

      try {
         const source = await waitForHover(session.source, session.lifetime.signal, token);
         if (!source || !canAppend(session)) return;

         const cached = await waitForHover(cache.get(source.cacheKey), session.lifetime.signal, token);
         if (!canAppend(session)) return;

         let request = matchingRequest(session, source);
         if (!request?.pending && request !== session.requested) request = undefined;

         if (!request) {
            if (cached !== undefined) return createTranslationHover(cached);
            // 手动模式只显示缓存或已经启动的任务，结束等待以清除原生 Loading。
            if (!automatic) return;
            request = startTranslation(session, source, true);
         }

         const translated = await waitForHover(request.promise, session.lifetime.signal, token);
         if (translated !== undefined && canAppend(session) && currentRequest === request) {
            return createTranslationHover(translated);
         }
      } finally {
         session.translationToken = undefined;
      }
   }

   async function triggerTranslation(hoverId?: unknown): Promise<void> {
      const session = currentHover;
      const source = session?.captured;
      if (!session || !source || !isCurrentHover(session)) {
         if (hoverId === undefined) {
            void vscode.window.showInformationMessage(vscode.l10n.t("No text requiring translation was detected"));
         }
         return;
      }
      if (hoverId !== undefined && hoverId !== session.id) return;
      if (reopening && reopening.phase !== "shown") return;

      let request = matchingRequest(session, source);
      if (!request?.pending) {
         void cache
            .delete(source.cacheKey)
            .catch((error) => logError("Failed to delete translation cache entry: {error}", error));
         request = startTranslation(session, source, false);
      }
      request.automatic = false;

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

   function startTranslation(session: HoverSession, source: HoverSource, fromAutomaticMode: boolean): TranslationRequest {
      cancelRequest();
      const id = ++nextRequestId;
      const cancellation = new AbortController();
      const task = AggregationTranslation(source.contents, configTool);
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
      return request;

      async function finishTranslation(): Promise<string | undefined> {
         try {
            const translated = await waitForHover(task.promise, cancellation.signal);
            if (translated === undefined || currentRequest?.id !== id || !isLocationValid(session)) return;

            if (translated === source.contents.map((content) => content.sourceText).join("\n\n")) {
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
            return translated;
         } catch (error) {
            if (currentRequest?.id !== id) return;
            logError("Translation failed: {error}", error);
            if (!request.automatic) {
               void vscode.window.showErrorMessage(
                  vscode.l10n.t("Translation failed. See the {outputChannel} output for details.", {
                     outputChannel: outputChannelName,
                  }),
               );
            }
         } finally {
            request.pending = false;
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
      if (currentRequest?.pending) currentRequest.cancel();
      currentRequest = undefined;
      reopening = undefined;
   }

   function resetHover(): void {
      currentHover?.lifetime.abort();
      currentHover = undefined;
      cancelRequest();
   }

   function updateStatus(): void {
      const mode = automatic ? vscode.l10n.t("Auto translation") : vscode.l10n.t("Manual translation");
      status.text = `$(globe) ${mode}`;
   }

   function getCacheKey(contentKey: string, translationMode: TranslationMode): string {
      return createTranslationCacheKey({
         contentKey,
         translationTool: configTool.getSelect("translationTool"),
         translationMode,
         sourceLanguage: configTool.getSelect("sourceLanguage") || "auto",
         targetLanguage: configTool.getSelect("targetLanguage") || vscode.env.language,
         openAiCompatibleEndpoint: configTool.getSelect("openAiCompatibleEndpoint"),
         openAiCompatibleModel: configTool.getSelect("openAiCompatibleModel"),
         customPrompt: configTool.getSelect("customPrompt"),
      });
   }
}

function createTranslationAction(hoverId: number): vscode.Hover {
   const args = encodeURIComponent(JSON.stringify([hoverId]));
   const label = new vscode.MarkdownString().appendText(vscode.l10n.t("Translate Hover")).value;
   const markdown = new vscode.MarkdownString(`[$(globe) ${label}](command:${triggerCommandId}?${args})`, true);
   markdown.isTrusted = { enabledCommands: [triggerCommandId] };
   return new vscode.Hover(markdown);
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
