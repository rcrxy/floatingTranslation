import * as vscode from "vscode";

/** 仅包装可直接展示的本地诊断。原始异常、响应正文和服务端消息不进入日志。 */
export class TranslationFailure extends Error {}

/** 服务明确拒绝 JSON Schema 输出，允许公共翻译流程降级为直接翻译。 */
export class UnsupportedStructuredOutput extends TranslationFailure {}

export function describeFailure(error: unknown): string {
   return error instanceof TranslationFailure ? error.message : vscode.l10n.t("Unexpected translation error");
}

type Service = "ollama" | "openaiCompatible" | "baidu" | "aliyun";

function field(value: unknown, key: string): unknown {
   return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

function timeoutMessage(): string {
   return vscode.l10n.t("Request timed out. Check service availability and model response time");
}

function networkFailure(error: unknown): TranslationFailure {
   const code = field(field(error, "cause"), "code") ?? field(error, "code");
   if (
      field(error, "name") === "TimeoutError" ||
      code === "ETIMEDOUT" ||
      code === "UND_ERR_CONNECT_TIMEOUT" ||
      code === "UND_ERR_HEADERS_TIMEOUT" ||
      code === "UND_ERR_BODY_TIMEOUT"
   ) {
      return new TranslationFailure(timeoutMessage());
   }
   if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
      return new TranslationFailure(vscode.l10n.t("DNS lookup failed. Check the service hostname"));
   }
   if (typeof code === "string" && /CERT|TLS|SSL/.test(code)) {
      return new TranslationFailure(vscode.l10n.t("TLS connection failed. Check the certificate and proxy"));
   }
   if (code === "ECONNREFUSED") {
      return new TranslationFailure(vscode.l10n.t("Connection refused. Check the service address, port and running status"));
   }
   return new TranslationFailure(vscode.l10n.t("Connection failed. Check the network, proxy and service address"));
}

function failureReason(service: Service, status: number | undefined, code: string, message: string): string {
   const aliyun = service === "aliyun";
   const baidu = service === "baidu";
   if (status === 408 || status === 504 || (aliyun && code === "10001") || (baidu && code === "52001")) return timeoutMessage();
   if (
      status === 401 ||
      (baidu && (code === "52003" || /invalid sign|signature error|签名错误/i.test(message))) ||
      /invalidaccesskey|signaturedoesnotmatch|invalid.api.key|incorrect api key/i.test(message)
   ) {
      return vscode.l10n.t("Authentication failed. Check credentials and the selected credential store");
   }
   if (status === 403) return vscode.l10n.t("Access denied. Check account permissions and service access");
   if ((baidu && code === "54004") || /insufficient.quota|exceeded your current quota|余额不足/i.test(message)) {
      return vscode.l10n.t("Insufficient quota or balance. Check the account limits");
   }
   if (
      status === 429 ||
      (baidu && (code === "54005" || /frequen|频率|超频/i.test(message))) ||
      /rate.limit|throttling|too many requests|频率受限/i.test(message)
   ) {
      return vscode.l10n.t("Rate or quota limit reached. Check usage and request frequency");
   }
   if ((aliyun && code === "10005") || (baidu && code === "58001")) {
      return vscode.l10n.t("Unsupported language pair. Check source and target languages");
   }
   if (status === 413 || (aliyun && code === "10008") || /context.length.exceeded|maximum context length/i.test(message)) {
      return vscode.l10n.t("Input too long. Reduce the text or prompt length");
   }
   if (!aliyun && !baidu) {
      if (/model.{0,160}(not.found|does not exist|unavailable)|no such model|模型不存在/i.test(message)) {
         return vscode.l10n.t("Model unavailable. Check its name, installation and access permissions");
      }
      if (
         /unsupported.(parameter|value)|unknown (field|parameter)|unrecognized request argument|does not support|not supported|不支持/i.test(
            message,
         )
      ) {
         return vscode.l10n.t("Unsupported request option. Check model parameters and thinking mode");
      }
   }
   if (status === 404) return vscode.l10n.t("Resource not found. Check the endpoint path and model identifier");
   if (status === 400 || status === 422 || (aliyun && code === "10004") || (baidu && code === "54000")) {
      return vscode.l10n.t("Request rejected. Check required fields and parameter values");
   }
   if (status && status >= 500) return vscode.l10n.t("Service error. Check server availability and logs");
   return vscode.l10n.t("Translation service rejected the request");
}

/** 只输出 HTTP 状态、数字业务码和匹配到的诊断，避免回显供应商返回的密钥或原文。 */
export function serviceFailure(service: Service, status: number | undefined, detail: unknown): TranslationFailure {
   const rawCode = field(detail, service === "baidu" ? "error_code" : "code");
   const code = typeof rawCode === "number" || typeof rawCode === "string" ? String(rawCode) : "";
   const rawMessage = typeof detail === "string" ? detail : field(detail, service === "baidu" ? "error_msg" : "message");
   const message = [code, typeof rawMessage === "string" ? rawMessage : ""].join(" ").slice(0, 1024);
   if ((service === "ollama" || service === "openaiCompatible") && (status === 400 || status === 422 || !status)) {
      const param = field(detail, "param");
      const reason = typeof rawMessage === "string" ? rawMessage.slice(0, 1024).replace(/[`\x27"]/g, "") : "";
      const unsupported =
         (code === "unsupported_parameter" && param === (service === "ollama" ? "format" : "response_format")) ||
         /\b(?:response_format(?:\s+(?:of type\s+)?json_schema)?|json_schema|structured outputs?)\b\s+(?:(?:is|are)\s+)?(?:not supported|unsupported)\b/i.test(
            reason,
         ) ||
         /\b(?:does not support|unsupported(?: parameter| value)?|unknown (?:field|parameter)|unrecognized request argument supplied)[:\s]+(?:response_format|json_schema|structured outputs?)\b(?!\.\w)/i.test(
            reason,
         ) ||
         (service === "ollama" &&
            /(?:unknown field format\b|cannot unmarshal object into Go struct field [\w.]*format of type string|format (?:is )?not supported)/i.test(
               reason,
            ));
      if (unsupported)
         return new UnsupportedStructuredOutput(vscode.l10n.t("The translation service does not support structured output"));
   }
   const parts: string[] = [];
   if (status) parts.push(`HTTP ${status}`);
   if (/^\d{3,6}$/.test(code) && code !== "200") parts.push(vscode.l10n.t("Service code {code}", { code }));
   // 只允许固定的错误标识及已发送的字段名，绝不直接展示自由文本。
   if (
      /^(InvalidAccessKeyId\.NotFound|SignatureDoesNotMatch|model_not_found|invalid_api_key|unsupported_parameter|insufficient_quota)$/.test(
         code,
      )
   ) {
      parts.push(code);
   }
   const option = message.match(
      /\b(temperature|top_k|top_p|think|thinking|reasoning_effort|enable_thinking|thinking_budget|extra_body|keep_alive)\b/i,
   );
   if ((service === "ollama" || service === "openaiCompatible") && option && (status === 400 || status === 422 || !status)) {
      parts.push(vscode.l10n.t("Check option {option}", { option: option[0].toLowerCase() }));
   }
   parts.push(failureReason(service, status, code, message));
   return new TranslationFailure(parts.join(" · "));
}

export function aliyunFailure(error: unknown): TranslationFailure {
   const status = field(error, "statusCode");
   const code = field(error, "code");
   if (typeof status === "number" || code === "InvalidAccessKeyId.NotFound" || code === "SignatureDoesNotMatch") {
      return serviceFailure("aliyun", typeof status === "number" ? status : undefined, error);
   }
   if (code || field(error, "cause") || field(error, "name") === "TimeoutError") return networkFailure(error);
   return new TranslationFailure(vscode.l10n.t("Alibaba Cloud SDK request failed"));
}

/** 超时覆盖连接和读取响应体。取消仍交给现有任务调度器处理。 */
export async function requestJson<T>(
   service: Exclude<Service, "aliyun">,
   send: typeof fetch,
   url: string,
   init: RequestInit,
   signal: AbortSignal,
   timeoutMs: number,
): Promise<T> {
   signal.throwIfAborted();
   const timeout = AbortSignal.timeout(timeoutMs);
   let response: Response | undefined;
   let body: unknown;
   try {
      response = await send(url, { ...init, signal: AbortSignal.any([signal, timeout]) });
      body = await response.json();
   } catch (error) {
      signal.throwIfAborted();
      if (timeout.aborted) throw new TranslationFailure(timeoutMessage());
      if (response && !response.ok) throw serviceFailure(service, response.status, undefined);
      if (error instanceof SyntaxError) {
         throw new TranslationFailure(vscode.l10n.t("Invalid JSON response. Check the endpoint and proxy"));
      }
      throw networkFailure(error);
   }
   const detail = service === "baidu" ? body : field(body, "error");
   if (!response.ok || (service === "baidu" ? field(body, "error_code") !== undefined : !!detail)) {
      throw serviceFailure(service, response.ok ? undefined : response.status, detail);
   }
   if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new TranslationFailure(vscode.l10n.t("Invalid response structure. Expected a JSON object"));
   }
   return body as T;
}
