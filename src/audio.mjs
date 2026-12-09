import { randomUUID } from "node:crypto"
import {
  abortError,
  CHUNK_CHANNEL,
  CONTENT_CHANNEL,
  createAguiEventReader,
  createSession,
  openRun,
  pumpEventStream,
  runErrorMessage,
  TEXT_CHUNK_EVENT,
  TEXT_EVENT,
} from "./client.mjs"
import {
  buildUrl,
  ENDPOINTS,
  ERROR_TEXT,
  requestBinaryStream,
  requestHeaders,
  requestJson,
  responseForError,
  sanitizeText,
  upstreamError,
} from "./http.mjs"
import { isAudioOnlyModel } from "./models.mjs"

const GENERATE_TOOL = "generate_song"
const GENERATE_RENDER = "render.generate_song"
const TOOL_CALL_START_EVENT = "TOOL_CALL_START"
const CUSTOM_EVENT = "CUSTOM"
const RUN_ERROR_EVENT = "RUN_ERROR"
const RUN_FINISHED_EVENT = "RUN_FINISHED"
const COMPLETE_SONG_STATES = new Set(["COMPLETED", "DONE", "PARTIAL_SUCCESS", "SUCCEEDED", "SUCCESS"])
const FAILED_SONG_STATES = new Set(["AUDITING_FAIL", "CANCELED", "CANCELLED", "ERROR", "FAIL", "FAILED"])
const COMPLETE_TASK_STATES = new Set(["SUCCESS", "COMPLETED", "DONE"])
const PLACEHOLDER_MARK = "_PLACEHOLDER_"
const DEFAULT_POLL_INTERVAL_MS = 5000
const DEFAULT_AUDIO_MIME = "audio/mpeg"
const DEFAULT_STYLE = "轻快"
const STYLE_KEYWORDS = ["钢琴", "吉他", "小提琴", "电子", "古风", "民谣", "摇滚", "爵士", "说唱", "舒缓", "治愈", "空灵", "轻快"]
const SECOND_FOLLOW_UP_TEXT = "请直接调用 generate_song，把方案和费用确认卡给我"
const REPLY_SUMMARY_LIMIT = 120
const AUDIO_HEAD_PROBE_BYTES = 12

function textOf(value) {
  return typeof value === "string" ? value.trim() : ""
}

function statusOf(value) {
  return textOf(value).toUpperCase()
}

export function audioMime(bytes) {
  if (!bytes || bytes.length < 4) return ""
  const [a, b, c, d] = bytes
  if (a === 0x49 && b === 0x44 && c === 0x33) return "audio/mpeg"
  if (a === 0xff && (b & 0xe0) === 0xe0) return "audio/mpeg"
  if (a === 0x52 && b === 0x49 && c === 0x46 && d === 0x46) return "audio/wav"
  if (a === 0x4f && b === 0x67 && c === 0x67 && d === 0x53) return "audio/ogg"
  if (a === 0x66 && b === 0x4c && c === 0x61 && d === 0x43) return "audio/flac"
  return ""
}

function findTaskId(value) {
  const queue = [{ node: value, depth: 0 }]
  while (queue.length) {
    const { node, depth } = queue.shift()
    if (!node || typeof node !== "object") continue
    const direct = textOf(node.task_id) || textOf(node.taskId)
    if (direct) return direct
    if (depth >= 4) continue
    for (const child of Object.values(node)) {
      if (child && typeof child === "object") queue.push({ node: child, depth: depth + 1 })
    }
  }
  return ""
}

function submittableValues(pending) {
  const values = pending?.values && typeof pending.values === "object" ? pending.values : {}
  const keys = (Array.isArray(pending?.fields) ? pending.fields : []).map((field) => textOf(field?.key)).filter(Boolean)
  if (!keys.length) return values
  const subset = {}
  for (const key of keys) if (key in values) subset[key] = values[key]
  return subset
}

function confirmationFromRender(value, fallbackToolCallId) {
  const props = value && typeof value === "object" ? value.props : undefined
  const pending = props && typeof props === "object" ? props.pending_confirmation : undefined
  if (!pending || typeof pending !== "object") return null
  const action = textOf(pending.action)
  if (action && action !== GENERATE_TOOL) return null
  const renderId = textOf(value?.render_id) || textOf(props?.render_id) || textOf(fallbackToolCallId)
  if (!renderId) return null
  return { renderId, values: submittableValues(pending) }
}

function collectCustomEvent(collected, name, value) {
  if (name === GENERATE_RENDER) {
    const confirmation = confirmationFromRender(value, collected.generateToolCallId)
    if (confirmation) collected.confirmation = confirmation
  }
  const taskId = findTaskId(value)
  if (taskId) collected.taskId = taskId
}

function inferStyle(input) {
  return STYLE_KEYWORDS.find((keyword) => input.includes(keyword)) ?? DEFAULT_STYLE
}

function followUpPrompts(input) {
  return [
    `先做一段完整的${inferStyle(input)}纯音乐，用默认配置，先把方案和费用给我看`,
    SECOND_FOLLOW_UP_TEXT,
  ]
}

function collectAssistantText(collected, textChannels, event) {
  const type = String(event?.type ?? "")
  const chunked = type === TEXT_CHUNK_EVENT
  if (!chunked && type !== TEXT_EVENT) return
  const messageId = String(event?.messageId ?? "")
  const channel = chunked ? CHUNK_CHANNEL : CONTENT_CHANNEL
  const used = textChannels.get(messageId)
  if (used !== undefined && used !== channel) return
  textChannels.set(messageId, channel)
  const delta = String(event?.delta ?? "")
  if (delta) collected.text += delta
}

function collectRunEvent(collected, event) {
  const type = String(event?.type ?? "")
  if (type === TOOL_CALL_START_EVENT) {
    const name = String(event?.toolCallName ?? "")
    if (name === GENERATE_TOOL && !collected.generateToolCallId) {
      collected.generateToolCallId = textOf(event?.toolCallId)
    }
    return
  }
  if (type === CUSTOM_EVENT) {
    collectCustomEvent(collected, String(event?.name ?? ""), event?.value)
    return
  }
  if (type === RUN_ERROR_EVENT) {
    collected.failure ??= upstreamError(502, runErrorMessage(event), { code: "run_error" })
    return
  }
  if (type === RUN_FINISHED_EVENT) collected.finished = true
}

function createRunCollector() {
  const collected = { confirmation: null, generateToolCallId: "", taskId: "", text: "", failure: null, finished: false }
  const textChannels = new Map()
  const reader = createAguiEventReader({
    onEvent: (event) => {
      collectAssistantText(collected, textChannels, event)
      collectRunEvent(collected, event)
    },
    onMalformed: () => {
      collected.failure ??= upstreamError(502, ERROR_TEXT.streamMalformed, { code: "stream_malformed" })
    },
    shouldStop: () => Boolean(collected.failure),
  })
  return { push: (chunk) => reader.push(chunk), collected }
}

async function runChatTurn({ token, threadId, modelId, message, signal, fetchImpl }) {
  const response = await openRun({ token, threadId, modelId, messages: [message], signal, fetchImpl })
  const collector = createRunCollector()
  await pumpEventStream({ response, signal, push: collector.push, isDone: () => Boolean(collector.collected.failure) })
  const { collected } = collector
  if (collected.failure) throw collected.failure
  if (!collected.finished) throw upstreamError(502, ERROR_TEXT.streamInterrupted, { code: "stream_interrupted" })
  return collected
}

function userMessage(content) {
  return { id: `msg-${randomUUID().slice(0, 8)}`, role: "user", content }
}

function toolResultMessage(toolCallId, result) {
  return { id: `tool-result-${randomUUID().slice(0, 8)}`, role: "tool", toolCallId, content: JSON.stringify(result) }
}

async function requestSongConfirmation({ token, threadId, modelId, input, signal, fetchImpl }) {
  let collected = await runChatTurn({ token, threadId, modelId, message: userMessage(input), signal, fetchImpl })
  for (const prompt of followUpPrompts(input)) {
    if (collected.confirmation) break
    collected = await runChatTurn({ token, threadId, modelId, message: userMessage(prompt), signal, fetchImpl })
  }
  if (!collected.confirmation) {
    const summary = sanitizeText(collected.text, REPLY_SUMMARY_LIMIT)
    throw upstreamError(
      502,
      summary ? `${ERROR_TEXT.audioQuoteMissing}：${summary}` : ERROR_TEXT.audioQuoteMissing,
      { code: "quote_missing" },
    )
  }
  return collected.confirmation
}

async function submitSongGeneration({ token, threadId, modelId, confirmation, signal, fetchImpl }) {
  const message = toolResultMessage(confirmation.renderId, { confirmed: true, values: confirmation.values })
  const collected = await runChatTurn({ token, threadId, modelId, message, signal, fetchImpl })
  if (!collected.taskId) throw upstreamError(502, ERROR_TEXT.audioTaskMissing, { code: "task_missing" })
  return collected.taskId
}

function isSongObject(song) {
  return Boolean(song) && typeof song === "object" && !Array.isArray(song)
}

function isPlaceholderSong(song) {
  return song.is_deleted === true
    && statusOf(song.song_status) === "GENERATING"
    && textOf(song.song_id).includes(PLACEHOLDER_MARK)
}

function pickSong(songs) {
  const downloadable = songs.filter((song) => song.is_deleted !== true && textOf(song.song_url))
  return downloadable[downloadable.length - 1] ?? null
}

function failureText(task, fallbackStatus) {
  const reason = textOf(task?.fail_reason)
  if (reason) return sanitizeText(reason)
  return `作歌任务状态：${fallbackStatus || "未知"}`
}

export function generationOutcome(task) {
  const taskStatus = statusOf(task?.task_status)
  const songs = (Array.isArray(task?.songs) ? task.songs : []).filter(isSongObject).filter((song) => !isPlaceholderSong(song))
  const failed = FAILED_SONG_STATES.has(taskStatus)
    || songs.some((song) => song.is_deleted !== true && FAILED_SONG_STATES.has(statusOf(song.song_status)))
  if (failed) return { kind: "failed", message: failureText(task, taskStatus) }
  const completed = songs.length > 0
    && songs.every((song) => song.is_deleted === true || (COMPLETE_SONG_STATES.has(statusOf(song.song_status)) && textOf(song.song_url)))
  if (COMPLETE_TASK_STATES.has(taskStatus) && completed) {
    const song = pickSong(songs)
    if (song) return { kind: "ready", song }
  }
  return { kind: "pending" }
}

async function readGenerationTask({ token, threadId, modelId, taskId, signal, fetchImpl }) {
  const payload = await requestJson(ENDPOINTS.generationStatus, {
    token,
    method: "POST",
    body: { task_id: taskId, threadId, state: { model_id: modelId } },
    signal,
    fetchImpl,
  })
  const task = payload?.generation_task
  if (!task || typeof task !== "object") throw upstreamError(502, ERROR_TEXT.audioTaskMissing, { code: "task_missing" })
  return task
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}

async function awaitGeneratedSong({ token, threadId, modelId, taskId, signal, fetchImpl, pollIntervalMs }) {
  for (;;) {
    const task = await readGenerationTask({ token, threadId, modelId, taskId, signal, fetchImpl })
    const outcome = generationOutcome(task)
    if (outcome.kind === "ready") return outcome.song
    if (outcome.kind === "failed") throw upstreamError(502, outcome.message, { code: "generation_failed" })
    await delay(pollIntervalMs, signal)
  }
}

async function openAudioBody(url, { headers, signal, fetchImpl }) {
  try {
    return await requestBinaryStream(url, { headers, signal, fetchImpl })
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError" || error?.status === 499) throw abortError()
    return null
  }
}

async function openSongAudio({ token, song, signal, fetchImpl }) {
  const directUrl = textOf(song?.song_url).replace(/^http(?=:)/, "https")
  if (directUrl) {
    const response = await openAudioBody(directUrl, { headers: { accept: "*/*" }, signal, fetchImpl })
    if (response) return response
  }
  const songId = textOf(song?.song_id)
  if (songId) {
    const response = await openAudioBody(buildUrl(ENDPOINTS.audioContent, { songId }), {
      headers: requestHeaders(token, "*/*"),
      signal,
      fetchImpl,
    })
    if (response) return response
  }
  throw upstreamError(502, ERROR_TEXT.audioMissing, { code: "audio_missing" })
}

function concatBytes(chunks, totalLength) {
  if (chunks.length === 1) return chunks[0]
  const merged = new Uint8Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

async function pumpBody(reader, controller) {
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) {
        controller.close()
        return
      }
      if (value?.byteLength) controller.enqueue(value)
    }
  } catch (error) {
    try {
      controller.error(error)
    } catch {}
  }
}

async function peekAudioStream(response) {
  const reader = response.body.getReader()
  const head = []
  let headLength = 0
  let finished = false
  while (headLength < AUDIO_HEAD_PROBE_BYTES) {
    const { value, done } = await reader.read()
    if (done) {
      finished = true
      break
    }
    head.push(value)
    headLength += value.byteLength
  }
  if (headLength === 0) throw upstreamError(502, ERROR_TEXT.audioEmpty, { code: "audio_empty" })
  const headBytes = concatBytes(head, headLength)
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(headBytes)
      if (finished) controller.close()
      else void pumpBody(reader, controller)
    },
    cancel(reason) {
      void reader.cancel(reason)
    },
  })
  return { mime: audioMime(headBytes), stream }
}

export async function handleAudioSpeech({
  token,
  body,
  autoConfirm = false,
  signal,
  fetchImpl = fetch,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
} = {}) {
  if (!token) return responseForError(upstreamError(401, ERROR_TEXT.signInMissing, { signIn: "expired" }))
  if (!autoConfirm) {
    return responseForError(upstreamError(403, ERROR_TEXT.audioAutoConfirmRequired, { code: "audio_auto_confirm_required" }))
  }
  const modelId = textOf(body?.model)
  if (!isAudioOnlyModel(modelId)) {
    return responseForError(upstreamError(400, ERROR_TEXT.audioModelRequired, { code: "audio_model_required" }))
  }
  const input = textOf(body?.input)
  if (!input) return responseForError(upstreamError(400, ERROR_TEXT.audioInputMissing, { code: "empty_input" }))
  try {
    const threadId = await createSession({ token, signal, fetchImpl })
    const confirmation = await requestSongConfirmation({ token, threadId, modelId, input, signal, fetchImpl })
    const taskId = await submitSongGeneration({ token, threadId, modelId, confirmation, signal, fetchImpl })
    const song = await awaitGeneratedSong({ token, threadId, modelId, taskId, signal, fetchImpl, pollIntervalMs })
    const upstreamAudio = await openSongAudio({ token, song, signal, fetchImpl })
    const { mime, stream } = await peekAudioStream(upstreamAudio)
    return new Response(stream, { status: 200, headers: { "content-type": mime || DEFAULT_AUDIO_MIME } })
  } catch (error) {
    return responseForError(error)
  }
}
