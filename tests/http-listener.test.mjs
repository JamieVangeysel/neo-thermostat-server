import assert from 'node:assert/strict'
import test from 'node:test'
import { request } from 'node:http'

const mod = await import('../src/services/http-listener.ts').catch(() => null)

function makeFakeThermostat() {
  return {
    Name: 'living',
    State: { targetTemperature: 20 },
    ErrorStatus: null,
    get HeatIndex() { return 20 },
    get CurrentRelativeHumidity() { return 50 },
    get CurrentHeatingCoolingState() { return 1 },
    get TargetHeatingCoolingState() { return 1 },
    get TargetTemperature() { return this.State.targetTemperature },
    set TargetTemperature(v) { this.State.targetTemperature = v },
    set TargetHeatingCoolingState(v) { /* no-op for test */ },
    evaluateChanges() { return Promise.resolve() }
  }
}

function makeFakePlatform(listener) {
  return {
    thermostats: [makeFakeThermostat()],
    logger: {
      debug() {}, info() {}, warn() {}, error() {}, log() {}, fatal() {}
    }
  }
}

async function startListener() {
  assert.ok(mod, 'HttpListener module should be importable')
  const { HttpListener } = mod
  const listener = new HttpListener({})
  listener.platform = makeFakePlatform(listener)
  await listener.listen('127.0.0.1', 0)
  const port = listener.server.address().port
  return { listener, port }
}

function httpReq(port, path, method, rawBody) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let data = ''
      res.on('data', (c) => { data += c })
      res.on('end', () => resolve({ status: res.statusCode, body: data }))
    })
    req.on('error', reject)
    if (rawBody) req.write(rawBody)
    req.end()
  })
}

test('POST target-temperature with a valid body returns 200', async () => {
  const { listener, port } = await startListener()
  try {
    const res = await httpReq(port, '/living/target-temperature', 'POST', JSON.stringify({ value: 21 }))
    assert.equal(res.status, 200)
    assert.match(res.body, /success/)
  } finally {
    await listener.close()
  }
})

test('POST with a body larger than 1 MB is rejected with 413', async () => {
  const { listener, port } = await startListener()
  try {
    // ~2 MB body, well over the 1 MB cap (issue #190).
    const big = '{"value":' + '1'.repeat(2 * 1024 * 1024) + '}'
    const res = await httpReq(port, '/living/target-temperature', 'POST', big)
    assert.equal(res.status, 413)
    assert.match(res.body, /1 MB limit/)
  } finally {
    await listener.close()
  }
})

test('target-temperature GET returns current value', async () => {
  const { listener, port } = await startListener()
  try {
    const res = await httpReq(port, '/living/target-temperature', 'GET')
    assert.equal(res.status, 200)
    assert.match(res.body, /"value":20/)
  } finally {
    await listener.close()
  }
})

// The two POST routes dereference getThermostat(instance) and must null-guard
// it exactly like the GET routes (review feedback on PR #201).
for (const path of ['/target-temperature', '/target-state']) {
  test(`POST ${path} for an unknown instance returns 404 and keeps the server alive`, async () => {
    const { listener, port } = await startListener()
    try {
      const res = await httpReq(port, `/unknown${path}`, 'POST', JSON.stringify({ value: 21 }))
      assert.equal(res.status, 404)
      assert.match(res.body, /thermostat instance not found/)
      // Server still responds normally after the null-guarded 404.
      const after = await httpReq(port, '/living/target-temperature', 'GET')
      assert.equal(after.status, 200)
    } finally {
      await listener.close()
    }
  })
}

// F2 (issue #186): an unknown instance name must return 404 and must NOT crash
// the process; the listener stays up and serves subsequent requests.
for (const path of ['/current-temperature', '/current-relative-humidity', '/target-temperature', '/current-state', '/target-state']) {
  test(`GET ${path} for an unknown instance returns 404 and keeps the server alive`, async () => {
    const { listener, port } = await startListener()
    try {
      const res = await httpReq(port, `/unknown${path}`, 'GET')
      assert.equal(res.status, 404)
      assert.match(res.body, /thermostat instance not found/)
      // Server still responds normally after the null-guarded 404.
      const after = await httpReq(port, '/living/target-temperature', 'GET')
      assert.equal(after.status, 200)
    } finally {
      await listener.close()
    }
  })
}