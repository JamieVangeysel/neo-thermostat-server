import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import type { ThermalTransitionSample } from './thermal-transition'

/**
 * Single parser for the thermostat's own `data-log-<instance>.csv` rows.
 *
 * This schema used to be implemented twice — a batch parser in
 * `preheat-poc.ts` and a streaming one inside `thermal-response-stream.ts` —
 * with subtly different row guards, and the tests had to cross-check the two
 * copies against each other. Both paths now share this module, so they cannot
 * drift apart again.
 *
 * Row semantics: only rows with `state` 0/1 and `target-state=1` (HEAT demand)
 * survive, and every numeric column must parse finite. `state` is the logged
 * thermostat heating state after a broker publish — not independent pump
 * feedback — and `outside-temperature=0` is the app's documented no-forecast
 * sentinel, indistinguishable from a real 0°C reading in this format.
 */

/** Column indices resolved from the CSV header row. */
export interface ThermostatCsvColumns {
  date: number
  state: number
  targetState: number
  rawTemperature: number
  target: number
  outdoor: number
  heatIndex: number
}

/** Resolve the required column indices from a header line; throws when a column is missing. */
export function parseThermostatCsvColumns(headerLine: string): ThermostatCsvColumns {
  const headers = headerLine.split(',').map(header => header.trim().toLowerCase())
  const columns: ThermostatCsvColumns = {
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

/**
 * Parse one data row; `undefined` for blank/malformed/non-HEAT-demand rows or
 * rows before `cutoffMs`. Rows are accepted when every required column has a
 * cell, even if the file later gains extra columns (e.g. pump feedback).
 */
export function parseThermostatCsvRow(
  line: string,
  columns: ThermostatCsvColumns,
  cutoffMs: number = Number.NEGATIVE_INFINITY
): ThermalTransitionSample | undefined {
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

/**
 * One-shot parse of a whole CSV string (tests, offline inspection). The live
 * thermostat never uses this: it streams via
 * `thermal-response-stream.analyzeThermostatCsvFile` to keep memory bounded.
 */
export function parseThermostatCsv(csv: string): ThermalTransitionSample[] {
  const lines = csv.replace(/^\uFEFF/, '').replace(/\u0000/g, '').split(/\r?\n/).filter(line => line.trim() !== '')
  if (lines.length < 2) return []
  const columns = parseThermostatCsvColumns(lines[0])
  const samples: ThermalTransitionSample[] = []
  for (const line of lines.slice(1)) {
    const sample = parseThermostatCsvRow(line, columns)
    if (sample) samples.push(sample)
  }
  return samples.sort((left, right) => left.timestampMs - right.timestampMs)
}

/**
 * Normalize one raw CSV line: strip BOM/NUL artifacts and surrounding
 * whitespace. Returns '' for lines that should be skipped entirely.
 */
export function normalizeCsvLine(rawLine: string): string {
  return rawLine.replace(/^\uFEFF/, '').replace(/\u0000/g, '').trim()
}

/**
 * Streaming history reader for the control path (issue #208): keeps only the
 * most recent `limit` valid samples from the window in a ring buffer, so
 * memory is bounded regardless of export size. Samples come back in
 * chronological order.
 */
export interface ThermostatCsvHistoryResult {
  samples: ThermalTransitionSample[]
  /** Oldest retained sample (may be newer than the true window start if truncated). */
  startAtMs: number | null
  endAtMs: number | null
  /** Valid rows parsed past the cutoff, including any dropped by `limit`. */
  sampleCount: number
  truncated: boolean
}

export async function readThermostatCsvHistory(
  filePath: string,
  options: { cutoffMs: number; limit?: number }
): Promise<ThermostatCsvHistoryResult> {
  const limit = Math.max(1, Math.floor(options.limit ?? 20_000))
  const { cutoffMs } = options
  const lines = createInterface({
    input: createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity
  })
  let columns: ThermostatCsvColumns | null = null
  const ring: ThermalTransitionSample[] = []
  let ringIndex = 0
  let sampleCount = 0
  let startAtMs: number | null = null
  let endAtMs: number | null = null
  let truncated = false

  for await (const rawLine of lines) {
    const line = normalizeCsvLine(rawLine)
    if (line === '') continue
    if (!columns) {
      columns = parseThermostatCsvColumns(line)
      continue
    }
    const sample = parseThermostatCsvRow(line, columns, cutoffMs)
    if (!sample) continue
    sampleCount++
    if (startAtMs === null || sample.timestampMs < startAtMs) startAtMs = sample.timestampMs
    if (endAtMs === null || sample.timestampMs > endAtMs) endAtMs = sample.timestampMs
    if (ring.length < limit) {
      ring.push(sample)
    } else {
      truncated = true
      if (sample.timestampMs >= ring[ringIndex].timestampMs) {
        // CSV is chronological: the new sample is newer than the ring's oldest.
        ring[ringIndex] = sample
        ringIndex = (ringIndex + 1) % limit
        if (startAtMs !== null && sample.timestampMs < startAtMs) startAtMs = sample.timestampMs
      }
    }
  }
  await lines.close()

  const samples = ring.length < limit
    ? ring
    : [...ring.slice(ringIndex), ...ring.slice(0, ringIndex)]
  const retained = samples[0]
  return {
    samples,
    startAtMs: retained ? retained.timestampMs : null,
    endAtMs,
    sampleCount,
    truncated
  }
}

function parseFiniteNumber(value: string): number {
  return value.trim() === '' ? Number.NaN : Number(value)
}
