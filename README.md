<h1 align="center">Floating Translation</h1>

<p align="center">
    <a href="README.md">简体中文</a> |
    <a href="README.en.md">English</a>
</p>

Floating Translation 在 VS Code 的悬浮窗口（Hover）和参数提示（Signature Help）中追加文档译文，也可以在浏览 IntelliSense 补全列表时自动显示选中项的译文（实验性）。

支持阿里云机器翻译、百度翻译、OpenAI 兼容服务和 Ollama。需要 VS Code `1.125.0` 或更高版本。

## 快速开始

1. 在 VS Code 设置中搜索 `floating-translation.translationTool`，选择翻译服务。
2. 按下方服务说明配置凭据或模型。目标语言默认跟随 VS Code 的显示语言。
3. 将鼠标移到有文档的符号上，等 Hover 出现后按 `Ctrl+Alt+T`。

### 手动翻译 Hover

- **按住辅助键悬停**　在 Windows x64 上，先按住 `Shift`，再将鼠标移到符号上。
- **翻译或刷新**　Hover 可见时，按 `Ctrl+Alt+T` 或快速按两次辅助键（默认 `Shift Shift`）。已有译文时会重新翻译。

### 自动翻译

点击状态栏的翻译图标，勾选需要的功能。三个开关默认关闭，独立生效，重启后保留。悬停在图标上可查看开关状态。

| 状态栏选项 | 触发方式与显示位置 |
| --- | --- |
| 自动翻译 | 悬停查看文档时，自动将译文追加到原生 Hover。 |
| 翻译重载 | 参数提示打开时，翻译当前重载的函数说明和当前参数说明。多重载时可用 ↑ / ↓ 切换。支持 C#、JavaScript、TypeScript 及 JSX、TSX。 |
| 翻译补全项（实验性） | 需要启用编辑器内联建议。在 IntelliSense 列表中选中一项并停留约 300 毫秒，译文会在单独的 Hover 中显示。 |

补全译文可能遮挡列表。原生详情面板保留原文。部分候选项可能没有可用文档，多个匹配项也可能同时显示。

命令面板中的「悬浮翻译：切换自动翻译」只切换 Hover 自动翻译，默认未绑定快捷键。可在键盘快捷方式中搜索 `floatingTranslation.toggleAutoTranslation` 或手动翻译命令 `floatingTranslation.trigger` 来自定义绑定。

> **隐私与费用**　手动刷新或自动翻译未命中缓存时，所选服务会收到待译内容。AI 翻译会将完整待译文档（包括代码块、行内代码和 Markdown）发送给所选 AI 服务，并附带提示词；扩展不会为翻译额外收集或发送光标附近的源代码。远程服务可能记录或留存请求内容，并产生费用。启用前请确认数据共享权限、服务日志和费用。

## 常用设置

| 配置项 | 说明 |
| --- | --- |
| `floating-translation.autoTranslation` | 自动翻译 Hover，默认关闭。 |
| `floating-translation.translateOverloads` | 自动翻译参数提示，默认关闭。 |
| `floating-translation.translateCompletions` | 自动翻译补全项文档（实验性），默认关闭。 |
| `floating-translation.triggerModifier` | Windows 自然 Hover 的翻译辅助键。可选 `ctrl`、`alt`、`shift`、`meta`，默认为 `shift`。 |
| `floating-translation.enableModifierDoubleTap` | 悬浮窗可见时双击辅助键翻译，默认开启。关闭后不影响按住辅助键悬停或 `Ctrl+Alt+T`。 |
| `floating-translation.sourceLanguage` | 待翻译文本的源语言代码。 |
| `floating-translation.targetLanguage` | 译文的目标语言代码。留空时使用 VS Code 当前显示语言。 |
| `floating-translation.translationTool` | 当前使用的翻译服务，可选 `aliyun`、`baidu`、`openaiCompatible` 或 `ollama`。 |
| `floating-translation.translationMode` | 仅控制阿里云、百度等传统翻译服务的内容保护方式。默认 `codeBlocks`。AI 服务忽略此设置。 |
| `floating-translation.credentialStorage` | 凭据存储方式，可选明文设置 `settings` 或加密存储 `secretStorage`。 |
| `floating-translation.prompt` | Ollama 和 OpenAI 兼容服务共用的可选翻译偏好。 |
| `floating-translation.maxCacheCount` | 每个工作区最多缓存的完整文档译文数，默认 `300`，最小值为 `1`。 |

### 传统翻译服务的翻译尺度

以下设置仅影响阿里云、百度等传统翻译服务。默认值为 `codeBlocks`。Ollama 和 OpenAI 兼容服务不使用此设置，会自动选择结构化翻译或直接翻译。

| 设置值 | 设置界面名称 | 发送给翻译服务的内容 | 适用场景与风险 | 百度翻译 |
| --- | --- | --- | --- | --- |
| `fullText` | 全文直译 | 完整文档 Markdown，包括代码 | 上下文最完整，但代码和 Markdown 格式可能被翻译或改写。 | |
| `codeBlocks` | 代码块保护 | 围栏代码块和缩进代码之外的原始 Markdown | 保留块级代码。行内代码、链接和 Markdown 标记仍可能被改写。 | |
| `remotePlaceholders` | 占位符保护（平台回传） | 包含占位符 token 的分段正文 | 保留较完整的句子上下文，但平台可能修改 token，导致恢复失败。 | 不推荐 |
| `localPlaceholders` | 占位符保护（本地隔离） | 占位符之间的自然语言 | token 不离开本地，保护最可靠。句子可能被拆分，翻译上下文会减少。 | 推荐 |

两种占位符模式都保护代码块、行内代码、链接、路径和部分标识符。粗体、斜体、删除线和链接中的文字也会保留原文。列表、标题和引用的格式可能丢失。

## 翻译服务与凭据

- `secretStorage` 选择服务后，在命令面板执行「悬浮翻译：配置凭据」。使用「悬浮翻译：清除凭据」可删除已加密保存的凭据。
- `settings` 直接在用户设置中填写明文凭据，请勿提交到版本控制。
- 切换存储方式不会迁移或删除原有凭据。清除加密凭据不会修改明文设置。

### 阿里云和百度翻译

在 `floating-translation.generalPlatformCredentials` 中配置以下字段。

| 字段 | 说明 |
| --- | --- |
| `QPS` | 阿里云和百度各自每秒启动的请求数上限，同时也是并发上限。默认 `50`，最小值为 `1`。 |
| `aliyunAccessKeyId` | 阿里云 AccessKey ID。凭据存储方式为 `settings` 时读取。 |
| `aliyunAccessKeySecret` | 阿里云 AccessKey Secret。凭据存储方式为 `settings` 时读取。 |
| `baiduAppId` | 百度翻译 App ID。凭据存储方式为 `settings` 时读取。 |
| `baiduAppKey` | 百度翻译密钥。凭据存储方式为 `settings` 时读取。 |

每个平台的 QPS 由同一 VS Code 窗口中的三个翻译功能共享。不同窗口独立计数。

### OpenAI 兼容服务

| 字段 | 说明 |
| --- | --- |
| `floating-translation.openAiCompatibleConfiguration.endpoint` | 完整的 HTTP 或 HTTPS Chat Completions 请求地址。扩展不会自动拼接请求路径。 |
| `floating-translation.openAiCompatibleConfiguration.apiKey` | OpenAI 兼容服务的 API Key。凭据存储方式为 `settings` 时读取。 |
| `floating-translation.openAiCompatibleConfiguration.model` | 目标服务使用的模型标识符，必须与目标服务的模型列表一致。 |

本地和远程服务都需要填写模型名称和 API Key。单次请求超时为 30 秒，每批最多 3 个并发请求，不受上述 QPS 设置限制。

### Ollama

启动 Ollama，选择已安装的模型。无需 API Key。首次翻译可能需要等待模型加载，单次加载或翻译超时为 120 秒。

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `floating-translation.ollamaConfiguration.endpoint` | `http://localhost:11434` | HTTP(S) 基础地址，扩展自动追加 API 路径。 |
| `floating-translation.ollamaConfiguration.model` | `""` | 必填，使用已安装的模型名称，可带标签。 |
| `floating-translation.ollamaConfiguration.contextLength` | `4096` | 上下文窗口大小（`num_ctx`），填写正整数，单位为 token。设为 `null` 使用 Ollama 默认值。增大窗口可能占用更多内存或显存，修改后可能重新加载模型。 |
| `floating-translation.ollamaConfiguration.useMmap` | `null` | 加载模型时是否使用内存映射（`use_mmap`）。`null` 由 Ollama 决定，`true` 启用，`false` 禁用。修改后可能重新加载模型。 |
| `floating-translation.ollamaConfiguration.warmupOnStartup` | `false` | 扩展激活时异步预加载。运行中开启该选项在下次激活时生效。 |
| `floating-translation.ollamaConfiguration.keepAlive` | `false` | 预加载成功或首次实际翻译成功后持续续期。缓存命中不会触发加载或续期。 |

保活会持续占用内存或显存。切换服务、地址或模型，以及关闭扩展时，扩展可能卸载它加载的模型，其他客户端可能需要重新加载。请检查 Ollama 的监听地址、访问权限和模型许可。

### AI 模型参数与提示词

Ollama 和 OpenAI 兼容服务共用 `floating-translation.modelParameters` 和 `floating-translation.prompt`。留空提示词时使用内置翻译要求。自定义内容作为翻译偏好附加，不能覆盖语言要求、安全指令或结构化输出协议。

- `temperature`、`topK`、`topP` 留空时使用服务默认值，`0` 是有效设置。
- `think` 可选 `off`（默认）、`on`、`default`（由服务决定），或指定强度 `minimal`、`low`、`medium`、`high`、`xhigh`、`max`。部分模型可能忽略或拒绝不支持的参数。

结构化翻译会保护围栏代码块、缩进代码块和必要分隔符。行内代码保留在句子中，由模型结合上下文翻译，程序校验译文中的代码内容及出现次数。若服务明确不支持 JSON Schema，扩展会将完整文档交给模型直接翻译。仅含已识别代码或分隔符的文档会跳过翻译。

每份文档只发起一次结构化翻译请求。参数提示会将当前重载和活动参数的说明一起发送，按原字段展示。直接翻译时各字段分别请求，代码和格式由模型保留。结构化响应格式错误、行内代码被改写或译文数量不符时，本次翻译失败，不会写入缓存或自动改用直接翻译。

## 工作区缓存

所有翻译服务均按完整待翻译文档缓存最终译文。同一工作区内，只有完整原文及影响结果的服务和翻译设置一致时才会复用缓存。Hover、参数提示和补全项可复用相同完整文档的译文。关闭自动翻译后，普通悬停仍可显示已有译文。

缓存不写入项目目录，也不额外加密。执行「悬浮翻译：清空工作区缓存」可清除当前工作区的全部译文。

## 常见问题

- **按住辅助键没有反应**　先将鼠标移开，按住辅助键后再悬停。也可以在 Hover 可见时按 `Ctrl+Alt+T`。
- **没有译文**　确认语言服务提供了文档。除传统服务的全文直译模式外，如果内容只有已识别的代码块或受保护的文字，扩展会跳过翻译。
- **翻译失败**　点击通知中的「查看输出」，在「悬浮翻译」通道查看错误码。遇到 404 时请检查服务地址和模型名称。分享日志前请隐藏私有主机名和模型名称。
- **Remote SSH**　请在本地 VS Code 安装扩展。翻译请求从本地发出，`localhost` 指向本地计算机。

## 开发与安装

使用 Node.js 和 npm 在项目根目录运行以下命令。

```shell
npm install
npm run compile
npm run lint
npm test
npm run vsix
```

开发时可用 `npm run watch` 持续编译。Windows 原生辅助键检测需要与目标架构匹配的 Koffi 模块。发布包内置 Windows x64 模块，其他桌面平台可使用快捷键或自动翻译。

在 VS Code 中选择「从 VSIX 安装...」，或使用以下命令安装。

```shell
code --install-extension floating-translation-<version>.vsix
```
