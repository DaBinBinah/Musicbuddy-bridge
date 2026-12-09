#!/usr/bin/env node
import { createServer } from "node:http"
import { handleAudioSpeech } from "../src/audio.mjs"
import { parseCredential } from "../src/auth.mjs"
import { handleChatCompletion } from "../src/client.mjs"
import { errorResponse, jsonResponse, parseJsonText } from "../src/http.mjs"
import { catalogFor, staticCatalog } from "../src/models.mjs"

const HOST = process.env.HOST || "127.0.0.1"
const PORT = Number(process.env.PORT || 3499)
const ENV_TOKEN = parseCredential({ access: process.env.MUSICBUDDY_TOKEN || "" }).token
const TOOL_BRIDGE = process.env.MUSICBUDDY_TOOL_BRIDGE === "1"

function resolveToken(req) {
  const authHeader = String(req.headers.authorization || "")
  const fromHeader = parseCredential({ access: authHeader }).token
  return fromHeader || ENV_TOKEN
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

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`)
  const controller = new AbortController()
  req.on("close", () => controller.abort())

  if (req.method === "GET" && url.pathname === "/health") {
    await sendFetchResponse(res, jsonResponse({ ok: true, service: "musicbuddy-bridge-api" }))
    return
  }

  const token = resolveToken(req)

  if (req.method === "GET" && url.pathname === "/v1/models") {
    const catalog = token
      ? await catalogFor({ token, toolcall: TOOL_BRIDGE, signal: controller.signal }).catch(() => staticCatalog({ toolcall: TOOL_BRIDGE }))
      : staticCatalog({ toolcall: TOOL_BRIDGE })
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
    const raw = await readBody(req)
    const body = parseJsonText(raw)
    if (!body) {
      await sendFetchResponse(res, errorResponse(400, "Invalid JSON body", { type: "invalid_request_error" }))
      return
    }
    const response = url.pathname === "/v1/audio/speech"
      ? await handleAudioSpeech({ token, body, signal: controller.signal })
      : await handleChatCompletion({ token, body, signal: controller.signal, bridgeTools: () => TOOL_BRIDGE })
    await sendFetchResponse(res, response)
    return
  }

  await sendFetchResponse(res, errorResponse(404, "Not found", { type: "invalid_request_error" }))
})

server.listen(PORT, HOST, () => {
  console.log(`musicbuddy-bridge-api listening on http://${HOST}:${PORT} (Bun recommended for MusicBuddy TLS)`)
})
