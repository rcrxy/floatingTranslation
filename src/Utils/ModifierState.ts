import { join } from "node:path";
import type { TriggerModifier } from "../@types/TranslationConfiguration";

type GetAsyncKeyState = (virtualKey: number) => number;

const modifierKeys: Record<TriggerModifier, readonly number[]> = {
   ctrl: [0x11],
   alt: [0x12],
   shift: [0x10],
   meta: [0x5b, 0x5c],
};

/** 从 Windows 系统目录加载 User32，由调用方处理不可用的平台和依赖。 */
export function loadWindowsKeyState(): GetAsyncKeyState {
   const systemRoot = process.env.SystemRoot;
   if (!systemRoot) throw new Error("SystemRoot is unavailable");

   const koffi = require("koffi") as typeof import("koffi", { with: { "resolution-mode": "require" } });
   const user32 = koffi.load(join(systemRoot, "System32", "user32.dll"));
   return user32.func("__stdcall", "GetAsyncKeyState", "int16", ["int"]) as GetAsyncKeyState;
}

/** 初始化一次 Windows 原生调用，随后每次只读取配置的辅助键。 */
export function createModifierReader(
   loadGetAsyncKeyState: () => GetAsyncKeyState,
   onError: (error: unknown) => void,
   platform = process.platform,
): (modifier: TriggerModifier) => boolean {
   let getAsyncKeyState: GetAsyncKeyState | undefined;
   if (platform === "win32") {
      try {
         getAsyncKeyState = loadGetAsyncKeyState();
      } catch (error) {
         onError(error);
      }
   }

   return (modifier) => {
      if (!getAsyncKeyState) return false;
      const readKeyState = getAsyncKeyState;
      try {
         // 最低位不是当前状态，且可能被其他进程读取。
         return modifierKeys[modifier].some((key) => (readKeyState(key) & 0x8000) !== 0);
      } catch (error) {
         getAsyncKeyState = undefined;
         onError(error);
         return false;
      }
   };
}
