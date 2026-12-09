import { readFileSync } from "node:fs"

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
const providers = manifest.magpie?.providers
const providerKey = providers && typeof providers === "object" ? Object.keys(providers)[0] : ""
if (!providerKey) throw new Error("package.json 缺少 magpie.providers，插件无法启动")

const provider = providers[providerKey]

function requiredText(value, name) {
  const text = String(value ?? "").trim()
  if (!text) throw new Error(`package.json magpie.providers.${providerKey}.${name} 不能为空`)
  return text
}

export const PROVIDER_ID = String(provider.id ?? providerKey)
export const PROVIDER_NAME = requiredText(provider.name, "name")
export const PROVIDER_WEBSITE = requiredText(provider.website, "website")
export const PROVIDER_API = requiredText(provider.api, "api").replace(/\/+$/, "")
export const PROVIDER_PASSPORT = String(provider.passport ?? "https://y.tencentmusic.com").replace(/\/+$/, "")
export const PROVIDER_ORIGIN = new URL(PROVIDER_WEBSITE).origin
export const PROVIDER_LOGIN_URL = requiredText(provider.loginUrl, "loginUrl")
export const CLIENT_VERSION = requiredText(provider.clientVersion, "clientVersion")
export const PLUGIN_ICON = String(manifest.magpie?.icon ?? "").trim()
export const PROVIDER_OPTIONS = Array.isArray(provider.options) ? provider.options : []
export const TOOL_BRIDGE_OPTION_KEY = "tool_bridge"
export const AUDIO_AUTO_CONFIRM_OPTION_KEY = "audio_auto_confirm"
export const FREE_PLAN_NAME = "免费版"

const concurrency = Number(provider.maxConcurrency ?? manifest.magpie?.maxConcurrency)
export const MAX_CONCURRENCY = Number.isInteger(concurrency) && concurrency > 0 ? concurrency : 8
