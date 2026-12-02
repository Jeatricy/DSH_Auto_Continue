'use strict'

// Electron's ASAR-aware require is anchored at the installed CLI, never the profile.
const assert = require('node:assert/strict')
const path = require('node:path')
const { createRequire, syncBuiltinESMExports } = require('node:module')
const { mock } = require('node:test')
const { randomUUID } = require('node:crypto')
assert.ok(process.versions.electron, 'run test/integration.ps1 from a DSH Desktop shell')
const dsh = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
const pkg = dsh('./package.json')
assert.equal(pkg.name, '@deepseek-ai/dsh')
assert.equal(pkg.version, '0.2.2-rc.5')
const load = name => dsh(`@deepseek-ai/${name}`)
const { Context } = load('cordis')
const { LlmAdapter, LlmError, isAgentLoopRequest } = load('dsh-llm')
const flush = () => new Promise(resolve => setImmediate(resolve))

class ScriptedAdapter extends LlmAdapter {
  calls = []
  constructor(script, mode) {
    super()
    this.script = script
    this.mode = mode
  }
  providerRetryPolicy() {
    const backoff = { initialDelayMs: 1000, maxDelayMs: 1000, jitterRatio: 0 }
    if (this.mode === 'always') return { mode: 'always', ...backoff }
    return { mode: 'normal', retryableCodes: ['RATE_LIMIT', 'TIMEOUT'], maxRetries: 2, ...backoff }
  }
  async *stream(request) {
    const entry = this.script[this.calls.length]
    this.calls.push({ time: Date.now(), request })
    assert.ok(entry, 'unexpected extra adapter dispatch')
    if (entry === 'timeout') throw new LlmError('adapter timed out', 'TIMEOUT')
    if (entry.startsWith?.('wire-')) {
      // Only the I/O boundary is replaced. The real Messages adapter parses
      // the 429, detects an empty body and cancels its own stalled transport.
      const { DeepSeekAdapter, resolveAdapterOptions } = load('dsh-llm-deepseek')
      const adapter = new DeepSeekAdapter({
        options: () => resolveAdapterOptions({ baseURL: 'https://offline.invalid', streamIdleTimeoutMs: 5000 }),
        resolveAuth: async () => ({ headers: {} }),
        resolveUserId: () => 'offline-test',
        prepareExtensions: async () => ({ fields: {}, accept() {} }),
      })
      const fetchMock = mock.method(globalThis, 'fetch', (url, { signal }) => {
        assert.equal(url, 'https://offline.invalid/v1/messages')
        if (entry === 'wire-limit') return Promise.resolve(Response.json({ error: {
          code: 'gateway_concurrency_limit', message: 'Concurrency limit exceeded for user, please retry later',
        } }, { status: 429 }))
        if (entry === 'wire-empty') return Promise.resolve(new Response(null))
        assert.equal(entry, 'wire-idle')
        return new Promise((_, reject) => signal.addEventListener('abort', () => {
          this.wireAborted = true
          reject(signal.reason)
        }, { once: true }))
      })
      try { yield* adapter.stream(request) } finally { fetchMock.mock.restore() }
      return
    }
    if (entry !== 'ok') {
      yield { type: 'finish', reason: { kind: 'error', failure: entry } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'done' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function fixture(script, { plugin = false, mode = 'normal' } = {}) {
  const ctx = new Context()
  try {
    for (const name of ['dsh-session', 'dsh-session-projection', 'dsh-llm', 'dsh-system-prompt', 'dsh-tools', 'dsh-tool-executor-native', 'dsh-agent', 'dsh-agent-loop', 'dsh-llm-retry']) {
      const mod = load(name)
      await ctx.plugin(mod.default ?? mod)
    }
    const adapter = new ScriptedAdapter(script, mode)
    ctx.llm.registerAdapter(['offline'], adapter)
    if (plugin) {
      const entry = process.argv.includes('--installed')
        ? createRequire(path.join(process.env.DSH_PROFILE_DIR, 'package.json'))('@local/dsh-gateway-concurrency-retry')
        : require('../index.js')
      await ctx.plugin(entry)
    }
    const handle = await ctx.agents.create({ sessionId: randomUUID(), agentOptions: { provider: 'offline', model: 'script' } })
    const agent = handle.agent
    const eventsOf = type => agent.session.snapshotEvents().filter(event => event.type === type).map(event => event.data)
    agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'single input' }], source: { kind: 'user' } })
    await flush()
    return { adapter, agent, eventsOf, dispose: async () => { await handle.dispose(); await ctx.fiber.dispose() } }
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}

// At each boundary check the adapter before advancing the final millisecond.
// This catches event-only implementations that log 30 s but dispatch immediately.
async function scenario({ title, script, waits, reason, plugin, mode }) {
  const { adapter, agent, eventsOf, dispose } = await fixture(script, { plugin, mode })
  try {
    const start = adapter.calls[0]?.time
    for (const [i, wait] of waits.entries()) {
      assert.equal(adapter.calls.length, i + 1, `${title}: requests before wait ${i + 1}, last event ${JSON.stringify(agent.session.snapshotEvents().at(-1))}`)
      if (script[i] === 'wire-idle') {
        mock.timers.tick(4999)
        await flush()
        assert.equal(eventsOf('llm/retry').length, i)
        assert.equal(adapter.calls.length, i + 1)
        mock.timers.tick(1)
        await flush()
        assert.equal(adapter.wireAborted, true, 'previous HTTP request is cancelled before retry')
      }
      const scheduled = eventsOf('llm/retry').at(-1)
      if (script[i] === 'wire-idle') assert.equal(scheduled?.failure.code, 'TIMEOUT')
      if (script[i] === 'wire-empty') assert.equal(scheduled?.failure.code, 'EMPTY_RESPONSE')
      assert.equal(scheduled?.delayMs, wait, JSON.stringify(agent.session.snapshotEvents().at(-1)))
      mock.timers.tick(wait - 1)
      await flush()
      assert.equal(adapter.calls.length, i + 1, `${title}: dispatch before deadline`)
      mock.timers.tick(1)
      await flush()
      assert.equal(adapter.calls.length, i + 2, `${title}: dispatch at deadline`)
    }
    assert.equal(eventsOf('turn/end').at(-1)?.reason.kind, reason, JSON.stringify(agent.session.snapshotEvents().at(-1)))
    await agent.whenIdle()
    assert.equal(adapter.calls.length, script.length)
    assert.ok(adapter.calls.every(({ request }) => isAgentLoopRequest(request)))
    const dispatchGaps = waits.map((delay, i) => delay + (script[i] === 'wire-idle' ? 5000 : 0))
    assert.deepEqual(adapter.calls.slice(1).map(({ time }, i) => time - adapter.calls[i].time), dispatchGaps)
    if (reason === 'error') assert.deepEqual(eventsOf('turn/end')[0].reason.error, script.at(-1))
    assert.equal(eventsOf('user/message').length, 1)
    assert.equal(eventsOf('turn/start').length, 1)
    assert.equal(eventsOf('step/start').length, 1)
    assert.equal(eventsOf('llm/retry').length, waits.length)
    assert.equal(eventsOf('llm/retry-started').length, waits.length)
    console.log(`PASS ${title}: ${script.length} requests, ${waits.length} retries, ${adapter.calls.at(-1).time - start} virtual ms, ${reason}`)
  } finally { await dispose() }
}

async function main() {
  console.log(`DSH ${pkg.version}, Cordis ${dsh('@deepseek-ai/cordis/package.json').version}, Electron ${process.versions.electron}`)
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1) })
  syncBuiltinESMExports()
  try {
    await scenario({ title: 'native retry baseline', script: ['timeout', 'ok'], waits: [1000], reason: 'completed' })
    if (process.argv.includes('--scaffold')) return
    const limit = { code: 'RATE_LIMIT', message: 'gateway_concurrency_limit: Concurrency limit exceeded for user, please retry later' }
    const other = { code: 'RATE_LIMIT', message: 'ordinary rate limit' }
    const last = { code: 'SERVER', message: 'gateway still unavailable on attempt 10' }
    await scenario({ title: 'HTTP 429, unresponsive HTTP request, empty HTTP body, success', plugin: true,
      script: ['wire-limit', 'wire-idle', 'wire-empty', 'ok'], waits: [30000, 30000, 30000], reason: 'completed' })
    await scenario({ title: 'tenth failure ends even with native always-retry enabled', plugin: true, mode: 'always',
      script: [limit, ...Array(8).fill('timeout'), last], waits: Array(9).fill(30000), reason: 'error' })
    await scenario({ title: 'unrelated 429 uses existing provider policy', plugin: true,
      script: [other, 'ok'], waits: [1000], reason: 'completed' })
  } finally { mock.timers.reset(); syncBuiltinESMExports() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
