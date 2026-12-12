import * as assert from "node:assert/strict";
import { createModifierReader } from "../Utils/ModifierState";

suite("ModifierState", () => {
   test("只读取指定的辅助键，并以最高位判断当前状态", () => {
      let loads = 0;
      const keys: number[] = [];
      const isPressed = createModifierReader(
         () => {
            loads++;
            return (key) => {
               keys.push(key);
               return key === 0x10 ? -32768 : 1;
            };
         },
         assert.ifError,
         "win32",
      );

      assert.equal(isPressed("shift"), true);
      assert.equal(isPressed("ctrl"), false);
      assert.equal(isPressed("alt"), false);
      assert.equal(loads, 1);
      assert.deepEqual(keys, [0x10, 0x11, 0x12]);
   });

   test("左右 Windows 徽标键均可触发 meta", () => {
      for (const pressedKey of [0x5b, 0x5c]) {
         const isPressed = createModifierReader(() => (key) => (key === pressedKey ? -32767 : 0), assert.ifError, "win32");
         assert.equal(isPressed("meta"), true);
      }
   });

   test("不支持的平台不加载原生实现", () => {
      const isPressed = createModifierReader(() => assert.fail("unexpected native load"), assert.ifError, "linux");
      assert.equal(isPressed("shift"), false);
   });

   test("初始化或调用失败后降级，避免重复加载或报告", () => {
      const failure = new Error("native failure");
      for (const load of [
         () => {
            throw failure;
         },
         () => () => {
            throw failure;
         },
      ]) {
         const errors: unknown[] = [];
         const isPressed = createModifierReader(load, (error) => errors.push(error), "win32");
         assert.equal(isPressed("shift"), false);
         assert.equal(isPressed("shift"), false);
         assert.deepEqual(errors, [failure]);
      }
   });
});
