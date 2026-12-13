import * as vscode from "vscode";
import type { TranslationTask } from "./@types/TranslationTask";
import type { TranslationService } from "./TranslationService";
import { createCSharpResolver, type CompletionDocument } from "./Utils/CSharpCompletions";
import { type ConfigTool, normalizeTranslationMode } from "./Utils/ConfigTool";
import { output } from "./Utils/output";
import { TranslatableContentAnalyzer } from "./Utils/TranslatableContentAnalyzer";
import { describeFailure } from "./Utils/TranslationFailure";
import { TranslationTrace } from "./Utils/TranslationTrace";

// 命令只能解析列表前 N 项，限制一次停留触发的语言服务请求数。
const resolveLimit = 32;

export function findCompletions(items: readonly vscode.CompletionItem[], selected: vscode.SelectedCompletionInfo) {
   const matches: vscode.CompletionItem[] = [];
   for (const item of items) {
      const label = typeof item.label === "string" ? item.label : item.label.label;
      const insert = item.textEdit?.newText ?? item.insertText ?? label;
      if ((typeof insert === "string" ? insert : insert.value) !== selected.text) continue;
      const range = item.textEdit?.range ?? item.range;
      if (range) {
         const ranges = "inserting" in range ? [range.inserting, range.replacing] : [range];
         if (!ranges.some((candidate) => candidate.isEqual(selected.range))) continue;
      }
      matches.push(item);
   }
   return matches;
}

export function groupDocuments(documents: readonly CompletionDocument[], csharp: boolean) {
   const groups = new Map<string, Set<string>>();
   for (const { label, text } of documents) {
      // 只分离 Roslyn 生成的开头签名，正文中的示例代码仍交给翻译模式处理。
      const signature = csharp ? /^\x60{3}csharp\r?\n([^\r\n]+)\r?\n\x60{3}(?:\r?\n|$)/.exec(text) : null;
      const body = signature ? text.slice(signature[0].length).replace(/^(?:[ \t]*\r?\n)+/, "") : text;
      if (!body.trim()) continue;
      const labels = groups.get(body) ?? new Set<string>();
      labels.add(documents.length > 1 && signature ? signature[1] : label);
      groups.set(body, labels);
   }
   return groups;
}

interface CompletionSource {
   resolver?: ReturnType<typeof createCSharpResolver>;
   fallback?: Thenable<vscode.CompletionList>;
}

interface Session {
   editor: vscode.TextEditor;
   version: number;
   position: vscode.Position;
   selected: vscode.SelectedCompletionInfo;
   source: CompletionSource;
   timer?: ReturnType<typeof setTimeout>;
   tasks: Set<TranslationTask>;
   hover?: vscode.Hover;
}

/** 仅观察原生列表的选中项，不返回额外的补全建议。 */
export class CompletionTranslation implements vscode.Disposable {
   private registration?: vscode.Disposable;
   private current?: Session;

   public constructor(
      private readonly config: ConfigTool,
      private readonly translations: TranslationService,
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
      this.current?.source.resolver?.dispose();
      this.clearSelection();
   }

   private clearSelection(): void {
      const session = this.current;
      if (!session) return;
      this.current = undefined;
      clearTimeout(session.timer);
      for (const task of session.tasks) task.terminate();
      if (session.hover && session.editor === vscode.window.activeTextEditor) {
         void vscode.commands.executeCommand("editor.action.hideHover").then(undefined, (error) => {
            if (this.registration && !(error instanceof vscode.CancellationError)) this.logError(error);
         });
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
      const sameList = last && this.valid(last) && last.position.isEqual(position);
      if (sameList && last.selected.text === selected?.text && last.selected.range.isEqual(selected.range)) {
         return;
      }
      if (!selected?.text) return this.reset();
      if (sameList) this.clearSelection();
      else this.reset();
      const session: Session = {
         editor,
         version: editor.document.version,
         position,
         selected,
         source: sameList ? last.source : {},
         tasks: new Set(),
      };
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

   private async readDocuments(session: Session): Promise<CompletionDocument[]> {
      const { editor, position, selected, source } = session;
      const csharp = editor.document.languageId === "csharp";
      if (csharp && (source.resolver || !source.fallback)) {
         try {
            source.resolver ??= createCSharpResolver(editor.document, position);
            if (source.resolver) {
               const docs = await source.resolver.read(selected);
               if (docs.length || !this.valid(session)) return docs;
            }
         } catch (error) {
            if (!this.valid(session)) return [];
            source.resolver?.dispose();
            source.resolver = undefined;
            this.logError(error);
         }
      }
      const query = (count: number) =>
         vscode.commands.executeCommand<vscode.CompletionList>(
            "vscode.executeCompletionItemProvider",
            editor.document.uri,
            position,
            undefined,
            count,
         );
      // 兼容旧版 C# 扩展。每轮只取一次，避免淘汰原生详情使用的服务端缓存。
      if (csharp) source.fallback ??= query(resolveLimit);
      const list = await (source.fallback ?? query(0));
      if (!this.valid(session) || !list) return [];
      let items = findCompletions(list.items, selected);
      if (!csharp) {
         let count = 0;
         for (const item of items) {
            const doc = item.documentation;
            if ((typeof doc === "string" ? doc : doc?.value)?.trim()) continue;
            const index = list.items.indexOf(item);
            if (index < resolveLimit) count = Math.max(count, index + 1);
         }
         if (count) {
            const resolved = await query(count);
            if (!this.valid(session) || !resolved) return [];
            items = findCompletions(resolved.items, selected);
         }
      }
      return items.map((item) => ({
         label: typeof item.label === "string" ? item.label : item.label.label,
         text: typeof item.documentation === "string" ? item.documentation : (item.documentation?.value ?? ""),
      }));
   }

   private async translate(session: Session): Promise<void> {
      if (!this.valid(session)) return;
      const docs = await this.readDocuments(session);
      if (!this.valid(session)) return;
      const groups = groupDocuments(docs, session.editor.document.languageId === "csharp");
      const sections = await Promise.allSettled(
         [...groups].map(async ([text, labels]) => {
            const translated = await this.translateBody(session, text);
            if (!translated) return;
            const heading = new vscode.MarkdownString().appendText([...labels].join(" / "));
            return heading.appendMarkdown("\n\n" + translated).value;
         }),
      );
      if (!this.valid(session)) return;
      const rendered: string[] = [];
      for (const section of sections) {
         if (section.status === "rejected") this.logError(section.reason);
         else if (section.value) rendered.push(section.value);
      }
      if (!rendered.length) return;
      const result = rendered.join("\n\n---\n\n");
      session.hover = new vscode.Hover(new vscode.MarkdownString(result), session.selected.range);
      await vscode.commands.executeCommand("editor.action.showHover", { focus: "noAutoFocus" });
   }

   private async translateBody(session: Session, text: string): Promise<string | undefined> {
      const { contents } = new TranslatableContentAnalyzer([new vscode.Hover(text)]).invoke();
      const mode = normalizeTranslationMode(this.config.getSelect("translationMode"));
      const plan = this.translations.prepare(contents, mode);
      if (!plan) return;
      let translated = this.translations.cached(plan);
      if (translated === undefined) {
         const trace = new TranslationTrace(this.config.getSelect("translationTool"));
         trace.mode = mode;
         trace.cache = "miss";
         trace.step("prepare");
         const task = this.translations.start(plan, trace);
         session.tasks.add(task);
         try {
            translated = await task.promise;
         } finally {
            session.tasks.delete(task);
         }
         if (!this.valid(session)) return;
         output.appendLine("IntelliSense: " + trace.summary(translated.trim() === text.trim() ? "unchanged" : "success"));
      }
      if (translated.trim() && translated.trim() !== text.trim()) return translated;
   }
}
