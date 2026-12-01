import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Platform } from '../../../platform'

export default async function valvesController(fastify: any) {
  fastify.get('', handleGetValves)
  fastify.get('/:id/active', handleGetValveActive)
  // F6 (issue #191): PUT /valves/:id/active is intentionally not registered.
  // The previous handler did `this.getThermostat(...).WaterValveOn = ...`, which
  // dereferenced a non-existent property on a non-existent `this` (getThermostat
  // was a module-level function, not a Fastify decoration), so it was a silent
  // no-op. WATER_VALVE relay control has been retired (config.ts marks it
  // deprecated) and the dashboard work will rebuild this surface; the mutation
  // is gated until it is actually exercised. Read-only GET routes remain live.
  fastify.get('/:id/in-use', handleGetValveInUse)
}

async function handleGetValves(request: FastifyRequest, reply: FastifyReply) {
  const platform: Platform = request.locals

  const start = performance.now()
  let response: FastifyReply

  try {
    const allSwitches = platform.stateService.allRuntimeSwitches()
    const valves = allSwitches.filter(e => ['HEAT_VALVE', 'COOL_VALVE'].includes(e.type))

    const result = valves.map(valve => ({
      id: valve.pinIndex,
      name: `${valve.type} ${valve.pinIndex}`,
      type: valve.type,
      active: valve.active
    }))
    platform.logger.log('result from get', result)

    response = reply.success(result, undefined, performance.now() - start)
  } catch (err) {
    response = reply.error('unknown server error', undefined, performance.now() - start)
  }

  return response
}

async function handleGetValveActive(request: FastifyRequest<{ Params: { id: number } }>, reply: FastifyReply) {
  const platform: Platform = request.locals
  const id = +request.params.id

  const start = performance.now()
  let response: FastifyReply
  try {
    const valve = platform.stateService.findRuntimeSwitch(id)
    response = reply.success(valve?.active ?? false)
  } catch (err) {
    response = reply.error('unknown server error', undefined, performance.now() - start)
  }

  return response
}

async function handleGetValveInUse(request: FastifyRequest<{ Params: { id: number } }>, reply: FastifyReply) {
  const platform: Platform = request.locals
  const id = +request.params.id

  const start = performance.now()
  let response: FastifyReply
  try {
    const valve = platform.stateService.findRuntimeSwitch(id)
    response = reply.success(valve?.active ?? false)
  } catch (err) {
    response = reply.error('unknown server error', undefined, performance.now() - start)
  }

  return response
}