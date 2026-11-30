import assert from 'node:assert/strict'
import test from 'node:test'

const topicsModule = await import('../src/services/mqtt-topic-compat.ts').catch(() => null)

test('resolves the single configured sensor subscription topic and never guesses it', () => {
  assert.ok(topicsModule, 'MQTT topic compatibility helper should exist')
  assert.equal(topicsModule.resolveSensorTopic({
    mqtt: { topics: { sensor: 'site/home/living/climate/temperature' } }
  }), 'site/home/living/climate/temperature')
  assert.equal(topicsModule.resolveSensorTopic({ name: 'unconfigured' }), '')
})

test('resolves the single command, status, temperature and humidity topics', () => {
  assert.ok(topicsModule, 'MQTT topic compatibility helper should exist')
  const instance = {
    mqtt: {
      topics: {
        sensor: 'site/home/living/climate/temperature',
        thermostatCmd: 'site/home/living-space/climate/thermostat/set',
        thermostat: 'site/home/living-space/climate/thermostat',
        temperature: 'site/home/living-space/climate/temperature-display',
        humidity: 'site/home/living-space/climate/humidity'
      }
    }
  }
  assert.equal(topicsModule.resolveThermostatCommandTopic(instance), 'site/home/living-space/climate/thermostat/set')
  assert.equal(topicsModule.resolveThermostatStatusTopic(instance), 'site/home/living-space/climate/thermostat')
  assert.equal(topicsModule.resolveTemperaturePublishTopic(instance), 'site/home/living-space/climate/temperature-display')
  assert.equal(topicsModule.resolveHumidityPublishTopic(instance), 'site/home/living-space/climate/humidity')
})

test('returns empty strings for optional publish topics that are not configured', () => {
  assert.ok(topicsModule, 'MQTT topic compatibility helper should exist')
  const instance = { mqtt: { topics: { sensor: 'site/home/living/climate/temperature' } } }
  assert.equal(topicsModule.resolveThermostatCommandTopic(instance), '')
  assert.equal(topicsModule.resolveThermostatStatusTopic(instance), '')
  assert.equal(topicsModule.resolveTemperaturePublishTopic(instance), '')
  assert.equal(topicsModule.resolveHumidityPublishTopic(instance), '')
})