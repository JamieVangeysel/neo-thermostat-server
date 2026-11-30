import type { ThermostatState } from './thermostat'
export { ConfigService, validateConfig } from './config-service'
export type { ConfigLogger } from './config-service'


export interface IConfig {
  version: 2
  hostname: string
  instance?: string
  port: number
  relais: IRelais
  weatherMapApiKey: string
  temperatureSensor: string
  mongoDB: IMongoDBConfig
  thermostatState: ThermostatState
}

export interface IConfigV3 {
  version: 3
  hostname: string
  port: number
  weatherMapApiKey: string
  mongoDB?: IMongoDBConfig
  relais: IRelaisV2
  /** Global MQTT broker default (url + credentials) for every instance. */
  mqtt?: IMqttBrokerConfig
  instances: IThermostatInstanceConfig[]
}

/** MQTT broker connection settings (address and optional credentials). */
export interface IMqttBrokerConfig {
  /** Broker URL, e.g. `mqtt://192.168.1.50:1883`, `mqtts://...`, `ws://...`. */
  url: string
  username?: string
  password?: string
}

export interface ISensorConfig {
  /** Degrees Celsius added to the raw reading before state/logging. */
  calibrationOffsetC: number
  /** Maximum accepted sample age in milliseconds before the reading is stale. */
  maxAgeMs: number
}

/**
 * Consolidated per-instance MQTT block. `topics` replaces the old spread of
 * `temperatureSensor` + `mqttTopics.*[]`; every entry is a single exact topic
 * string (see `mqtt-topic-compat.ts` for each role).
 */
export interface IThermostatMqtt {
  /** Optional per-instance broker override (falls back to the global `mqtt` block). */
  url?: string
  username?: string
  password?: string
  topics: {
    /** SUBSCRIBE — read-only reading from the room probe. Required. */
    sensor: string
    /** SUBSCRIBE — inbound setpoint/mode commands. Optional. */
    thermostatCmd?: string
    /** PUBLISH — current heat-index temperature for the client display. Optional. */
    temperature?: string
    /** PUBLISH — current relative humidity for the client display. Optional. */
    humidity?: string
    /** PUBLISH — retained status/decision transcript. Optional. */
    thermostat?: string
  }
}

export interface ISchedulePeriod {
  /** 0=Sunday through 6=Saturday. */
  daysOfWeek: number[]
  /** Local 24-hour HH:mm start. */
  start: string
  targetTemperatureC: number
}

export interface IComfortConfig {
  /** IANA timezone, e.g. Europe/Brussels. */
  timeZone: string
  schedule: ISchedulePeriod[]
  occupiedTargetC: number
  awayTargetC: number
  humidityLowPct?: number
  humidityHighPct?: number
  co2AdvisoryPpm?: number
}

export interface IThermostatInstanceConfig {
  name?: string
  sensor?: ISensorConfig
  comfort?: IComfortConfig
  mqtt?: IThermostatMqtt
  thermostatState: ThermostatState
  switches: IRelaisSwitch[]
}

export interface IRelaisV2 {
  hostname: string
  secure: boolean
}

export interface IRelais {
  hostname: string
  secure: boolean
  switches: IRelaisSwitch[]
}

export interface IRelaisSwitch {
  pinIndex: number
  active: boolean
  type: SwitchTypeEnum
}

export enum SwitchTypeEnum {
  HEAT = 'HEAT',
  HEAT_VALVE = 'HEAT_VALVE',
  /** @deprecated The Arduino now manages this shared output from heat demand. */
  HEAT_ELEMENT = 'HEAT_ELEMENT',
  /** @deprecated Hot-water relay control has been retired. */
  WATER_VALVE = 'WATER_VALVE',
  COOL = 'COOL',
  COOL_ELEMENT = 'COOL_ELEMENT',
  COOL_VALVE = 'COOL_VALVE',
  VENT = 'VENT', // experimental => ventilation won't be added until v3
  NONE = 'NONE' // dummy entry to be able to deactivate all relais switches
}

export function isHeatType (value: SwitchTypeEnum): boolean {
  return [SwitchTypeEnum.HEAT, SwitchTypeEnum.HEAT_VALVE].includes(value)
}

export function isCoolType (value: SwitchTypeEnum): boolean {
  return [SwitchTypeEnum.COOL, SwitchTypeEnum.COOL_ELEMENT, SwitchTypeEnum.COOL_VALVE].includes(value)
}

export enum SwitchStateEnum {
  ON = 'on',
  OFF = 'off'
}

interface IMongoDBConfig {
  url: string
  db: string
  username: string
  password: string
}
