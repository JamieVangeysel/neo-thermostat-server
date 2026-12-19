import assert from 'node:assert/strict'
import test from 'node:test'

const thresholdsModule = await import('../src/services/temperature-thresholds.ts').catch(() => null)
const estimatorModule = await import('../src/services/preheat-estimator.ts').catch(() => null)

test('the shared heating band matches the thermostat cycle math', () => {
  assert.ok(thresholdsModule, 'temperature thresholds module should exist')
  // Derived from maxTemperatureCycleDelta = 1.1:
  //   heatingMin = target - 1.1/2 + 1.1/4 = target - 0.275
  //   heatingMax = target + 1.1/2 - 1.1/8 = target + 0.4125
  const target = 20
  assert.ok(Math.abs(thresholdsModule.heatingMinC(target) - (target - 0.275)) < 1e-9)
  assert.ok(Math.abs(thresholdsModule.heatingMaxC(target) - (target + 0.4125)) < 1e-9)
  assert.ok(thresholdsModule.heatingMinC(target) < thresholdsModule.heatingMaxC(target))
})

test('the preheat estimator triggers from the same band the thermostat uses', () => {
  assert.ok(thresholdsModule && estimatorModule, 'thresholds and estimator modules should exist')
  // The estimator must compute its baseline trigger with the shared band, not a
  // private copy — this guard fails if either side drifts (issue #208 review).
  assert.equal(estimatorModule.existingHeatingMinC(20), thresholdsModule.heatingMinC(20))
  assert.equal(estimatorModule.existingHeatingMinC(18.5), thresholdsModule.heatingMinC(18.5))
})
