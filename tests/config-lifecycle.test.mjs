import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

const configModule = await import('../src/services/config-service.ts').catch(() => null)
const databaseModule = await import('../src/services/database.ts').catch(() => null)
const httpListenerModule = await import('../src/services/http-listener.ts').catch(() => null)
const weatherModule = await import('../src/services/weather-info.ts').catch(() => null)
const logger = { debug() {}, info() {}, warn() {}, error() {} }
const scratchRoot = process.env.TMPDIR || path.join(process.env.HOME, '.hermes', 'cache', 'scratch')

function v3Config(overrides = {}) {
  return {
    version: 3,
    hostname: '127.0.0.1',
    port: 8080,
    weatherMapApiKey: '',
    relais: { hostname: 'home', secure: false },
    instances: [],
    ...overrides
  }
}

function makeTempDir(t) {
  return mkdtemp(path.join(scratchRoot, 'neo-config-test-')).then(dir => {
    t.after(() => rm(dir, { recursive: true, force: true }))
    return dir
  })
}

test('MongoDB remains disabled when omitted from config', async () => {
  assert.ok(databaseModule, 'database service should be importable without starting a connection')
  const platform = { logger, config: { mongoDB: undefined } }
  const database = new databaseModule.DatabaseService(platform)
  await database.init()
  assert.equal(database.enabled, false)
  await assert.rejects(database.insertIntoCollection('anything', {}), /not configured|not enabled/i)
  await database.close()
})

test('HTTP listener starts asynchronously and closes idempotently', async () => {
  assert.ok(httpListenerModule, 'HTTP listener should be importable without Platform runtime imports')
  const listener = new httpListenerModule.HttpListener({ logger, thermostats: [] })
  await listener.listen('127.0.0.1', 0)
  await listener.close()
  await listener.close()
})

test('weather startup logs when the optional API key is not configured', async () => {
  assert.ok(weatherModule, 'weather service should be importable without Platform runtime imports')
  const warnings = []
  const weather = new weatherModule.WeatherInfoService({
    logger: { ...logger, warn: (...args) => warnings.push(args.join(' ')) },
    config: { weatherMapApiKey: '' }
  })
  await weather.start()
  await weather.stop()
  assert.ok(warnings.some(message => message.includes('no weatherMapApiKey configured')))
})

test('config service loads without importing or constructing Platform', () => {
  assert.ok(configModule, 'config module should be independently importable')
  assert.equal(typeof configModule.ConfigService, 'function')
  assert.equal(typeof configModule.validateConfig, 'function')
})

test('valid v3 config without MongoDB passes validation', () => {
  assert.ok(configModule, 'config module should be independently importable')
  assert.doesNotThrow(() => configModule.validateConfig(v3Config()))
})

function topicState() {
  return {
    currentTemperature: 20,
    currentRelativeHumidity: 45,
    targetTemperature: 20,
    currentHeatingCoolingState: 0,
    targetHeatingCoolingState: 1,
    temperatureDisplayUnits: 0
  }
}

test('validates the consolidated single-string mqtt.topics block per instance', () => {
  assert.ok(configModule, 'config module should be independently importable')
  const instance = {
    name: 'default',
    thermostatState: topicState(),
    switches: [],
    mqtt: {
      topics: {
        sensor: 'site/home/living/climate/temperature',
        thermostat: 'site/home/living-space/climate/thermostat',
        thermostatCmd: 'site/home/living-space/climate/thermostat/set',
        temperature: 'site/home/living-space/climate/temperature-display',
        humidity: 'site/home/living-space/climate/humidity'
      }
    }
  }
  // Full block and lean (sensor-only) both validate.
  assert.doesNotThrow(() => configModule.validateConfig(v3Config({ instances: [instance] })))
  assert.doesNotThrow(() => configModule.validateConfig(v3Config({
    instances: [{ ...instance, mqtt: { topics: { sensor: 'site/home/living/climate/temperature' } } }]
  })))
  // sensor is required; an empty or wildcarded topic is rejected.
  assert.throws(() => configModule.validateConfig(v3Config({
    instances: [{ ...instance, mqtt: { topics: { temperature: 'x' } } }]
  })), /sensor.*required|topics.sensor/i)
  assert.throws(() => configModule.validateConfig(v3Config({
    instances: [{ ...instance, mqtt: { topics: { ...instance.mqtt.topics, thermostatCmd: 'bad/#/wildcard' } } }]
  })), /wildcard|exact topic/i)
})

test('validates the global MQTT broker block and per-instance overrides', () => {
  assert.ok(configModule, 'config module should be independently importable')
  const instance = {
    name: 'default',
    thermostatState: topicState(),
    switches: [],
    mqtt: { topics: { sensor: 'site/home/living/climate/temperature' } }
  }
  // Global broker block with valid URL + credentials passes.
  assert.doesNotThrow(() => configModule.validateConfig(v3Config({
    ...v3Config(), mqtt: { url: 'mqtt://192.168.1.50:1883', username: 'neo', password: 'secret' }, instances: [instance]
  })))
  // Per-instance broker overrides pass.
  assert.doesNotThrow(() => configModule.validateConfig(v3Config({
    instances: [{ ...instance, mqtt: { url: 'mqtts://local:8883', username: 'local', topics: instance.mqtt.topics } }]
  })))
  // Invalid global URL and invalid per-instance URL are rejected.
  assert.throws(() => configModule.validateConfig(v3Config({
    mqtt: { url: 'http://not-mqtt:1883' }, instances: [instance]
  })), /mqtt.*url/i)
  assert.throws(() => configModule.validateConfig(v3Config({
    instances: [{ ...instance, mqtt: { url: 'not-a-url', topics: instance.mqtt.topics } }]
  })), /mqtt.*url|url.*mqtt/i)
  // Non-string credentials are rejected.
  assert.throws(() => configModule.validateConfig(v3Config({
    mqtt: { url: 'mqtt://x:1883', password: 42 }, instances: [instance]
  })), /password.*string/i)
})

test('invalid ports and malformed thermostat records are rejected', () => {
  assert.ok(configModule, 'config module should be independently importable')
  assert.throws(() => configModule.validateConfig(v3Config({ port: 65535 })), /port/i)
  // A present mqtt block must declare a sensor subscription topic.
  assert.throws(() => configModule.validateConfig(v3Config({
    instances: [{ name: 'living', thermostatState: topicState(), switches: [], mqtt: { topics: {} } }]
  })), /topics.sensor.*required|sensor.*required/i)
})

test('a missing config creates an inert v3 template without MongoDB', async t => {
  assert.ok(configModule, 'config module should be independently importable')
  const dir = await makeTempDir(t)
  const filePath = path.join(dir, 'config.json')
  const service = new configModule.ConfigService(logger, filePath)

  const config = await service.load()
  assert.equal(config.version, 3)
  assert.deepEqual(config.instances, [])
  assert.equal(config.mongoDB, undefined)
  assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), config)
})

test('malformed config fails closed and leaves the original file unchanged', async t => {
  assert.ok(configModule, 'config module should be independently importable')
  const dir = await makeTempDir(t)
  const filePath = path.join(dir, 'config.json')
  const original = '{broken config'
  await writeFile(filePath, original)

  await assert.rejects(new configModule.ConfigService(logger, filePath).load(), /invalid JSON/i)
  assert.equal(await readFile(filePath, 'utf8'), original)
})

test('v2 migration preserves the legacy sensor subscription in the new mqtt block', async t => {
  assert.ok(configModule, 'config module should be independently importable')
  const dir = await makeTempDir(t)
  const filePath = path.join(dir, 'config.json')
  const v2 = {
    version: 2,
    hostname: '127.0.0.1',
    port: 8080,
    instance: 'living',
    weatherMapApiKey: '',
    temperatureSensor: 'sensor-living',
    mongoDB: { url: '', db: '', username: '', password: '' },
    relais: {
      hostname: 'home',
      secure: false,
      switches: [{ pinIndex: 1, type: 'HEAT_VALVE', active: false }]
    },
    thermostatState: {
      currentTemperature: 20,
      currentRelativeHumidity: 45,
      targetTemperature: 20,
      currentHeatingCoolingState: 0,
      targetHeatingCoolingState: 0,
      temperatureDisplayUnits: 0
    }
  }
  const original = JSON.stringify(v2, null, 2)
  await writeFile(filePath, original)

  const migrated = await new configModule.ConfigService(logger, filePath).load()
  assert.equal(migrated.version, 3)
  assert.equal(migrated.instances[0].name, 'living')
  assert.deepEqual(migrated.instances[0].switches, v2.relais.switches)
  assert.equal(migrated.instances[0].mqtt.topics.sensor, '03D3CE/sensor')
  assert.equal(JSON.parse(await readFile(filePath, 'utf8')).version, 3)
  const backups = (await readdir(dir)).filter(name => name.startsWith('config.json.v2.') && name.endsWith('.bak'))
  assert.equal(backups.length, 1)
  assert.equal(await readFile(path.join(dir, backups[0]), 'utf8'), original)
})

test('legacy v3 config with spread topic arrays is migrated to the consolidated mqtt block', async t => {
  assert.ok(configModule, 'config module should be independently importable')
  const dir = await makeTempDir(t)
  const filePath = path.join(dir, 'config.json')
  const legacy = v3Config({
    instances: [{
      name: 'default',
      temperatureSensor: 'sensor-default',
      thermostatState: topicState(),
      switches: [],
      sensor: { topic: 'site/home/living/climate/temperature', calibrationOffsetC: 0.5, maxAgeMs: 600000 },
      mqttTopics: {
        temperature: ['site/home/living/climate/temperature-ifc'],
        thermostatStatus: ['site/home/living-space/climate/thermostat'],
        thermostatCommand: ['site/home/living-space/climate/thermostat/set']
      }
    }]
  })
  await writeFile(filePath, JSON.stringify(legacy, null, 2))

  const migrated = await new configModule.ConfigService(logger, filePath).load()
  const instance = migrated.instances[0]
  // sensor topic carried from the legacy sensor block; arrays collapse to first entry.
  assert.equal(instance.mqtt.topics.sensor, 'site/home/living/climate/temperature')
  assert.equal(instance.mqtt.topics.thermostat, 'site/home/living-space/climate/thermostat')
  assert.equal(instance.mqtt.topics.thermostatCmd, 'site/home/living-space/climate/thermostat/set')
  assert.equal(instance.sensor.calibrationOffsetC, 0.5)
  assert.equal(instance.mqttTopics, undefined)
  assert.equal(instance.temperatureSensor, undefined)
})
