import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import path from 'node:path'

const stateModule = await import('../src/services/state-service.ts').catch(() => null)
const configModule = await import('../src/services/config-service.ts').catch(() => null)
const logger = { debug() {}, info() {}, warn() {}, error() {} }
const scratchRoot = process.env.TMPDIR || path.join(process.env.HOME, '.hermes', 'cache', 'scratch')

function instance(overrides = {}) {
  return {
    name: 'default',
    thermostatState: {
      currentTemperature: 20,
      currentRelativeHumidity: 45,
      targetTemperature: 20,
      currentHeatingCoolingState: 0,
      targetHeatingCoolingState: 1,
      temperatureDisplayUnits: 0
    },
    switches: [{ pinIndex: 1, active: false, type: 'HEAT' }],
    ...overrides
  }
}

function makeTempDir(t) {
  return mkdtemp(path.join(scratchRoot, 'neo-state-test-')).then(dir => {
    t.after(() => rm(dir, { recursive: true, force: true }))
    return dir
  })
}

test('state module is independently importable', () => {
  assert.ok(stateModule)
  assert.equal(typeof stateModule.StateService, 'function')
})

test('load() with no state file leaves config values untouched', async t => {
  assert.ok(stateModule)
  const dir = await makeTempDir(t)
  const configPath = path.join(dir, 'config.json')
  const service = new stateModule.StateService(logger, configPath)
  const instances = [instance()]
  await service.load(instances)
  assert.equal(instances[0].thermostatState.targetTemperature, 20)
  assert.equal(instances[0].switches[0].active, false)
})

test('load() seeds an inert thermostat state for a lean config with no state file', async t => {
  assert.ok(stateModule)
  const dir = await makeTempDir(t)
  const configPath = path.join(dir, 'config.json')
  const service = new stateModule.StateService(logger, configPath)
  const lean = [{ name: 'default', switches: [{ pinIndex: 1, type: 'HEAT' }] }]
  await service.load(lean)
  assert.ok(lean[0].thermostatState)
  assert.equal(lean[0].thermostatState.targetTemperature, 20)
  assert.equal(lean[0].switches[0].active, undefined) // only thermostatState is seeded, switches stay as-is
})

test('save() writes a state file and load() restores runtime values over config', async t => {
  assert.ok(stateModule)
  const dir = await makeTempDir(t)
  const configPath = path.join(dir, 'config.json')
  const statePath = path.join(dir, 'state.json')
  const service = new stateModule.StateService(logger, configPath)
  assert.equal(service.stateFilePath, statePath)

  // In-memory runtime changes (as the thermostat would make them).
  const instances = [instance()]
  instances[0].thermostatState.targetTemperature = 21.5
  instances[0].thermostatState.targetHeatingCoolingState = 1
  instances[0].switches[0].active = true

  assert.equal(await service.save(instances), true)
  const raw = JSON.parse(await readFile(statePath, 'utf8'))
  assert.equal(raw.version, 1)
  assert.equal(raw.instances.default.thermostatState.targetTemperature, 21.5)
  assert.equal(raw.instances.default.switchActive['1'], true)

  // A fresh instance list (config defaults) must be restored from state.
  const restored = [instance()]
  assert.equal(restored[0].thermostatState.targetTemperature, 20)
  await service.load(restored)
  assert.equal(restored[0].thermostatState.targetTemperature, 21.5)
  assert.equal(restored[0].thermostatState.targetHeatingCoolingState, 1)
  assert.equal(restored[0].switches[0].active, true)
})

test('load() ignores a malformed state file instead of failing boot', async t => {
  assert.ok(stateModule)
  const dir = await makeTempDir(t)
  const configPath = path.join(dir, 'config.json')
  const statePath = path.join(dir, 'state.json')
  await (await import('node:fs/promises')).writeFile(statePath, '{broken')
  const service = new stateModule.StateService(logger, configPath)
  const instances = [instance()]
  await service.load(instances)
  assert.equal(instances[0].thermostatState.targetTemperature, 20)
})

test('configs that omit runtime state still validate (state now lives in state.json)', () => {
  assert.ok(configModule)
  const leanConfig = {
    version: 3,
    hostname: '127.0.0.1',
    port: 8080,
    weatherMapApiKey: '',
    relais: { hostname: 'home', secure: false },
    instances: [{
      name: 'default',
      switches: [{ pinIndex: 1, type: 'HEAT' }],
      mqtt: { topics: { sensor: 'site/home/living/climate/temperature' } }
    }]
  }
  assert.doesNotThrow(() => configModule.validateConfig(leanConfig))
  // Legacy configs that still carry state remain valid.
  const legacyConfig = {
    ...leanConfig,
    instances: [{ ...leanConfig.instances[0], thermostatState: {
      currentTemperature: 20, currentRelativeHumidity: 45, targetTemperature: 20,
      currentHeatingCoolingState: 0, targetHeatingCoolingState: 0, temperatureDisplayUnits: 0
    }, switches: [{ pinIndex: 1, active: false, type: 'HEAT' }] }]
  }
  assert.doesNotThrow(() => configModule.validateConfig(legacyConfig))
})