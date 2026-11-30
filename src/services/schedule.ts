import type { ISchedulePeriod } from './config'

/**
 * Deterministic schedule engine (Recommendation 6B).
 *
 * This module computes the *desired* target for a comfort schedule. It is a
 * pure, read-only engine: it never writes a setpoint, never touches a relay,
 * and must only be used in shadow mode or fed to the existing setpoint API
 * after validation. Manual override remains the caller's responsibility and
 * takes priority here only insofar as this module is not invoked at all.
 *
 * ## Time semantics
 * - All schedule times are wall-clock times in the configured **IANA** zone
 *   (via `Intl.DateTimeFormat`), never the host machine's local zone.
 * - **Overnight rule (documented):** a period belongs to its *starting*
 *   weekday. On each weekday the periods that list that weekday are ordered by
 *   their `start`. The active period is the last one whose `start` is at or
 *   before the current local time. Before the current day's first `start`,
 *   the *previous* weekday's **last** period is still active (it holds across
 *   midnight into today).
 * - **DST:** wall-clock resolution is delegated to `Intl`. A `start` that
 *   falls inside a spring-forward gap has no occurrence that day, so that
 *   period simply does not become active; an ambiguous autumn-back `start`
 *   resolves to the DST transition's first wall-clock occurrence. No manual
 *   offset bookkeeping is done.
 */

export const TARGET_MIN_C = 5
export const TARGET_MAX_C = 40

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
const WEEKDAY_INDEX = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 } as const
type WeekdayName = keyof typeof WEEKDAY_INDEX

export interface TargetForLocalTimeResult {
  /** The active target temperature, degrees Celsius. */
  targetTemperatureC: number
  /** The period that produced the target. */
  period: ISchedulePeriod
  /** Local weekday (0=Sunday..6=Saturday) of `now` in the configured zone. */
  weekday: number
  /** Local wall-clock HH:mm of `now` in the configured zone. */
  localTime: string
}

interface ScheduleEntry {
  minute: number
  period: ISchedulePeriod
  weekday: number
}

function parseStartMinute (start: string): number {
  const [h, m] = start.split(':').map(Number)
  return h * 60 + m
}

function pad2 (value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

function toLocalParts (timeZone: string, now: Date): { weekday: number; minute: number } {
  // formatToParts and hourCycle exist at runtime on Node but are absent from
  // the project's es7 lib type surface; cast to keep the existing (already
  // broken) project typecheck from gaining new errors.
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  } as Intl.DateTimeFormatOptions)
  const parts = (formatter as any).formatToParts(now) as Array<{ type: string; value: string }>
  const map: Record<string, string> = {}
  for (const part of parts) map[part.type] = part.value
  const weekdayName = map.weekday as WeekdayName | undefined
  const weekday = weekdayName ? WEEKDAY_INDEX[weekdayName] : undefined
  if (weekday === undefined) throw new Error(`Could not resolve weekday for timezone '${timeZone}'`)
  return { weekday, minute: Number(map.hour) * 60 + Number(map.minute) }
}

/** Build per-weekday sorted profiles from a schedule. */
function buildWeek (schedule: ISchedulePeriod[]): ScheduleEntry[][] {
  const week: ScheduleEntry[][] = Array.from({ length: 7 }, () => [])
  for (const period of schedule) {
    const minute = parseStartMinute(period.start)
    for (const day of period.daysOfWeek) {
      week[day].push({ minute, period, weekday: day })
    }
  }
  for (const day of week) day.sort((a, b) => a.minute - b.minute)
  return week
}

function isValidTimeZone (timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return true
  } catch {
    return false
  }
}

/**
 * Validate a comfort schedule for the given IANA timezone. Throws a
 * descriptive Error on any violation:
 * - day numbers outside 0..6 (and duplicated days within one period),
 * - `start` not matching `HH:mm`,
 * - target temperature outside the configured bounds,
 * - a gap: some weekday (0..6) has no covering period,
 * - duplicate/overlapping periods on the same weekday and start time.
 */
export function validateSchedule (schedule: ISchedulePeriod[], timeZone: string): void {
  if (!isValidTimeZone(timeZone)) throw new Error(`Invalid timezone '${timeZone}'`)
  if (!Array.isArray(schedule) || schedule.length === 0) {
    throw new Error('Schedule must be a non-empty array of periods')
  }
  for (const [i, period] of schedule.entries()) {
    const path = `schedule[${i}]`
    if (!period || typeof period !== 'object' || !Array.isArray(period.daysOfWeek) || period.daysOfWeek.length === 0) {
      throw new Error(`Invalid ${path}: daysOfWeek must be a non-empty array`)
    }
    if (period.daysOfWeek.some(d => !Number.isInteger(d) || d < 0 || d > 6)) {
      throw new Error(`Invalid ${path}: daysOfWeek entries must be integers 0..6`)
    }
    if (new Set(period.daysOfWeek).size !== period.daysOfWeek.length) {
      throw new Error(`Invalid ${path}: daysOfWeek contains duplicate days`)
    }
    if (typeof period.start !== 'string' || !HHMM.test(period.start)) {
      throw new Error(`Invalid ${path}: start must match 24-hour 'HH:mm'`)
    }
    if (typeof period.targetTemperatureC !== 'number' || !Number.isFinite(period.targetTemperatureC) ||
        period.targetTemperatureC < TARGET_MIN_C || period.targetTemperatureC > TARGET_MAX_C) {
      throw new Error(`Invalid ${path}: targetTemperatureC must be finite within ${TARGET_MIN_C}..${TARGET_MAX_C}`)
    }
  }

  const week = buildWeek(schedule)
  const emptyDays: number[] = []
  for (let day = 0; day < 7; day++) if (week[day].length === 0) emptyDays.push(day)
  if (emptyDays.length > 0) {
    throw new Error(`Schedule has a gap: weekdays [${emptyDays.join(', ')}] have no periods`)
  }

  for (let day = 0; day < 7; day++) {
    for (let j = 1; j < week[day].length; j++) {
      if (week[day][j].minute === week[day][j - 1].minute) {
        throw new Error(`Schedule overlap: weekday ${day} has two periods starting at ${week[day][j].period.start}`)
      }
    }
  }
}

/**
 * Return the active schedule target for `now`, resolved in `timeZone`.
 * Returns `null` for an empty schedule (no periods to act on).
 */
export function targetForLocalTime (
  schedule: ISchedulePeriod[],
  timeZone: string,
  now: Date = new Date()
): TargetForLocalTimeResult | null {
  if (!Array.isArray(schedule) || schedule.length === 0) return null
  validateSchedule(schedule, timeZone)
  const { weekday, minute } = toLocalParts(timeZone, now)
  const week = buildWeek(schedule)

  const wrap = (entry: ScheduleEntry): TargetForLocalTimeResult => ({
    targetTemperatureC: entry.period.targetTemperatureC,
    period: entry.period,
    weekday,
    localTime: `${pad2(Math.floor(minute / 60))}:${pad2(minute % 60)}`
  })

  const today = week[weekday]
  for (let i = today.length - 1; i >= 0; i--) {
    if (today[i].minute <= minute) return wrap(today[i])
  }

  // Overnight rule: before the current day's first start, the previous
  // weekday's last period holds across midnight into today.
  const previous = week[(weekday + 6) % 7]
  return previous.length > 0 ? wrap(previous[previous.length - 1]) : null
}