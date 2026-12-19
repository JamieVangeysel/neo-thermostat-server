// Issue #208: the preheat estimator must be able to ADVANCE the heat-ON
// request, but only above the baseline trigger and never at/above target.
// These tests pin the control contract of resolvePreheatTrigger and the
// streaming history reader that feeds it.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const estimatorModule = await import('../src/services/preheat-estimator.ts').catch(() => null)
const csvModule = await import('../src/services/thermostat-csv.ts').catch(() => null)
const { syntheticPreheatSamples } = await import('./fixtures/preheat-synthetic.mjs')

test('preheat/control modules are loadable', () => {
  assert.ok(estimatorModule, 'preheat-estimator module should load')
  assert.ok(csvModule, 'thermostat-csv module should load')
  assert.equal(typeof estimatorModule.resolvePreheatTrigger, 'function')
  assert.equal(typeof csvModule.readThermostatCsvHistory, 'function')
})

function estimateLike(overrides) {
  return {
    ready: true,
    coolingRateCPerHour: 0.3,
    heatUpRateCPerHour: 0.45,
    heatingLeadMinutes: 30,
    baselineTriggerC: 19.725,
    preheatTriggerC: 19.9,
    advanceC: 0.175,
    projectedHeatIndexAtLeadC: 19.5,
    baselineWouldRequestHeat: false,
    shouldRequestHeat: true,
    matchedCoolingSegments: 2,
    matchedHeatingSegments: 2,
    ...overrides
  }
}

const TARGET = 20
const BASELINE = 19.725

test('resolvePreheatTrigger falls back to baseline when disabled, null, or not ready', () => {
  const ready = estimateLike({})
  const cases = [
    { enabled: false, estimate: ready },
    { enabled: true, estimate: null },
    { enabled: true, estimate: estimateLike({ ready: false }) },
    { enabled: true, estimate: estimateLike({ preheatTriggerC: Number.NaN }) }
  ]
  for (const options of cases) {
    const decision = estimatorModule.resolvePreheatTrigger({
      ...options, baselineHeatingMinC: BASELINE, targetHeatIndexC: TARGET
    })
    assert.equal(decision.triggerC, BASELINE, `case ${JSON.stringify(options.enabled)}:${options.estimate === null}`)
    assert.equal(decision.source, 'baseline')
  }
})

test('resolvePreheatTrigger engages a ready estimate only above baseline, clamped to target', () => {
  const engage = estimatorModule.resolvePreheatTrigger({
    enabled: true, estimate: estimateLike({ preheatTriggerC: 19.9 }),
    baselineHeatingMinC: BASELINE, targetHeatIndexC: TARGET
  })
  assert.equal(engage.source, 'preheat')
  assert.equal(engage.triggerC, 19.9)

  const below = estimatorModule.resolvePreheatTrigger({
    enabled: true, estimate: estimateLike({ preheatTriggerC: 19.0 }),
    baselineHeatingMinC: BASELINE, targetHeatIndexC: TARGET
  })
  assert.deepEqual(below, { triggerC: BASELINE, source: 'baseline' })

  const above = estimatorModule.resolvePreheatTrigger({
    enabled: true, estimate: estimateLike({ preheatTriggerC: 20.9 }),
    baselineHeatingMinC: BASELINE, targetHeatIndexC: TARGET
  })
  assert.equal(above.triggerC, TARGET)
  assert.equal(above.source, 'preheat')
})

test('estimatePreheat output resolves to a preheat source end-to-end', () => {
  const estimate = estimatorModule.estimatePreheat({
    history: syntheticPreheatSamples,
    current: { heatIndexC: 19.8, outdoorTempC: -5, heatingOn: false },
    targetHeatIndexC: TARGET,
    baselineHeatingMinC: BASELINE
  })
  assert.equal(estimate.ready, true)
  const decision = estimatorModule.resolvePreheatTrigger({
    enabled: true, estimate, baselineHeatingMinC: BASELINE, targetHeatIndexC: TARGET
  })
  assert.equal(decision.source, 'preheat')
  assert.equal(decision.triggerC, Math.min(estimate.preheatTriggerC, TARGET))
  assert.ok(decision.triggerC > BASELINE)
  assert.ok(decision.triggerC <= TARGET)
})

test('readThermostatCsvHistory keeps only samples after the cutoff', async () => {
  const fixturePath = fileURLToPath(new URL('./fixtures/preheat-synthetic.csv', import.meta.url))
  const all = await csvModule.readThermostatCsvHistory(fixturePath, { cutoffMs: 0 })
  assert.equal(all.samples.length, 3, 'rows with state 2 or target-state != 1 are dropped')
  assert.equal(all.sampleCount, 3)
  assert.equal(all.truncated, false)
  const times = all.samples.map(sample => sample.timestampMs)
  assert.deepEqual([...times].sort((a, b) => a - b), times, 'chronological order preserved')
  assert.equal(all.startAtMs, times[0])
  assert.equal(all.endAtMs, times[times.length - 1])
  for (const sample of all.samples) {
    for (const key of ['rawTemperatureC', 'heatIndexC', 'outdoorTempC', 'targetTemperatureC']) {
      assert.ok(Number.isFinite(sample[key]), `${key} must be finite`)
    }
  }

  const future = Date.now() + 24 * 60 * 60 * 1000
  const none = await csvModule.readThermostatCsvHistory(fixturePath, { cutoffMs: future })
  assert.equal(none.samples.length, 0)
  assert.equal(none.startAtMs, null)
  assert.equal(none.endAtMs, null)
})

test('readThermostatCsvHistory bounds memory with a chronological ring buffer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'preheat-history-'))
  try {
    const now = Date.now()
    const rows = []
    for (let i = 0; i < 50; i++) {
      // Keep the trailing 'Z': Date.parse would read 'YYYY-MM-DD HH:mm:ss'
      // as LOCAL time (the app's own CSV rows rely on that parser behavior).
      const stamp = new Date(now - (50 - i) * 60_000).toISOString()
      rows.push(`${stamp},0,1,${19 + i * 0.01},20.0,-5.0,${19.5 + i * 0.01}`)
    }
    const csvPath = join(dir, 'data-log-test.csv')
    await writeFile(csvPath,
      'date,state,target-state,temperature,target-temperature,outside-temperature,heat-index\n' +
      rows.join('\n') + '\n', 'utf8')

    const limited = await csvModule.readThermostatCsvHistory(csvPath, { cutoffMs: 0, limit: 10 })
    assert.equal(limited.samples.length, 10)
    assert.equal(limited.sampleCount, 50)
    assert.equal(limited.truncated, true)
    const times = limited.samples.map(sample => sample.timestampMs)
    assert.deepEqual([...times].sort((a, b) => a - b), times, 'ring rebuilt in chronological order')
    assert.ok(times[0] > now - 45 * 60_000, 'oldest retained sample is from the newest window')
    assert.ok(times[9] <= now, 'newest retained sample is the last row')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

