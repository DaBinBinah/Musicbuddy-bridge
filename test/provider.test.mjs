import assert from "node:assert/strict"
import test from "node:test"
import * as pluginModule from "../index.mjs"
import { createProxyServer } from "../bin/musicbuddy-bridge-api.mjs"
import { handleAudioSpeech } from "../src/audio.mjs"
import { parseCredential, startWechatQrLogin, verifyManualToken } from "../src/auth.mjs"
import { chromiumLaunchArguments } from "../src/browser-runtime.mjs"
import { clearSessionCache, handleChatCompletion } from "../src/client.mjs"
import { clearCatalogCache } from "../src/models.mjs"
import { clearDailyLoginCache, clearPlanNameCache } from "../src/quota.mjs"

function sseResponse(events) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  })
}

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

test("index.mjs exports only MusicbuddyBridgePlugin function", () => {
  assert.deepEqual(Object.keys(pluginModule), ["MusicbuddyBridgePlugin"])
  assert.equal(typeof pluginModule.MusicbuddyBridgePlugin, "function")
})

test("auth.options keys satisfy Magpie lowercase regex", async () => {
  const hooks = await pluginModule.MusicbuddyBridgePlugin()
  assert.ok(Array.isArray(hooks.auth.options))
  for (const opt of hooks.auth.options) {
    assert.match(opt.key, /^[a-z0-9_-]{1,40}$/)
  }
})

test("config() registers musicbuddy provider with 10 static models", async () => {
  const hooks = await pluginModule.MusicbuddyBridgePlugin()
  const cfg = {}
  hooks.config(cfg)
  assert.equal(cfg.provider.musicbuddy.name, "MusicBuddy")
  assert.equal(Object.keys(cfg.provider.musicbuddy.models).length, 10)
  assert.equal(cfg.provider.musicbuddy.models["ds-v4.1-flash-official"].rate, 0.1)
  assert.equal(cfg.provider.musicbuddy.models["mureka_9.5"].capabilities.output.audio, true)
})

test("provider.models() loads live catalog and falls back on upstream failure", async () => {
  clearCatalogCache()
  let calls = 0
  const fetchImpl = async (url) => {
    calls += 1
    assert.match(String(url), /\/api\/agui\/models/)
    return jsonRes({
      ok: true,
      models: [
        { id: "ds-v4.1-flash-official", label: "DeepSeek V4.1 Flash", category: "text", costMultiplier: 0.1 },
        { id: "versea", label: "词海", category: "lyrics", costMultiplier: 0.1 },
        { id: "mureka_9.5", label: "Mureka 9.5", category: "music" },
      ],
    })
  }
  const hooks = await pluginModule.MusicbuddyBridgePlugin({}, { fetchImpl })
  const unsigned = await hooks.provider.models(null, {})
  assert.equal(Object.keys(unsigned).length, 10)
  assert.equal(calls, 0)
  const catalog1 = await hooks.provider.models(null, { auth: { access: JSON.stringify({ token: "tok-1" }) } })
  const catalog2 = await hooks.provider.models(null, { auth: { access: JSON.stringify({ token: "tok-1" }) } })
  assert.equal(calls, 1)
  assert.deepEqual(Object.keys(catalog1), ["ds-v4.1-flash-official", "versea", "mureka_9.5"])
  assert.equal(catalog2["versea"].name, "词海（作词）")

  clearCatalogCache()
  const failingHooks = await pluginModule.MusicbuddyBridgePlugin({}, {
    fetchImpl: async () => jsonRes({ ok: false, message: "boom" }, 502),
  })
  const fallback = await failingHooks.provider.models(null, { auth: { access: "tok-2" } })
  assert.equal(fallback[Symbol.for("magpie.fellBack")], true)
  assert.equal(Object.keys(fallback).length, 10)
})

test("handleChatCompletion streams reasoning and text deltas as OpenAI SSE", async () => {
  clearSessionCache()
  const fetchImpl = async (url) => {
    const href = String(url)
    if (href.endsWith("/api/agui/sessions/create")) {
      return jsonRes({ ok: true, session: { id: "thread-1" } })
    }
    if (href.endsWith("/api/agui/chat")) {
      return sseResponse([
        { type: "REASONING_MESSAGE_CONTENT", messageId: "m1", delta: "先思考" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "你好，" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "世界" },
        { type: "RUN_FINISHED" },
      ])
    }
    throw new Error(`unexpected url: ${href}`)
  }
  const res = await handleChatCompletion({
    token: "tok-stream",
    body: {
      model: "ds-v4.1-flash-official",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    },
    fetchImpl,
  })
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.match(text, /"reasoning_content":"先思考"/)
  assert.match(text, /"content":"你好，"/)
  assert.match(text, /"content":"世界"/)
  assert.match(text, /"finish_reason":"stop"/)
  assert.match(text, /data: \[DONE\]/)
})

test("handleChatCompletion reuses threadId and retries fresh session on 409 run_in_progress", async () => {
  clearSessionCache()
  let sessionCount = 0
  const chatCalls = []
  const fetchImpl = async (url, init) => {
    const href = String(url)
    if (href.endsWith("/api/agui/sessions/create")) {
      sessionCount += 1
      return jsonRes({ ok: true, session: { id: `thread-${sessionCount}` } })
    }
    if (href.endsWith("/api/agui/chat")) {
      const payload = JSON.parse(init.body)
      chatCalls.push({ threadId: payload.threadId, count: payload.messages.length })
      if (chatCalls.length === 2) {
        return jsonRes({ error: { type: "run_in_progress", message: "busy" } }, 409)
      }
      return sseResponse([
        { type: "TEXT_MESSAGE_CONTENT", messageId: `m-${chatCalls.length}`, delta: "ok" },
        { type: "RUN_FINISHED" },
      ])
    }
    throw new Error(`unexpected url: ${href}`)
  }

  const r1 = await handleChatCompletion({
    token: "tok-retry",
    body: { model: "glm-5.3", stream: false, messages: [{ role: "user", content: "turn 1" }] },
    fetchImpl,
  })
  assert.equal(r1.status, 200)

  const r2 = await handleChatCompletion({
    token: "tok-retry",
    body: {
      model: "glm-5.3",
      stream: false,
      messages: [
        { role: "user", content: "turn 1" },
        { role: "assistant", content: "ok" },
        { role: "user", content: "turn 2" },
      ],
    },
    fetchImpl,
  })
  assert.equal(r2.status, 200)
  assert.equal(sessionCount, 2)
  assert.deepEqual(chatCalls, [
    { threadId: "thread-1", count: 1 },
    { threadId: "thread-1", count: 1 },
    { threadId: "thread-2", count: 3 },
  ])
})

test("dynamic tool_bridge translates <client_tool_call> across split SSE chunks", async () => {
  clearSessionCache()
  let enabled = false
  const receivedBodies = []
  const fetchImpl = async (url, init) => {
    const href = String(url)
    if (href.endsWith("/api/agui/sessions/create")) {
      return jsonRes({ ok: true, session: { id: `t-${receivedBodies.length + 1}` } })
    }
    if (href.endsWith("/api/agui/chat")) {
      receivedBodies.push(JSON.parse(init.body))
      return sseResponse([
        { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "正在查询 <client_tool_" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: 'call>{"name":"get_weather","arguments":{"city":"Shanghai"}}</client_tool_call>' },
        { type: "RUN_FINISHED" },
      ])
    }
    throw new Error(`unexpected url: ${href}`)
  }

  const hooks = await pluginModule.MusicbuddyBridgePlugin(
    { magpie: { option: (_provider, key) => (key === "tool_bridge" ? enabled : false) } },
    { fetchImpl },
  )
  const client = await hooks.auth.loader(async () => ({ access: "tok-tools" }))

  const reqBody = {
    model: "glm-5.3",
    stream: true,
    tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }],
    messages: [{ role: "user", content: "上海天气" }],
  }

  // Disabled first: no <client_tools> injected
  const resOff = await client.fetch("https://www.musicbuddy.cn/openapi/musicbuddy/chat/completions", {
    method: "POST",
    body: JSON.stringify(reqBody),
  })
  const textOff = await resOff.text()
  assert.doesNotMatch(receivedBodies[0].messages[0].content, /<client_tools>/)
  assert.match(textOff, /"finish_reason":"stop"/)

  // Dynamically toggled ON without reloading plugin
  enabled = true
  clearSessionCache()
  const resOn = await client.fetch("https://www.musicbuddy.cn/openapi/musicbuddy/chat/completions", {
    method: "POST",
    body: JSON.stringify(reqBody),
  })
  const textOn = await resOn.text()
  assert.match(receivedBodies[1].messages[0].content, /<client_tools>/)
  assert.match(textOn, /"tool_calls":\[\{"index":0/)
  assert.match(textOn, /"name":"get_weather"/)
  assert.match(textOn, /"finish_reason":"tool_calls"/)
})

test("handleAudioSpeech completes quote confirmation, polls task, and streams MP3", async () => {
  let chatTurn = 0
  let pollTurn = 0
  const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xaa, 0xbb, 0xcc, 0xdd])
  const fetchImpl = async (url) => {
    const href = String(url)
    if (href.endsWith("/api/agui/sessions/create")) {
      return jsonRes({ ok: true, session: { id: "audio-thread-1" } })
    }
    if (href.endsWith("/api/agui/chat")) {
      chatTurn += 1
      if (chatTurn === 1) {
        return sseResponse([
          { type: "TOOL_CALL_START", toolCallName: "generate_song", toolCallId: "tc-1" },
          {
            type: "CUSTOM",
            name: "render.generate_song",
            value: {
              render_id: "render-1",
              props: {
                pending_confirmation: {
                  action: "generate_song",
                  fields: [{ key: "style" }],
                  values: { style: "民谣", ignored: true },
                },
              },
            },
          },
          { type: "RUN_FINISHED" },
        ])
      }
      return sseResponse([
        { type: "CUSTOM", name: "song_task", value: { task_id: "task-99" } },
        { type: "RUN_FINISHED" },
      ])
    }
    if (href.endsWith("/api/agui/generation-status")) {
      pollTurn += 1
      if (pollTurn === 1) {
        return jsonRes({ ok: true, generation_task: { task_status: "RUNNING", songs: [] } })
      }
      return jsonRes({
        ok: true,
        generation_task: {
          task_status: "SUCCESS",
          songs: [{ song_id: "s1", song_status: "COMPLETED", song_url: "https://cdn.example.com/song.mp3" }],
        },
      })
    }
    if (href === "https://cdn.example.com/song.mp3") {
      return new Response(mp3Bytes, { status: 200, headers: { "content-type": "application/octet-stream" } })
    }
    throw new Error(`unexpected url: ${href}`)
  }

  const blockedRes = await handleAudioSpeech({ token: "tok", body: { model: "mureka_9.5", input: "写一首温暖民谣" }, fetchImpl })
  assert.equal(blockedRes.status, 403)
  assert.equal(chatTurn, 0)

  const badRes = await handleAudioSpeech({ token: "tok", body: { model: "glm-5.3", input: "写首歌" }, autoConfirm: true, fetchImpl })
  assert.equal(badRes.status, 400)

  const okRes = await handleAudioSpeech({
    token: "tok",
    body: { model: "mureka_9.5", input: "写一首温暖民谣" },
    autoConfirm: true,
    fetchImpl,
    pollIntervalMs: 1,
  })
  assert.equal(okRes.status, 200)
  assert.equal(okRes.headers.get("content-type"), "audio/mpeg")
  const out = new Uint8Array(await okRes.arrayBuffer())
  assert.deepEqual(out, mp3Bytes)
})

test("manual token, WeChat QR login, usage card, and daily login bootstrap dedup", async () => {
  clearDailyLoginCache()
  clearPlanNameCache()
  let bootstrapCalls = 0
  let qrPollCalls = 0

  const fetchImpl = async (url) => {
    const href = String(url)
    if (href.includes("/passport/v1/common/getReqId")) return jsonRes({ code: "0", data: "req-123" })
    if (href.includes("/passport/v1/wx/createMpQRCode")) return jsonRes({ code: "0", data: "https://mp.weixin.qq.com/qr?ticket=abc" })
    if (href.includes("/passport/v1/qrCode/login")) {
      qrPollCalls += 1
      if (qrPollCalls < 2) return jsonRes({ code: "1", success: false })
      return jsonRes({ code: "0", success: true, data: { token: "qr-token-xyz" } })
    }
    if (href.endsWith("/user/info")) return jsonRes({ code: "0", data: { accountId: "10086", displayName: "MusicMaker" } })
    if (href.endsWith("/api/points/current")) {
      return jsonRes({ code: "0", data: { availablePoints: 10996, frozenPoints: 300, totalPoints: 11296, productId: "" } })
    }
    if (href.endsWith("/api/points/upcoming-expirations")) {
      return jsonRes({ code: "0", data: { totalExpiringPoints: 1000, windowDays: 1 } })
    }
    if (href.endsWith("/api/session/bootstrap")) {
      bootstrapCalls += 1
      return jsonRes({ code: "0", data: {} })
    }
    throw new Error(`unexpected url: ${href}`)
  }

  assert.deepEqual(parseCredential({ access: "Bearer raw-tok" }), { token: "raw-tok", accountId: "" })

  const manual = await verifyManualToken(JSON.stringify({ token: "tok-manual" }), { fetchImpl })
  assert.equal(manual.type, "success")
  assert.equal(manual.accountId, "MusicMaker")
  assert.equal(bootstrapCalls, 1)

  const qrFlow = await startWechatQrLogin({ fetchImpl, pollIntervalMs: 10, timeoutMs: 5000 })
  const pageRes = await fetch(qrFlow.url)
  const html = await pageRes.text()
  assert.match(html, /https:\/\/mp\.weixin\.qq\.com\/qr\?ticket=abc/)
  const qrAuth = await qrFlow.wait()
  assert.equal(qrAuth.type, "success")
  assert.equal(qrAuth.metadata.kind, "wechat_qr")
  assert.equal(bootstrapCalls, 1)

  const hooks = await pluginModule.MusicbuddyBridgePlugin({}, { fetchImpl })
  const usage = await hooks.auth.usage(async () => ({ access: qrAuth.access }))
  assert.equal(usage.plan, "免费版")
  assert.equal(usage.user, "MusicMaker")
  assert.equal(usage.windows.length, 3)
  assert.equal(usage.windows[0].display, "10,996")
  assert.equal(usage.windows[1].display, "300")
  assert.equal(bootstrapCalls, 1)
})

test("standalone proxy enforces API key, Host, Origin, JSON Content-Type, and audio_auto_confirm", async () => {
  const { server, apiKey } = createProxyServer({
    host: "127.0.0.1",
    port: 0,
    envToken: "upstream-secret-token",
    audioAutoConfirm: false,
  })
  assert.ok(apiKey && apiKey.length >= 32)
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const base = `http://127.0.0.1:${address.port}`
  try {
    const health = await fetch(`${base}/health`)
    assert.equal(health.status, 200)

    const noKey = await fetch(`${base}/v1/models`)
    assert.equal(noKey.status, 401)

    const crossOrigin = await fetch(`${base}/v1/models`, {
      headers: { authorization: `Bearer ${apiKey}`, origin: "https://evil.example" },
    })
    assert.equal(crossOrigin.status, 403)

    const nonJson = await fetch(`${base}/v1/audio/speech`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "text/plain" },
      body: JSON.stringify({ model: "mureka_9.5", input: "song" }),
    })
    assert.equal(nonJson.status, 415)

    const audioOff = await fetch(`${base}/v1/audio/speech`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "mureka_9.5", input: "song" }),
    })
    assert.equal(audioOff.status, 403)

    const okModels = await fetch(`${base}/v1/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
    })
    assert.equal(okModels.status, 200)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }

  const args = chromiumLaunchArguments({ port: 0, profile: "/tmp/p", url: "https://www.musicbuddy.cn/app" })
  assert.ok(!args.includes("--remote-allow-origins=*"))
})
