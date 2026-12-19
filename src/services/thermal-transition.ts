/**
 * Shared value types for the thermal phase-response analysis.
 *
 * These types used to live in `thermal-response-poc.ts` together with the
 * offline batch analyzer. The runtime path only needs the types (the streaming
 * accumulator in `thermal-response-stream.ts` produces them, the shadow
 * transcript in `thermal-shadow.ts` consumes them), so they live here and the
 * batch analyzer survives only as a test oracle under `tests/support/`.
 */

export interface ThermalTransitionSample {
  timestampMs: number
  heatIndexC: number
  rawTemperatureC?: number
  outdoorTempC: number
  targetTemperatureC: number
  heatingOn: boolean
}

export type ThermalTransitionKind = 'HEAT_ON' | 'HEAT_OFF'

export interface ThermalTransitionResponse {
  transition: ThermalTransitionKind
  transitionAtMs: number
  initialHeatIndexC: number
  initialRawTemperatureC: number | null
  extremeAtMs: number
  extremeHeatIndexC: number
  extremeRawAtMs: number | null
  extremeRawTemperatureC: number | null
  deltaHeatIndexC: number
  deltaRawTemperatureC: number | null
  timeToExtremeMinutes: number
  /** Null when the expected rebound/decay was not observed before the next state change. */
  responseLagMinutes: number | null
  reversalConfirmed: boolean
  censored: boolean
  reversalConfirmedAtMs: number | null
  outdoorTempC: number
  targetTemperatureC: number
  phaseDurationMinutes: number
  sampleCount: number
}

export interface ThermalTransitionOptions {
  binMinutes?: number
  reversalThresholdC?: number
  confirmationBins?: number
  maxSampleGapMinutes?: number
}
