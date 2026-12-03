/**
 * The thermostat's baseline heating hysteresis band around the target.
 *
 * This math used to exist twice: inline in `Thermostat.thresholds` (wrapped in
 * a large block of dead, commented-out experiments) and again as a "mirror"
 * inside the preheat POC. Both copied the same numbers and could silently
 * drift apart. The control path and the preheat estimator now share this one
 * definition (issue #208 cleanup).
 *
 * All thresholds are compared against the heat index, the thermostat's
 * comfort/control value — never the raw dry-bulb temperature.
 */
export const MAX_TEMPERATURE_CYCLE_DELTA_C = 1.1

/** Heat ON trigger: the lower edge of the cycle band. With the current delta this is `target - 0.275°C`. */
export function heatingMinC(targetTemperatureC: number): number {
  const correctionTemp = MAX_TEMPERATURE_CYCLE_DELTA_C / 4
  return targetTemperatureC - (MAX_TEMPERATURE_CYCLE_DELTA_C / 2) + correctionTemp
}

/** Heat OFF trigger: the upper edge of the cycle band. With the current delta this is `target + 0.4125°C`. */
export function heatingMaxC(targetTemperatureC: number): number {
  const correctionTemp = MAX_TEMPERATURE_CYCLE_DELTA_C / 4
  return targetTemperatureC + (MAX_TEMPERATURE_CYCLE_DELTA_C / 2) - (correctionTemp / 2)
}
