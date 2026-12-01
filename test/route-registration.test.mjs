/**
 * Plain-Node checks for the duplicate-route retry.
 * Run: ELECTRON_RUN_AS_NODE=1 "<dsh node>" test/route-registration.test.mjs
 */
import assert from 'node:assert/strict'
import { registerRouteWithRetry } from '../lib/route-registration.js'

/** A scheduler whose callbacks run when the test drains them. */
function manualSchedule() {
  const queue = []
  return {
    schedule: (run, delayMs) => { queue.push({ run, delayMs }) },
    drain() {
      while (queue.length > 0) queue.shift().run()
    },
    get size() { return queue.length },
  }
}

// Success on the first attempt registers once and never schedules.
{
  const timer = manualSchedule()
  let calls = 0
  let disposed = 0
  const handle = registerRouteWithRetry({
    label: 'detail',
    register: () => { calls += 1; return () => { disposed += 1 } },
    schedule: timer.schedule,
  })
  assert.equal(calls, 1)
  assert.equal(timer.size, 0)
  handle.dispose()
  assert.equal(disposed, 1)
  handle.dispose()
  assert.equal(disposed, 1, 'dispose is idempotent')
}

// A duplicate-route throw is retried until the outgoing disposer has run.
{
  const timer = manualSchedule()
  let calls = 0
  let disposed = 0
  const handle = registerRouteWithRetry({
    label: 'detail',
    attempts: 5,
    register: () => {
      calls += 1
      if (calls < 3) throw new Error('webserver: duplicate exact route "/x"')
      return () => { disposed += 1 }
    },
    schedule: timer.schedule,
  })
  assert.equal(calls, 1, 'the first attempt runs immediately')
  assert.equal(timer.size, 1)
  timer.drain()
  assert.equal(calls, 3)
  assert.equal(timer.size, 0)
  handle.dispose()
  assert.equal(disposed, 1)
}

// Exhausting the attempts warns exactly once and leaves nothing registered.
{
  const timer = manualSchedule()
  const warnings = []
  const handle = registerRouteWithRetry({
    label: 'overview route',
    attempts: 3,
    onWarn: (message) => warnings.push(message),
    register: () => { throw new Error('webserver: duplicate exact route "/y"') },
    schedule: timer.schedule,
  })
  timer.drain()
  assert.deepEqual(warnings, ['overview route: webserver: duplicate exact route "/y"'])
  handle.dispose()
}

// Disposing before a retry fires cancels it.
{
  const timer = manualSchedule()
  let calls = 0
  const handle = registerRouteWithRetry({
    label: 'detail',
    attempts: 5,
    register: () => { calls += 1; throw new Error('duplicate') },
    schedule: timer.schedule,
  })
  handle.dispose()
  timer.drain()
  assert.equal(calls, 1, 'a disposed handle never retries')
}

console.log('route registration: all checks passed')
