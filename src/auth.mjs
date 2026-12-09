import { createServer } from "node:http"
import { findChromiumBrowser, launchChromiumLoginWindow, waitForCondition } from "./browser-runtime.mjs"
import { ENDPOINTS, ERROR_TEXT, parseJsonText, requestJson, sanitizeText } from "./http.mjs"
import {
  FREE_PLAN_NAME,
  PROVIDER_LOGIN_URL,
  PROVIDER_NAME,
  PROVIDER_ORIGIN,
  PROVIDER_PASSPORT,
  PROVIDER_WEBSITE,
} from "./manifest.mjs"
import { readUsage } from "./quota.mjs"

const TOKEN_STORAGE_KEY = "musicBuddyHeaderToken"
const ACCOUNT_STORAGE_KEY = "musicBuddyHeaderToken:account"
const PROFILE_PREFIX = "musicbuddy-bridge-"
const POLL_INTERVAL_MS = 1000
const LOGIN_TIMEOUT_MS = 300_000
const QR_TIMEOUT_MS = 240_000
const QR_POLL_INTERVAL_MS = 2000
const LOCAL_DEBUG_TIMEOUT_MS = 2000
const PORT_PROBE_TIMEOUT_MS = 1000
const CLOSED_SIGNAL_STREAK_LIMIT = 3
const ACCOUNT_PENDING_TEXT = "账号还没有完成登录（可能还需要绑定手机号）"
const BROWSER_CLOSED_TEXT = "登录窗口已关闭，请重新登录"
const TOKEN_TTL_MS = 29 * 24 * 3600 * 1000

const STORAGE_EXPRESSION =
  `(() => { try { return { href: String(location.href || ""), ` +
  `token: String(localStorage.getItem(${JSON.stringify(TOKEN_STORAGE_KEY)}) || ""), ` +
  `account: String(localStorage.getItem(${JSON.stringify(ACCOUNT_STORAGE_KEY)}) || "") } } catch { return null } })()`

export function parseCredential(auth) {
  const raw = String(auth?.access ?? auth?.key ?? "").trim()
  if (!raw) return { token: "", accountId: "" }
  const cleaned = raw.replace(/^bearer\s+/i, "").trim()
  try {
    const parsed = JSON.parse(cleaned)
    if (parsed && typeof parsed === "object") {
      return {
        token: String(parsed.token ?? parsed.accessToken ?? parsed.musicBuddyHeaderToken ?? "").trim(),
        accountId: String(parsed.accountId ?? "").trim(),
      }
    }
  } catch {}
  return { token: cleaned, accountId: "" }
}

export async function fetchReadyAccount({ token, signal, fetchImpl = fetch } = {}) {
  const payload = await requestJson(ENDPOINTS.userInfo, { token, signal, fetchImpl })
  const accountId = String(payload?.data?.accountId ?? "").trim()
  return /^\d+$/.test(accountId) && Number(accountId) > 0 ? payload : null
}

function storedAccountId(accountRaw) {
  try {
    const parsed = JSON.parse(String(accountRaw ?? ""))
    return String(parsed?.accountId ?? "").trim()
  } catch {
    return ""
  }
}

export function loginIdentity(accountPayload, storedAccountRaw = "") {
  const accountId = String(accountPayload?.data?.accountId ?? "").trim() || storedAccountId(storedAccountRaw)
  const displayName = String(accountPayload?.data?.displayName ?? "").trim() || accountId.slice(0, 8)
  return displayName ? { accountId, displayName } : null
}

export async function finalizeAuth({ token, account, storedAccountRaw = "", kind = "browser", signal, fetchImpl = fetch } = {}) {
  const identity = loginIdentity(account, storedAccountRaw)
  if (!identity) return { type: "failed", error: ERROR_TEXT.accountUnnamed }
  const usage = await readUsage({ token, signal, fetchImpl, prefetchedAccount: account }).catch((error) => {
    if (error?.status === 401) throw error
    return null
  })
  return {
    type: "success",
    access: JSON.stringify({ token, accountId: identity.accountId }),
    refresh: "",
    expires: Date.now() + TOKEN_TTL_MS,
    accountId: identity.displayName,
    uid: identity.accountId,
    metadata: {
      nickname: identity.displayName,
      plan: String(usage?.plan ?? "").trim() || FREE_PLAN_NAME,
      kind,
      ...(usage?.dailyLogin ? { dailyLogin: usage.dailyLogin } : {}),
    },
  }
}

export async function verifyManualToken(rawInput, { signal, fetchImpl = fetch } = {}) {
  const { token } = parseCredential({ access: rawInput })
  if (!token) return { type: "failed", error: "请粘贴有效的 musicBuddyHeaderToken" }
  try {
    const account = await fetchReadyAccount({ token, signal, fetchImpl })
    if (!account) return { type: "failed", error: ERROR_TEXT.accountUnnamed }
    return await finalizeAuth({ token, account, kind: "token", signal, fetchImpl })
  } catch (error) {
    return { type: "failed", error: sanitizeText(error?.message ?? error) || "Token 验证失败" }
  }
}

function escapeHtmlAttr(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

function qrPageHtml(qrUrl) {
  const safeUrl = escapeHtmlAttr(qrUrl)
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${PROVIDER_NAME} 微信扫码登录</title>
<style>body{font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;margin:0;background:#f9fbff;color:#111}
img{width:280px;height:280px;border:1px solid #dde3ee;border-radius:12px;background:#fff}
h1{font-size:18px;margin:0 0 12px}p{color:#5a6472;margin:14px 0 0}</style></head>
<body><h1>微信扫码登录 ${PROVIDER_NAME}</h1><img src="${safeUrl}" alt="WeChat QR">
<p id="s">请使用微信扫描二维码并确认…</p>
<script>
const timer=setInterval(async()=>{try{const r=await fetch('/status');const j=await r.json();
if(j.ok){document.getElementById('s').textContent='登录成功，可以关闭此页面';clearInterval(timer);}
else if(j.done){document.getElementById('s').textContent=j.error||'登录失败';clearInterval(timer);}}catch{}},2000);
</script></body></html>`
}

export async function startWechatQrLogin({
  timeoutMs = QR_TIMEOUT_MS,
  pollIntervalMs = QR_POLL_INTERVAL_MS,
  fetchImpl = fetch,
  signal,
} = {}) {
  let settle
  const done = new Promise((resolve) => {
    settle = resolve
  })
  const state = { reqId: "", qrUrl: "", token: "", error: "", finished: false }
  let closed = false

  async function requestPassportJson(path, { method = "GET", body } = {}) {
    return requestJson(`${PROVIDER_PASSPORT}${path}`, {
      token: "",
      method,
      body,
      signal,
      fetchImpl,
    })
  }

  async function ensureQr() {
    if (state.reqId && state.qrUrl) return
    const req = await requestPassportJson("/passport/v1/common/getReqId?businessType=wxlogin")
    const reqId = String(req?.data ?? "").trim()
    if (!reqId) throw new Error("获取微信登录 reqId 失败")
    const qr = await requestPassportJson("/passport/v1/wx/createMpQRCode", {
      method: "POST",
      body: { action_info: { scene: { scene_str: reqId } }, action_name: "QR_STR_SCENE" },
    })
    const qrUrl = String(qr?.data ?? "").trim()
    if (!qrUrl) throw new Error("获取微信登录二维码失败")
    state.reqId = reqId
    state.qrUrl = qrUrl
    void pollPassport(reqId)
  }

  async function pollPassport(reqId) {
    const deadline = Date.now() + timeoutMs
    while (!closed && !signal?.aborted && Date.now() < deadline) {
      try {
        const res = await fetchImpl(`${PROVIDER_PASSPORT}/passport/v1/qrCode/login`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: PROVIDER_ORIGIN,
            referer: `${PROVIDER_WEBSITE.replace(/\/+$/, "")}/`,
          },
          body: JSON.stringify({ reqId }),
          signal,
        })
        const data = parseJsonText(await res.text())
        if (String(data?.code) === "0" && data?.success) {
          const token = String(typeof data.data === "string" ? data.data : data.data?.token ?? "").trim()
          if (token) {
            state.token = token
            state.finished = true
            settle({ ok: true, token })
            return
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, pollIntervalMs))
    }
    if (!state.finished) {
      state.error = signal?.aborted ? "登录已取消" : ERROR_TEXT.loginTimeout
      state.finished = true
      settle({ ok: false, error: state.error })
    }
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1")
      if (url.pathname === "/") {
        await ensureQr()
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        res.end(qrPageHtml(state.qrUrl))
        return
      }
      if (url.pathname === "/status") {
        const body = state.token
          ? { ok: true, done: true }
          : state.error
            ? { ok: false, done: true, error: state.error }
            : { ok: false, done: false }
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
        res.end(JSON.stringify(body))
        return
      }
      res.writeHead(404)
      res.end("not found")
    } catch (error) {
      state.error = sanitizeText(error?.message ?? error) || "生成二维码失败"
      state.finished = true
      settle({ ok: false, error: state.error })
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" })
      res.end(state.error)
    }
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })

  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0

  const close = () => {
    if (closed) return
    closed = true
    if (!state.finished) {
      state.error = "登录已取消"
      state.finished = true
      settle({ ok: false, error: state.error })
    }
    try {
      server.close()
    } catch {}
  }

  if (signal) {
    if (signal.aborted) close()
    else signal.addEventListener("abort", close, { once: true })
  }

  return {
    url: `http://127.0.0.1:${port}/`,
    close,
    async wait() {
      try {
        const outcome = await done
        if (!outcome?.ok || !outcome?.token) {
          return { type: "failed", error: outcome?.error || ERROR_TEXT.loginTimeout }
        }
        const account = await fetchReadyAccount({ token: outcome.token, signal, fetchImpl })
        if (!account) return { type: "failed", error: ERROR_TEXT.accountUnnamed }
        return await finalizeAuth({ token: outcome.token, account, kind: "wechat_qr", signal, fetchImpl })
      } catch (error) {
        return { type: "failed", error: sanitizeText(error?.message ?? error) || "微信扫码登录失败" }
      } finally {
        close()
      }
    },
  }
}

async function pageTargets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(LOCAL_DEBUG_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`调试端口返回 ${response.status}`)
  const targets = await response.json()
  return (Array.isArray(targets) ? targets : []).filter((target) => target?.type === "page" && target?.webSocketDebuggerUrl)
}

async function probeLoginWindow(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(PORT_PROBE_TIMEOUT_MS) })
    if (!response.ok) return { reachable: true, pageCount: null }
    const targets = await response.json()
    if (!Array.isArray(targets)) return { reachable: true, pageCount: null }
    return { reachable: true, pageCount: targets.filter((target) => target?.type === "page").length }
  } catch {
    return { reachable: false, pageCount: null }
  }
}

async function evaluatePage(socketUrl, expression) {
  const socket = new WebSocket(socketUrl)
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("调试连接超时")), LOCAL_DEBUG_TIMEOUT_MS)
      socket.addEventListener("open", () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
      socket.addEventListener("error", () => {
        clearTimeout(timer)
        reject(new Error("调试连接失败"))
      }, { once: true })
    })
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("调试调用超时")), LOCAL_DEBUG_TIMEOUT_MS)
      socket.addEventListener("message", (event) => {
        const payload = parseJsonText(String(event.data ?? ""))
        if (payload?.id !== 1) return
        clearTimeout(timer)
        if (payload.error) reject(new Error(sanitizeText(payload.error.message ?? "调试调用失败")))
        else resolve(payload.result?.result?.value ?? null)
      })
      socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }))
    })
  } finally {
    try {
      socket.close()
    } catch {}
  }
}

function sameOrigin(href) {
  try {
    return new URL(String(href)).origin === PROVIDER_ORIGIN
  } catch {
    return false
  }
}

async function readLoginValues(port) {
  for (const target of await pageTargets(port)) {
    const values = await evaluatePage(target.webSocketDebuggerUrl, STORAGE_EXPRESSION).catch(() => null)
    if (!values || !sameOrigin(values.href)) continue
    return values
  }
  return null
}

export async function browserLogin({
  signal,
  fetchImpl = fetch,
  timeoutMs = LOGIN_TIMEOUT_MS,
  intervalMs = POLL_INTERVAL_MS,
  findBrowser = findChromiumBrowser,
  launchWindow = launchChromiumLoginWindow,
  probeBrowser,
  readPage,
} = {}) {
  const executable = findBrowser()
  if (!executable) return { type: "failed", error: ERROR_TEXT.browserMissing }

  let loginWindow
  try {
    loginWindow = await launchWindow({
      url: PROVIDER_LOGIN_URL,
      executable,
      profilePrefix: PROFILE_PREFIX,
      signal,
    })
    let unreachableProbes = 0
    let emptyPageProbes = 0
    const outcome = await waitForCondition(async () => {
      const probe = await (probeBrowser ? probeBrowser() : probeLoginWindow(loginWindow.port)).catch(() => ({
        reachable: false,
        pageCount: null,
      }))
      const reachable = Boolean(probe?.reachable)
      unreachableProbes = reachable ? 0 : unreachableProbes + 1
      if (unreachableProbes >= CLOSED_SIGNAL_STREAK_LIMIT) return { done: true, browserClosed: true }
      if (!reachable) return { done: false }
      const pageCount = probe?.pageCount
      emptyPageProbes = pageCount === 0 ? emptyPageProbes + 1 : 0
      if (emptyPageProbes >= CLOSED_SIGNAL_STREAK_LIMIT) return { done: true, browserClosed: true }
      if (pageCount === 0) return { done: false }

      const values = await (readPage ? readPage() : readLoginValues(loginWindow.port))
      if (!values) return { done: false, reason: "登录页还没有打开" }
      const token = String(values.token ?? "").trim()
      if (!token) return { done: false, reason: `还没有登录 ${PROVIDER_NAME}` }
      const account = await fetchReadyAccount({ token, signal, fetchImpl }).catch(() => null)
      if (!account) return { done: false, reason: ACCOUNT_PENDING_TEXT }
      return { done: true, account, values }
    }, { timeoutMs, intervalMs, signal })

    if (outcome.browserClosed) return { type: "failed", error: BROWSER_CLOSED_TEXT }
    if (!outcome.done || !outcome.account) {
      return { type: "failed", error: outcome.reason || ERROR_TEXT.loginTimeout }
    }
    return await finalizeAuth({
      token: String(outcome.values?.token ?? "").trim(),
      account: outcome.account,
      storedAccountRaw: outcome.values?.account,
      kind: "browser",
      signal,
      fetchImpl,
    })
  } catch (error) {
    return { type: "failed", error: sanitizeText(error?.message ?? error) || "浏览器登录失败" }
  } finally {
    if (loginWindow) await loginWindow.stop().catch(() => {})
  }
}
