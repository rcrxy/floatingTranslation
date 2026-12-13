/**
 * 独立实验，不随正式扩展启动，也不加入常规测试。
 * 编译后执行 node out/test/CompletionProxyExperiment.js "<Code.exe 的绝对路径>"。
 * 仅临时扩展声明 documentFiltersExclusive，固定译文用于观察详情面板。
 */
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type * as VSCode from "vscode";

if (require.main === module) {
   const executable = process.argv[2];
   assert.ok(executable && isAbsolute(executable), "请指定 VS Code 可执行文件的绝对路径");
   const root = mkdtempSync(join(tmpdir(), "ft-completion-"));
   const manifest = {
      publisher: "test",
      name: "panelprobe",
      version: "0.0.1",
      main: "./probe.js",
      engines: { vscode: "^1.125.0" },
      enabledApiProposals: ["documentFiltersExclusive"],
   };
   const entry = join(root, "probe.js");
   copyFileSync(__filename, entry);
   writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
   console.log("隔离测试目录", root);
   const log = openSync(join(root, "host.log"), "w");
   const result = spawnSync(
      executable,
      [
         "--new-window",
         "--disable-extensions",
         "--skip-welcome",
         "--skip-release-notes",
         "--disable-updates",
         "--enable-proposed-api",
         manifest.publisher + "." + manifest.name,
         "--user-data-dir=" + join(root, "profile"),
         "--extensions-dir=" + join(root, "extensions"),
         "--extensionDevelopmentPath=" + root,
         "--extensionTestsPath=" + entry,
      ],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined }, stdio: ["ignore", log, log], timeout: 60000 },
   );
   closeSync(log);
   if (result.error) throw result.error;
   assert.equal(result.status, 0, "测试宿主异常退出，请查看隔离目录内的 host.log");
   const passed = join(root, "passed");
   assert.ok(existsSync(passed), "测试宿主未完成验证，请查看隔离目录内的 host.log");
   console.log("补全代理实验通过，VS Code", readFileSync(passed, "utf8"));
}

async function until(check: () => boolean, message: string): Promise<void> {
   for (let i = 0; i < 100; i++) {
      if (check()) return;
      await wait(50);
   }
   assert.fail(message);
}

export async function run(): Promise<void> {
   const vscode: typeof VSCode = require("vscode");
   const command = vscode.commands.executeCommand;
   const content = [
      "interface Fruit {",
      "   /** The apple description. */",
      "   apple: string;",
      "   /** The banana description. */",
      "   banana: string;",
      "}",
      "declare const example: Fruit;",
      "",
      "",
      "",
      "example.",
   ].join("\n");
   const doc = await vscode.workspace.openTextDocument({ language: "typescript", content });
   const editor = await vscode.window.showTextDocument(doc);
   const position = doc.positionAt(content.length);
   editor.selection = new vscode.Selection(position, position);
   await vscode.extensions.getExtension("vscode.typescript-language-features")?.activate();
   const selector = { language: doc.languageId, scheme: doc.uri.scheme, exclusive: true };
   const query = () => command<VSCode.CompletionList>("vscode.executeCompletionItemProvider", doc.uri, position, undefined, 4);
   let selected = "";
   const observer = vscode.languages.registerInlineCompletionItemProvider(selector.language, {
      provideInlineCompletionItems(document, _, context) {
         if (document === doc) selected = context.selectedCompletionInfo?.text ?? "";
         return [];
      },
   });
   let proxy: VSCode.Disposable | undefined;
   const release = () => {
      proxy?.dispose();
      proxy = undefined;
   };
   const changes = vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document === doc && event.contentChanges.length) release();
   });
   try {
      // 先等待语言服务就绪，再验证独占期间的查询不能穿透到原始 Provider。
      const baseline = await query();
      assert.ok(baseline.items.some((item) => item.label === "banana"));
      let intercepted = false;
      proxy = vscode.languages.registerCompletionItemProvider(selector, {
         provideCompletionItems() {
            intercepted = true;
            return [];
         },
      });
      const blocked = await query();
      assert.ok(intercepted && !blocked.items.some((item) => item.label === "banana"));
      release();

      await command("editor.action.triggerSuggest");
      await until(() => selected.endsWith("apple"), "未选中第一项");
      await command("toggleSuggestionDetails");
      await command("selectNextSuggestion");
      await until(() => selected.endsWith("banana"), "未选中第二项");

      // 在独占之前取快照。重新注册会重排选择，必须保留用户刚选中的候选。
      const snapshot = await query();
      assert.deepEqual(
         snapshot.items.map((item) => item.label),
         ["apple", "banana"],
      );
      for (const item of snapshot.items) item.preselect = item.insertText === selected;
      assert.equal(snapshot.items.filter((item) => item.preselect).length, 1);
      const resolved: string[] = [];
      proxy = vscode.languages.registerCompletionItemProvider(selector, {
         provideCompletionItems(document, cursor) {
            if (document === doc && cursor.isEqual(position)) return snapshot;
         },
         resolveCompletionItem(item) {
            const label = String(item.label);
            const original = item.documentation;
            const text = typeof original === "string" ? original : original?.value;
            assert.equal(text, "The " + label + " description.");
            const translation = label === "banana" ? "香蕉的译文" : "苹果的译文";
            resolved.push(label);
            item.documentation = new vscode.MarkdownString(text + "\n\n" + translation);
            return item;
         },
      });
      await until(() => resolved.length > 0, "代理未解析已选项");
      assert.equal(resolved[0], "banana", "代理重置了原有选择");
      await wait(2500);
      await command("selectPrevSuggestion");
      await until(() => selected.endsWith("apple") && resolved.includes("apple"), "切换后未解析 apple");
      await command("selectNextSuggestion");
      await until(() => selected.endsWith("banana"), "无法返回 banana");
      await command("acceptSelectedSuggestion");
      await until(() => doc.getText() === content + "banana", "接受补全时插入结果不符");
      assert.equal(proxy, undefined);
      writeFileSync(join(__dirname, "passed"), vscode.version);
   } finally {
      release();
      changes.dispose();
      observer.dispose();
   }
}
