import * as vscode from "vscode";
import { ConfigTool } from "./Utils/ConfigTool";
import { output, outputChannelName } from "./Utils/output";
import { TranslationCache } from "./Utils/TranslationCache";
import { createModifierReader, loadWindowsKeyState } from "./Utils/ModifierState";
import { AiTranslation } from "./AiTranslation";
import { translateBatch } from "./AggregationTranslation";
import { TranslationService } from "./TranslationService";
import { CompletionTranslation } from "./CompletionTranslation";
import { SignatureTranslation } from "./SignatureTranslation";
import { TranslationStatus } from "./TranslationStatus";
import { registerHoverTranslation } from "./HoverTranslation";
import { describeFailure } from "./Utils/TranslationFailure";
import { OllamaLifecycle } from "./modules/OllamaLifecycle";

let lifecycle: OllamaLifecycle | undefined;

export async function deactivate(): Promise<void> {
   const active = lifecycle;
   lifecycle = undefined;
   await active?.shutdown();
}

/** 注册 Hover 交互和凭据管理命令。 */
export function activate(context: vscode.ExtensionContext): void {
   const configTool = new ConfigTool(context.secrets);
   const translationCache = new TranslationCache(
      context.workspaceState,
      () => configTool.getMaxCacheCount(),
      (error) =>
         output.appendLine(
            vscode.l10n.t("Cache persistence failed: {error}", {
               error: formatError(error),
            }),
         ),
   );

   void translationCache.trim().catch((error) => {
      output.appendLine(
         vscode.l10n.t("Failed to trim translation cache: {error}", {
            error: formatError(error),
         }),
      );
   });

   // Remote SSH 下也仅在运行桌面界面的本地扩展宿主读取操作系统按键。
   const isLocalDesktop =
      context.extension.extensionKind === vscode.ExtensionKind.UI && vscode.env.uiKind === vscode.UIKind.Desktop;
   const readModifier = isLocalDesktop
      ? createModifierReader(loadWindowsKeyState, (error) => {
           output.appendLine(vscode.l10n.t("Modifier key detection is unavailable: {error}", { error: formatError(error) }));
        })
      : () => false;

   const ollama = new OllamaLifecycle((error) => {
      if (lifecycle === ollama) {
         output.appendLine(vscode.l10n.t("Ollama lifecycle error: {error}", { error: describeFailure(error) }));
      }
   });
   lifecycle = ollama;
   const readOllama = () =>
      configTool.getSelect("translationTool") === "ollama" ? configTool.getOllamaConfiguration() : undefined;
   let ollamaConfig = readOllama();
   ollama.configure(ollamaConfig, true);
   const status = new TranslationStatus();
   const ai = new AiTranslation(configTool, ollama);
   const translations = new TranslationService(
      translationCache,
      (mode) => configTool.getCacheNamespace(mode),
      (plan, trace) =>
         status.track(plan.mode ? translateBatch(plan.traditional.texts, configTool, trace) : ai.start(plan.ai, trace)),
   );
   const completions = new CompletionTranslation(configTool, translations);
   const signatures = new SignatureTranslation(configTool, translations);
   context.subscriptions.push(
      status,
      signatures,
      completions,
      status.onDidChange((option) => {
         if (option === "completions") completions.setEnabled(status.translateCompletions);
         if (option === "signatures") signatures.setEnabled(status.translateOverloads);
      }),
   );
   const invalidateHover = registerHoverTranslation(
      context,
      configTool,
      translations,
      readModifier,
      ollama,
      status,
      completions,
   );
   status.reloadOptions();
   const invalidateTranslations = () => {
      invalidateHover();
      signatures.reset();
      completions.reset();
   };

   // 输入框只负责收集凭据，实际存储位置由 ConfigTool 根据用户设置决定。
   const configureCredentialsCommand = vscode.commands.registerCommand("floatingTranslation.configureCredentials", async () => {
      const translationTool = configTool.getSelect("translationTool");
      if (translationTool === "ollama") {
         void vscode.window.showInformationMessage(vscode.l10n.t("Ollama does not use extension credentials"));
         return;
      }

      if (translationTool === "openaiCompatible") {
         const apiKey = await vscode.window.showInputBox({
            title: vscode.l10n.t("Configure OpenAI-compatible service credentials"),
            prompt: vscode.l10n.t("Enter the API key"),
            password: true,
            ignoreFocusOut: true,
         });

         if (apiKey === undefined) {
            return;
         }

         await configTool.set("openAiCompatibleApiKey", apiKey);

         const storageLabel =
            configTool.getSelect("credentialStorage") === "secretStorage"
               ? vscode.l10n.t("encrypted storage")
               : vscode.l10n.t("plain-text settings");

         void vscode.window.showInformationMessage(
            vscode.l10n.t("OpenAI-compatible service credentials were saved to {storage}", {
               storage: storageLabel,
            }),
         );
         return;
      }

      const credentialConfigurations = {
         aliyun: {
            service: vscode.l10n.t("Alibaba Cloud Translation"),
            publicLabel: "AccessKey ID",
            secretLabel: "AccessKey Secret",
            publicName: "aliyunAccessKeyId",
            secretName: "aliyunAccessKeySecret",
         },
         baidu: {
            service: vscode.l10n.t("Baidu Translate"),
            publicLabel: "APPID",
            secretLabel: vscode.l10n.t("secret key"),
            publicName: "baiduAppId",
            secretName: "baiduAppKey",
         },
      } as const;

      if (translationTool !== "aliyun" && translationTool !== "baidu") {
         void vscode.window.showErrorMessage(
            vscode.l10n.t("Unsupported translation service: {service}", {
               service: translationTool,
            }),
         );
         return;
      }

      const credentialConfiguration = credentialConfigurations[translationTool];
      const publicCredential = await vscode.window.showInputBox({
         title: vscode.l10n.t("Configure {service} credentials", {
            service: credentialConfiguration.service,
         }),
         prompt: vscode.l10n.t("Enter {credential}", {
            credential: credentialConfiguration.publicLabel,
         }),
         password: true,
         ignoreFocusOut: true,
      });

      if (publicCredential === undefined) {
         return;
      }

      const secretCredential = await vscode.window.showInputBox({
         title: vscode.l10n.t("Configure {service} credentials", {
            service: credentialConfiguration.service,
         }),
         prompt: vscode.l10n.t("Enter {credential}", {
            credential: credentialConfiguration.secretLabel,
         }),
         password: true,
         ignoreFocusOut: true,
      });

      if (secretCredential === undefined) {
         return;
      }

      await configTool.set(credentialConfiguration.publicName, publicCredential);
      await configTool.set(credentialConfiguration.secretName, secretCredential);

      const storageLabel =
         configTool.getSelect("credentialStorage") === "secretStorage"
            ? vscode.l10n.t("encrypted storage")
            : vscode.l10n.t("plain-text settings");

      void vscode.window.showInformationMessage(
         vscode.l10n.t("{service} credentials were saved to {storage}", {
            service: credentialConfiguration.service,
            storage: storageLabel,
         }),
      );
   });

   // 清理命令仅操作扩展的加密存储，不修改用户维护的明文设置。
   const clearCredentialsCommand = vscode.commands.registerCommand("floatingTranslation.clearCredentials", async () => {
      const translationTool = configTool.getSelect("translationTool");
      if (translationTool === "ollama") {
         void vscode.window.showInformationMessage(vscode.l10n.t("Ollama does not use extension credentials"));
         return;
      }

      if (translationTool !== "aliyun" && translationTool !== "baidu" && translationTool !== "openaiCompatible") {
         void vscode.window.showErrorMessage(
            vscode.l10n.t("Unsupported translation service: {service}", {
               service: translationTool,
            }),
         );
         return;
      }

      const service =
         translationTool === "aliyun"
            ? vscode.l10n.t("Alibaba Cloud Translation")
            : translationTool === "baidu"
              ? vscode.l10n.t("Baidu Translate")
              : vscode.l10n.t("OpenAI-compatible service");
      const clearCurrent = vscode.l10n.t("Clear only {service}", { service });
      const clearAll = vscode.l10n.t("Clear credentials for all services");
      const confirmation = await vscode.window.showWarningMessage(
         vscode.l10n.t(
            "Select the translation credentials to clear from encrypted storage. Plain-text settings will not be affected.",
         ),
         { modal: true },
         clearCurrent,
         clearAll,
      );

      if (confirmation === clearCurrent) {
         await configTool.clearCredentials(translationTool);
         void vscode.window.showInformationMessage(
            vscode.l10n.t("Encrypted credentials for {service} were cleared", { service }),
         );
      } else if (confirmation === clearAll) {
         await configTool.clearAllCredentials();
         void vscode.window.showInformationMessage(
            vscode.l10n.t("Encrypted credentials for all translation services were cleared"),
         );
      }
   });

   const clearWorkspaceCacheCommand = vscode.commands.registerCommand("floatingTranslation.clearWorkspaceCache", async () => {
      invalidateTranslations();

      const persisted = await translationCache.clear();

      if (!persisted) {
         void vscode.window.showErrorMessage(
            vscode.l10n.t(
               "The workspace translation cache was cleared, but persistence failed. See the {outputChannel} output for details.",
               { outputChannel: outputChannelName },
            ),
         );
         return;
      }

      void vscode.window.showInformationMessage(vscode.l10n.t("The translation cache for the current workspace was cleared"));
   });

   const configurationChangeSubscription = vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration("floating-translation")) return;
      const affects = (key: string) => event.affectsConfiguration("floating-translation." + key);
      if (affects("autoTranslation") || affects("translateOverloads") || affects("translateCompletions"))
         status.reloadOptions();
      const previous = ollamaConfig;
      if (affects("translationTool") || affects("ollamaConfiguration")) {
         ollamaConfig = readOllama();
         ollama.configure(ollamaConfig);
      }

      // 单独修改生命周期选项时，保留当前翻译及 Hover；其他平台无需响应 Ollama 设置。
      const service = configTool.getSelect("translationTool");
      const modelChanged =
         affects("translationTool") ||
         previous?.endpoint !== ollamaConfig?.endpoint ||
         previous?.model !== ollamaConfig?.model ||
         previous?.contextLength !== ollamaConfig?.contextLength ||
         previous?.useMmap !== ollamaConfig?.useMmap ||
         (service === "openaiCompatible" &&
            (affects("openAiCompatibleConfiguration.endpoint") || affects("openAiCompatibleConfiguration.model")));
      if (modelChanged) ai.reset();
      const usesModel = service === "ollama" || service === "openaiCompatible";
      if (
         modelChanged ||
         (usesModel && (affects("modelParameters") || affects("prompt"))) ||
         (service === "openaiCompatible" && affects("openAiCompatibleConfiguration")) ||
         (!usesModel && (affects("generalPlatformCredentials") || affects("translationMode"))) ||
         ["sourceLanguage", "targetLanguage", "triggerModifier", "maxCacheCount", "credentialStorage"].some(affects)
      ) {
         invalidateTranslations();
      }

      if (event.affectsConfiguration("floating-translation.maxCacheCount")) {
         void translationCache.trim().catch((error) => {
            output.appendLine(
               vscode.l10n.t("Failed to trim translation cache: {error}", {
                  error: formatError(error),
               }),
            );
         });
      }
   });
   const secretChangeSubscription = context.secrets.onDidChange(() => {
      invalidateTranslations();
   });

   context.subscriptions.push(
      output,
      configureCredentialsCommand,
      clearCredentialsCommand,
      clearWorkspaceCacheCommand,
      configurationChangeSubscription,
      secretChangeSubscription,
   );
}

/** 将任意抛出值转换为适合输出通道展示的文本。 */
function formatError(error: unknown): string {
   return error instanceof Error ? (error.stack ?? error.message) : String(error);
}
