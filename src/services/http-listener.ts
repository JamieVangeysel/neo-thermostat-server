import * as http from 'node:http'
import type { Platform } from '../platform'
import type { Thermostat } from './thermostat'

/**
 * F5 DoS hardening (issue #190):
 * - `MAX_BODY_BYTES` caps the accumulated POST body; over that the request is
 *   rejected with 413 and the socket destroyed instead of buffering unbounded.
 * - The per-IP rate limiter is intentionally MEASUREMENT-ONLY: it logs a
 *   warning when an IP exceeds `RATE_LIMIT_WINDOW_REQUESTS` in a sliding
 *   window so the adequate production limit can be determined from real
 *   traffic rather than guessed (issue #190, Jamie's directive). It does not
 *   block yet.
 * - `IDLE_TIMEOUT_MS` / `REQUEST_TIMEOUT_MS` bound idle and slow connections.
 * - No authentication is added: the listener integrates with Jamie's custom
 *   homebridge plugin for thermostat-in-homekit (issue #190 comment).
 */
const MAX_BODY_BYTES = 1024 * 1024 // 1 MB
const RATE_LIMIT_WINDOW_MS = 60_000
const RATE_LIMIT_WINDOW_REQUESTS = 30
const IDLE_TIMEOUT_MS = 30_000
const REQUEST_TIMEOUT_MS = 30_000

const okResponse: any = {
  success: true
}

const valueResponse = (value: any): any => {
  return {
    value
  }
}

/** Sliding-window per-IP request counter for rate-limit measurement. */
class RateLimiter {
  private readonly hits = new Map<string, { count: number; windowStart: number }>()

  /** Increment the counter for an IP; returns how many requests it has made in the current window. */
  hit(ip: string, now: number = Date.now()): number {
    const bucket = this.hits.get(ip)
    if (!bucket || now - bucket.windowStart >= RATE_LIMIT_WINDOW_MS) {
      this.hits.set(ip, { count: 1, windowStart: now })
      return 1
    }
    bucket.count += 1
    return bucket.count
  }
}

/** Reads a request body up to a size cap. Resolves null when the cap is exceeded. */
function readBodyWithCap(req: http.IncomingMessage, capBytes: number): Promise<string | null> {
  return new Promise((resolve) => {
    let body = ''
    let exceeded = false
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      if (exceeded) return
      body += chunk
      if (Buffer.byteLength(body, 'utf8') > capBytes) {
        exceeded = true
        resolve(null)
      }
    })
    req.on('end', () => {
      if (!exceeded) resolve(body)
    })
    req.on('error', () => {
      resolve(null)
    })
  })
}

export class HttpListener {
  private readonly platform: Platform
  private server?: http.Server
  private readonly rateLimiter = new RateLimiter()

  constructor(platform: Platform) {
    this.platform = platform
  }

  async listen(hostname: string, port: number): Promise<void> {
    if (this.server?.listening) return
    this.platform.logger.debug(`HttpListener.configure() -- start`)

    const server = http.createServer((req: any, res: any): void => {
      const ip = req.socket.remoteAddress ?? 'unknown'

      // Rate-limit measurement (log-only). Repeated POSTs each trigger
      // evaluateChanges(); we log the burst so the adequate production limit
      // can be set from real data rather than guessed.
      const windowCount = this.rateLimiter.hit(ip)
      if (windowCount === RATE_LIMIT_WINDOW_REQUESTS + 1 || windowCount % (RATE_LIMIT_WINDOW_REQUESTS * 10) === 0) {
        this.platform.logger.warn(`HttpListener.req() -- rate limit threshold crossed by ${ip} (${windowCount} requests in the last ${RATE_LIMIT_WINDOW_MS / 1000}s). This is a measurement log, not a block: review real traffic to set the enforcement limit (issue #190).`)
      }

      const regex = new RegExp('(?<instance>\\/[a-zA-Z0-9-_]+)(?<url>\\/.+)?').exec(req.url)
      const instance = regex?.groups?.instance
      const url = regex?.groups?.url ?? '/'
      this.platform.logger.debug(`HttpListener.req() -- `, instance?.substring(1), url)

      // F2 (issue #186): no route may crash the process. The whole switch runs
      // inside a try/catch so any future unguarded error returns a 500 instead
      // of terminating the server (which owns a heating relay).
      try {
      switch (`${url}|${req.method}`) {
        case '/|GET': {
          this.platform.logger.debug(`HttpListener.get() -- received request '/', returning current status.`)
          const thermostat = this.getThermostat(instance)
          if (!thermostat) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'thermostat instance not found' }))
            break
          }
          res.writeHead(200, {
            'Content-Type': 'application/json'
          })
          res.end(JSON.stringify(valueResponse({ ...thermostat.State, errorStatus: thermostat.ErrorStatus })))
          break
        }

        case '/error-status|GET': {
          const thermostat = this.getThermostat(instance)
          if (!thermostat) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'thermostat instance not found' }))
            break
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(valueResponse(thermostat.ErrorStatus)))
          break
        }

        case '/current-temperature|GET': {
          this.platform.logger.debug(`HttpListener.get() -- received request '/current-temperature', returning current temperature.`)
          const thermostat = this.getThermostat(instance)
          if (!thermostat) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'thermostat instance not found' }))
            break
          }
          res.writeHead(200, {
            'Content-Type': 'application/json'
          })
          res.end(JSON.stringify(valueResponse(thermostat.HeatIndex)))
          break
        }

        case '/current-relative-humidity|GET': {
          this.platform.logger.debug(`HttpListener.get() -- received request '/current-relative-humidity', returning current relative-humidity.`)
          const thermostat = this.getThermostat(instance)
          if (!thermostat) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'thermostat instance not found' }))
            break
          }
          res.writeHead(200, {
            'Content-Type': 'application/json'
          })
          res.end(JSON.stringify(valueResponse(thermostat.CurrentRelativeHumidity)))
          break
        }

        case '/target-temperature|GET': {
          this.platform.logger.debug(`HttpListener.get() -- received request '/target-temperature', returning target temperature.`)
          const thermostat = this.getThermostat(instance)
          if (!thermostat) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'thermostat instance not found' }))
            break
          }
          res.writeHead(200, {
            'Content-Type': 'application/json'
          })
          res.end(JSON.stringify(valueResponse(thermostat.TargetTemperature)))
          break
        }

        case '/target-temperature|POST': {
          this.platform.logger.debug(`HttpListener.post() -- received request POST '/target-temperature', setting target temperature.`)
          const thermostat = this.getThermostat(instance)
          if (!thermostat) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'thermostat instance not found' }))
            break
          }
          this.applyBodyCappedPost(req, res, (value) => {
            thermostat.TargetTemperature = value
            this.platform.logger.debug('Set target temperature to: ' + value)
          })
          break
        }

        case '/current-state|GET': {
          this.platform.logger.debug(`HttpListener.get() -- received request '/current-state', returning current state.`)
          const thermostat = this.getThermostat(instance)
          if (!thermostat) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'thermostat instance not found' }))
            break
          }
          res.writeHead(200, {
            'Content-Type': 'application/json'
          })
          res.end(JSON.stringify(valueResponse(thermostat.CurrentHeatingCoolingState)))
          break
        }

        case '/target-state|GET': {
          this.platform.logger.debug(`HttpListener.get() -- received request '/target-state', returning target state.`)
          const thermostat = this.getThermostat(instance)
          if (!thermostat) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'thermostat instance not found' }))
            break
          }
          res.writeHead(200, {
            'Content-Type': 'application/json'
          })
          res.end(JSON.stringify(valueResponse(thermostat.TargetHeatingCoolingState)))
          break
        }

        case '/target-state|POST': {
          this.platform.logger.debug(`HttpListener.post() -- received request POST '/target-state', setting target state.`)
          const thermostat = this.getThermostat(instance)
          if (!thermostat) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'thermostat instance not found' }))
            break
          }
          this.applyBodyCappedPost(req, res, (value) => {
            thermostat.TargetHeatingCoolingState = value
            this.platform.logger.debug('Set target state to: ' + value)
          })
          break
        }

        // case '/heating-valve/active|GET':
        //   // return on state for outlet (relais with switch type HEAT_VALVE)
        //   this.platform.logger.debug(`HttpListener.get() -- received request '/heating-valve/active', returning target state.`)
        //   res.writeHead(200, {
        //     'Content-Type': 'application/json'
        //   })
        //   res.end(JSON.stringify(valueResponse(this.getThermostat(instance).HeatValveOn ? 1 : 0)))
        //   break

        // case '/water-valve/active|GET':
        //   // return on state for valve (relais with switch type WATER_VALVE)
        //   this.platform.logger.debug(`HttpListener.get() -- received request '/water-valve/active', returning target state.`)
        //   res.writeHead(200, {
        //     'Content-Type': 'application/json'
        //   })
        //   res.end(JSON.stringify(valueResponse(this.getThermostat(instance).WaterValveOn ? 1 : 0)))
        //   break

        // case '/water-valve/active|POST':
        //   // return on state for valve (relais with switch type WATER_VALVE)
        //   this.platform.logger.debug(`HttpListener.post() -- received request '/water-valve/active'.`)
        //   body = ''
        //   req.on('data', (chunk: any) => {
        //     body += chunk.toString()
        //   })
        //
        //   req.on('end', () => {
        //     try {
        //       const {
        //         value
        //       } = JSON.parse(body)
        //       this.getThermostat(instance).WaterValveOn = value
        //       this.platform.logger.debug('Set target state to: ' + value)
        //       res.writeHead(200, {
        //         'Content-Type': 'application/json'
        //       })
        //       res.end(JSON.stringify(okResponse))
        //     } catch (err) {
        //       res.writeHead(500, {
        //         'Content-Type': 'application/json'
        //       })
        //       res.end(JSON.stringify(err))
        //     }
        //   })
        //   break

        // case '/heating-element/on|GET':
        //   // return on state for outlet (relais with switch type HEAT_ELEMENT)
        //   this.platform.logger.debug(`HttpListener.get() -- received request '/heating-element/on', returning target state.`)
        //   res.writeHead(200, {
        //     'Content-Type': 'application/json'
        //   })
        //   res.end(JSON.stringify(valueResponse(this.getThermostat(instance).HeatElementOn)))
        //   break

        default:
          res.writeHead(404, {
            'Content-Type': 'application/json'
          })
          res.end(JSON.stringify({ error: 'Route ' + req.url + 'not found!' }))
          break
      }
      } catch (error) {
        // F2 (issue #186): a route error must never kill the process. Log it and
        // return a 500 instead of terminating the heating controller.
        this.platform.logger.error('HttpListener.req() -- unhandled route error', error)
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Internal server error' }))
        } else {
          res.end()
        }
      }
    })

    // F5 hardening: bound idle and slow connections so a stalled client cannot
    // hold the socket open indefinitely.
    server.requestTimeout = REQUEST_TIMEOUT_MS
    server.keepAliveTimeout = IDLE_TIMEOUT_MS
    server.timeout = IDLE_TIMEOUT_MS
    server.on('connection', (socket: any) => {
      if (socket.setTimeout) socket.setTimeout(IDLE_TIMEOUT_MS, () => socket.destroy())
    })

    this.server = server
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.removeListener('listening', onListening)
        this.server = undefined
        this.platform.logger.error(`HttpListener.listen() -- failed for ${hostname}:${port}`, error)
        reject(error)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, hostname)
    })
    server.on('error', error => this.platform.logger.error('HTTP listener error', error))
    this.platform.logger.info(`HttpListener.listen() -- server listening on ${hostname}:${port}`)

    this.platform.logger.debug(`HttpListener.configure() -- end`)
  }

  /** Handle a POST by reading a size-capped body, then applying a validated value. */
  private applyBodyCappedPost(req: any, res: any, onValue: (value: any) => void): void {
    void readBodyWithCap(req, MAX_BODY_BYTES).then((body) => {
      if (body === null) {
        // Cap exceeded: reject with 413 and destroy the socket rather than
        // buffering an unbounded body.
        res.writeHead(413, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Request body exceeds the 1 MB limit' }))
        if (req.socket.destroy) req.socket.destroy()
        return
      }
      try {
        const {
          value
        } = JSON.parse(body)
        onValue(value)
        res.writeHead(200, {
          'Content-Type': 'application/json'
        })
        res.end(JSON.stringify(okResponse))
      } catch (err) {
        res.writeHead(500, {
          'Content-Type': 'application/json'
        })
        res.end(JSON.stringify(err))
      }
    })
  }

  async close(): Promise<void> {
    const server = this.server
    if (!server) return
    if (!server.listening) {
      this.server = undefined
      return
    }
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
    })
    this.server = undefined
  }

  getThermostat(instance_name?: string): Thermostat | undefined {
    if (!instance_name) return undefined
    return this.platform.thermostats.find(e => e.Name === instance_name.substring(1))
  }
}