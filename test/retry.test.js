import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../index.js'

const gateway = { code: 'RATE_LIMIT', message: '429 gateway_concurrency_limit: Concurrency limit exceeded for user, please retry later' }
const timeout = { code: 'TIMEOUT', message: 'provider stream idle timeout' }
const empty = { code: 'EMPTY_RESPONSE', message: 'no content' }

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const records = []
  let handler, dispose
  const downstream = t.mock.fn(() => 'downstream')
  const controller = new AbortController()
  apply({
    on(event, listener, options) {
      assert.equal(event, 'agent/request-error')
      assert.deepEqual(options, { prepend: true })
      handler = listener
    },
    effect(register) { dispose = register() },
  })
  const agent = { session: { append(type, data) { records.push({ type, ...data }) } } }
  const fail = (failure, changes) => handler({
    agent, provider: 'test-gateway', turn: 1, step: 1, signal: controller.signal,
    failure, ...changes,
  }, downstream)
  t.after(dispose)
  return { fail, records, controller, dispose, downstream, clock: t.mock.timers }
}

test('only the gateway code or its specific upstream message starts the policy', async t => {
  const { fail, records, downstream, clock } = setup(t)
  for (const failure of [timeout, empty, { code: 'RATE_LIMIT', message: 'too many requests' },
    { code: 'AUTH', message: 'invalid API key' }, { code: 'SERVER', message: 'non_gateway_concurrency_limit_test' }]) {
    assert.equal(await fail(failure), 'downstream')
  }
  assert.equal(downstream.mock.callCount(), 5)
  assert.equal(records.length, 0)
  for (const failure of [gateway, { code: 'gateway_concurrency_limit', message: 'limited' },
    { code: 'SERVER', message: '502 {"error":{"type":"gateway_concurrency_limit"}}' },
    { code: 'PI_AI_ERROR', message: 'Concurrency limit exceeded for user, please retry later.' }]) {
    const decision = fail(failure, { signal: new AbortController().signal })
    clock.tick(30_000)
    assert.deepEqual(await decision, { kind: 'retry' })
  }
})

test('waits the full fixed 30 seconds and records native retry events', async t => {
  const { fail, records, downstream, clock } = setup(t)
  const failure = { ...gateway, providerRetryAfterMs: 120_000 }
  const decision = fail(failure)
  assert.equal(records.length, 1)
  const [record] = records
  assert.equal(record.type, 'llm/retry')
  assert.deepEqual(record.failure, failure)
  assert.equal(record.delayMs, 30_000)
  assert.equal(record.retry, 1)
  assert.equal(record.maxRetries, 9)
  clock.tick(29_999)
  await Promise.resolve()
  assert.equal(records.length, 1)
  clock.tick(1)
  assert.deepEqual(await decision, { kind: 'retry' })
  assert.deepEqual(records[1], { type: 'llm/retry-started', retryId: record.retryId, turn: 1, step: 1, retry: 1 })
  assert.equal(downstream.mock.callCount(), 0)
})

test('ten total attempts, including empty replies and idle timeouts, with no provider fallback', async t => {
  const { fail, records, downstream, clock } = setup(t)
  const errors = [gateway, timeout, empty, { code: 'SERVER', message: '502' }, gateway, empty, gateway, timeout, gateway]
  for (const [i, failure] of errors.entries()) {
    const pending = fail(failure)
    assert.equal(records.at(-1).retry, i + 1)
    clock.tick(30_000)
    assert.deepEqual(await pending, { kind: 'retry' })
  }
  assert.equal(await fail(timeout), undefined)
  assert.equal(records.length, 18)
  assert.equal(new Set(records.map(r => r.retryId)).size, 1)
  assert.equal(downstream.mock.callCount(), 0)
})

test('concurrent turns and consecutive tool steps have independent budgets', async t => {
  const { fail, records, clock } = setup(t)
  const other = new AbortController()
  const a = fail(gateway)
  assert.equal(await fail(timeout, { signal: other.signal }), 'downstream')
  const b = fail(gateway, { signal: other.signal })
  clock.tick(30_000)
  await Promise.all([a, b])
  assert.notEqual(records[0].retryId, records[1].retryId)
  assert.equal(await fail(timeout, { step: 2 }), 'downstream')
  const nextStep = fail(gateway, { step: 2 })
  assert.equal(records.at(-1).retry, 1)
  clock.tick(30_000)
  await nextStep
})

for (const action of ['stop', 'unload']) {
  test(`${action} during backoff cancels the scheduled retry`, async t => {
    const { fail, records, controller, dispose, downstream, clock } = setup(t)
    const decision = fail(gateway)
    if (action === 'stop') controller.abort()
    else dispose()
    assert.equal(await decision, undefined)
    clock.tick(30_000)
    assert.deepEqual(records.map(r => r.type), ['llm/retry'])
    assert.equal(await fail(gateway), undefined)
    assert.equal(downstream.mock.callCount(), 0)
  })
}
