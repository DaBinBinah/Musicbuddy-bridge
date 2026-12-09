import { PROVIDER_API, PROVIDER_NAME } from "./manifest.mjs"
import { ENDPOINTS, ERROR_TEXT, requestJson, sanitizeText, upstreamError } from "./http.mjs"

export const SDK = "@ai-sdk/openai-compatible"

const CONTEXT_TOKENS = 1_048_576
const OUTPUT_TOKENS = 32_768
const TEXT_CATEGORY = "text"
const LYRICS_CATEGORY = "lyrics"
const MUSIC_CATEGORY = "music"
const LYRICS_ONLY_SUFFIX = "（作词）"
const MUSIC_PRICE_TAG = "300 积分/首"
const AUDIO_ONLY_CHAT_TEXT = "该模型只输出音频，请通过 /v1/audio/speech 调用"
const UNAVAILABLE = "unavailable"
const CATALOG_TTL_MS = 60_000
const CATALOG_CACHE_LIMIT = 16
const CATALOG_CACHE = new Map()
const TAG_MAX_LENGTH = 16
const FALLBACK_MARK = Symbol.for("magpie.fellBack")
const FALLBACK_REASON_MARK = Symbol.for("magpie.fellBackWhy")

const CATEGORY_SUFFIX = Object.freeze({
  [TEXT_CATEGORY]: "",
  [LYRICS_CATEGORY]: LYRICS_ONLY_SUFFIX,
  [MUSIC_CATEGORY]: "",
})
const CATEGORY_ORDER = Object.freeze([TEXT_CATEGORY, LYRICS_CATEGORY, MUSIC_CATEGORY])

export const STATIC_MODELS = Object.freeze([
  { id: "ds-v4.1-flash-official", name: "DeepSeek V4.1 Flash", rate: 0.1, category: TEXT_CATEGORY },
  { id: "tokenhub-glm-5.3-flash-conversation", name: "GLM-5.3 Flash", rate: 0.12, category: TEXT_CATEGORY },
  { id: "glm-5.3", name: "GLM-5.3", rate: 0.6, category: TEXT_CATEGORY },
  { id: "kimi-k2.8-preview", name: "Kimi-K2.8 Preview", rate: 0.9, category: TEXT_CATEGORY },
  { id: "tokenhub-kimi-k3.1-pro", name: "Kimi-K3.1 Pro", rate: 1.86, category: TEXT_CATEGORY },
  { id: "versea", name: `词海${LYRICS_ONLY_SUFFIX}`, rate: 0.1, category: LYRICS_CATEGORY },
  { id: "wenqu", name: `文曲${LYRICS_ONLY_SUFFIX}`, rate: 0.1, category: LYRICS_CATEGORY },
  { id: "tme-standard", name: "未音", rate: 1, category: MUSIC_CATEGORY },
  { id: "mureka_9.5", name: "Mureka 9.5", category: MUSIC_CATEGORY },
  { id: "mureka_8", name: "Mureka 8", category: MUSIC_CATEGORY },
])

const AUDIO_ONLY_IDS = new Set(
  STATIC_MODELS.filter((model) => model.category === MUSIC_CATEGORY).map((model) => model.id),
)

function tagOf(tags) {
  const list = Array.isArray(tags) ? tags : []
  for (const tag of list) {
    const text = String(tag?.text ?? "").trim()
    if (text && text.length <= TAG_MAX_LENGTH) return text
  }
  return ""
}

function withBilling(entry, rate, tag) {
  const hasRate = Number.isFinite(rate) && rate > 0
  if (hasRate) entry.rate = rate
  else if (tag) entry.tag = tag
  return entry
}

function textModelEntry({ id, name, rate, tag, toolcall = false }) {
  return withBilling({
    id,
    name,
    api: { id, url: PROVIDER_API, npm: SDK },
    limit: { context: CONTEXT_TOKENS, output: OUTPUT_TOKENS },
    reasoning: true,
    tool_call: Boolean(toolcall),
    attachment: false,
    capabilities: {
      reasoning: true,
      toolcall: Boolean(toolcall),
      attachment: false,
      input: { text: true, image: false },
      output: { text: true },
    },
  }, rate, tag)
}

function audioModelEntry({ id, name, rate }) {
  return withBilling({
    id,
    name,
    api: { id, url: PROVIDER_API, npm: SDK },
    modalities: { input: ["text"], output: ["audio"] },
    capabilities: {
      reasoning: false,
      toolcall: false,
      attachment: false,
      input: { text: true, image: false },
      output: { audio: true, text: false },
    },
  }, rate, MUSIC_PRICE_TAG)
}

function entryOf(model, { toolcall = false } = {}) {
  return model.category === MUSIC_CATEGORY
    ? audioModelEntry(model)
    : textModelEntry({ ...model, toolcall })
}

function categoryOf(model) {
  return String(model?.category ?? "").trim()
}

function idOf(model) {
  return String(model?.id ?? "").trim()
}

function isUnavailable(model) {
  return String(model?.availability ?? "").trim() === UNAVAILABLE
}

export function catalogFromModels(models, { toolcall = false } = {}) {
  const list = (Array.isArray(models) ? models : []).filter((model) => {
    const category = categoryOf(model)
    return idOf(model) && !isUnavailable(model) && CATEGORY_ORDER.includes(category)
  })
  const catalog = {}
  const add = (model) => {
    const id = idOf(model)
    if (catalog[id]) return
    const label = String(model?.label ?? "").trim() || id
    const category = categoryOf(model)
    catalog[id] = entryOf({
      id,
      name: `${label}${CATEGORY_SUFFIX[category]}`,
      category,
      rate: Number(model?.costMultiplier),
      tag: tagOf(model?.tags),
    }, { toolcall })
  }
  for (const category of CATEGORY_ORDER) {
    for (const model of list) {
      if (categoryOf(model) === category) add(model)
    }
  }
  return catalog
}

export function staticCatalog({ toolcall = false } = {}) {
  const catalog = {}
  for (const model of STATIC_MODELS) catalog[model.id] = entryOf(model, { toolcall })
  return catalog
}

export function isAudioOnlyModel(modelId) {
  return AUDIO_ONLY_IDS.has(String(modelId ?? "").trim())
}

export function audioOnlyChatError() {
  return upstreamError(400, AUDIO_ONLY_CHAT_TEXT, { code: "audio_only_model" })
}

export function markFellBack(catalog, why) {
  catalog[FALLBACK_MARK] = true
  catalog[FALLBACK_REASON_MARK] = why
  return catalog
}

function fallbackReason(error) {
  const head = `${PROVIDER_NAME} 模型列表没有取到，先用内置的 ${STATIC_MODELS.length} 个模型`
  const detail = sanitizeText(error?.message ?? error)
  return detail ? `${head}：${detail}` : head
}

export function clearCatalogCache() {
  CATALOG_CACHE.clear()
}

function rememberCatalog(cacheKey, catalog) {
  CATALOG_CACHE.delete(cacheKey)
  CATALOG_CACHE.set(cacheKey, { readAt: Date.now(), catalog })
  while (CATALOG_CACHE.size > CATALOG_CACHE_LIMIT) {
    CATALOG_CACHE.delete(CATALOG_CACHE.keys().next().value)
  }
}

export async function catalogFor({ token, toolcall = false, signal, fetchImpl = fetch } = {}) {
  if (!token) throw upstreamError(401, ERROR_TEXT.signInMissing, { signIn: "expired" })
  const cacheKey = `${token}:${toolcall ? "1" : "0"}`
  const cached = CATALOG_CACHE.get(cacheKey)
  if (cached && Date.now() - cached.readAt < CATALOG_TTL_MS) {
    CATALOG_CACHE.delete(cacheKey)
    CATALOG_CACHE.set(cacheKey, cached)
    return cached.catalog
  }
  try {
    const payload = await requestJson(ENDPOINTS.models, { token, signal, fetchImpl })
    const catalog = catalogFromModels(payload?.models, { toolcall })
    if (!Object.keys(catalog).length) throw upstreamError(502, ERROR_TEXT.catalogEmpty, { code: "catalog_empty" })
    rememberCatalog(cacheKey, catalog)
    return catalog
  } catch (error) {
    if (Number(error?.status) === 401) throw error
    return markFellBack(staticCatalog({ toolcall }), fallbackReason(error))
  }
}
