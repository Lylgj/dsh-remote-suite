// 任务完成提醒（taskbar flash）冒烟测试。
//
// 这个功能有两个失败面：
//   1. 开关必须是「默认关闭、打开才生效」，且切换要立刻生效（宿主每个事件重读设置）；
//   2. 触发条件只认 running→idle 的边沿（外加 turn/end 兜底），子代理必须跳过，
//      两路重叠时靠 debounce 合并成一次。
//
//     node test/notify-smoke.mjs
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApi } from '../lib/api.js'
import { createNotifier, installSessionNotify, isSubagentSession } from '../lib/notify.js'
import { loadState, normalizeSettings } from '../lib/state.js'

/** Collects the `why` of every flash instead of touching the taskbar. */
function recorder() {
  const calls = []
  return { calls, flash: (why) => calls.push(why) }
}

const IDLE = { agent: { id: 'a1', session: { id: 's1' } }, status: 'idle' }
const RUNNING = { agent: { id: 'a1', session: { id: 's1' } }, status: 'running' }

// 1. 设置默认值与类型收紧：只有显式 true 才算打开。
{
  assert.equal(normalizeSettings({}).notify, false, 'the reminder is off by default')
  assert.equal(normalizeSettings({ notify: true }).notify, true, 'explicit true turns it on')
  assert.equal(normalizeSettings({ notify: 'yes' }).notify, false, 'only a boolean counts')
  assert.equal(normalizeSettings({ takeOverFiles: false }).notify, false, 'other switches do not enable it')
  assert.equal(normalizeSettings({ notify: true }).takeOverFiles, true, 'the takeovers keep their own defaults')
}

// 2. 关闭时不闪：事件照常进来，一次也不触发。
{
  const { calls, flash } = recorder()
  const notifier = createNotifier({ isEnabled: async () => false, flash })
  assert.equal(await notifier.agentStatus([RUNNING]), false)
  assert.equal(await notifier.agentStatus([IDLE]), false, 'a disabled reminder never fires')
  assert.equal(await notifier.sessionEvent([{ id: 's1' }, { type: 'turn/end' }]), false)
  assert.deepEqual(calls, [], 'nothing flashed while off')
}

// 3. 打开后只认 running→idle 边沿，idle→idle、首次见到的 idle 都不算。
{
  const { calls, flash } = recorder()
  const notifier = createNotifier({ isEnabled: async () => true, flash })
  assert.equal(await notifier.agentStatus([IDLE]), false, 'the first status seen is not an edge')
  assert.equal(await notifier.agentStatus([IDLE]), false, 'idle -> idle is not an edge')
  assert.equal(await notifier.agentStatus([RUNNING]), false, 'running is not the end of a turn')
  assert.equal(await notifier.agentStatus([IDLE]), true, 'running -> idle fires')
  assert.equal(calls.length, 1, 'exactly one flash')
  assert.match(calls[0], /^idle session=s1$/)
}

// 4. 子代理不闪；打开 includeSubagents 才闪。
{
  const subagentSession = { id: 's2', header: { origin: 'subagent' } }
  assert.equal(isSubagentSession(subagentSession), true)
  assert.equal(isSubagentSession({ id: 's3', header: { delegationDepth: 2 } }), true, 'delegation depth counts')
  assert.equal(isSubagentSession({ id: 's4', header: { origin: 'fork' }, parentSession: 'x' }), false, 'plain forks are not subagents')

  const quiet = recorder()
  const notifier = createNotifier({ isEnabled: async () => true, flash: quiet.flash })
  assert.equal(await notifier.agentStatus([{ agent: { id: 'a2', session: subagentSession }, status: 'running' }]), false)
  assert.equal(await notifier.agentStatus([{ agent: { id: 'a2', session: subagentSession }, status: 'idle' }]), false)
  assert.deepEqual(quiet.calls, [], 'subagents stay quiet by default')

  const loud = recorder()
  const withSubagents = createNotifier({ isEnabled: async () => true, flash: loud.flash, includeSubagents: true })
  await withSubagents.agentStatus([{ agent: { id: 'a3', session: subagentSession }, status: 'running' }])
  assert.equal(await withSubagents.agentStatus([{ agent: { id: 'a3', session: subagentSession }, status: 'idle' }]), true)
  assert.equal(loud.calls.length, 1, 'includeSubagents lets them through')
}

// 5. 两路触发重叠时合并成一次（debounce）。
{
  const { calls, flash } = recorder()
  const notifier = createNotifier({ isEnabled: async () => true, flash, debounceMs: 60_000 })
  await notifier.agentStatus([RUNNING])
  await notifier.agentStatus([IDLE])
  assert.equal(await notifier.sessionEvent([{ id: 's1' }, { type: 'turn/end' }]), false, 'the fallback is merged away')
  assert.equal(calls.length, 1, 'one reminder per turn')
  // 别的会话在同一窗口内同样被合并：宁可少闪一次，也不要闪两次。
  assert.equal(await notifier.sessionEvent([{ id: 's9' }, { type: 'turn/end' }]), false)
  assert.equal(calls.length, 1)
  // 不是 turn/end 的事件直接忽略。
  assert.equal(await notifier.sessionEvent([{ id: 's1' }, { type: 'turn/start' }]), false)
}

// 6. installSessionNotify：注册两路 { global: true }，按设置实时开关，dispose 能摘掉。
{
  const channels = []
  const offs = []
  const on = (name, handler, options) => {
    channels.push({ name, handler, options })
    const off = () => {
      offs.push(name)
    }
    return off
  }
  const { calls, flash } = recorder()
  let settings = { notify: false }
  const dispose = installSessionNotify({
    on,
    loadSettings: async () => settings,
    options: { flash, debounceMs: 0 },
  })

  assert.deepEqual(
    channels.map((channel) => channel.name).sort(),
    ['agent/status', 'session/event'],
    'both triggers are registered',
  )
  assert.ok(
    channels.every((channel) => channel.options && channel.options.global === true),
    'both must be global: Cordis only propagates inside the fiber otherwise',
  )

  const agentStatus = channels.find((channel) => channel.name === 'agent/status').handler
  const sessionEvent = channels.find((channel) => channel.name === 'session/event').handler

  await agentStatus(RUNNING)
  await agentStatus(IDLE)
  assert.deepEqual(calls, [], 'off in settings means no flash')

  settings = { notify: true }
  await agentStatus(RUNNING)
  await agentStatus(IDLE)
  assert.equal(calls.length, 1, 'turning the switch on takes effect without a restart')

  settings = { notify: false }
  await sessionEvent([{ id: 's1' }, { type: 'turn/end' }])
  assert.equal(calls.length, 1, 'and turning it off stops the reminders again')

  dispose()
  assert.deepEqual(offs.sort(), ['agent/status', 'session/event'], 'dispose unregisters both channels')
}

// 7. api 的 settings-set 认得这个开关，并且不会把另外两个冲掉。
{
  const dir = await mkdtemp(join(tmpdir(), 'rs-notify-'))
  const previous = process.env.DSH_REMOTE_SUITE_STATE
  process.env.DSH_REMOTE_SUITE_STATE = join(dir, 'state.json')
  try {
    const api = createApi({ registry: { listTargets: async () => [] } })
    const saved = await api['settings-set']({ notify: true })
    assert.equal(saved.notify, true)
    assert.equal(saved.takeOverFiles, true, 'the other switches keep their defaults')
    assert.equal(saved.takeOverTerminal, true)
    const reloaded = await loadState()
    assert.equal(reloaded.settings.notify, true, 'the switch is persisted')

    const off = await api['settings-set']({ notify: false })
    assert.equal(off.notify, false)
    const ignored = await api['settings-set']({ notify: 'yes' })
    assert.equal(ignored.notify, false, 'a non-boolean is ignored, not coerced')
  } finally {
    if (previous === undefined) delete process.env.DSH_REMOTE_SUITE_STATE
    else process.env.DSH_REMOTE_SUITE_STATE = previous
    await rm(dir, { recursive: true, force: true })
  }
}

console.log('notify smoke: 7 scenarios passed')
