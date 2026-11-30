import test from 'node:test'
import assert from 'node:assert/strict'

const comfort = await import('../src/services/comfort.ts')
const configService = await import('../src/services/config-service.ts')

const baseState = {
  currentTemperature: 20,
  currentRelativeHumidity: 45,
  targetTemperature: 20,
  currentHeatingCoolingState: 0,
  targetHeatingCoolingState: 1,
  temperatureDisplayUnits: 0
}

const baseInstance = {
  name: 'living',
  temperatureSensor: 'sensor-living',
  thermostatState: baseState,
  switches: [],
  sensor: {
    topic: 'site/home/living/climate/temperature',
    calibrationOffsetC: 0.5,
    maxAgeMs: 600000
  },
  comfort: {
    timeZone: 'Europe/Brussels',
    schedule: [
      { daysOfWeek: [1, 2, 3, 4, 5], start: '07:00', targetTemperatureC: 21 },
      { daysOfWeek: [1, 2, 3, 4, 5], start: '22:00', targetTemperatureC: 18 },
      { daysOfWeek: [6, 0], start: '09:00', targetTemperatureC: 21 }
    ],
    occupiedTargetC: 21,
    awayTargetC: 17,
    humidityLowPct: 30,
    humidityHighPct: 60,
    co2AdvisoryPpm: 1000
  }
}

function v3 (instances) {
  return {
    version: 3,
    hostname: '127.0.0.1',
    port: 8080,
    weatherMapApiKey: '',
    relais: { hostname: 'home', secure: false },
    instances: instances ?? [baseInstance]
  }
}

test('calibratedTemperatureC adds the offset (positive and negative sign)', () => {
  assert.equal(comfort.calibratedTemperatureC(20, 0.5), 20.5)
  assert.equal(comfort.calibratedTemperatureC(20, -2), 18)
  assert.equal(comfort.calibratedTemperatureC(0, 0), 0)
})

test('calibratedTemperatureC rejects non-finite inputs', () => {
  assert.throws(() => comfort.calibratedTemperatureC(NaN, 1), /finite/)
  assert.throws(() => comfort.calibratedTemperatureC(20, Infinity), /finite/)
})

test('dewPointC at 100% RH equals the air temperature', () => {
  assert.ok(Math.abs(comfort.dewPointC(21, 100) - 21) < 1e-9)
})

test('dewPointC is below air temperature at less than 100% RH', () => {
  const dp = comfort.dewPointC(25, 50)
  assert.ok(dp < 25, `dew point ${dp} should be below 25`)
})

test('dewPointC matches a known reference example (20C / 60% -> ~12C)', () => {
  assert.ok(Math.abs(comfort.dewPointC(20, 60) - 12) < 0.05, `got ${comfort.dewPointC(20, 60)}`)
})

test('dewPointC rejects values outside its domain', () => {
  assert.throws(() => comfort.dewPointC(20, 0), /domain/)
  assert.throws(() => comfort.dewPointC(20, 100.5), /domain/)
  assert.throws(() => comfort.dewPointC(NaN, 60), /domain/)
  assert.throws(() => comfort.dewPointC(20, Infinity), /domain/)
})

test('valid v3 config with sensor and comfort passes validation', () => {
  assert.doesNotThrow(() => configService.validateConfig(v3()))
})

test('config without the optional sensor/comfort blocks still validates', () => {
  const lean = {
    name: 'living',
    temperatureSensor: 'sensor-living',
    thermostatState: baseState,
    switches: []
  }
  assert.doesNotThrow(() => configService.validateConfig(v3([lean])))
})

test('sensor topic must be exact and non-empty', () => {
  assert.throws(() => configService.validateConfig(v3([{
    ...baseInstance, sensor: { ...baseInstance.sensor, topic: 'site/+/wildcard' }
  }])), /topic/i)
  assert.throws(() => configService.validateConfig(v3([{
    ...baseInstance, sensor: { ...baseInstance.sensor, topic: '' }
  }])), /topic/i)
})

test('sensor calibration must be finite and maxAge a positive integer', () => {
  assert.throws(() => configService.validateConfig(v3([{
    ...baseInstance, sensor: { ...baseInstance.sensor, calibrationOffsetC: NaN }
  }])), /calibration/i)
  assert.throws(() => configService.validateConfig(v3([{
    ...baseInstance, sensor: { ...baseInstance.sensor, maxAgeMs: 0 }
  }])), /maxAge/i)
})

test('each zone owns a distinct sensor (id and topic uniqueness)', () => {
  const second = { ...baseInstance, ...baseInstance, name: 'bedroom', temperatureSensor: 'sensor-living' }
  assert.throws(() => configService.validateConfig(v3([baseInstance, second])), /more than one zone/i)
  const sameTopic = {
    ...baseInstance, name: 'bedroom', temperatureSensor: 'sensor-bedroom',
    sensor: { ...baseInstance.sensor, topic: 'site/home/living/climate/temperature' }
  }
  assert.throws(() => configService.validateConfig(v3([baseInstance, sameTopic])), /more than one zone/i)
})

test('comfort timezone must be a valid IANA zone', () => {
  assert.throws(() => configService.validateConfig(v3([{
    ...baseInstance, comfort: { ...baseInstance.comfort, timeZone: 'Not/AZone' }
  }])), /timeZone/i)
})

test('comfort schedule periods are validated for shape and bounds', () => {
  assert.throws(() => configService.validateConfig(v3([{
    ...baseInstance, comfort: { ...baseInstance.comfort,
      schedule: [{ daysOfWeek: [7], start: '07:00', targetTemperatureC: 21 }] }
  }])), /daysOfWeek/i)
  assert.throws(() => configService.validateConfig(v3([{
    ...baseInstance, comfort: { ...baseInstance.comfort,
      schedule: [{ daysOfWeek: [1], start: '25:00', targetTemperatureC: 21 }] }
  }])), /HH:mm|start/i)
  assert.throws(() => configService.validateConfig(v3([{
    ...baseInstance, comfort: { ...baseInstance.comfort,
      schedule: [{ daysOfWeek: [1], start: '07:00', targetTemperatureC: 41 }] }
  }])), /targetTemperature/i)
})

test('comfort humidity bounds and CO2 advisory are range-checked', () => {
  assert.throws(() => configService.validateConfig(v3([{
    ...baseInstance, comfort: { ...baseInstance.comfort, humidityHighPct: 101 }
  }])), /humidity/i)
  assert.throws(() => configService.validateConfig(v3([{
    ...baseInstance, comfort: { ...baseInstance.comfort, humidityLowPct: 60, humidityHighPct: 50 }
  }])), /humidity/i)
  assert.throws(() => configService.validateConfig(v3([{
    ...baseInstance, comfort: { ...baseInstance.comfort, co2AdvisoryPpm: -5 }
  }])), /co2/i)
})