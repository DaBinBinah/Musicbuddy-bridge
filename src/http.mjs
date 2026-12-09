import { randomUUID } from "node:crypto"
import { CLIENT_VERSION, PROVIDER_API, PROVIDER_NAME, PROVIDER_ORIGIN, PROVIDER_WEBSITE } from "./manifest.mjs"

export const ENDPOINTS = Object.freeze({
  chat: "/api/agui/chat",
  models: "/api/agui/models",
  sessionCreate: "/api/agui/sessions/create",
  sessionBootstrap: "/api/session/bootstrap",
  generationStatus: "/api/agui/generation-status",
  audioContent: "/api/asset/audioContent",
  pointsCurrent: "/api/points/current",
  pointsExpirations: "/api/points/upcoming-expirations",
  productsList: "/api/products/list",
  userInfo: "/user/info",
})

export const ERROR_TEXT = Object.freeze({
  signInMissing: `${PROVIDER_NAME} 未登录，请先登录`,
  signInExpired: `${PROVIDER_NAME} 登录已失效，请重新登录`,
  creditsExhausted: `${PROVIDER_NAME} 积分不足`,
  sessionMissing: `${PROVIDER_NAME} 会话不存在或已过期`,
  invalidRequest: `${PROVIDER_NAME} 请求参数不正确`,
  upstreamFailed: `${PROVIDER_NAME} 上游返回错误`,
  networkFailed: `${PROVIDER_NAME} 网络连接失败`,
  streamInterrupted: `${PROVIDER_NAME} 流式响应中断，没有收到结束标记`,
  streamIdleTimeout: `${PROVIDER_NAME} 流式响应空闲超时`,
  streamMalformed: `${PROVIDER_NAME} 流式响应无法解析`,
  emptyMessages: `${PROVIDER_NAME} 没有可发送的消息`,
  textOnlyAttachments: `${PROVIDER_NAME} 当前渠道只支持文本，附件不会传给上游`,
  catalogEmpty: `${PROVIDER_NAME} 模型目录为空`,
  cancelled: "请求已取消",
  sessionCreateFailed: `${PROVIDER_NAME} 会话创建失败`,
  gatewayTimeout: `${PROVIDER_NAME} 网关路由超时`,
  unsupportedEndpoint: `${PROVIDER_NAME} 只支持 /chat/completions 与 /audio/speech`,
  audioModelRequired: `${PROVIDER_NAME} 只接受音频模型 tme-standard、mureka_9.5、mureka_8`,
  audioAutoConfirmRequired: `${PROVIDER_NAME} 作曲会消耗账号积分并自动确认费用；请先在插件选项中开启 audio_auto_confirm（独立代理请设置 MUSICBUDDY_AUDIO_AUTO_CONFIRM=1）后再调用 /v1/audio/speech`,
  audioInputMissing: `${PROVIDER_NAME} 没有可生成歌曲的文本`,
  audioQuoteMissing: `${PROVIDER_NAME} 没有返回歌曲生成报价`,
  audioTaskMissing: `${PROVIDER_NAME} 没有返回歌曲生成任务`,
  audioMissing: `${PROVIDER_NAME} 任务已完成，但没有可下载的音频`,
  audioEmpty: `${PROVIDER_NAME} 音频内容为空`,
  browserMissing: "没有找到 Chromium 内核浏览器，请先安装 Chrome、Edge 或其它 Chromium 浏览器",
  loginTimeout: "登录超时：未在规定时间内完成登录",
  accountUnnamed: `没有读到 ${PROVIDER_NAME} 账号信息，请确认已完成手机号绑定与内测资格开通`,
})

const SIGN_IN_CODES = new Set(["090001", "100010", "100007", "040003"])
const INVALID_CODE = "010001"
const SESSION_MISSING_CODE = "unknown_session"
const GATEWAY_TIMEOUT_CODE = "090037"
const RUN_IN_PROGRESS_CODE = "run_in_progress"
const CREDITS_PATTERN = /积分不足|额度不足|余额不足|points|insufficient/i

export function sanitizeText(text, max = 400) {
  const cleaned = String(text ?? "")
    .replace(/eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, "[token]")
    .replace(/\s+/g, " ")
    .trim()
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned
}

export function parseJsonText(text) {
  try {
    const value = JSON.parse(String(text ?? ""))
    return value && typeof value === "object" ? value : null
  } catch {
    return null
  }
}

export function isSuccessEnvelope(payload) {
  if (!payload || typeof payload !== "object") return false
  if (typeof payload.ok === "boolean") return payload.ok === true
  if (payload.code === undefined || payload.code === null) return true
  return String(payload.code) === "0"
}

export function upstreamError(status, message, extra = {}) {
  return Object.assign(new Error(message), { status }, extra)
}

export function failureFromPayload(payload, httpStatus) {
  const code = String(payload?.code ?? payload?.error?.type ?? "").trim()
  const upstreamMessage = String(payload?.error?.message ?? payload?.message ?? payload?.msg ?? "").trim()
  if (httpStatus === 401 || SIGN_IN_CODES.has(code)) {
    return upstreamError(401, ERROR_TEXT.signInExpired, { code, signIn: "expired" })
  }
  if (httpStatus === 409 || code === RUN_IN_PROGRESS_CODE) {
    return upstreamError(409, sanitizeText(upstreamMessage) || "当前会话正在生成中", { code: code || RUN_IN_PROGRESS_CODE, runInProgress: true })
  }
  if (code === INVALID_CODE) return upstreamError(400, ERROR_TEXT.invalidRequest, { code })
  if (code === SESSION_MISSING_CODE) return upstreamError(404, ERROR_TEXT.sessionMissing, { code, sessionMissing: true })
  if (code === GATEWAY_TIMEOUT_CODE) return upstreamError(503, ERROR_TEXT.gatewayTimeout, { code, gatewayTimeout: true })
  if (CREDITS_PATTERN.test(upstreamMessage)) return upstreamError(402, ERROR_TEXT.creditsExhausted, { code, signIn: "kept" })
  const message = sanitizeText(upstreamMessage) || ERROR_TEXT.upstreamFailed
  if (httpStatus === 429 || httpStatus >= 500) return upstreamError(httpStatus, message, { code })
  if (httpStatus >= 400) return upstreamError(httpStatus, message, { code })
  return upstreamError(502, message, { code })
}

export function jsonResponse(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

export function errorResponse(status, message, { type = "upstream_error", code = "", signIn = "" } = {}) {
  const headers = signIn ? { "x-magpie-sign-in": signIn } : {}
  return jsonResponse({ error: { message: sanitizeText(message), type, code, status } }, status, headers)
}

export function responseForError(error) {
  const status = Number(error?.status) || 502
  const type = status === 401
    ? "authentication_error"
    : status === 400 || status === 404
      ? "invalid_request_error"
      : "upstream_error"
  return errorResponse(status, error?.message ?? error, { type, code: error?.code ?? "", signIn: error?.signIn ?? "" })
}

export function requestHeaders(token, accept = "application/json") {
  const headers = {
    "content-type": "application/json",
    "tme-header-herf": `${PROVIDER_WEBSITE.replace(/\/+$/, "")}/app`,
    "tme-header-trace": randomUUID().replace(/-/g, ""),
    "tme-source-platform": "10",
    "x-musicbuddy-client-version": CLIENT_VERSION,
    origin: PROVIDER_ORIGIN,
    referer: `${PROVIDER_WEBSITE.replace(/\/+$/, "")}/app`,
    accept,
  }
  if (token) headers["tme-header-token"] = token
  return headers
}

export function buildUrl(path, query) {
  const url = path.startsWith("http") ? new URL(path) : new URL(PROVIDER_API + path)
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, String(value))
  return url.toString()
}

async function callFetch(url, init, fetchImpl) {
  try {
    return await fetchImpl(url, init)
  } catch (error) {
    if (error?.name === "AbortError") throw error
    throw upstreamError(502, `${ERROR_TEXT.networkFailed}：${sanitizeText(error?.message ?? error)}`, { code: "network_error" })
  }
}

export async function requestJson(path, { token = "", method = "GET", body, query, signal, fetchImpl = fetch, accept = "application/json" } = {}) {
  const response = await callFetch(buildUrl(path, query), {
    method,
    headers: requestHeaders(token, accept),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal,
  }, fetchImpl)
  const raw = await response.text()
  const payload = parseJsonText(raw)
  if (!payload) throw upstreamError(response.ok ? 502 : response.status, ERROR_TEXT.upstreamFailed, { code: "invalid_body" })
  if (!response.ok || !isSuccessEnvelope(payload)) throw failureFromPayload(payload, response.status)
  return payload
}

export async function requestStream(path, { token = "", body, signal, fetchImpl = fetch } = {}) {
  return callFetch(buildUrl(path), {
    method: "POST",
    headers: requestHeaders(token, "text/event-stream"),
    body: JSON.stringify(body),
    signal,
  }, fetchImpl)
}

export async function requestBinaryStream(url, { headers, signal, fetchImpl = fetch } = {}) {
  const response = await callFetch(url, { method: "GET", headers, signal }, fetchImpl)
  if (response.ok) return response
  const payload = parseJsonText(await response.text())
  if (payload) throw failureFromPayload(payload, response.status)
  throw upstreamError(response.status, ERROR_TEXT.upstreamFailed, { code: "invalid_body" })
}
