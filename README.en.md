<h1 align="center">Floating Translation</h1>

<p align="center">
    <a href="README.md">简体中文</a> |
    <a href="README.en.md">English</a>
</p>

Floating Translation adds translated documentation to VS Code Hovers and Signature Help. It can also show translations while you browse IntelliSense suggestions (experimental).

Supports Alibaba Cloud Machine Translation, Baidu Translate, OpenAI-compatible services, and Ollama. Requires VS Code `1.125.0` or later.

## Quick start

1. Search for `floating-translation.translationTool` in VS Code settings and choose a service.
2. Configure credentials or a model as described below. The target language defaults to the VS Code display language.
3. Hover over a documented symbol and press `Ctrl+Alt+T` when the Hover appears.

### Translate a Hover manually

- **Hold a modifier.** On Windows x64, hold `Shift` before moving the pointer over a symbol.
- **Translate or refresh.** With the Hover visible, press `Ctrl+Alt+T` or tap the modifier twice (default `Shift Shift`). If a translation is already visible, this requests a fresh one.

### Automatic translation

Click the translation icon in the status bar to select features. All three options are independent, off by default, and saved across restarts. Hover over the icon to check their status.

| Status bar option | When and where translations appear |
| --- | --- |
| Auto translation | Hover over a symbol to see the translation below the original documentation in the native Hover. |
| Translate overloads | Signature Help shows translations for the current overload and active parameter. Use ↑ / ↓ to switch overloads. Supports C#, JavaScript, TypeScript, JSX, and TSX. |
| Translate completions (Experimental) | Requires inline suggestions. Pause on an IntelliSense item for about 300 ms to see the translation in a separate Hover. |

The translation Hover can overlap the suggestion list. The native details pane keeps the original documentation. Some items may lack documentation, and multiple matches may appear together.

The `floatingTranslation.toggleAutoTranslation` command only toggles automatic Hover translation and has no default shortcut. Search for it or the manual translation command `floatingTranslation.trigger` in Keyboard Shortcuts to assign a key binding.

> **Privacy and costs.** Manual refreshes and automatic translations on cache misses send content to the selected service. AI translation sends the complete document, including code blocks, inline code, and Markdown, with the prompt to the selected AI service. The extension does not collect or send surrounding source code for translation. Remote services may log or retain request content and charge for usage. Check data sharing permissions, service logging, and fees before enabling a service.

## Common settings

| Setting | Description |
| --- | --- |
| `floating-translation.autoTranslation` | Automatically translate Hovers. Off by default. |
| `floating-translation.translateOverloads` | Automatically translate parameter hints. Off by default. |
| `floating-translation.translateCompletions` | Automatically translate completion documentation (experimental). Off by default. |
| `floating-translation.triggerModifier` | Modifier for natural Hovers on Windows. Options are `ctrl`, `alt`, `shift`, and `meta`. The default is `shift`. |
| `floating-translation.enableModifierDoubleTap` | Enable double-tap translation while a Hover is visible (default `true`). Hold-to-translate and `Ctrl+Alt+T` are unaffected. |
| `floating-translation.sourceLanguage` | The source language code of the text to translate. |
| `floating-translation.targetLanguage` | The target language code for translations. When empty, the current VS Code display language is used. |
| `floating-translation.translationTool` | The translation service currently in use: `aliyun`, `baidu`, `openaiCompatible`, or `ollama`. |
| `floating-translation.translationMode` | Content protection for traditional services such as Alibaba Cloud and Baidu only. Defaults to `codeBlocks`. AI services ignore this setting. |
| `floating-translation.credentialStorage` | The credential storage method: plain-text settings (`settings`) or encrypted storage (`secretStorage`). |
| `floating-translation.prompt` | Optional shared translation preference for Ollama and OpenAI-compatible services. |
| `floating-translation.maxCacheCount` | Maximum complete-document translations per workspace. Defaults to `300`, minimum `1`. |

### Translation modes for traditional services

These modes affect traditional translation services such as Alibaba Cloud and Baidu only. The default is `codeBlocks`. Ollama and OpenAI-compatible services ignore this setting and automatically choose structured or direct translation.

| Setting value | Settings UI label | Content sent to the translation service | Use cases and risks | Baidu Translate |
| --- | --- | --- | --- | --- |
| `fullText` | Translate full text | Full document Markdown, including code | Provides the most context, but code and Markdown formatting may be translated or rewritten. | |
| `codeBlocks` | Protect code blocks | Original Markdown except fenced and indented code blocks | Preserves block-level code. Inline code, links, and Markdown syntax may still be rewritten. | |
| `remotePlaceholders` | Protect placeholders (service round-trip) | Segmented text containing placeholder tokens | Preserves more sentence context, but the service may modify tokens and prevent successful restoration. | Not recommended |
| `localPlaceholders` | Protect placeholders (local isolation) | Natural language between placeholders | Tokens never leave the local machine, providing the strongest protection, but splitting sentences may reduce context. | Recommended |

Both placeholder modes protect code blocks, inline code, links, paths, and some identifiers. Text inside bold, italics, strikethrough, or links remains untranslated. Lists, headings, and block quotes may lose their formatting.

## Services and credentials

- For `secretStorage`, select a service and run `Floating Translation: Configure Credentials` in the Command Palette. Use `Floating Translation: Clear Credentials` to remove encrypted credentials.
- For `settings`, enter credentials in plain text in user settings. Keep them out of version control.
- Changing storage methods leaves existing credentials in place. Clearing encrypted credentials leaves plain-text settings untouched.

### Alibaba Cloud and Baidu Translate

Configure these fields under `floating-translation.generalPlatformCredentials`.

| Field | Description |
| --- | --- |
| `QPS` | Per-service limit on request starts per second and concurrent requests for Alibaba Cloud and Baidu. Defaults to `50`, minimum `1`. |
| `aliyunAccessKeyId` | The Alibaba Cloud AccessKey ID. Read when credential storage is `settings`. |
| `aliyunAccessKeySecret` | The Alibaba Cloud AccessKey Secret. Read when credential storage is `settings`. |
| `baiduAppId` | The Baidu Translate App ID. Read when credential storage is `settings`. |
| `baiduAppKey` | The Baidu Translate secret key. Read when credential storage is `settings`. |

All three features share each service’s QPS limit within a VS Code window. Separate windows count requests independently.

### OpenAI-compatible services

| Field | Description |
| --- | --- |
| `floating-translation.openAiCompatibleConfiguration.endpoint` | The complete HTTP or HTTPS Chat Completions URL. The extension does not append a request path automatically. |
| `floating-translation.openAiCompatibleConfiguration.apiKey` | The API key for the OpenAI-compatible service. Read when credential storage is `settings`. |
| `floating-translation.openAiCompatibleConfiguration.model` | The model identifier used by the target service. It must match the service's model list. |

Both local and remote endpoints require a model name and an API key. Each request times out after 30 seconds. Each batch allows up to three concurrent requests, independent of the QPS setting above.

### Ollama

Start Ollama and select an installed model. No API key is required. The first translation may need to wait for the model to load. Each load or translation times out after 120 seconds.

| Setting | Default | Description |
| --- | --- | --- |
| `floating-translation.ollamaConfiguration.endpoint` | `http://localhost:11434` | HTTP(S) base URL. The extension appends the API paths. |
| `floating-translation.ollamaConfiguration.model` | `""` | Required installed model name, optionally including a tag. |
| `floating-translation.ollamaConfiguration.contextLength` | `4096` | Context window size (`num_ctx`) in tokens. Enter a positive integer or set to `null` for the Ollama default. Larger windows may require more RAM or VRAM. Changing this setting may reload the model. |
| `floating-translation.ollamaConfiguration.useMmap` | `null` | Use memory mapping when loading the model (`use_mmap`). Set to `null` to let Ollama decide, `true` to enable, or `false` to disable. Changing this setting may reload the model. |
| `floating-translation.ollamaConfiguration.warmupOnStartup` | `false` | Preload asynchronously on activation. Enabling this takes effect on the next activation. |
| `floating-translation.ollamaConfiguration.keepAlive` | `false` | Renew after warmup or the first successful translation. Cache hits trigger neither loading nor renewal. |

Keeping a model loaded consumes RAM or VRAM. Switching services, endpoints, or models, or deactivating the extension may unload a model the extension loaded. Other clients may need to reload it. Check the Ollama listening address, access permissions, and model license.

### AI model settings and prompts

Ollama and OpenAI-compatible services share `floating-translation.modelParameters` and `floating-translation.prompt`. Leave the prompt blank to use the built-in translation instructions. Custom text is added as a translation preference and cannot override language requirements, safety instructions, or the structured-output protocol.

- Leave `temperature`, `topK`, and `topP` blank to use service defaults. An explicit `0` is sent as configured.
- Set `think` to `off` (default), `on`, `default` (service decides), or an effort level of `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Models may ignore or reject unsupported parameters.

Structured translation protects fenced code blocks, indented code blocks, and required separators. Inline code remains in its sentence so the model can translate with context. The extension validates inline-code content and occurrence counts in the result. If a service explicitly rejects JSON Schema, the extension sends the complete document for direct translation. Documents containing only recognized code or separators are skipped.

The extension sends one structured request per document. Signature Help groups the current overload and active parameter, then maps translations back to their original fields. Direct translation sends each field separately and relies on the model to retain formatting. Malformed output, changed inline code or an incorrect translation count fails the structured request without caching or retrying in direct mode.

## Workspace cache

All services cache final translations by complete document. A cached result is reused in the same workspace when the complete source text and settings that affect translation match. Hovers, parameter hints, and completions can reuse the translation of the same complete document. Ordinary Hovers still show cached translations when automatic translation is off.

The cache is stored outside the project directory without additional encryption. Run `Floating Translation: Clear Workspace Cache` to remove all cached translations for the current workspace.

## Troubleshooting

- **The modifier has no effect.** Move the pointer away, hold the modifier, and hover again. You can also press `Ctrl+Alt+T` while the Hover is visible.
- **No translation appears.** Check that the language service provides documentation. Except in traditional full-text mode, the extension skips content consisting entirely of recognized code blocks or protected text.
- **Translation failed.** Select **Show Output** in the notification and check the error code in the **Floating Translation** channel. For a 404, check the endpoint and model name. Redact private hostnames and model names before sharing logs.
- **Remote SSH.** Install the extension in local VS Code. Requests originate on your local computer, so `localhost` refers to that computer.

## Development and installation

Run these commands from the project root with Node.js and npm.

```shell
npm install
npm run compile
npm run lint
npm test
npm run vsix
```

Use `npm run watch` for continuous compilation. Native Windows modifier detection requires a Koffi module matching the target architecture. The release package includes the Windows x64 module. Other desktop platforms can use keyboard shortcuts or automatic translation.

Select **Install from VSIX...** in VS Code or run the following command.

```shell
code --install-extension floating-translation-<version>.vsix
```
