// Runs a packaged Orca hidden on a throwaway profile and drives its window over CDP.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = 9577
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function createProfile() {
  const root = mkdtempSync(join(tmpdir(), 'orca-check-'))
  const home = join(root, 'home')
  const data = join(root, 'data')
  mkdirSync(home)
  mkdirSync(data)
  // An Orca terminal sets ORCA_* for its own server; inherited, they would aim the test at a real profile.
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith('ORCA_'))
  const env = {
    ...Object.fromEntries(inherited),
    HOME: home,
    USERPROFILE: home,
    ORCA_BACKGROUND_LAUNCH: '1',
    ORCA_E2E_HEADLESS: '1',
    ORCA_E2E_USER_DATA_DIR: data,
    ORCA_E2E_HOME_DIR: home,
    ORCA_USER_DATA_PATH: data
  }
  for (const name of ['NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE']) {
    delete env[name]
  }
  return {
    data,
    env,
    remove: () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  }
}

export async function openApp(executable, profile, extraArgs = []) {
  const child = spawn(
    executable,
    [
      `--user-data-dir=${profile.data}`,
      '--use-mock-keychain',
      '--password-store=basic',
      `--remote-debugging-port=${PORT}`,
      '--remote-allow-origins=*',
      ...extraArgs
    ],
    { env: profile.env, stdio: 'ignore' }
  )
  const exited = new Promise((resolve) => child.once('exit', resolve))
  const close = async () => {
    child.kill()
    await Promise.race([exited, sleep(10_000)])
    child.kill('SIGKILL')
  }
  try {
    const socket = await connect(child)
    return { ...pageControls(socket), close }
  } catch (error) {
    await close()
    throw error
  }
}

async function connect(child) {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Orca exited with code ${child.exitCode} before its window opened`)
    }
    const pages = await fetch(`http://127.0.0.1:${PORT}/json/list`)
      .then((response) => response.json())
      .catch(() => [])
    const page = pages.find((entry) => entry.url.includes('renderer/index.html'))
    if (page) {
      const socket = new WebSocket(page.webSocketDebuggerUrl)
      await new Promise((resolve, reject) => {
        socket.onopen = resolve
        socket.onerror = reject
      })
      return socket
    }
    await sleep(500)
  }
  throw new Error('Orca did not open a window within 90 seconds')
}

function pageControls(socket) {
  let nextId = 0
  const waiting = new Map()
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data)
    waiting.get(message.id)?.(message.result)
    waiting.delete(message.id)
  }
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++nextId
      waiting.set(id, resolve)
      socket.send(JSON.stringify({ id, method, params }))
    })
  const evaluate = async (expression) =>
    (await send('Runtime.evaluate', { expression, returnByValue: true }))?.result?.value
  const waitFor = async (what, expression, timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await evaluate(expression)) {
        return
      }
      await sleep(500)
    }
    const text = await evaluate('document.body.innerText.slice(0, 600)')
    throw new Error(`Timed out waiting for ${what}. The window shows:\n${text}`)
  }
  const typeLine = async (text) => {
    await send('Input.insertText', { text })
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
    await send('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter })
  }
  const ready = async () => {
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false
    })
    await send('Emulation.setFocusEmulationEnabled', { enabled: true })
    for (const section of ['Bots', 'Workspaces', 'Threads']) {
      await waitFor(
        `${section} in the sidebar`,
        `document.body.innerText.split('\\n').includes('${section}')`
      )
    }
  }
  const click = async (label) => {
    const button = `[...document.querySelectorAll('button')].find((e) => e.textContent.trim() === '${label}')`
    await waitFor(`the "${label}" button`, `Boolean(${button})`)
    await evaluate(`${button}.click()`)
  }
  return { evaluate, waitFor, typeLine, ready, click }
}
