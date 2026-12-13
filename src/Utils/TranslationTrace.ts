import * as vscode from "vscode";
import type { TranslationMode } from "../@types/TranslationConfiguration";
import type { TranslationProvider } from "../@types/TranslationProvider";

const stages = {
   hover: vscode.l10n.t("Read Hover"),
   analyze: vscode.l10n.t("Analyze content"),
   cache: vscode.l10n.t("Cache lookup"),
   prepare: vscode.l10n.t("Prepare translation"),
   queue: vscode.l10n.t("Queue / warmup wait"),
   inspect: vscode.l10n.t("Model status"),
   load: vscode.l10n.t("Load model"),
   translate: vscode.l10n.t("Translate"),
   restore: vscode.l10n.t("Validate and assemble"),
};
type Stage = keyof typeof stages;

const outcomes = {
   hit: vscode.l10n.t("Cache hit"),
   success: vscode.l10n.t("Completed"),
   failed: vscode.l10n.t("Failed"),
   cancelled: vscode.l10n.t("Cancelled"),
   unchanged: vscode.l10n.t("Unchanged"),
};

/** 每个任务独立计时。只记录阶段边界，批量并发翻译只计算实际等待时间。 */
export class TranslationTrace {
   private readonly start: number;
   private since: number;
   private current?: Stage;
   private readonly durations: string[] = [];
   private readonly details: string[] = [];
   private service: string;
   public cache?: "miss" | "refresh";
   public mode?: TranslationMode | "structured" | "direct";
   public resident?: boolean;

   public constructor(
      service: string,
      private readonly now: () => number = () => performance.now(),
   ) {
      this.service = ["ollama", "openaiCompatible", "aliyun", "baidu"].includes(service) ? service : vscode.l10n.t("unknown");
      this.start = this.since = now();
   }

   public step(stage: Stage): void {
      this.record(this.now());
      this.current = stage;
   }

   public invocation(provider: TranslationProvider, texts: readonly string[], endpoint?: string, model?: string): void {
      this.service = provider.serviceName;
      this.details.push(
         vscode.l10n.t("Characters to translate: {count}", { count: texts.reduce((total, text) => total + text.length, 0) }),
         vscode.l10n.t("Segments: {count}", { count: texts.length }),
         vscode.l10n.t("Concurrent requests: {count}", { count: provider.getConcurrentRequestCount(texts.length) }),
      );
      // URL 中可能包含用户信息、签名、路径令牌和查询参数。
      const origin = endpoint && URL.parse(endpoint)?.origin;
      if (origin) this.details.push(vscode.l10n.t("Endpoint: {endpoint}", { endpoint: origin }));
      if (model && /^[\w./:@-]{1,128}$/.test(model)) this.details.push(vscode.l10n.t("Model: {model}", { model }));
   }

   public summary(outcome: keyof typeof outcomes, failure?: string): string {
      const end = this.now();
      const durations = [...this.durations];
      if (this.current) durations.push(this.elapsed(stages[this.current], end - this.since));
      const separator = vscode.l10n.t(", ");
      const header = [
         vscode.l10n.t("Translation service: {service}", { service: this.service }),
         this.mode && vscode.l10n.t("Translation mode: {mode}", { mode: this.mode }),
         this.cache === "miss" && vscode.l10n.t("Cache miss"),
         this.cache === "refresh" && vscode.l10n.t("Forced refresh"),
         outcomes[outcome],
         this.elapsed(vscode.l10n.t("Total"), end - this.start),
      ];
      const details = [...this.details];
      if (this.resident !== undefined) {
         details.push(this.resident ? vscode.l10n.t("Model already loaded") : vscode.l10n.t("Model not loaded"));
      }
      const reason =
         failure && this.current
            ? [vscode.l10n.t("Failure stage: {stage}", { stage: stages[this.current] }), failure].join(separator)
            : failure;
      return [header.filter(Boolean).join(separator), details.join(separator), durations.join(separator), reason]
         .filter(Boolean)
         .join("\n   ");
   }

   private record(time: number): void {
      if (this.current) this.durations.push(this.elapsed(stages[this.current], time - this.since));
      this.since = time;
   }

   private elapsed(stage: string, duration: number): string {
      return vscode.l10n.t("{stage}: {ms} ms", { stage, ms: duration.toFixed(1) });
   }
}
