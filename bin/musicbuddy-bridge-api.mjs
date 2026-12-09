#!/usr/bin/env node
import { randomBytes, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import { pathToFileURL } from "node:url"
import { handleAudioSpeech } from "../src/audio.mjs"
import { parseCredential } from "../src/auth.mjs"
import { handleChatCompletion } from "../src/client.mjs"
import { errorResponse, jsonResponse, parseJsonText } from "../src/http.mjs"
import { catalogFor, staticCatalog } from "../src/models.mjs"

function extractHostname(hostHeader) {
  const raw = String(hostHeader ?? "").trim().toLowerCase()
  if (!raw) return ""
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]")
    return end > 1 ? raw.slice(1, end) : ""
  }
  return raw.split(":")[0]
}

function isAllowedHost(hostHeader, bindHost) {
  const hostname = extractHostname(hostHeader)
  if (!hostname) return false
  const allowed = new Set(["127.0.0.1", "localhost", "::1", String(bindHost || "").toLowerCase()])
  return allowed.has(hostname)
}

function isJsonContentType(contentTypeHeader) {
  const mediaType = String(contentTypeHeader ?? "").split(";")[0].trim().toLowerCase()
  return mediaType === "application/json"
}

function constantTimeMatch(left, right) {
  const a = Buffer.from(String(left ?? ""), "utf8")
  const b = Buffer.from(String(right ?? ""), "utf8")
  if (a.length === 0 || a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function bearerFromHeader(req) {
  const header = String(req.headers.authorization || "").trim()
  const match = header.match(/^Bearer\s+(.+)$/i)
  return match ? match[1].trim() : ""
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString("utf8")
}

async function sendFetchResponse(nodeRes, fetchRes) {
  const headers = {}
  fetchRes.headers.forEach((value, key) => {
    headers[key] = value
  })
  nodeRes.writeHead(fetchRes.status, headers)
  if (!fetchRes.body) {
    nodeRes.end()
    return
  }
  const reader = fetchRes.body.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      nodeRes.write(value)
    }
  } finally {
    nodeRes.end()
  }
}

export function createProxyServer({
  host = "127.0.0.1",
  port = 3499,
  envToken = "",
  apiKey = "",
  toolBridge = false,
  audioAutoConfirm = false,
  fetchImpl = fetch,
} = {}) {
  const normalizedEnvToken = parseCredential({ access: envToken }).token
  const effectiveApiKey = String(apiKey || "").trim() || (normalizedEnvToken ? randomBytes(24).toString("hex") : "")

  const server = createServer(async (req, res) => {
    if (!isAllowedHost(req.headers.host, host)) {
      await sendFetchResponse(res, errorResponse(403, "Forbidden host", { type: "invalid_request_error", code: "forbidden_host" }))
      return
    }
    if (req.headers.origin) {
      await sendFetchResponse(res, errorResponse(403, "Cross-origin requests are not allowed", { type: "invalid_request_error", code: "forbidden_origin" }))
      return
    }

    const url = new URL(req.url || "/", `http://${host}:${port}`)
    const controller = new AbortController()
    req.on("close", () => controller.abort())

    if (req.method === "GET" && url.pathname === "/health") {
      await sendFetchResponse(res, jsonResponse({ ok: true, service: "musicbuddy-bridge-api" }))
      return
    }

    const bearer = bearerFromHeader(req)
    let token = ""
    if (effectiveApiKey) {
      if (!constantTimeMatch(bearer, effectiveApiKey)) {
        await sendFetchResponse(res, errorResponse(401, "Missing or invalid API key", { type: "authentication_error", code: "invalid_api_key" }))
        return
      }
      token = normalizedEnvToken
    } else {
      token = parseCredential({ access: bearer }).token
    }

    if (req.method === "GET" && url.pathname === "/v1/models") {
      const catalog = token
        ? await catalogFor({ token, toolcall: toolBridge, signal: controller.signal, fetchImpl }).catch(() => staticCatalog({ toolcall: toolBridge }))
        : staticCatalog({ toolcall: toolBridge })
      const data = Object.keys(catalog).map((id) => ({
        id,
        object: "model",
        created: 0,
        owned_by: "musicbuddy",
      }))
      await sendFetchResponse(res, jsonResponse({ object: "list", data }))
      return
    }

    if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/v1/audio/speech")) {
      if (!isJsonContentType(req.headers["content-type"])) {
        await sendFetchResponse(res, errorResponse(415, "Content-Type must be application/json", { type: "invalid_request_error", code: "unsupported_media_type" }))
        return
      }
      const raw = await readBody(req)
      const body = parseJsonText(raw)
      if (!body) {
        await sendFetchResponse(res, errorResponse(400, "Invalid JSON body", { type: "invalid_request_error" }))
        return
      }
      const response = url.pathname === "/v1/audio/speech"
        ? await handleAudioSpeech({ token, body, autoConfirm: audioAutoConfirm, signal: controller.signal, fetchImpl })
        : await handleChatCompletion({ token, body, signal: controller.signal, fetchImpl, bridgeTools: () => toolBridge })
      await sendFetchResponse(res, response)
      return
    }

    await sendFetchResponse(res, errorResponse(404, "Not found", { type: "invalid_request_error" }))
  })

  return { server, apiKey: effectiveApiKey }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.HOST || "127.0.0.1"
  const port = Number(process.env.PORT || 3499)
  const envToken = process.env.MUSICBUDDY_TOKEN || ""
  const configuredApiKey = process.env.MUSICBUDDY_API_KEY || ""
  const toolBridge = process.env.MUSICBUDDY_TOOL_BRIDGE === "1"
  const audioAutoConfirm = process.env.MUSICBUDDY_AUDIO_AUTO_CONFIRM === "1"

  const { server, apiKey } = createProxyServer({
    host,
    port,
    envToken,
    apiKey: configuredApiKey,
    toolBridge,
    audioAutoConfirm,
  })
  server.listen(port, host, () => {
    console.log(`musicbuddy-bridge-api listening on http://${host}:${port} (Bun recommended for MusicBuddy TLS)`)
    if (envToken && !configuredApiKey && apiKey) {
      console.log(`Generated local API key (use Authorization: Bearer <key>): ${apiKey}`)
    }
  })
}
