/**
 * Pure comfort helpers (Recommendation 6A).
 *
 * These are display/advisory calculations only. Nothing in this module ever
 * commands a relay; dew point in particular is an advisory and must not be
 * used as an unreviewed cooling actuator command.
 */

/**
 * Apply a per-zone calibration offset to a raw sensor reading.
 * Preserve the raw reading separately in telemetry; use the corrected value
 * for state and logging.
 */
export function calibratedTemperatureC (rawC: number, offsetC: number): number {
  if (!Number.isFinite(rawC) || !Number.isFinite(offsetC)) {
    throw new Error('Temperature and calibration offset must be finite')
  }
  return rawC + offsetC
}

/**
 * Magnus-based dew point from air temperature and relative humidity.
 * Returns degrees Celsius. Input RH must be in (0, 100].
 */
export function dewPointC (temperatureC: number, relativeHumidityPct: number): number {
  if (!Number.isFinite(temperatureC) ||
      !Number.isFinite(relativeHumidityPct) ||
      relativeHumidityPct <= 0 || relativeHumidityPct > 100) {
    throw new Error('Temperature/RH outside dew-point calculation domain')
  }
  const a = 17.62
  const b = 243.12
  const gamma = Math.log(relativeHumidityPct / 100) + (a * temperatureC) / (b + temperatureC)
  return (b * gamma) / (a - gamma)
}