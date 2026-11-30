/**
 * Taskbar flash when a turn ends ("任务完成提醒").
 *
 * Merged from the standalone `dsh-session-notify` plugin, with one difference:
 * it is **off by default** and lives behind the plugin's own settings switch
 * (`state.settings.notify`), so the plugin stays quiet until the user turns it on.
 *
 * ## When it fires
 *
 *   - primary: the `agent/status` edge `running -> idle` (the agent really went idle);
 *   - fallback: `session/event` with `turn/end` (the turn finished, but a derived
 *     subagent may still be running).
 *
 * Both are registered with `{ global: true }`: Cordis only propagates events inside
 * the current fiber otherwise, and the edge we care about belongs to other agents.
 * The two paths overlap, so {@link createNotifier} debounces them.
 *
 * ## Why flash and not a badge
 *
 * Windows has no public "red dot" API for taskbar buttons; `FlashWindowEx` is the
 * closest thing to WeChat's orange blink. In persistent mode it keeps blinking
 * until the window comes to the foreground, capped by `maxMinutes`.
 */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The flashing script ships next to this module. */
const FLASH_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'notify-flash.ps1')

/** `notify.log` is rotated once it passes this size (one line per reminder). */
const LOG_LIMIT = 256 * 1024

/** Each agent keeps one status entry, so a long-lived host cannot grow this map forever. */
const MAX_TRACKED_AGENTS = 500

/**
 * `powershell.exe` by absolute path: the host is a GUI process and `PATH` is not
 * guaranteed to contain System32, so `spawn('powershell.exe')` can fail with ENOENT.
 */
const PS_EXE = (() => {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  const absolute = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    return existsSync(absolute) ? absolute : 'powershell.exe'
  } catch {
    return 'powershell.exe'
  }
})()

/** Tuning for the flash itself; the settings switch only decides whether it runs. */
export const NOTIFY_DEFAULTS = {
  persistent: true,
  flashCount: 4,
  maxMinutes: 15,
  includeSubagents: false,
  processName: 'DeepSeek Harness',
  debounceMs: 1500,
}

/** `$DSH_HOME` first, then `~/.dsh` — the same home the rest of the plugin uses. */
function dshHome() {
  const explicit = process.env.DSH_HOME
  if (explicit && explicit.trim()) return explicit.trim()
  return join(homedir(), '.dsh')
}

/** One line per reminder, rotated so a long session cannot fill the disk. */
function writeLog(line) {
  try {
    const file = join(dshHome(), 'remote-suite', 'notify.log')
    mkdirSync(dirname(file), { recursive: true })
    try {
      if (statSync(file).size > LOG_LIMIT) renameSync(file, `${file}.1`)
    } catch {
      // Missing file on the first write.
    }
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* logging must never break the agent loop */
  }
}

/**
 * Run the flash script without blocking the agent loop.
 *
 * `detached: true` is deliberately not used: on Windows it sets DETACHED_PROCESS,
 * and `powershell.exe` then exits with code 0 without running a single line.
 */
function spawnFlash(why, options, log) {
  const persistent = options.persistent !== false
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', FLASH_SCRIPT]
  const extra = ['-ProcessNames', String(options.processName || 'DeepSeek Harness')]
  if (persistent) {
    extra.push('-Persistent', '-MaxMinutes', String(Math.max(1, Number(options.maxMinutes) || 15)))
  } else {
    extra.push('-Count', String(Math.max(0, Number(options.flashCount) || 0)))
  }
  args.push(...extra, '-LogPath', join(dshHome(), 'remote-suite', 'notify.log'))
  try {
    log(`spawn ${PS_EXE} ${args.join(' ')}`)
    const child = spawn(PS_EXE, args, { windowsHide: true, detached: false, stdio: 'ignore' })
    child.on('error', (error) => log(`spawn failed: ${error && error.message}`))
    child.unref()
  } catch (error) {
    log(`spawn threw: ${error && error.message}`)
  }
  log(`remind (${why}) mode=${persistent ? 'persistent' : `count=${options.flashCount}`}`)
}

/**
 * A subagent session, as opposed to a user fork.
 *
 * `sessions.fork()` also sets `parentSession` on ordinary top-level forks, so only
 * `header.origin === 'subagent'` (or a non-zero delegation depth) counts — otherwise
 * "my session does not flash" would be the symptom.
 */
export function isSubagentSession(session) {
  const header = session && session.header
  if (!header || typeof header !== 'object') return false
  if (header.origin === 'subagent') return true
  return typeof header.delegationDepth === 'number' && header.delegationDepth > 0
}

function sessionIdOf(session) {
  if (!session) return 'unknown'
  return String(session.id !== undefined ? session.id : (session.header && session.header.id) || 'unknown')
}

function isAgentLike(value) {
  return !!value && typeof value === 'object' && (value.session !== undefined || value.id !== undefined)
}

/** Pull `{ agent, status }` out of the shapes the host may pass. */
function asAgentStatus(args) {
  const [a, b] = args
  if (a && typeof a === 'object' && typeof a.status === 'string') {
    return { agent: a.agent || (isAgentLike(b) ? b : undefined), status: a.status }
  }
  if (isAgentLike(a) && b && typeof b === 'object' && typeof b.status === 'string') return { agent: a, status: b.status }
  if (isAgentLike(a) && typeof b === 'string') return { agent: a, status: b }
  return { agent: undefined, status: undefined }
}

/** Pull `{ session, event }` out of the shapes the host may pass. */
function asSessionEvent(args) {
  const [a, b] = args
  if (a && typeof a === 'object' && a.event && typeof a.event === 'object' && typeof a.event.type === 'string') {
    return { session: a.session, event: a.event }
  }
  if (b && typeof b === 'object' && typeof b.type === 'string') return { session: a, event: b }
  if (a && typeof a === 'object' && typeof a.type === 'string') return { session: undefined, event: a }
  return { session: a, event: b }
}

/**
 * Turn host events into flash calls.
 *
 * Both handlers are async and re-check `isEnabled()` on every event, so flipping the
 * switch in settings takes effect immediately (no remount, no restart).
 *
 * @param deps - `{ isEnabled, flash, log?, debounceMs?, includeSubagents? }`.
 * @returns `{ agentStatus, sessionEvent, dispose }`.
 */
export function createNotifier({ isEnabled, flash, log = () => {}, debounceMs, includeSubagents } = {}) {
  const gap = Number(debounceMs === undefined ? NOTIFY_DEFAULTS.debounceMs : debounceMs) || 0
  const wantSubagents = includeSubagents === true
  let lastFlashAt = 0
  const prevStatus = new Map()

  async function enabled() {
    try {
      return (await isEnabled()) === true
    } catch {
      return false
    }
  }

  async function fire(why) {
    if (!(await enabled())) return false
    const now = Date.now()
    if (now - lastFlashAt < gap) {
      log(`skip debounce (${why})`)
      return false
    }
    lastFlashAt = now
    try {
      flash(why)
    } catch (error) {
      log(`flash threw: ${error && error.message}`)
    }
    return true
  }

  return {
    /** Handle an `agent/status` event; returns whether it flashed. */
    async agentStatus(args) {
      const { agent, status } = asAgentStatus(Array.isArray(args) ? args : [args])
      if (!agent || typeof status !== 'string') return false
      const id = agent.id === undefined || agent.id === null ? '' : String(agent.id)
      if (id === '') return false
      if (prevStatus.size > MAX_TRACKED_AGENTS) prevStatus.clear()
      const previous = prevStatus.get(id)
      prevStatus.set(id, status)
      if (status !== 'idle' || previous !== 'running') return false
      if (!wantSubagents && isSubagentSession(agent.session)) {
        log(`skip subagent session=${sessionIdOf(agent.session)}`)
        return false
      }
      return fire(`idle session=${sessionIdOf(agent.session)}`)
    },

    /** Handle a `session/event`; returns whether it flashed. */
    async sessionEvent(args) {
      const { session, event } = asSessionEvent(Array.isArray(args) ? args : [args])
      if (!event || event.type !== 'turn/end') return false
      if (!wantSubagents && isSubagentSession(session)) {
        log(`skip subagent turn-end session=${sessionIdOf(session)}`)
        return false
      }
      return fire(`turn-end session=${sessionIdOf(session)}`)
    },

    dispose() {
      prevStatus.clear()
    },
  }
}

/**
 * Register the reminder on the host context.
 *
 * `on` is `ctx.on` (Cordis), `loadSettings` returns the persisted settings object.
 * The switch lives in that object as `notify`, which is read on every event.
 *
 * @param deps - `{ on, loadSettings, log?, options? }`.
 * @returns dispose function.
 */
export function installSessionNotify({ on, loadSettings, log = writeLog, options = {} } = {}) {
  if (process.platform !== 'win32') return () => {}
  if (typeof on !== 'function' || typeof loadSettings !== 'function') return () => {}
  const config = { ...NOTIFY_DEFAULTS, ...options }
  const notifier = createNotifier({
    isEnabled: async () => {
      const settings = await loadSettings()
      return !!settings && settings.notify === true
    },
    flash: typeof config.flash === 'function' ? config.flash : (why) => spawnFlash(why, config, log),
    log,
    debounceMs: config.debounceMs,
    includeSubagents: config.includeSubagents === true,
  })

  // Returning the promise matters for tests (the flash is async); the host ignores
  // event return values, so this costs nothing in production.
  const offs = [
    on('agent/status', (...args) => notifier.agentStatus(args), { global: true }),
    on('session/event', (...args) => notifier.sessionEvent(args), { global: true }),
  ]
  return () => {
    notifier.dispose()
    for (const off of offs) {
      try {
        if (typeof off === 'function') off()
      } catch {
        /* a disposer that throws must not stop the others */
      }
    }
  }
}
