/**
 * Route registration that survives the duplicate-route race.
 *
 * The web server rejects a second registration of the same `(kind, path)` with
 * `webserver: duplicate … route`, and it keeps no query for "who holds it". On a
 * plugin reload the outgoing row's disposer can still be pending when the
 * incoming row registers: the incoming attempt loses, then the outgoing disposer
 * removes the entry, and the path ends up registered by nobody — the symptom is a
 * bare 404 for a route that exists in the source.
 *
 * Retrying the same registration a few times closes that window: the outgoing
 * disposer has run by the first retry, so the second attempt wins.
 *
 * @module dsh-compaction-adaptive/route-registration
 */

/**
 * @param {object} options - registration options.
 * @param {() => (() => void)} options.register - performs the registration and returns its disposer.
 * @param {string} options.label - human name used in the warning.
 * @param {(message: string) => void} [options.onWarn] - reports an exhausted retry.
 * @param {number} [options.attempts] - total attempts, at least 1.
 * @param {number} [options.delayMs] - delay between attempts.
 * @param {(run: () => void, delayMs: number) => unknown} [options.schedule] - timer injection, for tests.
 * @returns {{dispose: () => void}} the registration handle.
 */
export function registerRouteWithRetry(options) {
  const register = options.register
  const label = options.label ?? 'route'
  const onWarn = options.onWarn
  const schedule = options.schedule ?? ((run, delayMs) => setTimeout(run, delayMs))
  let attempts = Number.isFinite(options.attempts) ? Math.max(1, Math.floor(options.attempts)) : 12
  const delayMs = Number.isFinite(options.delayMs) ? Math.max(0, options.delayMs) : 100

  let disposed = false
  let disposer
  let warned = false

  const attempt = () => {
    if (disposed || disposer !== undefined) return
    try {
      disposer = register()
      return
    } catch (error) {
      attempts -= 1
      if (attempts <= 0) {
        if (!warned) {
          warned = true
          const message = error instanceof Error ? error.message : String(error)
          onWarn?.(`${label}: ${message}`)
        }
        return
      }
      schedule(attempt, delayMs)
    }
  }

  attempt()

  return {
    dispose() {
      disposed = true
      const current = disposer
      disposer = undefined
      current?.()
    },
  }
}
