import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { findCompletions, groupDocuments } from "../CompletionTranslation";
import { matchesCSharpItem } from "../Utils/CSharpCompletions";

suite("CompletionTranslation", () => {
   const range = new vscode.Range(0, 5, 0, 6);
   const selected = { range, text: ".apple" };

   test("按实际插入文本和范围匹配带点号的 TypeScript 成员", () => {
      const item = new vscode.CompletionItem({ label: "apple" });
      item.insertText = selected.text;
      item.range = { inserting: range, replacing: new vscode.Range(0, 5, 0, 8) };
      const other = new vscode.CompletionItem(".apple");
      other.range = new vscode.Range(0, 6, 0, 6);
      assert.deepEqual(findCompletions([other, item], selected), [item]);
      assert.deepEqual(findCompletions([item], { ...selected, range: item.range.replacing }), [item]);
      assert.deepEqual(findCompletions([item], { ...selected, text: "apple" }), []);
   });

   test("相同插入文本和范围保留所有候选", () => {
      const first = new vscode.CompletionItem(".apple");
      const second = new vscode.CompletionItem("apple");
      second.textEdit = vscode.TextEdit.replace(range, selected.text);
      assert.deepEqual(findCompletions([first, second], selected), [first, second]);
      assert.deepEqual(findCompletions([second], selected), [second]);
   });

   test("Roslyn 按实际插入内容匹配泛型和普通类型，重用同一正文", () => {
      const input = { text: "ParallelQuery", range };
      const generic = { label: "ParallelQuery<>", textEditText: "ParallelQuery" };
      const editRange = { start: { line: 0, character: 5 }, end: { line: 0, character: 6 } };
      assert.ok(matchesCSharpItem(generic, { editRange }, input));
      assert.ok(matchesCSharpItem({ label: input.text }, { editRange: range }, input));
      assert.ok(!matchesCSharpItem(generic, { editRange: new vscode.Range(0, 0, 0, 1) }, input));
      const docs = ["ParallelQuery", "ParallelQuery<TSource>"].map((label) => ({
         label,
         text: "```csharp\r\nclass System.Linq." + label + "\r\n```\r\n  \r\nRepresents a parallel sequence.",
      }));
      const grouped = groupDocuments(docs, true);
      assert.equal(grouped.size, 1);
      assert.equal(grouped.get("Represents a parallel sequence.")?.size, 2);
      assert.equal(groupDocuments(docs.reverse(), false).size, 2);
      docs[0].text += "\n\n```csharp\nExample();\n```";
      assert.equal(groupDocuments(docs, true).size, 2);
   });
});
