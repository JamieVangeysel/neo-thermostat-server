import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import type { PreheatSample } from './preheat-poc'

/**
 * Live shadow feed for the predictive preheat POC (issue #208).
 *
 * The estimator in `preheat-poc.ts` was offline-only; the issue enables its
 * values inside the retained shadow transcript, so the suggested preheat
 * trigger can be observed live before any control integration is considered.
 * This module only *collects* the recent history window the estimator needs —
 * it never actuates, never touches thresholds, and never calls
 * `Thermostat.evaluateChanges()`; `docs/preheat-poc.md` keeps its
 * no-actuation guarantee and its control-integration gate intact.
 *
 * This module is intentionally a runtime leaf: it imports nothing at runtime
 * beyond node builtins (only type imports from sibling services), so node's
 * type-stripping test runner can load it directly regardless of how the
 * production bundle resolves extensions.
 */

/** History window kept for the preheat estimator; matches its segment logic (30-min segments need recent OFF/ON periods). */
export const PREHEAT_WINDOW_DAYS = 14
/** Hard memory cap for the estimator window, newest samples win (CSV cadence is ~sensor-rate, so days can be many samples). */
export const MAX_PREHEAT_SAMPLES = 20_000

export interface PreheatHistoryWindow {
  /** Chronological samples usable by `estimatePreheat`. */
  samples: PreheatSample[]
  /** Rows that parsed successfully inside the window (before truncation). */
  parsedCount: number
  /** True when the cap evicted older in-window samples. */
  truncated: boolean
  startAtMs: number | null
  endAtMs: number | null
}

/**
 * Stream `data-log-*.csv` into the estimator window without materialising the
 * whole file (same streaming rationale as `thermal-response-stream.ts`).
 * Row semantics mirror the offline CSV adapter: keep `state` 0/1 rows with
 * `target-state=1` (HEAT demand) and finite numeric columns.
 */
export async function collectPreheatSamples(
  path: string,
  options: { windowDays?: number; maxSamples?: number; nowMs?: number } = {}
): Promise<PreheatHistoryWindow> {
  const windowDays = options.windowDays ?? PREHEAT_WINDOW_DAYS
  const maxSamples = Math.max(1, Math.floor(options.maxSamples ?? MAX_PREHEAT_SAMPLES))
  const cutoffMs = (options.nowMs ?? Date.now()) - windowDays * 24 * 60 * 60 * 1000

  const input = createReadStream(path, { encoding: 'utf8' })
  const lines = createInterface({ input, crlfDelay: Infinity })
  let columns: CsvColumns | null = null
  let parsedCount = 0
  let truncated = false
  let startAtMs: number | null = null
  let endAtMs: number | null = null
  // Fixed-size ring, newest wins; rows are chronological, so evicting the
  // front keeps exactly the newest `maxSamples` in-window samples.
  const ring: PreheatSample[] = []
  let ringIndex = 0

  try {
    for await (const rawLine of lines) {
      const line = rawLine.replace(/^\uFEFF/, '').replace(/\u0000/g, '').trim()
      if (line === '') continue
      if (!columns) {
        columns = parseColumns(line)
        continue
      }
      const sample = parseLine(line, columns, cutoffMs)
      if (!sample) continue
      if (parsedCount === 0) startAtMs = sample.timestampMs
      parsedCount++
      endAtMs = sample.timestampMs
      if (ring.length < maxSamples) ring.push(sample)
      else {
        ring[ringIndex] = sample
        ringIndex = (ringIndex + 1) % maxSamples
        truncated = true
      }
    }
  } finally {
    lines.close()
    input.destroy()
  }

  if (!columns) throw new Error('CSV is empty or missing the header row')
  const samples = truncated
    ? [...ring.slice(ringIndex), ...ring.slice(0, ringIndex)]
    : ring
  return { samples, parsedCount, truncated, startAtMs, endAtMs }
}

/**
 * Append a live sample to the estimator window. Out-of-order samples are
 * dropped (the estimator treats non-monotonic gaps as segment splits), and
 * the window is capped oldest-first so memory stays bounded while the
 * thermostat runs for months.
 */
export function pushPreheatSample(
  samples: PreheatSample[],
  sample: PreheatSample,
  maxSamples: number = MAX_PREHEAT_SAMPLES
): void {
  if (!Number.isFinite(sample.timestampMs) || !Number.isFinite(sample.heatIndexC) ||
      !Number.isFinite(sample.outdoorTempC) || typeof sample.heatingOn !== 'boolean') return
  const newest = samples[samples.length - 1]
  if (newest !== undefined && sample.timestampMs <= newest.timestampMs) return
  samples.push(sample)
  while (samples.length > maxSamples) samples.shift()
}

interface CsvColumns {
  date: number
  state: number
  targetState: number
  rawTemperature: number
  target: number
  outdoor: number
  heatIndex: number
}

function parseColumns(line: string): CsvColumns {
  const headers = line.split(',').map(header => header.trim().toLowerCase())
  const columns: CsvColumns = {
    date: headers.indexOf('date'),
    state: headers.indexOf('state'),
    targetState: headers.indexOf('target-state'),
    rawTemperature: headers.indexOf('temperature'),
    target: headers.indexOf('target-temperature'),
    outdoor: headers.indexOf('outside-temperature'),
    heatIndex: headers.indexOf('heat-index')
  }
  if (Object.values(columns).some(index => index < 0)) {
    throw new Error('CSV must contain date,state,target-state,temperature,target-temperature,outside-temperature,heat-index columns')
  }
  return columns
}

function parseLine(line: string, columns: CsvColumns, cutoffMs: number): PreheatSample | undefined {
  const cells = line.split(',')
  if (cells.length <= Math.max(...Object.values(columns))) return undefined
  const timestampMs = Date.parse(cells[columns.date].trim().replace(' ', 'T'))
  if (!Number.isFinite(timestampMs) || timestampMs < cutoffMs) return undefined
  const state = parseFiniteNumber(cells[columns.state])
  const targetState = parseFiniteNumber(cells[columns.targetState])
  if ((state !== 0 && state !== 1) || targetState !== 1) return undefined
  const rawTemperatureC = parseFiniteNumber(cells[columns.rawTemperature])
  const targetTemperatureC = parseFiniteNumber(cells[columns.target])
  const outdoorTempC = parseFiniteNumber(cells[columns.outdoor])
  const heatIndexC = parseFiniteNumber(cells[columns.heatIndex])
  if (![rawTemperatureC, targetTemperatureC, outdoorTempC, heatIndexC].every(Number.isFinite)) return undefined
  return {
    timestampMs,
    heatIndexC,
    rawTemperatureC,
    outdoorTempC,
    targetTemperatureC,
    heatingOn: state === 1
  }
}

function parseFiniteNumber(value: string): number {
  return value.trim() === '' ? Number.NaN : Number(value)
}
