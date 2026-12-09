import { execFileSync, spawn } from "node:child_process"
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const WINDOWS_BROWSER_NAMES = [
  "chrome.exe",
  "msedge.exe",
  "brave.exe",
  "vivaldi.exe",
  "chromium.exe",
  "Arc.exe",
]

const WINDOWS_APP_PATHS = [
  "Google\\Chrome\\Application\\chrome.exe",
  "Microsoft\\Edge\\Application\\msedge.exe",
  "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
  "Vivaldi\\Application\\vivaldi.exe",
  "Chromium\\Application\\chrome.exe",
  "Arc\\Arc.exe",
]

const DARWIN_BUNDLES = [
  ["Google Chrome", "Google Chrome"],
  ["Google Chrome Canary", "Google Chrome Canary"],
  ["Microsoft Edge", "Microsoft Edge"],
  ["Chromium", "Chromium"],
  ["Brave Browser", "Brave Browser"],
  ["Vivaldi", "Vivaldi"],
  ["Arc", "Arc"],
]

const UNIX_EXECUTABLES = [
  "google-chrome-stable",
  "google-chrome",
  "chromium",
  "chromium-browser",
  "microsoft-edge-stable",
  "microsoft-edge",
  "brave-browser",
]

const UNIX_ABSOLUTE_PATHS = [
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/opt/google/chrome/chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  "/usr/bin/microsoft-edge-stable",
  "/usr/bin/microsoft-edge",
  "/usr/bin/brave-browser",
]

function isExecutableFile(candidatePath) {
  try {
    if (!statSync(candidatePath).isFile()) return false
    accessSync(candidatePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function firstAccepted(candidates, accept) {
  for (const candidatePath of candidates) {
    if (candidatePath && accept(candidatePath)) return candidatePath
  }
  return ""
}

export function findChromiumBrowser({ platform = process.platform, env = process.env, homeDirectory = homedir(), overridePath = "" } = {}) {
  const configuredPath = String(overridePath || "").trim()
  if (configuredPath) return isExecutableFile(configuredPath) ? configuredPath : ""
  if (platform === "win32") {
    const roots = [env.LOCALAPPDATA, env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.ProgramW6432].filter(Boolean)
    const candidates = []
    for (const relativePath of WINDOWS_APP_PATHS) {
      for (const root of roots) candidates.push(join(root, relativePath))
      candidates.push(join(homeDirectory, "AppData", "Local", relativePath))
    }
    for (const directory of String(env.Path || env.PATH || "").split(";").filter(Boolean)) {
      for (const name of WINDOWS_BROWSER_NAMES) candidates.push(join(directory, name))
    }
    return firstAccepted(candidates, isExecutableFile)
  }
  if (platform === "darwin") {
    const candidates = []
    for (const [bundleName, executableName] of DARWIN_BUNDLES) {
      candidates.push(`/Applications/${bundleName}.app/Contents/MacOS/${executableName}`)
      candidates.push(join(homeDirectory, "Applications", `${bundleName}.app`, "Contents", "MacOS", executableName))
    }
    return firstAccepted(candidates, isExecutableFile)
  }
  const candidates = [...UNIX_ABSOLUTE_PATHS]
  for (const directory of String(env.PATH || "").split(":").filter(Boolean)) {
    for (const name of UNIX_EXECUTABLES) candidates.push(join(directory, name))
  }
  return firstAccepted(candidates, isExecutableFile)
}

export function chromiumLaunchArguments({ port, profile, url }) {
  return [
    `--remote-debugging-port=${port}`,
    "--remote-allow-origins=*",
    `--user-data-dir=${profile}`,
    "--disable-blink-features=AutomationControlled",
    "--exclude-switches=enable-automation",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-extensions",
    "--new-window",
    url,
  ]
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForDebugPort(profile, { timeoutMs, signal } = {}) {
  const portFile = join(profile, "DevToolsActivePort")
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("登录已取消")
    if (existsSync(portFile)) {
      try {
        const [portLine = "", socketPath = ""] = readFileSync(portFile, "utf8").split(/\r?\n/)
        const port = Number(portLine)
        if (Number.isInteger(port) && port > 0 && socketPath.trim()) return port
      } catch {}
    }
    await sleep(120)
  }
  throw new Error(`浏览器调试端口 ${Math.round(timeoutMs / 1000)} 秒内没有就绪`)
}

async function closeThroughDevTools(port) {
  let socket
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`)
    if (!res.ok) return false
    const payload = await res.json()
    const socketUrl = String(payload?.webSocketDebuggerUrl || "")
    if (!socketUrl) return false
    socket = new WebSocket(socketUrl)
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true })
      socket.addEventListener("error", () => reject(new Error("CDP 连接失败")), { once: true })
      setTimeout(() => reject(new Error("CDP 连接超时")), 3000)
    })
    socket.send(JSON.stringify({ id: 1, method: "Browser.close" }))
    await sleep(300)
  } catch {
    return false
  } finally {
    try {
      socket?.close()
    } catch {}
  }
  return true
}

function killProcessTree(child, platform) {
  try {
    if (platform === "win32" && child.pid) {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" })
      return
    }
    child.kill("SIGKILL")
  } catch {}
}

async function removeProfile(profile) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      rmSync(profile, { recursive: true, force: true })
      return
    } catch {
      await sleep(250)
    }
  }
}

export async function launchChromiumLoginWindow({
  url,
  executable,
  profilePrefix = "musicbuddy-bridge-",
  startupTimeoutMs = 20_000,
  platform = process.platform,
  spawnProcess = spawn,
  signal,
} = {}) {
  const profile = mkdtempSync(join(tmpdir(), profilePrefix))
  const child = spawnProcess(executable, chromiumLaunchArguments({ port: 0, profile, url }), {
    stdio: "ignore",
    windowsHide: false,
  })
  let port = 0
  try {
    port = await waitForDebugPort(profile, { timeoutMs: startupTimeoutMs, signal })
  } catch (error) {
    killProcessTree(child, platform)
    await removeProfile(profile)
    throw error
  }
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    const closed = await closeThroughDevTools(port)
    if (!closed) killProcessTree(child, platform)
    await sleep(200)
    await removeProfile(profile)
  }
  return { port, profile, executable, stop }
}

export async function waitForCondition(check, { timeoutMs = 300_000, intervalMs = 1500, signal } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastReason = ""
  while (Date.now() < deadline) {
    if (signal?.aborted) return { done: false, reason: "登录已取消" }
    try {
      const outcome = await check()
      if (outcome?.done) return outcome
      lastReason = outcome?.reason || lastReason
    } catch (error) {
      lastReason = String(error?.message || error)
    }
    await sleep(intervalMs)
  }
  return { done: false, reason: lastReason || "等待登录超时" }
}
