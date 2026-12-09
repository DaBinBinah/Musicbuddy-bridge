import { handleAudioSpeech } from "./audio.mjs"
import { browserLogin, parseCredential, startWechatQrLogin, verifyManualToken } from "./auth.mjs"
import { handleChatCompletion } from "./client.mjs"
import { errorResponse, ERROR_TEXT, parseJsonText, responseForError, sanitizeText } from "./http.mjs"
import {
  AUDIO_AUTO_CONFIRM_OPTION_KEY,
  MAX_CONCURRENCY,
  PLUGIN_ICON,
  PROVIDER_API,
  PROVIDER_ID,
  PROVIDER_LOGIN_URL,
  PROVIDER_NAME,
  PROVIDER_OPTIONS,
  PROVIDER_WEBSITE,
  TOOL_BRIDGE_OPTION_KEY,
} from "./manifest.mjs"
import { catalogFor, SDK, staticCatalog } from "./models.mjs"
import { ensureDailyLogin, readUsage } from "./quota.mjs"

async function currentAuth(getAuth) {
  try {
    return await getAuth()
  } catch {
    return null
  }
}

export function forwardAbortSignal(sourceSignal, controller) {
  if (typeof sourceSignal?.addEventListener === "function") {
    if (sourceSignal.aborted) {
      controller.abort()
      return
    }
    sourceSignal.addEventListener("abort", () => controller.abort(), { once: true })
    return
  }
  if (sourceSignal?.aborted === true) controller.abort()
}

export function createMusicbuddyProviderHooks(input = {}, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch
  const toolBridgeEnabled = () => {
    if (typeof options.toolBridge === "function") return Boolean(options.toolBridge())
    if (typeof options.toolBridge === "boolean") return options.toolBridge
    try {
      return Boolean(input?.magpie?.option?.(PROVIDER_ID, TOOL_BRIDGE_OPTION_KEY))
    } catch {
      return false
    }
  }
  const audioAutoConfirmEnabled = () => {
    if (typeof options.audioAutoConfirm === "function") return Boolean(options.audioAutoConfirm())
    if (typeof options.audioAutoConfirm === "boolean") return options.audioAutoConfirm
    try {
      return Boolean(input?.magpie?.option?.(PROVIDER_ID, AUDIO_AUTO_CONFIRM_OPTION_KEY))
    } catch {
      return false
    }
  }

  const auth = {
    provider: PROVIDER_ID,
    ...(PLUGIN_ICON ? { icon: PLUGIN_ICON } : {}),
    maxConcurrency: MAX_CONCURRENCY,
    keepAlive: false,
    options: PROVIDER_OPTIONS,

    methods: [
      {
        type: "oauth",
        label: "微信扫码登录",
        labels: { en: "WeChat QR sign-in" },
        async authorize(_inputs, authOptions = {}) {
          const controller = new AbortController()
          forwardAbortSignal(authOptions?.signal, controller)
          const flow = await startWechatQrLogin({ signal: controller.signal, fetchImpl })
          const pending = flow.wait()
          return {
            url: flow.url,
            method: "auto",
            close: () => {
              controller.abort()
              flow.close()
            },
            instructions: `已在本地打开微信扫码页面：请用微信扫码并确认登录 ${PROVIDER_NAME}，成功后会自动完成。`,
            callback(_code, cbOptions) {
              forwardAbortSignal(cbOptions?.signal ?? cbOptions, controller)
              return pending
            },
          }
        },
      },
      {
        type: "oauth",
        label: "浏览器登录（QQ/微信/手机）",
        labels: { en: "Browser sign-in" },
        async authorize() {
          const controller = new AbortController()
          const pending = browserLogin({ signal: controller.signal, fetchImpl })
          return {
            url: PROVIDER_LOGIN_URL,
            opened: true,
            method: "auto",
            close: () => controller.abort(),
            instructions: `已打开 ${PROVIDER_NAME} 登录页：用 QQ、微信或手机号登录。成功后窗口会自动关闭，无需手动复制。`,
            callback(_code, cbOptions) {
              forwardAbortSignal(cbOptions?.signal ?? cbOptions, controller)
              return pending
            },
          }
        },
      },
      {
        type: "api",
        label: "手动粘贴 Token",
        labels: { en: "Paste token" },
        placeholder: "粘贴 musicBuddyHeaderToken（从 musicbuddy.cn localStorage 复制）",
        prompts: [
          {
            type: "text",
            key: "token",
            message: "粘贴 musicBuddyHeaderToken（在 musicbuddy.cn 登录后从 localStorage 复制）",
            placeholder: "eyJhbGciOi...",
          },
        ],
        async authorize(inputs = {}) {
          const raw = inputs?.token ?? inputs?.key ?? inputs?.apiKey ?? ""
          return verifyManualToken(raw, { fetchImpl })
        },
      },
    ],

    async refresh() {
      return undefined
    },

    async loader(getAuth) {
      const { token } = parseCredential(await currentAuth(getAuth))
      return {
        baseURL: PROVIDER_API,
        apiKey: "",
        headers: {},
        async fetch(reqInput, init = {}) {
          const request = reqInput instanceof Request ? reqInput : new Request(reqInput, init)
          const url = new URL(request.url)
          const isAudioSpeech = /\/audio\/speech\/?$/.test(url.pathname)
          const isChatCompletion = /\/chat\/completions\/?$/.test(url.pathname)
          if (!isAudioSpeech && !isChatCompletion) {
            return errorResponse(404, ERROR_TEXT.unsupportedEndpoint, {
              type: "invalid_request_error",
              code: "not_implemented",
            })
          }
          if (!token) {
            return responseForError({ status: 401, message: ERROR_TEXT.signInMissing, signIn: "expired" })
          }
          let body
          try {
            body = parseJsonText(await request.text())
          } catch (error) {
            return errorResponse(400, sanitizeText(error?.message ?? error), {
              type: "invalid_request_error",
              code: "invalid_json",
            })
          }
          if (!body) {
            return errorResponse(400, ERROR_TEXT.invalidRequest, {
              type: "invalid_request_error",
              code: "invalid_json",
            })
          }
          try {
            if (isAudioSpeech) {
              return await handleAudioSpeech({
                token,
                body,
                autoConfirm: audioAutoConfirmEnabled(),
                signal: request.signal,
                fetchImpl,
              })
            }
            return await handleChatCompletion({
              token,
              body,
              signal: request.signal,
              fetchImpl,
              bridgeTools: toolBridgeEnabled,
            })
          } catch (error) {
            return responseForError(error)
          }
        },
      }
    },

    async usage(getAuth, _provider, usageOptions) {
      const { token } = parseCredential(await currentAuth(getAuth))
      if (!token) return { error: ERROR_TEXT.signInMissing, windows: [], signIn: "expired" }
      try {
        const usage = await readUsage({ token, signal: usageOptions?.signal, fetchImpl })
        return {
          ...(usage.plan ? { plan: usage.plan } : {}),
          ...(usage.user ? { user: usage.user } : {}),
          windows: usage.windows,
        }
      } catch (error) {
        if (error?.signIn === "expired") return { error: ERROR_TEXT.signInExpired, windows: [], signIn: "expired" }
        return { error: sanitizeText(error?.message ?? error), windows: [] }
      }
    },

    async checkin(getAuth, _provider, checkinOptions) {
      const { token, accountId } = parseCredential(await currentAuth(getAuth))
      if (!token) return { ok: false, message: ERROR_TEXT.signInMissing }
      const result = await ensureDailyLogin({
        token,
        accountKey: accountId,
        signal: checkinOptions?.signal,
        fetchImpl,
      })
      if (result.status === "ok") return { ok: true, message: "已触发 MusicBuddy 每日登录奖励（1000 积分）" }
      if (result.status === "skipped") return { ok: true, message: result.reason }
      return { ok: false, message: result.reason || "每日登录奖励触发失败" }
    },
  }

  return {
    config(cfg) {
      cfg.provider ??= {}
      const existing = cfg.provider[PROVIDER_ID] ?? {}
      cfg.provider[PROVIDER_ID] = {
        ...existing,
        name: existing.name ?? PROVIDER_NAME,
        npm: existing.npm ?? SDK,
        api: existing.api ?? PROVIDER_API,
        website: existing.website ?? PROVIDER_WEBSITE,
        models: { ...staticCatalog({ toolcall: toolBridgeEnabled() }), ...(existing.models ?? {}) },
      }
    },

    auth,

    provider: {
      id: PROVIDER_ID,
      async models(_provider, { auth: account } = {}) {
        const { token } = parseCredential(account)
        const toolcall = toolBridgeEnabled()
        if (!token) return staticCatalog({ toolcall })
        return catalogFor({ token, toolcall, fetchImpl })
      },
    },
  }
}
