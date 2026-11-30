import assert from 'node:assert/strict'
import test from 'node:test'
import * as os from 'node:os'
import * as path from 'node:path'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'

const stateService = await import('../src/services/state-service.ts').catch(() => null)

async function makeTempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'thermo-state-'))
  t.after?.(async () => { try { await rm(dir, { recursive: true, force: true }) } catch {} })
  return dir
}

function v3Config({ instances = [] } = {}) {
  return {
    version: 3,
    hostname: '127.0.0.1',
    port: 8080,
    weatherMapApiKey: '',
    relais: { hostname: 'home', secure: false },
    instances
  }
}

const baseState = {
  currentTemperature: 20,
  currentRelativeHumidity: 45,
  targetTemperature: 20,
  currentHeatingCoolingState: 0,
  targetHeatingCoolingState: 1,
  temperatureDisplayUnits: 0
}

function instance(name = 'living') {
  return {
    name,
    thermostatState: { ...baseState },
    switches: [{ pinIndex: 1, type: 'HEAT_VALVE', active: false }],
    mqtt: { topics: { sensor: `site/home/${name}/climate/temperature` } }
  }
}

test('StateService seeds runtime state from config and persists it to the state file', async t => {
  assert.ok(stateService, 'state service should be importable')
  const dir = await makeTempDir(t)
  const filePath = path.join(dir, 'state.json')
  const config = v3Config({ instances: [instance()] })
  const logger = {}

  const service = new stateService.StateService(logger, config, filePath)
  await service.load()

  const st = service.getInstanceState('living')
  assert.equal(st.thermostatState.targetHeatingCoolingState, 1)
  assert.deepEqual(st.switches, [{ pinIndex: 1, type: 'HEAT_VALVE', active: false }])

  // Mutating runtime state and saving persists to disk, not to config.
  st.thermostatState.targetHeatingCoolingState = 2
  st.switches[0].active = true
  const ok = await service.save()
  assert.equal(ok, true)

  const onDisk = JSON.parse(await readFile(filePath, 'utf8'))
  assert.equal(onDisk.instances.living.thermostatState.targetHeatingCoolingState, 2)
  assert.equal(onDisk.instances.living.switches[0].active, true)
  // Config itself is untouched.
  assert.equal(config.instances[0].switches[0].active, false)

  // A fresh service reloads the persisted values (config is not the source again).
  const service2 = new stateService.StateService(logger, config, filePath)
  await service2.load()
  const state2 = service2.getInstanceState('living')
  assert.equal(state2.thermostatState.targetHeatingCoolingState, 2)
  assert.equal(state2.switches[0].active, true)
})

test('StateService writes a state file when none exists yet', async t => {
  assert.ok(stateService, 'state service should be importable')
  const dir = await makeTempDir(t)
  const filePath = path.join(dir, 'state.json')
  const service = new stateService.StateService({}, v3Config({ instances: [instance()] }), filePath)
  await service.load()
  const files = await readdir(dir)
  assert.equal(files[0], 'state.json')
  assert.ok(JSON.parse(await readFile(filePath, 'utf8')).instances.living)
})

test('allRuntimeSwitches and findRuntimeSwitch aggregate across instances', async t => {
  assert.ok(stateService, 'state service should be importable')
  const dir = await makeTempDir(t)
  const filePath = path.join(dir, 'state.json')
  const config = v3Config({ instances: [instance('living'), instance('bedroom')] })
  const service = new stateService.StateService({}, config, filePath)
  await service.load()

  const all = service.allRuntimeSwitches()
  assert.equal(all.length, 2)
  assert.equal(service.findRuntimeSwitch(1).instanceName, 'living')
})