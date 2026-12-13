import * as vscode from "vscode";
import type {
   ConfigurationName,
   CredentialStorage,
   FloatingTranslationConfiguration,
   OllamaConfiguration,
   ModelParameters,
   ThinkingMode,
   TranslationMode,
   TriggerModifier,
} from "../@types/TranslationConfiguration";
import { normalizePositiveInteger } from "./ConcurrentRequestExecutor";
import { createTranslationCacheKey, defaultTranslationCacheCount } from "./TranslationCache";

type CredentialName = "aliyunAccessKeyId" | "aliyunAccessKeySecret" | "baiduAppId" | "baiduAppKey" | "openAiCompatibleApiKey";
type GeneralPlatformCredentialName = Exclude<CredentialName, "openAiCompatibleApiKey">;
interface GeneralPlatformCredentials extends Readonly<Record<GeneralPlatformCredentialName, string>> {
   readonly QPS: number;
}

export const defaultTranslationMode: TranslationMode = "codeBlocks";

const configurationSection = "floating-translation";
const generalPlatformCredentialsSetting = "generalPlatformCredentials";
const openAiCompatibleConfigurationSetting = "openAiCompatibleConfiguration";
// 只有凭据字段需要根据 credentialStorage 在两种存储之间路由。
const credentialNames = new Set<ConfigurationName>([
   "aliyunAccessKeyId",
   "aliyunAccessKeySecret",
   "baiduAppId",
   "baiduAppKey",
   "openAiCompatibleApiKey",
]);
const credentialSecretKeys: Readonly<Record<CredentialName, string>> = {
   aliyunAccessKeyId: "credentials.aliyun.accessKeyId",
   aliyunAccessKeySecret: "credentials.aliyun.accessKeySecret",
   baiduAppId: "credentials.baidu.appId",
   baiduAppKey: "credentials.baidu.appKey",
   openAiCompatibleApiKey: "credentials.openaiCompatible.apiKey",
};
const generalPlatformCredentialNames = new Set<ConfigurationName>([
   "aliyunAccessKeyId",
   "aliyunAccessKeySecret",
   "baiduAppId",
   "baiduAppKey",
]);
const openAiCompatibleKeys: Partial<Record<ConfigurationName, string>> = {
   openAiCompatibleEndpoint: "endpoint",
   openAiCompatibleApiKey: "apiKey",
   openAiCompatibleModel: "model",
};

function settingPath(name: ConfigurationName): string {
   const key = openAiCompatibleKeys[name];
   return key ? `${openAiCompatibleConfigurationSetting}.${key}` : name;
}

const defaultGeneralPlatformCredentials: GeneralPlatformCredentials = {
   QPS: 50,
   aliyunAccessKeyId: "",
   aliyunAccessKeySecret: "",
   baiduAppId: "",
   baiduAppKey: "",
};
// 代码侧默认值与 package.json 保持一致，确保配置清单异常时仍有确定行为。
const defaultValues: FloatingTranslationConfiguration = {
   translationTool: "aliyun",
   translationMode: defaultTranslationMode,
   credentialStorage: "settings",
   aliyunAccessKeyId: "",
   aliyunAccessKeySecret: "",
   baiduAppId: "",
   baiduAppKey: "",
   QPS: 50,
   openAiCompatibleEndpoint: "",
   openAiCompatibleApiKey: "",
   openAiCompatibleModel: "",
   sourceLanguage: "auto",
   targetLanguage: "",
};

/**
 * 统一管理扩展配置，并隔离普通设置与 SecretStorage 的差异。
 * 调用方不需要知道凭据当前存放在哪一种存储中。
 */
export class ConfigTool {
   /** 使用扩展专属的加密存储创建配置工具。 */
   public constructor(private readonly secretStorage: vscode.SecretStorage) {}

   /** 读取一次翻译所需的全部配置，返回同一时刻可消费的配置快照。 */
   public async getAll(): Promise<FloatingTranslationConfiguration> {
      const QPS = this.getGeneralPlatformCredentials().QPS;
      const [
         translationTool,
         translationMode,
         credentialStorage,
         aliyunAccessKeyId,
         aliyunAccessKeySecret,
         baiduAppId,
         baiduAppKey,
         openAiCompatibleEndpoint,
         openAiCompatibleApiKey,
         openAiCompatibleModel,
         sourceLanguage,
         targetLanguage,
      ] = await this.many([
         "translationTool",
         "translationMode",
         "credentialStorage",
         "aliyunAccessKeyId",
         "aliyunAccessKeySecret",
         "baiduAppId",
         "baiduAppKey",
         "openAiCompatibleEndpoint",
         "openAiCompatibleApiKey",
         "openAiCompatibleModel",
         "sourceLanguage",
         "targetLanguage",
      ]);

      return {
         translationTool,
         translationMode: normalizeTranslationMode(translationMode),
         credentialStorage: credentialStorage === "secretStorage" ? "secretStorage" : "settings",
         aliyunAccessKeyId,
         aliyunAccessKeySecret,
         baiduAppId,
         baiduAppKey,
         QPS,
         openAiCompatibleEndpoint,
         openAiCompatibleApiKey,
         openAiCompatibleModel,
         sourceLanguage,
         targetLanguage,
      };
   }

   public getCacheKey(contentKey: string, translationMode: TranslationMode): string {
      const translationTool = this.getSelect("translationTool");
      const context = {
         contentKey,
         translationTool,
         translationMode,
         sourceLanguage: this.getSelect("sourceLanguage") || "auto",
         targetLanguage: this.getSelect("targetLanguage") || vscode.env.language,
      };
      if (translationTool === "ollama") {
         const { endpoint, model } = this.getOllamaConfiguration();
         return createTranslationCacheKey({
            ...context,
            endpoint,
            model,
            ...this.getModelConfiguration(translationMode),
         });
      }
      if (translationTool === "openaiCompatible") {
         return createTranslationCacheKey({
            ...context,
            endpoint: this.getSelect("openAiCompatibleEndpoint"),
            model: this.getSelect("openAiCompatibleModel"),
            ...this.getModelConfiguration(translationMode),
         });
      }
      return createTranslationCacheKey(context);
   }

   /** 直接读取普通用户设置，不对凭据字段执行存储路由。 */
   public getSelect(name: ConfigurationName): string {
      if (generalPlatformCredentialNames.has(name)) {
         return this.getGeneralPlatformCredentials()[name as GeneralPlatformCredentialName];
      }

      const value = vscode.workspace.getConfiguration(configurationSection).get<unknown>(settingPath(name));
      return typeof value === "string" ? value.trim() : defaultValues[name];
   }

   /** 两个 AI 服务共用翻译偏好，连接信息与模型生命周期单独读取。 */
   public getModelConfiguration(mode: TranslationMode): { customPrompt: string; parameters: ModelParameters } {
      const settings = vscode.workspace.getConfiguration("floating-translation.modelParameters");
      const prompt = vscode.workspace.getConfiguration("floating-translation.prompts").get<unknown>(mode);
      const number = (key: string) => {
         const value = settings.get<unknown>(key);
         return typeof value === "number" && Number.isFinite(value) ? value : undefined;
      };
      return {
         customPrompt: typeof prompt === "string" ? prompt.trim() : "",
         parameters: {
            sampling: { temperature: number("temperature"), top_k: number("topK"), top_p: number("topP") },
            think: normalizeThinkingMode(settings.get("think")),
         },
      };
   }

   public getOllamaConfiguration(): OllamaConfiguration {
      const settings = vscode.workspace.getConfiguration("floating-translation.ollamaConfiguration");
      const text = (key: string, fallback = "") => {
         const value = settings.get<unknown>(key);
         return typeof value === "string" ? value.trim() : fallback;
      };
      return {
         endpoint: text("endpoint", "http://localhost:11434"),
         model: text("model"),
         warmupOnStartup: settings.get("warmupOnStartup") === true,
         keepAlive: settings.get("keepAlive") === true,
      };
   }

   /** 读取当前工作区的缓存容量，并将无效值回退到默认值。 */
   public getMaxCacheCount(): number {
      const value = vscode.workspace
         .getConfiguration(configurationSection)
         .get<unknown>("maxCacheCount", defaultTranslationCacheCount);

      return normalizePositiveInteger(value, defaultTranslationCacheCount);
   }

   /** 辅助键只控制 Hover 的触发方式，不加入服务配置和缓存键。 */
   public getTriggerModifier(): TriggerModifier {
      const modifier = vscode.workspace.getConfiguration(configurationSection).get<unknown>("triggerModifier");
      switch (modifier) {
         case "ctrl":
         case "alt":
         case "meta":
            return modifier;
         default:
            return "shift";
      }
   }

   /** 并行读取多个配置项；凭据会自动从当前选中的存储读取。 */
   public async many(names: readonly ConfigurationName[]): Promise<string[]> {
      return Promise.all(names.map((name) => this.get(name)));
   }

   /** 按当前存储模式写入配置，两种存储中的凭据互不修改。 */
   public async set(name: ConfigurationName, value: string): Promise<void> {
      const normalizedValue = value.trim();

      if (credentialNames.has(name) && this.getCredentialStorage() === "secretStorage") {
         const secretKey = credentialSecretKeys[name as CredentialName];

         if (normalizedValue) {
            await this.secretStorage.store(secretKey, normalizedValue);
         } else {
            await this.secretStorage.delete(secretKey);
         }

         return;
      }

      await this.updateSetting(name, normalizedValue);
   }

   /** 清除指定平台存放在加密存储中的凭据。 */
   public async clearCredentials(translationTool: "aliyun" | "baidu" | "openaiCompatible"): Promise<void> {
      const names: readonly CredentialName[] =
         translationTool === "aliyun"
            ? ["aliyunAccessKeyId", "aliyunAccessKeySecret"]
            : translationTool === "baidu"
              ? ["baiduAppId", "baiduAppKey"]
              : ["openAiCompatibleApiKey"];

      await Promise.all(names.map((name) => this.secretStorage.delete(credentialSecretKeys[name])));
   }

   /** 清除所有平台存放在加密存储中的凭据。 */
   public async clearAllCredentials(): Promise<void> {
      const names = [...credentialNames] as CredentialName[];

      await Promise.all(names.map((name) => this.secretStorage.delete(credentialSecretKeys[name])));
   }

   /** 根据配置项类型和当前存储模式选择实际读取位置。 */
   private async get(name: ConfigurationName): Promise<string> {
      if (credentialNames.has(name) && this.getCredentialStorage() === "secretStorage") {
         return (await this.secretStorage.get(credentialSecretKeys[name as CredentialName]))?.trim() ?? "";
      }

      return this.getSelect(name);
   }

   /** 将未知或无效的存储模式安全回退为默认的明文设置。 */
   private getCredentialStorage(): CredentialStorage {
      return this.getSelect("credentialStorage") === "secretStorage" ? "secretStorage" : "settings";
   }

   /** 从聚合设置中读取常规翻译平台凭据，并将无效字段回退为空字符串。 */
   private getGeneralPlatformCredentials(): GeneralPlatformCredentials {
      const configuredCredentials = vscode.workspace
         .getConfiguration(configurationSection)
         .get<Partial<Record<keyof GeneralPlatformCredentials, unknown>>>(generalPlatformCredentialsSetting, {});

      return {
         QPS: normalizePositiveInteger(configuredCredentials.QPS, defaultGeneralPlatformCredentials.QPS),
         aliyunAccessKeyId: getCredentialValue("aliyunAccessKeyId"),
         aliyunAccessKeySecret: getCredentialValue("aliyunAccessKeySecret"),
         baiduAppId: getCredentialValue("baiduAppId"),
         baiduAppKey: getCredentialValue("baiduAppKey"),
      };

      function getCredentialValue(name: GeneralPlatformCredentialName): string {
         const value = configuredCredentials[name] ?? defaultGeneralPlatformCredentials[name];
         return typeof value === "string" ? value.trim() : "";
      }
   }

   /** 所有普通设置统一写入用户级配置，避免凭据落入工作区文件。 */
   private async updateSetting(name: ConfigurationName, value: string): Promise<void> {
      if (generalPlatformCredentialNames.has(name)) {
         await this.updateGeneralPlatformCredentials({
            ...this.getGeneralPlatformCredentials(),
            [name]: value,
         });
         return;
      }

      await vscode.workspace
         .getConfiguration(configurationSection)
         .update(settingPath(name), value, vscode.ConfigurationTarget.Global);
   }

   /** 将完整的常规平台凭据对象写入用户级设置。 */
   private async updateGeneralPlatformCredentials(credentials: GeneralPlatformCredentials): Promise<void> {
      await vscode.workspace
         .getConfiguration(configurationSection)
         .update(generalPlatformCredentialsSetting, credentials, vscode.ConfigurationTarget.Global);
   }
}

function normalizeThinkingMode(value: unknown): ThinkingMode {
   switch (value) {
      case "on":
      case "low":
      case "medium":
      case "high":
      case "default":
      case "minimal":
      case "xhigh":
      case "max":
         return value;
      default:
         return "off";
   }
}

/** 未识别的翻译尺度沿用扩展清单中的默认模式。 */
export function normalizeTranslationMode(value: string): TranslationMode {
   switch (value) {
      case "fullText":
      case "codeBlocks":
      case "remotePlaceholders":
      case "localPlaceholders":
         return value;
      default:
         return defaultTranslationMode;
   }
}
