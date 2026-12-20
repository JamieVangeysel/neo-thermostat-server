/**
 * Parsing and validation for inbound MQTT thermostat command payloads.
 *
 * This module is deliberately free of MQTT and Thermostat dependencies so it
 * can be unit-tested in isolation. It turns a raw command payload into a
 * normalized, validated set of actions that the thermostat then applies
 * through the same setters the REST API uses (TargetTemperature /
 * TargetHeatingCoolingState).
 *
 * Payload contract (JSON object):
 *   { "targetTemperature": 19.5 }                          setpoint (°C, 5..21)
 *   { "targetHeatingCoolingState": "HEAT" }                mode: OFF|HEAT|COOL|AUTO (string) or 0..3 (number)
 *   { "targetTemperature": 19.5, "targetHeatingCoolingState": "HEAT" }
 *
 * For convenience a bare value is accepted as well:
 *   "19.5"   -> targetTemperature
 *   "HEAT"   -> mode
 *
 * Unknown top-level keys are rejected rather than silently ignored, so a typo
 * in a control message cannot go unnoticed.
 */

export interface MqttCommandActions {
  targetTemperature?: number
  targetHeatingCoolingState?: number
}

export type MqttCommandParseResult =
  | { ok: true; actions: MqttCommandActions; hadChanges: boolean }
  | { ok: false; reason: string }

export const MODE_OFF = 0
export const MODE_HEAT = 1
export const MODE_COOL = 2
export const MODE_AUTO = 3

const MODE_BY_NAME: Record<string, number> = {
  OFF: MODE_OFF,
  HEAT: MODE_HEAT,
  COOL: MODE_COOL,
  AUTO: MODE_AUTO
}

export const TARGET_TEMPERATURE_MIN_C = 5
export const TARGET_TEMPERATURE_MAX_C = 21

const KNOWN_KEYS = new Set<string>(['targetTemperature', 'targetHeatingCoolingState'])

export function parseMqttCommand(raw: string | { toString(encoding?: string): string }): MqttCommandParseResult {
  const text = (typeof raw === 'string' ? raw : raw.toString('utf8')).trim()
  if (text.length === 0) return { ok: false, reason: 'Empty command payload' }

  // Bare convenience forms.
  if (!text.startsWith('{')) {
    const asMode = parseModeToken(text)
    if (asMode !== null) return { ok: true, actions: { targetHeatingCoolingState: asMode }, hadChanges: true }
    const asTemperature = Number(text)
    if (Number.isFinite(asTemperature)) {
      const temperatureError = validateTargetTemperature(asTemperature)
      if (temperatureError) return { ok: false, reason: temperatureError }
      return { ok: true, actions: { targetTemperature: asTemperature }, hadChanges: true }
    }
    return { ok: false, reason: `Unrecognized command payload: '${text}'` }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'Command payload is not valid JSON' }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'Command payload must be a JSON object' }
  }

  const record = parsed as Record<string, unknown>
  const unknownKeys = Object.keys(record).filter(key => !KNOWN_KEYS.has(key))
  if (unknownKeys.length > 0) {
    return { ok: false, reason: `Unsupported command field(s): ${unknownKeys.join(', ')}` }
  }

  const actions: MqttCommandActions = {}
  let hadChanges = false

  if ('targetTemperature' in record) {
    const value = record.targetTemperature
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, reason: "'targetTemperature' must be a finite number" }
    }
    const temperatureError = validateTargetTemperature(value)
    if (temperatureError) return { ok: false, reason: temperatureError }
    actions.targetTemperature = value
    hadChanges = true
  }

  if ('targetHeatingCoolingState' in record) {
    const value = record.targetHeatingCoolingState
    if (typeof value === 'string') {
      const mode = parseModeToken(value)
      if (mode === null) return { ok: false, reason: `Unsupported targetHeatingCoolingState '${value}'` }
      actions.targetHeatingCoolingState = mode
    } else if (typeof value === 'number' && Number.isInteger(value) && value >= MODE_OFF && value <= MODE_AUTO) {
      actions.targetHeatingCoolingState = value
    } else {
      return { ok: false, reason: "'targetHeatingCoolingState' must be OFF|HEAT|COOL|AUTO (string) or 0..3 (number)" }
    }
    hadChanges = true
  }

  if (!hadChanges) return { ok: false, reason: 'Command payload must set targetTemperature and/or targetHeatingCoolingState' }

  return { ok: true, actions, hadChanges }
}

function parseModeToken(token: string): number | null {
  const normalized = token.trim().toUpperCase()
  return normalized in MODE_BY_NAME ? MODE_BY_NAME[normalized] : null
}

/**
 * Boundary coercion for a setpoint arriving from a non-MQTT transport (the
 * HTTP POST listener, issue #216). Mirrors the contract parseMqttCommand
 * enforces for MQTT commands — finite number or numeric string, safe range —
 * so every transport feeds the Thermostat setters the same validated values.
 */
export function toTargetTemperature(value: unknown): { ok: true; value: number } | { ok: false; reason: string } {
  let numeric: number
  if (typeof value === 'number') {
    numeric = value
  } else if (typeof value === 'string' && value.trim() !== '') {
    numeric = Number(value)
  } else {
    return { ok: false, reason: `'value' must be a number in range ${TARGET_TEMPERATURE_MIN_C}..${TARGET_TEMPERATURE_MAX_C}` }
  }
  if (!Number.isFinite(numeric)) return { ok: false, reason: "'value' must be a finite number" }
  const temperatureError = validateTargetTemperature(numeric)
  if (temperatureError) return { ok: false, reason: temperatureError }
  return { ok: true, value: numeric }
}

/** Boundary coercion for a target-mode input; same contract as the MQTT command path. */
export function toTargetMode(value: unknown): { ok: true; value: number } | { ok: false; reason: string } {
  if (typeof value === 'string') {
    const mode = parseModeToken(value)
    if (mode !== null) return { ok: true, value: mode }
  } else if (typeof value === 'number' && Number.isInteger(value) && value >= MODE_OFF && value <= MODE_AUTO) {
    return { ok: true, value }
  }
  return { ok: false, reason: "'value' must be OFF|HEAT|COOL|AUTO (string) or 0..3 (number)" }
}

function validateTargetTemperature(value: number): string | null {
  if (value < TARGET_TEMPERATURE_MIN_C || value > TARGET_TEMPERATURE_MAX_C) {
    return `'targetTemperature' must be in range ${TARGET_TEMPERATURE_MIN_C}..${TARGET_TEMPERATURE_MAX_C}`
  }
  return null
}