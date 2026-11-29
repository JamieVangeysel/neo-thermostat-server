import assert from 'node:assert/strict'
import test from 'node:test'

const commandModule = await import('../src/services/mqtt-command.ts').catch(() => null)

function buf(text) {
  return { toString: () => text }
}

test('parses a targetTemperature JSON payload', () => {
  assert.ok(commandModule, 'MQTT command module should be importable')
  const result = commandModule.parseMqttCommand(buf('{"targetTemperature": 19.5}'))
  assert.deepEqual(result, { ok: true, actions: { targetTemperature: 19.5 }, hadChanges: true })
})

test('parses a mode JSON payload as both string and numeric', () => {
  assert.ok(commandModule, 'MQTT command module should be importable')
  assert.deepEqual(commandModule.parseMqttCommand(buf('{"targetHeatingCoolingState": "HEAT"}')), {
    ok: true, actions: { targetHeatingCoolingState: 1 }, hadChanges: true
  })
  assert.deepEqual(commandModule.parseMqttCommand(buf('{"targetHeatingCoolingState": 2}')), {
    ok: true, actions: { targetHeatingCoolingState: 2 }, hadChanges: true
  })
})

test('parses a combined setpoint + mode payload', () => {
  assert.ok(commandModule, 'MQTT command module should be importable')
  assert.deepEqual(commandModule.parseMqttCommand('{"targetTemperature": 21, "targetHeatingCoolingState": "OFF"}'), {
    ok: true, actions: { targetTemperature: 21, targetHeatingCoolingState: 0 }, hadChanges: true
  })
})

test('accepts bare convenience payloads', () => {
  assert.ok(commandModule, 'MQTT command module should be importable')
  assert.deepEqual(commandModule.parseMqttCommand(buf('19.5')), {
    ok: true, actions: { targetTemperature: 19.5 }, hadChanges: true
  })
  assert.deepEqual(commandModule.parseMqttCommand(buf(' cool ')), {
    ok: true, actions: { targetHeatingCoolingState: 2 }, hadChanges: true
  })
})

test('rejects empty, malformed, and out-of-range payloads', () => {
  assert.ok(commandModule, 'MQTT command module should be importable')
  assert.equal(commandModule.parseMqttCommand(buf('')).ok, false)
  assert.equal(commandModule.parseMqttCommand(buf('not json {')).ok, false)
  assert.equal(commandModule.parseMqttCommand(buf('[1,2]')).ok, false)
  assert.equal(commandModule.parseMqttCommand(buf('{"targetTemperature": 50}')).ok, false)
  assert.equal(commandModule.parseMqttCommand(buf('{"nope": 1}')).ok, false)
  assert.equal(commandModule.parseMqttCommand(buf('{"targetHeatingCoolingState": "BOOST"}')).ok, false)
  assert.equal(commandModule.parseMqttCommand(buf('{"targetTemperature": "warm"}')).ok, false)
})

test('rejects an empty JSON object with no actionable fields', () => {
  assert.ok(commandModule, 'MQTT command module should be importable')
  assert.equal(commandModule.parseMqttCommand(buf('{}')).ok, false)
})