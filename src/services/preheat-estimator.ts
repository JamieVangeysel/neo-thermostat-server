import type { ThermalTransitionSample } from './thermal-transition.ts'
import { heatingMinC } from './temperature-thresholds.ts'

/**
 * Predictive preheat estimator (issue #208).
 *
 * Estimates room heat loss and recovery from historical OFF/HEAT periods and
 * suggests a heat-ON trigger advanced earlier than the baseline lower
 * threshold by the estimated recovery lead. Pure math: it reads history and
 * returns a suggestion; it never commands a relay. Whether the suggestion is
 * acted on is decided by the thermostat control path.
 *
 * The type was previously its own `PreheatSample` clone of
 * `ThermalTransitionSample`; one row of the shared CSV parser satisfies both
 * roles, so they are one type now.
 */
export type PreheatSample = ThermalTransitionSample

// The CSV adapter is the shared one; re-exported under the name the estimator
// tooling and tests already use (the old POC kept its own private parser).
export { parseThermostatCsv } from './thermostat-csv.ts'

/**
 * The thermostat's existing lower heat-ON trigger for a given target — the
 * same band `Thermostat.thresholds.heatingMin` returns. The estimator advances
 * *this* value, never a private copy, so trigger and baseline cannot drift
 * (kept under the old POC name for tool compatibility).
 */
export function existingHeatingMinC(targetTemperatureC: number): number {
  return heatingMinC(targetTemperatureC)
}

export interface PreheatInput {
  history: PreheatSample[]
  current: Pick<PreheatSample, 'heatIndexC' | 'outdoorTempC' | 'heatingOn'>
  targetHeatIndexC: number
  baselineHeatingMinC: number
  minSegmentMinutes?: number
  maxSampleGapMinutes?: number
  outdoorMatchRangeC?: number
  maxAdvanceC?: number
  maxLeadMinutes?: number
}

export interface PreheatEstimate {
  ready: boolean
  reason?: string
  coolingRateCPerHour: number
  heatUpRateCPerHour: number
  heatingLeadMinutes: number
  baselineTriggerC: number
  preheatTriggerC: number
  advanceC: number
  projectedHeatIndexAtLeadC: number
  baselineWouldRequestHeat: boolean
  shouldRequestHeat: boolean
  matchedCoolingSegments: number
  matchedHeatingSegments: number
}

interface Segment {
  heatingOn: boolean
  meanOutdoorTempC: number
  heatIndexSlopeCPerHour: number
}

const DEFAULT_MIN_SEGMENT_MINUTES = 30
const DEFAULT_MAX_SAMPLE_GAP_MINUTES = 60
const DEFAULT_OUTDOOR_MATCH_RANGE_C = 5
const DEFAULT_MAX_ADVANCE_C = 0.6
const DEFAULT_MAX_LEAD_MINUTES = 120

/**
 * Estimate room heat loss and recovery from historical OFF/HEAT periods.
 * When history is unusable, the estimate is not-ready and its trigger equals
 * the baseline — every consumer must treat not-ready as "behave as before".
 */
export function estimatePreheat(input: PreheatInput): PreheatEstimate {
  const {
    history,
    current,
    targetHeatIndexC,
    baselineHeatingMinC
  } = input
  const baselineWouldRequestHeat = !current.heatingOn && current.heatIndexC <= baselineHeatingMinC
  const fallback = (reason: string): PreheatEstimate => ({
    ready: false,
    reason,
    coolingRateCPerHour: 0,
    heatUpRateCPerHour: 0,
    heatingLeadMinutes: 0,
    baselineTriggerC: baselineHeatingMinC,
    preheatTriggerC: baselineHeatingMinC,
    advanceC: 0,
    projectedHeatIndexAtLeadC: current.heatIndexC,
    baselineWouldRequestHeat,
    shouldRequestHeat: baselineWouldRequestHeat,
    matchedCoolingSegments: 0,
    matchedHeatingSegments: 0
  })

  if (!Number.isFinite(current.heatIndexC) || !Number.isFinite(current.outdoorTempC) ||
      !Number.isFinite(targetHeatIndexC) || !Number.isFinite(baselineHeatingMinC) ||
      baselineHeatingMinC > targetHeatIndexC) {
    return fallback('Invalid current or target temperature values')
  }

  const minSegmentMs = (input.minSegmentMinutes ?? DEFAULT_MIN_SEGMENT_MINUTES) * 60_000
  const maxGapMs = (input.maxSampleGapMinutes ?? DEFAULT_MAX_SAMPLE_GAP_MINUTES) * 60_000
  const matchRange = input.outdoorMatchRangeC ?? DEFAULT_OUTDOOR_MATCH_RANGE_C
  const segments = buildSegments(history, minSegmentMs, maxGapMs)
    .filter(segment => Math.abs(segment.meanOutdoorTempC - current.outdoorTempC) <= matchRange)
  const coolingSegments = segments.filter(segment => !segment.heatingOn && segment.heatIndexSlopeCPerHour < 0)
  const heatingSegments = segments.filter(segment => segment.heatingOn && segment.heatIndexSlopeCPerHour > 0)

  if (coolingSegments.length === 0 || heatingSegments.length === 0) {
    return fallback('Need valid heat-off cooling and heat-on recovery periods at similar outdoor temperatures')
  }

  const coolingRate = median(coolingSegments.map(segment => -segment.heatIndexSlopeCPerHour))
  const heatUpRate = median(heatingSegments.map(segment => segment.heatIndexSlopeCPerHour))
  if (!(coolingRate > 0) || !(heatUpRate > 0)) {
    return fallback('Observed cooling or recovery rate is not usable')
  }

  const requiredRecoveryC = Math.max(0, targetHeatIndexC - baselineHeatingMinC)
  const maxLeadMinutes = input.maxLeadMinutes ?? DEFAULT_MAX_LEAD_MINUTES
  const leadMinutes = Math.min(maxLeadMinutes, (requiredRecoveryC / heatUpRate) * 60)
  const maxAdvanceC = input.maxAdvanceC ?? DEFAULT_MAX_ADVANCE_C
  const advanceC = Math.min(maxAdvanceC, coolingRate * (leadMinutes / 60))
  const preheatTriggerC = Math.min(targetHeatIndexC, baselineHeatingMinC + advanceC)
  const projectedHeatIndexAtLeadC = current.heatIndexC - coolingRate * (leadMinutes / 60)

  return {
    ready: true,
    coolingRateCPerHour: coolingRate,
    heatUpRateCPerHour: heatUpRate,
    heatingLeadMinutes: leadMinutes,
    baselineTriggerC: baselineHeatingMinC,
    preheatTriggerC,
    advanceC: preheatTriggerC - baselineHeatingMinC,
    projectedHeatIndexAtLeadC,
    baselineWouldRequestHeat,
    shouldRequestHeat: !current.heatingOn && current.heatIndexC <= preheatTriggerC,
    matchedCoolingSegments: coolingSegments.length,
    matchedHeatingSegments: heatingSegments.length
  }
}

function buildSegments(history: PreheatSample[], minSegmentMs: number, maxGapMs: number): Segment[] {
  const valid = history
    .filter(sample => Number.isFinite(sample.timestampMs) && Number.isFinite(sample.heatIndexC) &&
      Number.isFinite(sample.outdoorTempC) && typeof sample.heatingOn === 'boolean')
    .slice()
    .sort((left, right) => left.timestampMs - right.timestampMs)
  const groups: PreheatSample[][] = []
  for (const sample of valid) {
    const group = groups[groups.length - 1]
    const previous = group?.[group.length - 1]
    if (!group || sample.heatingOn !== previous.heatingOn || sample.timestampMs - previous.timestampMs > maxGapMs) {
      groups.push([sample])
    } else if (sample.timestampMs > previous.timestampMs) {
      group.push(sample)
    }
  }

  const segments: Segment[] = []
  for (const group of groups) {
    if (group.length < 3) continue
    const durationMs = group[group.length - 1].timestampMs - group[0].timestampMs
    if (durationMs < minSegmentMs) continue
    const slope = linearSlopeCPerHour(group)
    if (!Number.isFinite(slope)) continue
    let outdoorTotal = 0
    for (const sample of group) outdoorTotal += sample.outdoorTempC
    segments.push({
      heatingOn: group[0].heatingOn,
      meanOutdoorTempC: outdoorTotal / group.length,
      heatIndexSlopeCPerHour: slope
    })
  }
  return segments
}

function linearSlopeCPerHour(samples: PreheatSample[]): number {
  const origin = samples[0].timestampMs
  const xs = samples.map(sample => (sample.timestampMs - origin) / 3_600_000)
  const meanX = xs.reduce((sum, value) => sum + value, 0) / xs.length
  const meanY = samples.reduce((sum, sample) => sum + sample.heatIndexC, 0) / samples.length
  let numerator = 0
  let denominator = 0
  for (let index = 0; index < samples.length; index++) {
    numerator += (xs[index] - meanX) * (samples[index].heatIndexC - meanY)
    denominator += (xs[index] - meanX) ** 2
  }
  return denominator === 0 ? Number.NaN : numerator / denominator
}

function median(values: number[]): number {
  const sorted = values.slice().sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle]
}
