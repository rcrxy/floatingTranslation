import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { findCompletion } from "../CompletionTranslation";

suite("CompletionTranslation", () => {
   const range = new vscode.Range(0, 5, 0, 6);
   const selected = { range, text: ".apple" };

   test("按实际插入文本和范围匹配带点号的 TypeScript 成员", () => {
      const item = new vscode.CompletionItem({ label: "apple" });
      item.insertText = selected.text;
      item.range = { inserting: range, replacing: new vscode.Range(0, 5, 0, 8) };
      const other = new vscode.CompletionItem(".apple");
      other.range = new vscode.Range(0, 6, 0, 6);
      assert.equal(findCompletion([other, item], selected), item);
      assert.equal(findCompletion([item], { ...selected, range: item.range.replacing }), item);
      assert.equal(findCompletion([item], { ...selected, text: "apple" }), undefined);
   });

   test("相同插入文本和范围有多个来源时不猜测文档", () => {
      const first = new vscode.CompletionItem(".apple");
      const second = new vscode.CompletionItem("apple");
      second.textEdit = vscode.TextEdit.replace(range, selected.text);
      assert.equal(findCompletion([first, second], selected), undefined);
      assert.equal(findCompletion([second], selected), second);
   });
});
