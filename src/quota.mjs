import { FREE_PLAN_NAME } from "./manifest.mjs"
import { ENDPOINTS, requestJson, sanitizeText } from "./http.mjs"

const CREDIT_UNIT = "积分"
const PLAN_TRANSACTION_TYPES = ["SVIP", "POINT_PACKAGE"]
const PLAN_NAME_CACHE = new Map()
const SHANGHAI_OFFSET_MS = 480 * 60 * 1000
const BUSINESS_DAY_MS = 24 * 60 * 60 * 1000
const DAILY_LOGIN_DAY = new Map()
const DAILY_LOGIN_REPEAT_REASON = "今日已触发过每日登录奖励"

export function clearDailyLoginCache() {
  DAILY_LOGIN_DAY.clear()
}

export function clearPlanNameCache() {
  PLAN_NAME_CACHE.clear()
}

export function shanghaiBusinessDayStart(now = Date.now()) {
  return Math.floor((now + SHANGHAI_OFFSET_MS) / BUSINESS_DAY_MS) * BUSINESS_DAY_MS - SHANGHAI_OFFSET_MS
}

export async function ensureDailyLogin({ token, accountKey, signal, fetchImpl = fetch, now = Date.now() } = {}) {
  const businessDay = shanghaiBusinessDayStart(now)
  const memoKey = String(accountKey ?? "").trim() || String(token ?? "")
  if (DAILY_LOGIN_DAY.get(memoKey) === businessDay) {
    return { status: "skipped", reason: DAILY_LOGIN_REPEAT_REASON }
  }
  try {
    await requestJson(ENDPOINTS.sessionBootstrap, { token, method: "POST", body: {}, signal, fetchImpl })
    DAILY_LOGIN_DAY.set(memoKey, businessDay)
    return { status: "ok" }
  } catch (error) {
    return { status: "failed", reason: sanitizeText(error?.message ?? error) }
  }
}

function numericText(value) {
  return (Number(value) || 0).toLocaleString("en-US")
}

export function pointsWindows(points, expirations) {
  const available = Number(points?.availablePoints) || 0
  const frozen = Number(points?.frozenPoints) || 0
  const windows = [{ name: "积分", display: numericText(available) }]
  if (frozen > 0) {
    windows.push({ name: "冻结", display: numericText(frozen) })
  }
  const expiring = Number(expirations?.totalExpiringPoints) || 0
  if (expiring > 0) {
    const days = Number(expirations?.windowDays) || 0
    windows.push({
      name: "即将过期",
      aside: true,
      display: `${days ? `${days} 天内过期` : "即将过期"} ${expiring} ${CREDIT_UNIT}`,
    })
  }
  return windows
}

export async function resolvePlanName({ token, productId, signal, fetchImpl = fetch } = {}) {
  const id = String(productId ?? "").trim()
  if (!id || id === "null" || id === "undefined") return FREE_PLAN_NAME
  if (PLAN_NAME_CACHE.has(id)) return PLAN_NAME_CACHE.get(id)
  let answered = false
  for (const transactionType of PLAN_TRANSACTION_TYPES) {
    let payload
    try {
      payload = await requestJson(ENDPOINTS.productsList, { token, query: { transactionType }, signal, fetchImpl })
      answered = true
    } catch {
      continue
    }
    const list = Array.isArray(payload?.data) ? payload.data : []
    const active = list.find((product) => product?.currentlyInUse === true)
    const name = String(active?.productName ?? "").trim()
    if (name) {
      PLAN_NAME_CACHE.set(id, name)
      return name
    }
  }
  if (!answered) return undefined
  PLAN_NAME_CACHE.set(id, FREE_PLAN_NAME)
  return FREE_PLAN_NAME
}

export async function readUsage({ token, signal, fetchImpl = fetch, prefetchedAccount } = {}) {
  const [points, expirations, account] = await Promise.all([
    requestJson(ENDPOINTS.pointsCurrent, { token, signal, fetchImpl }),
    requestJson(ENDPOINTS.pointsExpirations, { token, signal, fetchImpl }).catch(() => null),
    prefetchedAccount
      ? Promise.resolve(prefetchedAccount)
      : requestJson(ENDPOINTS.userInfo, { token, signal, fetchImpl }).catch(() => null),
  ])
  const data = points?.data ?? {}
  const plan = await resolvePlanName({ token, productId: data?.productId, signal, fetchImpl })
  const user = String(account?.data?.displayName ?? "").trim()
  const accountId = String(account?.data?.accountId ?? "").trim()
  const dailyLogin = await ensureDailyLogin({ token, accountKey: accountId, signal, fetchImpl })
  return {
    ...(plan ? { plan } : {}),
    ...(user ? { user } : {}),
    ...(accountId ? { accountId } : {}),
    availablePoints: Number(data?.availablePoints) || 0,
    dailyLogin,
    windows: pointsWindows(data, expirations?.data),
  }
}
