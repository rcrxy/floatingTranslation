import * as vscode from "vscode";
import type { TranslationTask } from "./@types/TranslationTask";
import type { TranslationService } from "./TranslationService";
import type { ConfigTool } from "./Utils/ConfigTool";
import { output } from "./Utils/output";
import { describeFailure } from "./Utils/TranslationFailure";
import { TranslationTrace } from "./Utils/TranslationTrace";
import { TranslatableContentAnalyzer } from "./Utils/TranslatableContentAnalyzer";

type Documented = vscode.SignatureInformation | vscode.ParameterInformation;
const maxWaitMs = 80;
const navigationDelayMs = 150;
const retryDelayMs = 5_000;

/** 仅在自动模式下参与原生语言服务已有的触发，不添加新的触发字符。 */
export class SignatureTranslation implements vscode.SignatureHelpProvider, vscode.Disposable {
   private registration?: vscode.Disposable;
   private readonly pending = new Map<string, TranslationTask<string[]>>();
   private readonly retryAfter = new Map<string, number>();
   private readonly sourceReads = new Set<string>();
   private navigationEnabled = false;
   private navigationTimer?: ReturnType<typeof setTimeout>;
   private revision = 0;
   private refresh?: {
      document: vscode.TextDocument;
      version: number;
      position: vscode.Position;
      help?: vscode.SignatureHelp;
      expires: number;
   };
   private last?: { document: vscode.TextDocument; labels: string[]; index: number; selected?: string };

   public constructor(
      private readonly config: ConfigTool,
      private readonly translations: TranslationService,
   ) {}

   public setEnabled(enabled: boolean): void {
      this.dispose();
      if (!enabled) return;
      const languages = ["typescript", "typescriptreact", "javascript", "javascriptreact"];
      const registerCSharp = () => vscode.languages.registerSignatureHelpProvider({ language: "csharp", scheme: "*" }, this);
      let csharp = registerCSharp();
      let started = false;
      let disposed = false;
      // 冷启动时 Roslyn 可能后注册并先返回签名。单文件模式下初始化回调可能一直不完成。
      const afterCSharpStartup = async () => {
         if (started || vscode.window.activeTextEditor?.document.languageId !== "csharp") return;
         started = true;
         const extension = vscode.extensions.getExtension<{ initializationFinished?: () => Promise<void> }>(
            "ms-dotnettools.csharp",
         );
         if (!extension) return;
         let timer: ReturnType<typeof setTimeout> | undefined;
         try {
            const api = await extension.activate();
            const ready = api?.initializationFinished?.();
            if (!ready) return;
            await Promise.race([
               ready,
               new Promise<void>((resolve) => {
                  timer = setTimeout(resolve, 2000);
               }),
            ]);
         } catch {
            return;
         } finally {
            clearTimeout(timer);
         }
         if (disposed || this.last?.document.languageId === "csharp") return;
         csharp.dispose();
         csharp = registerCSharp();
      };
      this.registration = vscode.Disposable.from(
         vscode.languages.registerSignatureHelpProvider(
            languages.map((language) => ({ language, scheme: "*" })),
            this,
         ),
         vscode.window.onDidChangeActiveTextEditor(() => {
            this.reset();
            void afterCSharpStartup();
         }),
         new vscode.Disposable(() => {
            disposed = true;
            csharp.dispose();
         }),
         vscode.commands.registerCommand("floatingTranslation.navigateSignature", (direction: string) =>
            this.navigate(direction),
         ),
      );
      void afterCSharpStartup();
   }

   private setNavigation(enabled: boolean): void {
      if (this.navigationEnabled === enabled) return;
      this.navigationEnabled = enabled;
      void vscode.commands.executeCommand("setContext", "floatingTranslation.signatureNavigation", enabled);
   }

   private async navigate(direction: string): Promise<void> {
      const editor = vscode.window.activeTextEditor;
      if (!editor || (direction !== "previous" && direction !== "next")) return;
      const { document, selection } = editor;
      const version = document.version;
      const revision = ++this.revision;
      clearTimeout(this.navigationTimer);
      this.refresh = undefined;
      // 由编辑器处理循环、边界及当前索引，再通过重触发上下文读取用户选中的重载。
      await vscode.commands.executeCommand(direction === "previous" ? "showPrevParameterHint" : "showNextParameterHint");
      if (revision !== this.revision) return;
      // 原生切换立即生效，仅在连续按键结束后查询最后停留的重载。
      this.navigationTimer = setTimeout(() => {
         if (
            revision !== this.revision ||
            editor !== vscode.window.activeTextEditor ||
            version !== document.version ||
            !selection.active.isEqual(editor.selection.active)
         )
            return;
         this.refresh = { document, version, position: selection.active, expires: Date.now() + 2000 };
         void vscode.commands
            .executeCommand("editor.action.triggerParameterHints")
            .then(undefined, (error) => output.appendLine("Signature Help: " + describeFailure(error)));
      }, navigationDelayMs);
   }

   public dispose(): void {
      this.registration?.dispose();
      this.registration = undefined;
      this.reset();
   }

   public reset(): void {
      this.revision++;
      clearTimeout(this.navigationTimer);
      this.setNavigation(false);
      this.refresh = undefined;
      this.last = undefined;
      this.retryAfter.clear();
      for (const task of this.pending.values()) task.terminate();
      this.pending.clear();
   }

   public async provideSignatureHelp(
      document: vscode.TextDocument,
      position: vscode.Position,
      token: vscode.CancellationToken,
      context: vscode.SignatureHelpContext,
   ): Promise<vscode.SignatureHelp | undefined> {
      if (document !== vscode.window.activeTextEditor?.document || token.isCancellationRequested) return;
      // 快捷键与 executeSignatureHelpProvider 都是 Invoke，仅跳过本次原文查询的递归调用。
      const key = JSON.stringify([document.uri.toString(), position.line, position.character]);
      if (this.sourceReads.has(key)) return;
      if (context.triggerKind === vscode.SignatureHelpTriggerKind.Invoke) {
         if (!vscode.window.activeTextEditor.selection.active.isEqual(position)) return;
         const refresh = this.refresh;
         if (
            refresh?.document === document &&
            refresh.version === document.version &&
            refresh.position.isEqual(position) &&
            Date.now() <= refresh.expires
         ) {
            this.refresh = undefined;
            const active = context.activeSignatureHelp;
            // 用户已关闭或切换越过非循环边界时不重新打开。
            if (!context.isRetrigger || !active) return new vscode.SignatureHelp();
            if (refresh.help) {
               if (active.activeSignature !== refresh.help.activeSignature) return active;
               output.appendLine("Signature Help: " + vscode.l10n.t("Refreshed parameter hints"));
               return refresh.help;
            }
         }
      }

      this.refresh = undefined;
      const revision = ++this.revision;
      const version = document.version;
      const stale = () => revision !== this.revision || token.isCancellationRequested || document.version !== version;
      let help: vscode.SignatureHelp | undefined;
      try {
         this.sourceReads.add(key);
         try {
            help = await vscode.commands.executeCommand<vscode.SignatureHelp>(
               "vscode.executeSignatureHelpProvider",
               document.uri,
               position,
               context.triggerCharacter,
            );
         } finally {
            this.sourceReads.delete(key);
         }
         if (stale()) return;
         if (!help?.signatures.length) {
            this.reset();
            return;
         }
         const labels = help.signatures.map((s) => s.label);
         const previous = context.activeSignatureHelp;
         let selected: string | undefined;
         // 重查丢失重触发上下文。仅在用户切换过重载时覆盖语言服务的选择。
         if (
            context.isRetrigger &&
            previous &&
            this.last?.document === document &&
            labels.length === this.last.labels.length &&
            labels.every((label, i) => label === this.last?.labels[i])
         ) {
            selected =
               previous.activeSignature !== this.last.index
                  ? previous.signatures[previous.activeSignature]?.label
                  : this.last.selected;
            if (selected && labels.includes(selected)) help.activeSignature = labels.indexOf(selected);
         }
         const signature = help.signatures[help.activeSignature];
         if (!signature) return;
         const parameter = signature.parameters[signature.activeParameter ?? help.activeParameter];
         const targets = parameter ? [signature, parameter] : [signature];
         const keys = new Set<string>();
         const results = new Map<Documented, string | vscode.MarkdownString>();
         const groups = this.config.getTranslationMode() ? targets.map((item) => [item]) : [targets];
         const jobs = groups.map((items) => this.translate(items, keys, stale, results));
         for (const key of this.retryAfter.keys()) {
            if (!keys.has(key)) this.retryAfter.delete(key);
         }
         for (const [key, task] of this.pending) {
            if (!keys.has(key)) {
               this.pending.delete(key);
               task.terminate();
            }
         }

         // 先让语言服务展示原文。慢请求完成后仅刷新仍停留在原位置的提示。
         const ready = Promise.all(jobs);
         let timer: ReturnType<typeof setTimeout> | undefined;
         const deadline = new Promise<void>((resolve) => {
            timer = setTimeout(resolve, maxWaitMs);
         });
         try {
            await Promise.race([ready, deadline]);
         } finally {
            clearTimeout(timer);
         }
         if (stale()) return;
         this.last = { document, labels, index: help.activeSignature, selected };
         this.setNavigation(labels.length > 1);
         for (const [item, translated] of results) item.documentation = translated;
         const shown = results.size;
         const response = help;
         void ready
            .then(async () => {
               const editor = vscode.window.activeTextEditor;
               if (
                  shown === results.size ||
                  stale() ||
                  editor?.document !== document ||
                  !editor.selection.active.isEqual(position)
               )
                  return;
               for (const [item, translated] of results) item.documentation = translated;
               this.refresh = { document, version, position, help: response, expires: Date.now() + 2000 };
               await vscode.commands.executeCommand("editor.action.triggerParameterHints");
            })
            .catch((error) => output.appendLine("Signature Help: " + describeFailure(error)));
         return help;
      } catch (error) {
         if (stale()) return;
         output.appendLine("Signature Help: " + describeFailure(error));
         return help;
      }
   }

   private async translate(
      items: Documented[],
      keys: Set<string>,
      stale: () => boolean,
      results: Map<Documented, string | vscode.MarkdownString>,
   ) {
      const fields = items.flatMap((item) => {
         const original = item.documentation;
         const text = typeof original === "string" ? original : original?.value;
         return original && text?.trim() ? [{ item, original, text }] : [];
      });
      if (!fields.length) return;
      const mode = this.config.getTranslationMode();
      const plan = mode
         ? this.translations.prepare(
              new TranslatableContentAnalyzer([new vscode.Hover(fields[0].text)]).invoke(mode).contents,
              mode,
           )
         : this.translations.prepareFields(fields.map((field) => field.text));
      if (!plan) return;
      const { key } = plan;
      keys.add(key);
      let translated = this.translations.cached(plan);
      if (stale()) return;
      if (translated === undefined) {
         if (Date.now() < (this.retryAfter.get(key) ?? 0)) return;
         let task = this.pending.get(key);
         if (!task) {
            const trace = new TranslationTrace(this.config.getSelect("translationTool"));
            trace.mode = mode;
            trace.cache = "miss";
            trace.step("prepare");
            task = this.translations.start(plan, trace);
            this.pending.set(key, task);
            void task.promise
               .then((result) => {
                  if (this.pending.get(key) !== task) return;
                  output.appendLine(
                     "Signature Help: " +
                        trace.summary(
                           result.every((value, i) => value.trim() === fields[i].text.trim()) ? "unchanged" : "success",
                        ),
                  );
               })
               .catch((error) => {
                  if (this.pending.get(key) !== task) return;
                  this.retryAfter.set(key, Date.now() + retryDelayMs);
                  output.appendLine("Signature Help: " + trace.summary("failed", describeFailure(error)));
               })
               .finally(() => {
                  if (this.pending.get(key) === task) this.pending.delete(key);
               });
         }
         translated = await task.promise.catch(() => undefined);
      }
      if (!translated || stale()) return;
      for (const [index, { item, original, text }] of fields.entries()) {
         const value = translated[index];
         if (!value?.trim() || value.trim() === text.trim()) continue;
         if (typeof original === "string") results.set(item, original + "\n\n" + value);
         else {
            const markdown = new vscode.MarkdownString(text, original.supportThemeIcons);
            markdown.baseUri = original.baseUri;
            results.set(item, markdown.appendMarkdown("\n\n" + value));
         }
      }
   }
}
