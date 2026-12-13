import * as vscode from "vscode";

// ms-dotnettools.csharp 的实验接口。只使用 LSP 中参与匹配和还原的字段，
// resolve 时将原始候选及服务端的 data 原样传回，不依赖 Roslyn 内部的缓存编号。
type Position = { line: number; character: number };
type Range = { start: Position; end: Position };
type EditRange = Range | { insert: Range; replace: Range };
interface Item {
   label: string;
   labelDetails?: { description?: string };
   insertText?: string;
   textEditText?: string;
   textEdit?: { newText: string; range?: Range; insert?: Range; replace?: Range };
   documentation?: string | { value: string };
   data?: unknown;
}
interface List {
   items: Item[];
   itemDefaults?: { editRange?: EditRange; data?: unknown };
}
interface CSharpApi {
   experimental?: {
      sendServerRequest?<T>(
         request: { method: string; parameterStructures: "byName" },
         params: unknown,
         token: vscode.CancellationToken,
      ): Promise<T>;
   };
}

export interface CompletionDocument {
   label: string;
   text: string;
}

export function matchesCSharpItem(item: Item, defaults: List["itemDefaults"], selected: vscode.SelectedCompletionInfo) {
   const edit = item.textEdit;
   const text = edit?.newText ?? item.textEditText ?? item.insertText ?? item.label;
   if (text !== selected.text) return false;
   const range =
      edit?.range ?? (edit?.insert && edit.replace ? { insert: edit.insert, replace: edit.replace } : defaults?.editRange);
   if (!range) return true;
   const ranges = "insert" in range ? [range.insert, range.replace] : [range];
   // LSP 返回普通 JSON 坐标，并非 vscode.Position 实例。
   const equal = (a: Position, b: Position) => a.line === b.line && a.character === b.character;
   return ranges.some((r) => equal(selected.range.start, r.start) && equal(selected.range.end, r.end));
}

/** 只在本地文件和同一扩展宿主的 Roslyn 服务可用时使用。 */
export function createCSharpResolver(document: vscode.TextDocument, position: vscode.Position) {
   if (document.uri.scheme !== "file") return;
   const extension = vscode.extensions.getExtension<CSharpApi>("ms-dotnettools.csharp");
   const api = extension?.isActive && extension.exports?.experimental;
   if (!api || !api.sendServerRequest) return;
   const send = api.sendServerRequest.bind(api);
   const cancellation = new vscode.CancellationTokenSource();
   const token = cancellation.token;
   const request = <T>(method: string, params: unknown) => send<T>({ method, parameterStructures: "byName" }, params, token);
   const list = request<List>("textDocument/completion", {
      textDocument: { uri: document.uri.toString() },
      position: { line: position.line, character: position.character },
      context: { triggerKind: 1 },
   });
   const resolved = new Map<Item, Promise<CompletionDocument>>();
   return {
      dispose() {
         cancellation.cancel();
         cancellation.dispose();
      },
      async read(selected: vscode.SelectedCompletionInfo): Promise<CompletionDocument[]> {
         const { items, itemDefaults } = await list;
         if (token.isCancellationRequested) return [];
         const matches = items.filter((item) => matchesCSharpItem(item, itemDefaults, selected));
         return Promise.all(
            matches.map((item) => {
               let task = resolved.get(item);
               if (!task) {
                  task = resolve(item, itemDefaults);
                  resolved.set(item, task);
               }
               return task;
            }),
         );
      },
   };

   async function resolve(item: Item, defaults: List["itemDefaults"]): Promise<CompletionDocument> {
      const full = item.documentation
         ? item
         : await request<Item>("completionItem/resolve", {
              ...item,
              data: item.data ?? defaults?.data,
           });
      const doc = full.documentation;
      const description = item.labelDetails?.description;
      return {
         label: description ? item.label + " · " + description : item.label,
         text: typeof doc === "string" ? doc : (doc?.value ?? ""),
      };
   }
}
