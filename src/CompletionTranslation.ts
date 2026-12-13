import * as vscode from "vscode";
import type { TranslationTask } from "./@types/TranslationTask";
import { AggregationTranslation, hasTranslatableContent } from "./AggregationTranslation";
import type { OllamaLifecycle } from "./modules/OllamaLifecycle";
import type { TranslationStatus } from "./TranslationStatus";
import { type ConfigTool, normalizeTranslationMode } from "./Utils/ConfigTool";
import { output } from "./Utils/output";
import { TranslatableContentAnalyzer } from "./Utils/TranslatableContentAnalyzer";
import type { TranslationCache } from "./Utils/TranslationCache";
import { describeFailure } from "./Utils/TranslationFailure";
import { TranslationTrace } from "./Utils/TranslationTrace";

// 命令只能解析列表前 N 项，限制一次停留触发的语言服务请求数。
const resolveLimit = 32;

export function findCompletion(items: readonly vscode.CompletionItem[], selected: vscode.SelectedCompletionInfo) {
   let match: vscode.CompletionItem | undefined;
   for (const item of items) {
      const label = typeof item.label === "string" ? item.label : item.label.label;
      const insert = item.textEdit?.newText ?? item.insertText ?? label;
      if ((typeof insert === "string" ? insert : insert.value) !== selected.text) continue;
      const range = item.textEdit?.range ?? item.range;
      if (range) {
         const ranges = "inserting" in range ? [range.inserting, range.replacing] : [range];
         if (!ranges.some((candidate) => candidate.isEqual(selected.range))) continue;
      }
      // 同一插入文本和范围无法区分不同来源的候选。
      if (match) return;
      match = item;
   }
   return match;
}

interface Session {
   editor: vscode.TextEditor;
   version: number;
   position: vscode.Position;
   selected: vscode.SelectedCompletionInfo;
   timer?: ReturnType<typeof setTimeout>;
   task?: TranslationTask;
   hover?: vscode.Hover;
}

/** 仅观察原生列表的选中项，不返回额外的补全建议。 */
export class CompletionTranslation implements vscode.Disposable {
   private registration?: vscode.Disposable;
   private current?: Session;

   public constructor(
      private readonly config: ConfigTool,
      private readonly cache: TranslationCache,
      private readonly ollama: OllamaLifecycle,
      private readonly status: TranslationStatus,
   ) {}

   public setEnabled(enabled: boolean): void {
      this.dispose();
      if (!enabled) return;
      this.registration = vscode.Disposable.from(
         vscode.languages.registerInlineCompletionItemProvider(
            { scheme: "*" },
            {
               provideInlineCompletionItems: (document, position, context, token) => {
                  if (document === vscode.window.activeTextEditor?.document && !token.isCancellationRequested) {
                     this.select(vscode.window.activeTextEditor, position, context.selectedCompletionInfo);
                  }
                  return [];
               },
            },
         ),
         vscode.window.onDidChangeActiveTextEditor(() => this.reset()),
         vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => {
            if (this.current?.editor === textEditor && !this.valid(this.current)) this.reset();
         }),
         vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
            if (contentChanges.length && this.current?.editor.document === document) this.reset();
         }),
      );
   }

   public dispose(): void {
      this.registration?.dispose();
      this.registration = undefined;
      this.reset();
   }

   public reset(): void {
      const session = this.current;
      if (!session) return;
      this.current = undefined;
      clearTimeout(session.timer);
      session.task?.terminate();
      if (session.hover && session.editor === vscode.window.activeTextEditor) {
         void vscode.commands.executeCommand("editor.action.hideHover").then(undefined, this.logError);
      }
   }

   public hoverAt(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
      const session = this.current;
      if (session?.editor.document === document && session.position.isEqual(position) && this.valid(session)) {
         return session.hover;
      }
   }

   private valid(session: Session): boolean {
      const { editor, version, position } = session;
      return (
         this.current === session &&
         editor === vscode.window.activeTextEditor &&
         editor.document.version === version &&
         editor.selection.active.isEqual(position)
      );
   }

   private select(editor: vscode.TextEditor, position: vscode.Position, selected?: vscode.SelectedCompletionInfo): void {
      const last = this.current;
      if (
         last &&
         this.valid(last) &&
         last.position.isEqual(position) &&
         last.selected.text === selected?.text &&
         last.selected.range.isEqual(selected.range)
      ) {
         return;
      }
      this.reset();
      if (!selected?.text) return;
      const session: Session = { editor, version: editor.document.version, position, selected };
      this.current = session;
      session.timer = setTimeout(() => {
         void this.translate(session).catch((error) => {
            if (this.valid(session)) this.logError(error);
         });
      }, 300);
   }

   private logError(error: unknown): void {
      output.appendLine("IntelliSense: " + describeFailure(error));
   }

   private async translate(session: Session): Promise<void> {
      if (!this.valid(session)) return;
      const { editor, position, selected } = session;
      const read = async (count: number) => {
         const list = await vscode.commands.executeCommand<vscode.CompletionList>(
            "vscode.executeCompletionItemProvider",
            editor.document.uri,
            position,
            undefined,
            count,
         );
         if (!this.valid(session) || !list) return;
         const item = findCompletion(list.items, selected);
         if (item) return { item, index: list.items.indexOf(item) };
      };
      let match = await read(0);
      if (!match || !this.valid(session)) return;
      const initial = match.item.documentation;
      if (!(typeof initial === "string" ? initial : initial?.value)?.trim() && match.index < resolveLimit) {
         match = await read(match.index + 1);
      }
      if (!match || !this.valid(session)) return;
      const doc = match.item.documentation;
      const text = typeof doc === "string" ? doc : doc?.value;
      if (!text?.trim()) return;
      const { contents, key } = new TranslatableContentAnalyzer([new vscode.Hover(text)]).invoke();
      const mode = normalizeTranslationMode(this.config.getSelect("translationMode"));
      if (!hasTranslatableContent(contents, mode)) return;
      const cacheKey = this.config.getCacheKey(key, mode);
      let translated = await this.cache.get(cacheKey);
      if (!this.valid(session)) return;
      if (translated === undefined) {
         const trace = new TranslationTrace(this.config.getSelect("translationTool"));
         trace.mode = mode;
         trace.cache = "miss";
         trace.step("prepare");
         session.task = this.status.track(AggregationTranslation(contents, this.config, this.ollama, trace));
         try {
            translated = await session.task.promise;
         } finally {
            session.task = undefined;
         }
         if (!this.valid(session) || !translated.trim()) return;
         output.appendLine("IntelliSense: " + trace.summary(translated.trim() === text.trim() ? "unchanged" : "success"));
         void this.cache.set(cacheKey, translated).catch(this.logError);
      }
      if (!translated.trim() || translated.trim() === text.trim()) return;
      const label = match.item.label;
      const markdown = new vscode.MarkdownString().appendText(typeof label === "string" ? label : label.label);
      markdown.appendMarkdown("\n\n" + translated);
      session.hover = new vscode.Hover(markdown, selected.range);
      await vscode.commands.executeCommand("editor.action.showHover", { focus: "noAutoFocus" });
   }
}
