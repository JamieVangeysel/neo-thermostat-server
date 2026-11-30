import { FastifyReply, FastifyRequest } from 'fastify'
import { Platform } from '../../../platform'
import { Thermostat } from '../../thermostat'

export default async function valvesController(fastify: any) {
  fastify.get('', handleGetValves)
  fastify.get('/:id/active', handleGetValveActive)
  fastify.put('/:id/active', handlePutValveActive)
  fastify.get('/:id/in-use', handleGetValveInUse)
}

async function handleGetValves(request: FastifyRequest, reply: FastifyReply) {
  const platform: Platform = request.locals

  const start = performance.now()
  let response: FastifyReply

  try {
    const allSwitches = platform.stateService.allRuntimeSwitches()
    const valves = allSwitches.filter(e => ['HEAT_VALVE', 'COOL_VALVE'].includes(e.type))

    function mapValve(valve: { instanceName: string; pinIndex: number; type: string; active: boolean }) {
      return {
        id: valve.pinIndex,
        name: `${valve.type} ${valve.pinIndex}`,
        type: valve.type,
        active: valve.active
      }
    }

    let result = valves.map(mapValve)
    platform.logger.log('result from get', result)

    if (valves) {
      response = reply.success(result, undefined, performance.now() - start)
    } else {
      response = reply.error('unknown server error', undefined, performance.now() - start)
    }
  } catch (err) {
    // platform.logger.error({ err }, 'unknown error', undefined, performance.now() - start)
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
    // platform.logger.error({ err }, 'unknown error', undefined, performance.now() - start)
    response = reply.error('unknown server error', undefined, performance.now() - start)
  }

  return response
}

async function handlePutValveActive(request: FastifyRequest<{ Params: { id: number }, Body: { value: boolean } }>, reply: FastifyReply) {
  const platform: Platform = request.locals
  const id = +request.params.id

  const start = performance.now()
  let response: FastifyReply

  try {
    const found = platform.stateService.findRuntimeSwitch(id)
    const findThermostatInstance = platform.config.instances.find(e => e.switches.some(x => x.pinIndex === id))
    if (!found || !findThermostatInstance) throw new Error('valve not found')

    this.getThermostat(findThermostatInstance.name ?? 'default').WaterValveOn = request.body.value
    response = reply.success()
  } catch (err) {
    // platform.logger.error({ err }, 'unknown error', undefined, performance.now() - start)
    response = reply.error('unknown server error', undefined, performance.now() - start)
  }

  return response
}

function getThermostat(instance_name: string): Thermostat | undefined {
  if (!instance_name) return undefined
  return this.platform.thermostats.find(e => e.Name === instance_name.substring(1))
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
    // platform.logger.error({ err }, 'unknown error', undefined, performance.now() - start)
    response = reply.error('unknown server error', undefined, performance.now() - start)
  }

  return response
}
