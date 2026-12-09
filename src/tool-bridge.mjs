import { randomUUID } from "node:crypto"

export const OPEN_TAG = "<client_tool_call>"
export const CLOSE_TAG = "</client_tool_call>"

function normalizeTools(tools) {
  const list = Array.isArray(tools) ? tools : []
  const normalized = []
  for (const tool of list) {
    const fn = tool?.type === "function" ? tool.function : tool
    const name = String(fn?.name ?? "").trim()
    if (!name) continue
    normalized.push({
      name,
      description: String(fn?.description ?? "").trim(),
      parameters: fn?.parameters && typeof fn.parameters === "object" ? fn.parameters : { type: "object", properties: {} },
    })
  }
  return normalized
}

export function buildToolBridgePrompt(tools) {
  const normalized = normalizeTools(tools)
  if (!normalized.length) return ""
  const specs = normalized.map((tool) => ({
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    parameters: tool.parameters,
  }))
  return [
    "<client_tools>",
    "You have access to the following external tools. When you need to call a tool, output ONLY one or more XML blocks in this exact format:",
    `${OPEN_TAG}{"name":"<tool_name>","arguments":{...}}${CLOSE_TAG}`,
    "Do not wrap the XML tag in markdown code fences. Wait for the <client_tool_result> before continuing.",
    JSON.stringify(specs),
    "</client_tools>",
  ].join("\n")
}

export function flattenMessageForToolBridge(message) {
  const role = String(message?.role ?? "").toLowerCase()
  const rawContent = typeof message?.content === "string"
    ? message.content
    : Array.isArray(message?.content)
      ? message.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("")
      : ""

  if (role === "tool") {
    const callId = String(message?.tool_call_id ?? "").trim()
    const name = String(message?.name ?? "").trim()
    const attrs = [callId ? `id="${callId}"` : "", name ? `name="${name}"` : ""].filter(Boolean).join(" ")
    return {
      role: "user",
      content: `<client_tool_result${attrs ? ` ${attrs}` : ""}>\n${rawContent}\n</client_tool_result>`,
    }
  }

  if (role === "assistant" && Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) {
    const calls = message.tool_calls.map((call) => {
      const name = String(call?.function?.name ?? call?.name ?? "").trim()
      const rawArgs = call?.function?.arguments ?? call?.arguments ?? "{}"
      let parsedArgs = {}
      if (typeof rawArgs === "string") {
        try {
          parsedArgs = JSON.parse(rawArgs)
        } catch {
          parsedArgs = { _raw: rawArgs }
        }
      } else if (rawArgs && typeof rawArgs === "object") {
        parsedArgs = rawArgs
      }
      return `${OPEN_TAG}${JSON.stringify({ name, arguments: parsedArgs })}${CLOSE_TAG}`
    })
    const combined = [rawContent.trim(), ...calls].filter(Boolean).join("\n")
    return { role: "assistant", content: combined }
  }

  return null
}

function parseToolCallJson(raw) {
  const text = String(raw ?? "").trim()
  if (!text) return null
  try {
    const parsed = JSON.parse(text)
    const name = String(parsed?.name ?? "").trim()
    if (!name) return null
    const args = parsed?.arguments ?? parsed?.input ?? {}
    const serialized = typeof args === "string" ? args : JSON.stringify(args ?? {})
    return {
      id: `call_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
      type: "function",
      function: { name, arguments: serialized },
    }
  } catch {
    return null
  }
}

export function extractToolCalls(text) {
  const source = String(text ?? "")
  const toolCalls = []
  let cleaned = ""
  let cursor = 0
  while (cursor < source.length) {
    const start = source.indexOf(OPEN_TAG, cursor)
    if (start === -1) {
      cleaned += source.slice(cursor)
      break
    }
    const end = source.indexOf(CLOSE_TAG, start + OPEN_TAG.length)
    if (end === -1) {
      cleaned += source.slice(cursor)
      break
    }
    cleaned += source.slice(cursor, start)
    const payload = source.slice(start + OPEN_TAG.length, end)
    const call = parseToolCallJson(payload)
    if (call) {
      toolCalls.push(call)
    } else {
      cleaned += source.slice(start, end + CLOSE_TAG.length)
    }
    cursor = end + CLOSE_TAG.length
  }
  return { text: cleaned.trim(), toolCalls }
}

function trailingTagPrefixLength(buffer, tag) {
  const maxCheck = Math.min(buffer.length, tag.length - 1)
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (buffer.endsWith(tag.slice(0, len))) return len
  }
  return 0
}

export function createToolCallStreamParser({ onText = () => {}, onToolCall = () => {} } = {}) {
  let buffer = ""
  let inTag = false
  let toolIndex = 0

  const drain = (flushAll = false) => {
    while (buffer.length > 0) {
      if (!inTag) {
        const start = buffer.indexOf(OPEN_TAG)
        if (start !== -1) {
          if (start > 0) onText(buffer.slice(0, start))
          buffer = buffer.slice(start + OPEN_TAG.length)
          inTag = true
          continue
        }
        if (flushAll) {
          onText(buffer)
          buffer = ""
          return
        }
        const hold = trailingTagPrefixLength(buffer, OPEN_TAG)
        const safe = buffer.length - hold
        if (safe > 0) {
          onText(buffer.slice(0, safe))
          buffer = buffer.slice(safe)
        }
        return
      }
      const end = buffer.indexOf(CLOSE_TAG)
      if (end !== -1) {
        const raw = buffer.slice(0, end)
        buffer = buffer.slice(end + CLOSE_TAG.length)
        inTag = false
        const call = parseToolCallJson(raw)
        if (call) {
          onToolCall({ index: toolIndex, ...call })
          toolIndex += 1
        } else {
          onText(`${OPEN_TAG}${raw}${CLOSE_TAG}`)
        }
        continue
      }
      if (flushAll) {
        onText(`${OPEN_TAG}${buffer}`)
        buffer = ""
        inTag = false
      }
      return
    }
  }

  return {
    push(delta) {
      if (!delta) return
      buffer += String(delta)
      drain(false)
    },
    flush() {
      drain(true)
    },
    get hasToolCalls() {
      return toolIndex > 0
    },
  }
}
