/* Client companion: consume a clicked notification token and open its originating Session. */
window.__ModuleLoader__.load({
  id: 'dsh-task-toast-summary',
  factory() {
    const ENDPOINT = '/dsh-task-toast-summary/attention-click'
    const ACK_ENDPOINT = ENDPOINT + '/ack'
    const POLL_MS = 1000
    const OPEN_RETRY_MS = [500, 1000, 2000, 4000, 5000]
    const MAX_OPEN_ATTEMPTS = 8
    const ACK_RETRY_MS = 2000
    const INTENT = 'attention-click'

    function validGrant(value) {
      return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
    }

    async function takeTarget() {
      try {
        const response = await fetch(ENDPOINT, {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: {
            'X-DSH-Task-Toast-Summary': INTENT,
            'X-DSH-Task-Toast-Summary-Ack': '1',
          },
        })
        if (!response.ok) return null
        const payload = await response.json()
        const target = payload && payload.ok ? payload.target : null
        if (!target || typeof target.sessionId !== 'string' || target.sessionId.length === 0) return null
        return {
          sessionId: target.sessionId,
          kind: target.kind,
          // Compatibility with an older Host: it has already consumed the click.
          grantId: validGrant(target.grantId) ? target.grantId : null,
        }
      } catch {
        return null
      }
    }

    async function acknowledge(target, outcome, message) {
      if (!target.grantId) return true
      try {
        const response = await fetch(ACK_ENDPOINT, {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            'X-DSH-Task-Toast-Summary': INTENT,
          },
          body: JSON.stringify({
            grantId: target.grantId,
            outcome,
            ...(message ? { message: String(message).slice(0, 300) } : {}),
          }),
        })
        if (!response.ok) return false
        const payload = await response.json()
        return payload && payload.ok === true
      } catch {
        return false
      }
    }

    function openRetryDelay(attempt) {
      return OPEN_RETRY_MS[Math.min(OPEN_RETRY_MS.length - 1, Math.max(0, attempt - 1))]
    }

    return {
      inject: ['uiWorkspace'],
      apply(ctx) {
        let disposed = false
        let busy = false
        let timer = null
        /** One click stays active until its navigation is acknowledged. */
        let current = null

        const visible = () => typeof document !== 'undefined'
          && document.visibilityState === 'visible'

        async function poll() {
          if (disposed || busy || !visible()) return
          busy = true
          try {
            if (current === null) {
              const target = await takeTarget()
              if (disposed || !target) return
              current = {
                target,
                attempts: 0,
                nextAt: 0,
                opened: false,
                ackFailures: 0,
              }
            }

            if (!current.opened) {
              if (Date.now() < current.nextAt) return
              try {
                // openSession is synchronous today; await keeps this safe if that
                // public entry becomes asynchronous without changing our flow.
                await ctx.uiWorkspace.openSession(current.target.sessionId)
                if (disposed) return
                current.opened = true
              } catch (error) {
                if (disposed) return
                current.attempts += 1
                const message = String((error && error.message) || error).slice(0, 300)
                console.warn('[dsh-task-toast-summary] could not open the notified session: ' + message)
                const reported = await acknowledge(current.target, 'failed', message)
                if (disposed) return
                if (current.attempts >= MAX_OPEN_ATTEMPTS && reported) {
                  console.warn('[dsh-task-toast-summary] navigation still failing after '
                    + current.attempts + ' attempts; the click is retained on the host for a later retry')
                  current = null
                } else {
                  current.nextAt = Date.now() + (reported ? openRetryDelay(current.attempts) : 10000)
                }
                return
              }
            }

            if (current === null || !current.opened) return
            if (Date.now() < current.nextAt) return
            const acked = await acknowledge(current.target, 'opened', '')
            if (disposed) return
            if (acked) {
              current = null
            } else {
              current.ackFailures += 1
              current.nextAt = Date.now() + ACK_RETRY_MS
              if (current.ackFailures === 1) {
                console.warn('[dsh-task-toast-summary] session opened, but its navigation acknowledgement failed; retrying without reopening the session')
              }
            }
          } finally {
            busy = false
          }
        }

        function sync() {
          if (disposed) return
          if (!visible()) {
            if (timer !== null) {
              clearInterval(timer)
              timer = null
            }
            return
          }
          if (timer === null) timer = setInterval(() => { void poll() }, POLL_MS)
          void poll()
        }

        ctx.effect(() => {
          document.addEventListener('visibilitychange', sync)
          window.addEventListener('focus', sync)
          window.addEventListener('pageshow', sync)
          sync()
          return () => {
            disposed = true
            if (timer !== null) clearInterval(timer)
            timer = null
            document.removeEventListener('visibilitychange', sync)
            window.removeEventListener('focus', sync)
            window.removeEventListener('pageshow', sync)
          }
        }, 'dsh-task-toast-summary: notification navigation')
      }
    }
  }
})
