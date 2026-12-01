import type { ThermostatState } from './thermostat'

/**
 * Validates a single thermostat's runtime state against the same rigorous
 * checks used for config.json. Shared by the ConfigService (which validates
 * `config.json`) and the StateService (which re-validates every
 * `instances[*].thermostatState` loaded from `state.json` — issue #187), so
 * a corrupt or tampered state file cannot boot the system into a state the
 * config validator would have rejected.
 *
 * This module is intentionally a runtime leaf: it imports nothing at runtime
 * (only type imports), so node's type-stripping test runner can load it
 * directly regardless of how the production bundle resolves extensions.
 */
export function validateThermostatState(state: unknown, prefix: string): asserts state is ThermostatState {
  if (!isRecord(state)) throw new Error(`Invalid ${prefix} must be an object`)
  for (const key of ['currentTemperature', 'currentRelativeHumidity', 'targetTemperature']) {
    if (typeof state[key] !== 'number' || !Number.isFinite(state[key])) {
      throw new Error(`Invalid ${prefix}.${key} must be finite`)
    }
  }
  if (state.currentRelativeHumidity < 0 || state.currentRelativeHumidity > 100) {
    throw new Error(`Invalid ${prefix}.currentRelativeHumidity must be 0..100`)
  }
  if (![0, 1, 2, 3].includes(state.currentHeatingCoolingState) ||
      ![0, 1, 2, 3].includes(state.targetHeatingCoolingState)) {
    throw new Error(`Invalid ${prefix} has an invalid heating/cooling state`)
  }
  if (![0, 1].includes(state.temperatureDisplayUnits)) {
    throw new Error(`Invalid ${prefix}.temperatureDisplayUnits is invalid`)
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}