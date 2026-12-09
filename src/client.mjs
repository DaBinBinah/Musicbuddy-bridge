import { randomUUID } from "node:crypto"
import {
  ENDPOINTS,
  ERROR_TEXT,
  failureFromPayload,
  isSuccessEnvelope,
  jsonResponse,
  parseJsonText,
  requestJson,
  requestStream,
  responseForError,
  sanitizeText,
  upstreamError,
} from "./http.mjs"
import { audioOnlyChatError, isAudioOnlyModel } from "./models.mjs"
import {
  buildToolBridgePrompt,
  createToolCallStreamParser,
  extractToolCalls,
  flattenMessageForToolBridge,
} from "./tool-bridge.mjs"

const ROLE_MAP = Object.freeze({ system: "system", developer: "system", assistant: "assistant", user: "user" })
export const TEXT_EVENT = "TEXT_MESSAGE_CONTENT"
export const TEXT_CHUNK_EVENT = "TEXT_MESSAGE_CHUNK"
const REASONING_EVENT = "REASONING_MESSAGE_CONTENT"
const REASONING_CHUNK_EVENT = "REASONING_MESSAGE_CHUNK"
export const CONTENT_CHANNEL = "content"
export const CHUNK_CHANNEL = "chunk"
const FINISH_EVENT = "RUN_FINISHED"
const ERROR_EVENT = "RUN_ERROR"
const FRAME_SEPARATOR = "\n\n"
const EVENT_STREAM = "text/event-stream"
const DONE_FRAME = "data: [DONE]\n\n"
const DEFAULT_IDLE_TIMEOUT_MS = 60_000

function textOfContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const unsupported = content.some((part) => {
    const type = String(part?.type ?? "").trim()
    return Boolean(type) && type !== "text"
  })
  if (unsupported) throw upstreamError(400, ERROR_TEXT.textOnlyAttachments, { code: "unsupported_content" })
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("")
}

function toUpstreamMessages(messages, { toolPrompt = "" } = {}) {
  const rows = []
  const list = Array.isArray(messages) ? messages : []
  for (const [index, message] of list.entries()) {
    const flattened = toolPrompt ? flattenMessageForToolBridge(message) : null
    if (flattened) {
      if (flattened.content.trim()) {
        rows.push({ id: `msg-${index}-${randomUUID().slice(0, 8)}`, role: flattened.role, content: flattened.content })
      }
      continue
    }
    const role = ROLE_MAP[String(message?.role ?? "").toLowerCase()]
    if (!role) continue
    const content = textOfContent(message?.content)
    if (!content.trim()) continue
    rows.push({ id: `msg-${index}-${randomUUID().slice(0, 8)}`, role, content })
  }
  if (toolPrompt && rows.length > 0) {
    const firstUserIndex = rows.findIndex((row) => row.role === "user")
    if (firstUserIndex >= 0) {
      rows[firstUserIndex] = {
        ...rows[firstUserIndex],
        content: `${toolPrompt}\n\n${rows[firstUserIndex].content}`,
      }
    } else {
      rows.unshift({ id: `msg-tools-${randomUUID().slice(0, 8)}`, role: "user", content: toolPrompt })
    }
  }
  return rows
}

export function runErrorMessage(payload) {
  const raw = payload?.error
  if (typeof raw === "string") return sanitizeText(raw)
  return sanitizeText(raw?.message ?? payload?.message ?? ERROR_TEXT.upstreamFailed)
}

export function createAguiEventReader({ onEvent = () => {}, onMalformed = () => {}, shouldStop = () => false } = {}) {
  let pending = []
  let pendingEndsWithNewline = false
  let carriedCarriageReturn = false
  const emitFrame = (frame) => {
    if (!frame) return
    const dataLines = frame
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
    if (!dataLines.length) return
    const raw = dataLines.join("\n").trim()
    if (!raw || raw === "[DONE]") return
    const payload = parseJsonText(raw)
    if (!payload) onMalformed()
    else onEvent(payload)
  }
  const normalizeChunk = (chunk) => {
    let text = String(chunk ?? "")
    if (carriedCarriageReturn) text = `\r${text}`
    carriedCarriageReturn = text.endsWith("\r")
    if (carriedCarriageReturn) text = text.slice(0, -1)
    return text.replace(/\r\n/g, "\n")
  }
  const flushFrames = (text) => {
    const segments = text.split(FRAME_SEPARATOR)
    const tail = segments.pop() ?? ""
    for (const frame of segments) {
      emitFrame(frame)
      if (shouldStop()) return
    }
    pending = tail ? [tail] : []
    pendingEndsWithNewline = tail.endsWith("\n")
  }
  return {
    push(chunk) {
      const text = normalizeChunk(chunk)
      if (!text) return
      const separatorAtBoundary = pendingEndsWithNewline && text.startsWith("\n")
      if (!separatorAtBoundary && !text.includes(FRAME_SEPARATOR)) {
        pending.push(text)
        pendingEndsWithNewline = text.endsWith("\n")
        return
      }
      const combined = pending.join("") + text
      pending = []
      flushFrames(combined)
    },
  }
}

export function createAguiStreamDecoder({ onText = () => {}, onReasoning = () => {} } = {}) {
  let text = ""
  let reasoning = ""
  let finished = false
  let failure = null
  const channels = new Map()

  const claimsChannel = (kind, payload, chunked) => {
    const key = `${kind}:${String(payload?.messageId ?? "")}`
    const channel = chunked ? CHUNK_CHANNEL : CONTENT_CHANNEL
    const used = channels.get(key)
    if (used === undefined) {
      channels.set(key, channel)
      return true
    }
    return used === channel
  }

  const emitText = (payload, chunked) => {
    const delta = String(payload?.delta ?? "")
    if (!delta) return
    if (!claimsChannel("text", payload, chunked)) return
    text += delta
    onText(delta)
  }

  const emitReasoning = (payload, chunked) => {
    const delta = String(payload?.delta ?? "")
    if (!delta) return
    if (!claimsChannel("reasoning", payload, chunked)) return
    reasoning += delta
    onReasoning(delta)
  }

  const handleEvent = (payload) => {
    const type = String(payload?.type ?? "")
    if (type === TEXT_EVENT) {
      emitText(payload, false)
      return
    }
    if (type === TEXT_CHUNK_EVENT) {
      emitText(payload, true)
      return
    }
    if (type === REASONING_EVENT) {
      emitReasoning(payload, false)
      return
    }
    if (type === REASONING_CHUNK_EVENT) {
      emitReasoning(payload, true)
      return
    }
    if (type === FINISH_EVENT) {
      finished = true
      return
    }
    if (type === ERROR_EVENT) {
      failure = upstreamError(502, runErrorMessage(payload), { code: "run_error" })
    }
  }

  const reader = createAguiEventReader({
    onEvent: handleEvent,
    onMalformed: () => {
      failure = upstreamError(502, ERROR_TEXT.streamMalformed, { code: "stream_malformed" })
    },
    shouldStop: () => finished || Boolean(failure),
  })

  return {
    push(chunk) {
      if (finished || failure) return
      reader.push(chunk)
    },
    result() {
      return { text, reasoning, finished, failure }
    },
    get done() {
      return finished || Boolean(failure)
    },
  }
}

export function abortError() {
  return upstreamError(499, ERROR_TEXT.cancelled, { code: "cancelled" })
}

export async function createSession({ token, signal, fetchImpl }) {
  const payload = await requestJson(ENDPOINTS.sessionCreate, {
    token,
    method: "POST",
    body: { state: {} },
    signal,
    fetchImpl,
  })
  const id = String(payload?.session?.id ?? "").trim()
  if (!id) throw upstreamError(502, ERROR_TEXT.sessionCreateFailed, { code: "session_missing" })
  return id
}

export async function openRun({ token, threadId, modelId, messages, signal, fetchImpl }) {
  const response = await requestStream(ENDPOINTS.chat, {
    token,
    signal,
    fetchImpl,
    body: {
      threadId,
      runId: `run-${randomUUID()}`,
      state: { model_id: modelId },
      messages,
      tools: [],
      context: [],
      forwardedProps: {},
    },
  })
  const contentType = String(response.headers.get("content-type") ?? "")
  if (response.ok && contentType.includes(EVENT_STREAM)) return response
  const raw = await response.text()
  const payload = parseJsonText(raw)
  if (payload) {
    if (isSuccessEnvelope(payload) && response.ok) {
      throw upstreamError(502, ERROR_TEXT.streamInterrupted, { code: "stream_missing" })
    }
    throw failureFromPayload(payload, response.status)
  }
  throw upstreamError(response.ok ? 502 : response.status, ERROR_TEXT.upstreamFailed, { code: "invalid_body" })
}

export async function pumpEventStream({ response, signal, push, isDone, idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS }) {
  const textDecoder = new TextDecoder()
  const reader = response.body.getReader()
  try {
    while (!isDone()) {
      if (signal?.aborted) throw abortError()
      let timer
      const readPromise = reader.read()
      const race = idleTimeoutMs > 0
        ? Promise.race([
          readPromise,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              reject(upstreamError(504, ERROR_TEXT.streamIdleTimeout, { code: "sse_idle_timeout" }))
            }, idleTimeoutMs)
          }),
        ])
        : readPromise
      let chunk
      try {
        chunk = await race
      } finally {
        if (timer) clearTimeout(timer)
      }
      if (chunk.done) break
      push(textDecoder.decode(chunk.value, { stream: true }))
    }
  } finally {
    try {
      await reader.cancel()
    } catch {}
  }
}

async function consumeRun({ response, signal, onText, onReasoning, idleTimeoutMs }) {
  const decoder = createAguiStreamDecoder({ onText, onReasoning })
  await pumpEventStream({
    response,
    signal,
    push: (chunk) => decoder.push(chunk),
    isDone: () => decoder.done,
    idleTimeoutMs,
  })
  const result = decoder.result()
  if (result.failure) throw result.failure
  if (!result.finished) throw upstreamError(502, ERROR_TEXT.streamInterrupted, { code: "stream_interrupted" })
  return result
}

const SESSION_AND_CHAT_ATTEMPTS = 2
const SESSION_CACHE_LIMIT = 64
const SESSION_CACHE = new Map()
const SESSION_INFLIGHT = new Set()
const HASH_OFFSET = 2166136261
const HASH_PRIME = 16777619

function hashText(value, seed = HASH_OFFSET) {
  let hash = seed
  const text = String(value ?? "")
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, HASH_PRIME) >>> 0
  }
  return hash
}

function messageHash(message) {
  return hashText(`${message.role}\u0000${message.content}`)
}

function prefixHashOf(messages, count) {
  let hash = HASH_OFFSET
  for (let index = 0; index < count; index += 1) {
    hash = hashText(`${messages[index].role}\u0000${messages[index].content}\u0000`, hash)
  }
  return hash
}

function conversationKeyOf(token, messages) {
  const first = messages[0] ?? { role: "", content: "" }
  const firstUser = messages.find((message) => message.role === "user") ?? first
  const seed = `${first.role}\u0000${String(first.content).slice(0, 200)}\u0000${String(firstUser.content).slice(0, 200)}`
  return `${token}\u0000${hashText(seed)}`
}

export function clearSessionCache() {
  SESSION_CACHE.clear()
  SESSION_INFLIGHT.clear()
}

function rememberSession(key, threadId, messages) {
  const record = {
    threadId,
    sentCount: messages.length,
    prefixHash: prefixHashOf(messages, messages.length),
    tail: messageHash(messages[messages.length - 1]),
  }
  SESSION_CACHE.delete(key)
  SESSION_CACHE.set(key, record)
  while (SESSION_CACHE.size > SESSION_CACHE_LIMIT) SESSION_CACHE.delete(SESSION_CACHE.keys().next().value)
}

function recallSession(key, messages) {
  const record = SESSION_CACHE.get(key)
  if (!record) return null
  if (messages.length <= record.sentCount) return null
  if (prefixHashOf(messages, record.sentCount) !== record.prefixHash) return null
  if (messageHash(messages[record.sentCount - 1]) !== record.tail) return null
  const start = messages[record.sentCount]?.role === "assistant" ? record.sentCount + 1 : record.sentCount
  if (messages.length <= start) return null
  if (messages[start]?.role !== "user") return null
  SESSION_CACHE.delete(key)
  SESSION_CACHE.set(key, record)
  return { threadId: record.threadId, start }
}

function claimReuse(key, messages) {
  if (SESSION_INFLIGHT.has(key)) return null
  const reused = recallSession(key, messages)
  if (!reused) return null
  SESSION_INFLIGHT.add(key)
  return reused
}

async function openRunWithSession({ token, modelId, messages, signal, fetchImpl }) {
  const key = conversationKeyOf(token, messages)
  const reused = claimReuse(key, messages)
  if (reused) {
    try {
      const response = await openRun({
        token,
        threadId: reused.threadId,
        modelId,
        messages: messages.slice(reused.start),
        signal,
        fetchImpl,
      })
      rememberSession(key, reused.threadId, messages)
      return { threadId: reused.threadId, response }
    } catch (error) {
      if (!error?.sessionMissing && !error?.runInProgress) throw error
      SESSION_CACHE.delete(key)
    } finally {
      SESSION_INFLIGHT.delete(key)
    }
  }
  let lastError
  for (let attempt = 0; attempt < SESSION_AND_CHAT_ATTEMPTS; attempt += 1) {
    let threadId
    try {
      threadId = await createSession({ token, signal, fetchImpl })
    } catch (error) {
      lastError = error
      if (!error?.gatewayTimeout) throw error
      continue
    }
    try {
      const response = await openRun({ token, threadId, modelId, messages, signal, fetchImpl })
      rememberSession(key, threadId, messages)
      return { threadId, response }
    } catch (error) {
      lastError = error
      if (!error?.sessionMissing && !error?.runInProgress) throw error
    }
  }
  throw lastError
}

function chunkFrame(id, model, delta, finishReason = null) {
  const payload = {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
  return `data: ${JSON.stringify(payload)}\n\n`
}

function errorFrame(error) {
  const payload = {
    error: {
      message: sanitizeText(error?.message ?? error),
      type: Number(error?.status) === 401 ? "authentication_error" : "upstream_error",
      code: error?.code ?? "",
      status: Number(error?.status) || 502,
    },
  }
  return `data: ${JSON.stringify(payload)}\n\n`
}

export async function handleChatCompletion({
  token,
  body,
  signal,
  fetchImpl = fetch,
  bridgeTools = () => false,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
} = {}) {
  if (!token) return responseForError(upstreamError(401, ERROR_TEXT.signInMissing, { signIn: "expired" }))
  const useToolBridge = Boolean(typeof bridgeTools === "function" ? bridgeTools() : bridgeTools)
  const toolPrompt = useToolBridge ? buildToolBridgePrompt(body?.tools) : ""
  let messages
  try {
    messages = toUpstreamMessages(body?.messages, { toolPrompt })
  } catch (error) {
    return responseForError(error)
  }
  if (!messages.length) return responseForError(upstreamError(400, ERROR_TEXT.emptyMessages, { code: "empty_messages" }))
  const modelId = String(body?.model ?? "").trim()
  if (!modelId) return responseForError(upstreamError(400, ERROR_TEXT.invalidRequest, { code: "missing_model" }))
  if (isAudioOnlyModel(modelId)) return responseForError(audioOnlyChatError())

  let response
  try {
    ;({ response } = await openRunWithSession({ token, modelId, messages, signal, fetchImpl }))
  } catch (error) {
    return responseForError(error)
  }

  if (body?.stream !== true) {
    try {
      const result = await consumeRun({ response, signal, idleTimeoutMs })
      const message = { role: "assistant", content: result.text }
      if (result.reasoning) message.reasoning_content = result.reasoning
      let finishReason = "stop"
      if (toolPrompt) {
        const extracted = extractToolCalls(result.text)
        if (extracted.toolCalls.length > 0) {
          message.content = extracted.text || null
          message.tool_calls = extracted.toolCalls
          finishReason = "tool_calls"
        }
      }
      return jsonResponse({
        id: `chatcmpl-${randomUUID()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: modelId,
        choices: [{ index: 0, message, finish_reason: finishReason }],
      })
    } catch (error) {
      return responseForError(error)
    }
  }

  const completionId = `chatcmpl-${randomUUID()}`
  const encoder = new TextEncoder()
  const upstreamController = new AbortController()
  const forwardAbort = () => upstreamController.abort()
  if (signal) {
    if (signal.aborted) forwardAbort()
    else signal.addEventListener("abort", forwardAbort, { once: true })
  }

  const stream = new ReadableStream({
    async start(controller) {
      const push = (frame) => {
        try {
          controller.enqueue(encoder.encode(frame))
        } catch {}
      }
      push(chunkFrame(completionId, modelId, { role: "assistant" }))
      const toolParser = toolPrompt
        ? createToolCallStreamParser({
          onText: (delta) => push(chunkFrame(completionId, modelId, { content: delta })),
          onToolCall: (call) => push(chunkFrame(completionId, modelId, { tool_calls: [call] })),
        })
        : null
      try {
        await consumeRun({
          response,
          signal: upstreamController.signal,
          idleTimeoutMs,
          onText: (delta) => {
            if (toolParser) toolParser.push(delta)
            else push(chunkFrame(completionId, modelId, { content: delta }))
          },
          onReasoning: (delta) => push(chunkFrame(completionId, modelId, { reasoning_content: delta })),
        })
        if (toolParser) toolParser.flush()
        push(chunkFrame(completionId, modelId, {}, toolParser?.hasToolCalls ? "tool_calls" : "stop"))
        push(DONE_FRAME)
      } catch (error) {
        push(errorFrame(error))
      } finally {
        signal?.removeEventListener("abort", forwardAbort)
        try {
          controller.close()
        } catch {}
      }
    },
    cancel() {
      upstreamController.abort()
    },
  })

  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  })
}
