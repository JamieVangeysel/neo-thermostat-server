import { Platform } from './platform'

async function main(): Promise<void> {
  let platform: Platform | undefined
  let shutdownRequested = false
  let shutdownPromise: Promise<void> | undefined

  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    shutdownRequested = true
    const runningPlatform = platform
    if (!runningPlatform) return
    if (!shutdownPromise) {
      console.info(`Received ${signal}; shutting down thermostat services`)
      shutdownPromise = runningPlatform.stop()
    }
    await shutdownPromise
    process.exitCode = exitCode
  }

  process.once('SIGINT', () => {
    void shutdown('SIGINT').catch(error => {
      console.error('Thermostat shutdown failed', error)
      process.exitCode = 1
    })
  })
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM').catch(error => {
      console.error('Thermostat shutdown failed', error)
      process.exitCode = 1
    })
  })

  // F7 (issue #188): an unhandled error must never silently leave the control
  // loop dead. Publish relay OFF via the normal shutdown path, then exit
  // non-zero so systemd restarts the service — a controlled, logged, restarted
  // shutdown instead of an indeterminate crash.
  process.on('uncaughtException', (error) => {
    console.error('Fatal: uncaught exception; shutting down thermostat services', error)
    void shutdown('uncaughtException', 1).catch((shutdownError) => {
      console.error('Thermostat crash shutdown failed', shutdownError)
      process.exitCode = 1
    })
  })

  let unhandledRejectionTimer: NodeJS.Timeout | undefined
  process.on('unhandledRejection', (reason) => {
    console.error('Fatal: unhandled promise rejection; shutting down thermostat services after a grace period', reason)
    // Give in-flight work a short grace so we do not tear down mid-transaction,
    // then escalate to the same controlled shutdown as an uncaught exception.
    if (unhandledRejectionTimer) return
    unhandledRejectionTimer = setTimeout(() => {
      void shutdown('unhandledRejection', 1).catch((shutdownError) => {
        console.error('Thermostat crash shutdown failed', shutdownError)
        process.exitCode = 1
      })
    }, 5_000)
    unhandledRejectionTimer.unref?.()
  })

  platform = await Platform.create()
  if (shutdownRequested) await shutdown('startup')
}

main().catch(error => {
  console.error('Thermostat startup failed', error)
  process.exitCode = 1
})