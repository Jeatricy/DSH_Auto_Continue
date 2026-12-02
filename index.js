import { randomUUID } from 'node:crypto'
import timers from 'node:timers/promises'

export const name = 'gateway-concurrency-retry'
export const inject = ['agents']

const DELAY_MS = 30_000
const MAX_ATTEMPTS = 10 // Includes the request that first hit the gateway limit.
const MAX_RETRIES = MAX_ATTEMPTS - 1
const POLICY_KEY = '@local/dsh-gateway-concurrency-retry/v1'

// Adapters can preserve the gateway code, wrap it in a JSON/SDK message,
// or expose only its description under a generic code (e.g. RATE_LIMIT).
function isConcurrencyLimit({ code, message }) {
  return /^gateway_concurrency_limit$/i.test(code)
    || /\bgateway_concurrency_limit\b/i.test(message)
    || /\bconcurrency limit exceeded for user,\s*please retry later\b/i.test(message)
}

export function apply(ctx) {
  const lifetime = new AbortController()
  // DSH gives each live turn its own signal. A new step has its own budget,
  // even when the same signal is reused after a successful tool call.
  const series = new WeakMap()

  ctx.on('agent/request-error', async ({ agent, turn, step, provider, failure, signal }, next) => {
    if (signal.aborted || lifetime.signal.aborted) return

    let chain = series.get(signal)
    if (chain && (chain.step !== step || chain.turn !== turn || chain.provider !== provider)) chain = undefined
    if (!chain && !isConcurrencyLimit(failure)) return next()
    // A provider may abort its own request. Only the turn or plugin signal
    // above means that the user has stopped this recovery series.

    if (!chain) {
      chain = { turn, step, provider, id: randomUUID(), retries: 0 }
      series.set(signal, chain)
    }
    // Returning without next() leaves the final failure to the agent loop.
    // Delegating here would add the provider's retry budget to our own.
    if (chain.retries >= MAX_RETRIES) return

    const retry = ++chain.retries
    const retryId = chain.id
    const waitSignal = AbortSignal.any([signal, lifetime.signal])
    agent.session.append('llm/retry', {
      retryId, turn, step, provider, mode: 'normal', policyKey: POLICY_KEY,
      retry, maxRetries: MAX_RETRIES, delayMs: DELAY_MS, failure,
    })
    try {
      await timers.setTimeout(DELAY_MS, undefined, { signal: waitSignal })
    } catch (error) {
      if (waitSignal.aborted) return
      throw error
    }
    if (waitSignal.aborted) return
    agent.session.append('llm/retry-started', { retryId, turn, step, retry })
    return { kind: 'retry' }
  }, { prepend: true })

  ctx.effect(() => () => lifetime.abort())
}
