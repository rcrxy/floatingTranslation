/** 不关心具体服务实现的批量文本翻译函数。 */
export type TranslationInvoker = (sourceTexts: readonly string[]) => Promise<string[]>;

/** 上层可等待或终止的一次完整翻译任务。 */
export interface TranslationTask<T = string> {
   readonly promise: Promise<T>;
   readonly terminate: () => void;
}
