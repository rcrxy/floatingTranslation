import * as vscode from "vscode";
import type { TranslationTask } from "./@types/TranslationTask";
import { output } from "./Utils/output";

const menuCommand = "floatingTranslation.showTranslationOptions";
const toggleCommand = "floatingTranslation.toggleAutoTranslation";

/** 状态栏与用户设置共享独立开关，仅统计实际创建的翻译任务。 */
export class TranslationStatus implements vscode.Disposable {
   private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right);
   private menu?: vscode.QuickPick<vscode.QuickPickItem>;
   private readonly hover = { label: vscode.l10n.t("Auto translation"), description: vscode.l10n.t("Hover documentation") };
   private readonly signatures = { label: vscode.l10n.t("Translate overloads"), description: vscode.l10n.t("Parameter hints") };
   private readonly completions = {
      label: vscode.l10n.t("Translate completions (Experimental)"),
      description: vscode.l10n.t("IntelliSense documentation"),
   };
   private readonly changes = new vscode.EventEmitter<"hover" | "signatures" | "completions">();
   public readonly onDidChange = this.changes.event;
   private readonly subscriptions: vscode.Disposable;
   private hoverEnabled = false;
   private overloadsEnabled = false;
   private completionsEnabled = false;
   private saving?: Promise<void>;
   private active = 0;
   private errorTimer?: ReturnType<typeof setTimeout>;
   private nextNotification = 0;
   private disposed = false;

   public constructor() {
      this.item.name = vscode.l10n.t("Floating Translation");
      this.item.command = menuCommand;
      this.subscriptions = vscode.Disposable.from(
         vscode.commands.registerCommand(menuCommand, () => this.showMenu()),
         vscode.commands.registerCommand(toggleCommand, () =>
            this.saveOptions(!this.automatic, this.translateOverloads, this.translateCompletions),
         ),
      );
      this.render();
      this.item.show();
   }

   public get automatic(): boolean {
      return this.hoverEnabled;
   }

   public get translateOverloads(): boolean {
      return this.overloadsEnabled;
   }

   public get translateCompletions(): boolean {
      return this.completionsEnabled;
   }

   private selectedItems(): vscode.QuickPickItem[] {
      const selected = [];
      if (this.automatic) selected.push(this.hover);
      if (this.translateOverloads) selected.push(this.signatures);
      if (this.translateCompletions) selected.push(this.completions);
      return selected;
   }

   private showMenu(): void {
      this.menu?.dispose();
      const menu = vscode.window.createQuickPick();
      this.menu = menu;
      menu.title = this.item.name;
      menu.placeholder = vscode.l10n.t("Changes take effect immediately");
      menu.canSelectMany = true;
      menu.items = [this.hover, this.signatures, this.completions];
      menu.activeItems = [this.hover];
      menu.selectedItems = this.selectedItems();
      menu.onDidChangeSelection((items) =>
         this.saveOptions(items.includes(this.hover), items.includes(this.signatures), items.includes(this.completions)),
      );
      menu.onDidAccept(() => menu.hide());
      menu.onDidHide(() => {
         if (this.menu === menu) this.menu = undefined;
         menu.dispose();
      });
      menu.show();
   }

   public reloadOptions(): void {
      if (this.saving || this.disposed) return;
      const config = vscode.workspace.getConfiguration("floating-translation");
      this.setOptions(
         config.get("autoTranslation") === true,
         config.get("translateOverloads") === true,
         config.get("translateCompletions") === true,
      );
   }

   private async saveOptions(hover: boolean, overloads: boolean, completions: boolean): Promise<void> {
      const saveHover = hover !== this.hoverEnabled;
      const saveOverloads = overloads !== this.overloadsEnabled;
      const saveCompletions = completions !== this.completionsEnabled;
      if (!saveHover && !saveOverloads && !saveCompletions) return;
      this.setOptions(hover, overloads, completions);

      // 连续勾选时按操作顺序写入，忽略中间配置事件，最后用实际保存值校准。
      const write = (this.saving ?? Promise.resolve())
         .then(async () => {
            const config = vscode.workspace.getConfiguration("floating-translation");
            if (saveHover) await config.update("autoTranslation", hover, vscode.ConfigurationTarget.Global);
            if (saveCompletions) await config.update("translateCompletions", completions, vscode.ConfigurationTarget.Global);
            if (saveOverloads) await config.update("translateOverloads", overloads, vscode.ConfigurationTarget.Global);
         })
         .catch(() => {
            void vscode.window.showErrorMessage(vscode.l10n.t("Could not save translation settings"));
         });
      this.saving = write;
      await write;
      if (this.saving === write) {
         this.saving = undefined;
         this.reloadOptions();
      }
   }

   private setOptions(hover: boolean, overloads: boolean, completions: boolean): void {
      if (this.hoverEnabled === hover && this.overloadsEnabled === overloads && this.completionsEnabled === completions) return;
      if (this.hoverEnabled !== hover) {
         this.hoverEnabled = hover;
         this.changes.fire("hover");
      }
      if (this.overloadsEnabled !== overloads) {
         this.overloadsEnabled = overloads;
         this.changes.fire("signatures");
      }
      if (this.completionsEnabled !== completions) {
         this.completionsEnabled = completions;
         this.changes.fire("completions");
      }
      if (this.menu) this.menu.selectedItems = this.selectedItems();
      this.render();
   }

   public track<T>(task: TranslationTask<T>): TranslationTask<T> {
      this.active++;
      this.render();
      let finished = false;
      const finish = () => {
         if (finished) return;
         finished = true;
         this.active--;
         this.render();
      };
      void task.promise.then(finish, () => {
         if (!finished && !this.disposed) this.notifyFailure();
         finish();
      });
      return {
         promise: task.promise,
         terminate: () => {
            finish();
            task.terminate();
         },
      };
   }

   private notifyFailure(): void {
      clearTimeout(this.errorTimer);
      this.errorTimer = setTimeout(() => {
         this.errorTimer = undefined;
         this.render();
      }, 2000);
      // 重载说明和参数可能同时失败，避免连续弹出相同通知。
      if (Date.now() < this.nextNotification) return;
      this.nextNotification = Date.now() + 5000;
      const show = vscode.l10n.t("Show Output");
      void vscode.window.showErrorMessage(vscode.l10n.t("Translation failed"), show).then((action) => {
         if (action === show && !this.disposed) output.show(true);
      });
   }

   private render(): void {
      if (this.disposed) return;
      this.item.backgroundColor = this.errorTimer ? new vscode.ThemeColor("statusBarItem.errorBackground") : undefined;
      this.item.text = this.active ? "$(loading~spin)" : this.errorTimer ? "$(warning)" : "$(floating-translation)";
      const state = (enabled: boolean) => (enabled ? vscode.l10n.t("On") : vscode.l10n.t("Off"));
      this.item.tooltip = [
         this.active ? vscode.l10n.t("Translating…") : this.errorTimer ? vscode.l10n.t("Translation failed") : this.item.name,
         `${this.hover.label} · ${state(this.automatic)}`,
         `${this.signatures.label} · ${state(this.translateOverloads)}`,
         `${this.completions.label} · ${state(this.translateCompletions)}`,
      ].join("\n");
   }

   public dispose(): void {
      this.disposed = true;
      clearTimeout(this.errorTimer);
      this.subscriptions.dispose();
      this.menu?.dispose();
      this.changes.dispose();
      this.item.dispose();
   }
}
