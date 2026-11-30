import test from 'node:test'
import assert from 'node:assert/strict'

const schedule = await import('../src/services/schedule.ts')

// Brussels 2026: UTC+1 (CET) until DST starts Sun 29 Mar at 01:00Z, then
// UTC+2 (CEST) through Oct. Verified day keys: 2026-03-29 Sun(0), 30 Mon(1),
// 31 Tue(2), 2026-04-04 Sat(6).
const weekdaySchedule = [
  { daysOfWeek: [1, 2, 3, 4, 5], start: '07:00', targetTemperatureC: 21 },
  { daysOfWeek: [1, 2, 3, 4, 5], start: '22:00', targetTemperatureC: 18 },
  { daysOfWeek: [6, 0], start: '09:00', targetTemperatureC: 22 }
]
const TZ = 'Europe/Brussels'

test('returns null for an empty schedule', () => {
  assert.equal(schedule.targetForLocalTime([], TZ, new Date('2026-03-30T06:00:00.000Z')), null)
})

test('active weekday-morning period', () => {
  const r = schedule.targetForLocalTime(weekdaySchedule, TZ, new Date('2026-03-30T06:00:00.000Z'))
  assert.equal(r.weekday, 1) // Monday
  assert.equal(r.localTime, '08:00')
  assert.equal(r.targetTemperatureC, 21)
})

test('active late-evening period on a weekday', () => {
  const r = schedule.targetForLocalTime(weekdaySchedule, TZ, new Date('2026-03-30T20:30:00.000Z'))
  assert.equal(r.localTime, '22:30')
  assert.equal(r.targetTemperatureC, 18) // 22:00 period is active at 22:30
})

test('weekend period applies on Saturday morning', () => {
  const r = schedule.targetForLocalTime(weekdaySchedule, TZ, new Date('2026-04-04T08:00:00.000Z'))
  assert.equal(r.weekday, 6) // Saturday
  assert.equal(r.localTime, '10:00')
  assert.equal(r.targetTemperatureC, 22)
})

test('overnight rule: previous day last period holds before today first start', () => {
  // Tue 04:00 local is before Tue 07:00; Monday's last period (22:00, 18C)
  // holds across midnight into Tuesday.
  const r = schedule.targetForLocalTime(weekdaySchedule, TZ, new Date('2026-03-31T02:00:00.000Z'))
  assert.equal(r.weekday, 2) // Tuesday
  assert.equal(r.localTime, '04:00')
  assert.equal(r.targetTemperatureC, 18)
  assert.deepEqual(r.period.daysOfWeek, [1, 2, 3, 4, 5])
})

test('midnight crossing into the next weekday', () => {
  const r = schedule.targetForLocalTime(weekdaySchedule, TZ, new Date('2026-03-30T23:00:00.000Z'))
  assert.equal(r.weekday, 2) // 01:00 Tuesday local
  assert.equal(r.localTime, '01:00')
  assert.equal(r.targetTemperatureC, 18) // Monday's 22:00 period
})

test('resolves in the configured IANA zone, not the host zone', () => {
  const instant = new Date('2026-03-30T06:00:00.000Z')
  const brussels = schedule.targetForLocalTime(weekdaySchedule, 'Europe/Brussels', instant)
  const honolulu = schedule.targetForLocalTime(weekdaySchedule, 'Pacific/Honolulu', instant)
  // Same instant: Brussels is Mon 08:00 (weekday period 21C); Honolulu is
  // Sun 20:00 the previous day (weekend period 22C).
  assert.equal(brussels.weekday, 1)
  assert.equal(brussels.targetTemperatureC, 21)
  assert.equal(honolulu.weekday, 0)
  assert.equal(honolulu.localTime, '20:00')
  assert.equal(honolulu.targetTemperatureC, 22)
})

test('DST transition Sunday resolves deterministically without throwing', () => {
  // 2026-03-29 is the spring-forward day in Brussels (02:00CET -> 03:00CEST).
  const before = schedule.targetForLocalTime(weekdaySchedule, TZ, new Date('2026-03-29T05:00:00.000Z'))
  assert.ok(before) // does not throw; resolves to the overnight hold
  assert.equal(before.weekday, 0)
})

test('validateSchedule: non-empty and valid timezone required', () => {
  assert.throws(() => schedule.validateSchedule([], TZ), /non-empty/)
  assert.throws(() => schedule.validateSchedule(weekdaySchedule, 'Not/AZone'), /timezone/)
})

test('validateSchedule: rejects a gap (uncovered weekday)', () => {
  assert.throws(() => schedule.validateSchedule(
    [{ daysOfWeek: [1], start: '07:00', targetTemperatureC: 21 }], TZ
  ), /gap/)
})

test('validateSchedule: rejects invalid day numbers and duplicates within a period', () => {
  assert.throws(() => schedule.validateSchedule(
    [{ daysOfWeek: [7], start: '07:00', targetTemperatureC: 21 }], TZ
  ), /0\.\.6/)
  assert.throws(() => schedule.validateSchedule(
    [{ daysOfWeek: [1, 1], start: '07:00', targetTemperatureC: 21 }], TZ
  ), /duplicate/)
})

test('validateSchedule: rejects bad HH:mm and out-of-range targets', () => {
  const withBadStart = weekdaySchedule.map(p => ({ ...p, start: '25:00' }))
  assert.throws(() => schedule.validateSchedule(withBadStart, TZ), /HH:mm/)
  const withBadTarget = weekdaySchedule.map(p => ({ ...p, targetTemperatureC: 41 }))
  assert.throws(() => schedule.validateSchedule(withBadTarget, TZ), /5\.\.40/)
})

test('validateSchedule: rejects overlapping periods on the same weekday and start', () => {
  const overlapping = [
    ...weekdaySchedule,
    { daysOfWeek: [1], start: '07:00', targetTemperatureC: 19 }
  ]
  assert.throws(() => schedule.validateSchedule(overlapping, TZ), /overlap/)
})

test('valid weekday/weekend schedule passes validation and stays deterministic', () => {
  assert.doesNotThrow(() => schedule.validateSchedule(weekdaySchedule, TZ))
  // Repeated calls for the same instant are stable.
  const a = schedule.targetForLocalTime(weekdaySchedule, TZ, new Date('2026-03-30T06:00:00.000Z'))
  const b = schedule.targetForLocalTime(weekdaySchedule, TZ, new Date('2026-03-30T06:00:00.000Z'))
  assert.deepEqual(a, b)
})