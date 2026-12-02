import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

const preheatShadow = await import('../src/services/preheat-shadow.ts').catch(() => null)
const thermalShadow = await import('../src/services/thermal-shadow.ts').catch(() => null)

const NOW = Date.parse('2026-01-15T12:00:00Z')

// The app writes the CSV date column as a naive UTC string (ISO with the 'T' replaced
// by a space); the production CSV parser feeds it through Date.parse(...replace(' ','T')),
// which interprets naive strings in host-local time. The collector mirrors the production
// parser exactly (same shift for every row), so the test computes expected epochs the same
// way instead of assuming UTC, staying correct on any host timezone.
function naive(ms) {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19)
}
const asParsed = (ms) => Date.parse(naive(ms).replace(' ', 'T'))

function row(minutesAgo, state, targetState, overrides = {}) {
  const date = naive(NOW - minutesAgo * 60_000)
  const cells = {
    temperature: 19.5,
    'target-temperature': 21,
    'outside-temperature': 2,
    'heat-index': 19.2,
    ...overrides
  }
  return [date, state, targetState, cells.temperature, cells['target-temperature'], cells['outside-temperature'], cells['heat-index']].join(',')
}

function csv(rows) {
  return ['date,state,target-state,temperature,target-temperature,outside-temperature,heat-index', ...rows].join('\n') + '\n'
}

test('collectPreheatSamples keeps in-window HEAT-demand rows chronologically', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'preheat-shadow-'))
  const file = path.join(dir, 'data-log-default.csv')
  try {
    await writeFile(file, csv([
      row(60 * 24 * 10, 0, 1), // older than the window: excluded
      row(60, 0, 1),           // OFF period in window
      row(50, 1, 1),           // HEAT period in window
      row(40, 1, 1),
      row(30, 0, 0),           // target-state 0: not HEAT demand, excluded
      row(20, 1, 1),
      'not,a,valid,row',       // short row: skipped
      row(10, 1, 1, { 'heat-index': 'oops' }) // non-numeric: skipped
    ]))
    const window = await preheatShadow.collectPreheatSamples(file, { windowDays: 2, nowMs: NOW })
    assert.equal(window.parsedCount, 4)
    assert.equal(window.truncated, false)
    assert.deepEqual(window.samples.map(s => s.timestampMs), [asParsed(NOW - 60 * 60_000), asParsed(NOW - 50 * 60_000), asParsed(NOW - 40 * 60_000), asParsed(NOW - 20 * 60_000)])
    assert.deepEqual(window.samples.map(s => s.heatingOn), [false, true, true, true])
    assert.equal(window.startAtMs, asParsed(NOW - 60 * 60_000))
    assert.equal(window.endAtMs, asParsed(NOW - 20 * 60_000))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('collectPreheatSamples caps the window to the newest samples', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'preheat-shadow-'))
  const file = path.join(dir, 'data-log-default.csv')
  try {
    await writeFile(file, csv([row(60, 0, 1), row(50, 1, 1), row(40, 1, 1), row(20, 0, 1), row(10, 1, 1)]))
    const window = await preheatShadow.collectPreheatSamples(file, { windowDays: 2, maxSamples: 3, nowMs: NOW })
    assert.equal(window.parsedCount, 5)
    assert.equal(window.truncated, true)
    assert.deepEqual(window.samples.map(s => s.timestampMs), [asParsed(NOW - 40 * 60_000), asParsed(NOW - 20 * 60_000), asParsed(NOW - 10 * 60_000)])
    assert.equal(window.startAtMs, asParsed(NOW - 60 * 60_000), 'window bounds describe everything parsed')
    assert.equal(window.endAtMs, asParsed(NOW - 10 * 60_000))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('pushPreheatSample appends chronologically, caps oldest-first, and rejects bad samples', () => {
  const samples = []
  const at = (minutesAgo, heatingOn) => ({
    timestampMs: NOW - minutesAgo * 60_000,
    heatIndexC: 19,
    rawTemperatureC: 19,
    outdoorTempC: 3,
    targetTemperatureC: 21,
    heatingOn
  })
  preheatShadow.pushPreheatSample(samples, at(30, false))
  preheatShadow.pushPreheatSample(samples, at(20, true))
  preheatShadow.pushPreheatSample(samples, at(25, false)) // out of order: dropped
  preheatShadow.pushPreheatSample(samples, at(10, true))
  assert.deepEqual(samples.map(s => s.timestampMs), [NOW - 30 * 60_000, NOW - 20 * 60_000, NOW - 10 * 60_000])
  preheatShadow.pushPreheatSample(samples, at(5, true), 2) // cap 2: newest two win
  assert.deepEqual(samples.map(s => s.timestampMs), [NOW - 10 * 60_000, NOW - 5 * 60_000])
  preheatShadow.pushPreheatSample(samples, { ...at(1, false), outdoorTempC: Number.NaN })
  assert.equal(samples.length, 2)
})

const minimalShadowInput = () => ({
  instanceName: 'default',
  nowMs: NOW,
  lifecycle: 'running',
  currentRawTemperatureC: 19.4,
  currentHeatIndexC: 19.2,
  relativeHumidityPct: 55,
  targetHeatIndexC: 21,
  outdoorTempC: 2,
  targetMode: 'HEAT',
  currentState: 'OFF',
  sensorFresh: true,
  sampleAgeMs: 5_000,
  baselineHeatingMinC: 19.5,
  baselineHeatingMaxC: 20.8,
  phaseResponses: [],
  profileBuiltAt: null,
  historySampleCount: 0,
  historySource: 'unavailable',
  historyStartAt: null,
  historyEndAt: null,
  currentPhase: null,
  mqttReportedRelays: [],
  errorStatus: null
})

const estimateFixture = () => ({
  ready: true,
  targetHeatIndexC: 21,
  preheatTriggerC: 19.9,
  advanceC: 0.4,
  heatingLeadMinutes: 42,
  baselineTriggerC: 20.725,
  currentOutdoorTempC: 2,
  coolingRateCPerHour: 0.44,
  heatUpRateCPerHour: 0.62,
  historySampleCount: 1200,
  matchedSampleCount: 640,
  baselineWouldRequestHeat: false,
  shouldRequestHeat: true
})

test('shadow transcript carries the preheat POC snapshot without any actuation', () => {
  const transcript = thermalShadow.buildShadowTranscript({
    ...minimalShadowInput(),
    preheat: {
      computedAt: new Date(NOW).toISOString(),
      historySampleCount: 1200,
      historySource: 'data-log-default.csv (streamed 14-day window)',
      historyStartAt: new Date(NOW - 86_400_000).toISOString(),
      historyEndAt: new Date(NOW - 60_000).toISOString(),
      estimate: estimateFixture()
    }
  })
  assert.equal(transcript.version, 2)
  assert.equal(transcript.preheat.estimate.preheatTriggerC, 19.9)
  assert.equal(transcript.preheat.estimate.shouldRequestHeat, true)
  assert.equal(transcript.actuation, 'none')
  const joined = transcript.transcript.join('\n')
  assert.match(joined, /Preheat POC: ready=true; samples=1200/)
  assert.match(joined, /request heat now: preheat=true, baseline=false/)
  assert.match(joined, /Actuation: none\. These values do not alter Thermostat\.evaluateChanges\(\) or publish relay commands\./)
})

test('shadow transcript degrades to a null preheat snapshot', () => {
  const transcript = thermalShadow.buildShadowTranscript(minimalShadowInput())
  assert.equal(transcript.preheat, null)
  assert.match(transcript.transcript.join('\n'), /Preheat POC: not evaluated yet/)
})
