import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { IConfig, IConfigV3, IThermostatInstanceConfig } from './config'

export interface ConfigLogger {
  debug?: (...args: any[]) => void
  info?: (...args: any[]) => void
  warn?: (...args: any[]) => void
  error?: (...args: any[]) => void
}

const knownSwitchTypes = new Set<string>([
  'HEAT', 'HEAT_VALVE', 'HEAT_ELEMENT', 'WATER_VALVE',
  'COOL', 'COOL_ELEMENT', 'COOL_VALVE', 'VENT', 'NONE'
])

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
const EXACT_TOPIC_HINT = /[+#]/

function isValidTimeZone (timeZone: string | undefined): boolean {
  if (typeof timeZone !== 'string' || timeZone.trim() === '') return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return true
  } catch {
    return false
  }
}

function isValidUrl (value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '') return false
  try {
    const u = new URL(value)
    return ['mqtt:', 'mqtts:', 'ws:', 'wss:', 'tcp:', 'tls:'].includes(u.protocol)
  } catch {
    return false
  }
}

function isValidTopic (topic: unknown): topic is string {
  return typeof topic === 'string' && topic.length > 0 && topic.trim() === topic &&
    !/[\u0000\r\n]/.test(topic) && !EXACT_TOPIC_HINT.test(topic)
}

const LEGACY_LIVING_SENSOR_ID = '68bc45c0f8dd63bd13a54c511242b2eead672bcbb3358c2e747a95b189bff31e1450908a61ed6ea3f33efb69c2b510f7'

/** Legacy v2 sensor-id -> topic mapping; only used as a v2 migration fallback. */
function legacySensorTopic (temperatureSensor: string | undefined): string {
  return temperatureSensor === LEGACY_LIVING_SENSOR_ID ? '3B2702/sensor' : '03D3CE/sensor'
}

export function validateConfig(value: unknown): asserts value is IConfigV3 {
  if (!isRecord(value)) throw new Error('Invalid config: expected an object')
  if (value.version !== 3) throw new Error(`Unsupported config version '${String(value.version)}'`)
  if (typeof value.hostname !== 'string' || value.hostname.trim() === '') throw new Error("Invalid config: 'hostname' is required")
  if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65534) {
    throw new Error('Invalid config: port must be an integer from 1 to 65534')
  }
  if (typeof value.weatherMapApiKey !== 'string') throw new Error("Invalid config: 'weatherMapApiKey' must be a string")
  if (!isRecord(value.relais) || typeof value.relais.hostname !== 'string' || value.relais.hostname.trim() === '' || typeof value.relais.secure !== 'boolean') {
    throw new Error("Invalid config: 'relais' must contain hostname and secure fields")
  }
  if (value.mqtt !== undefined) {
    const globalPrefix = 'mqtt'
    if (!isRecord(value.mqtt)) throw new Error(`Invalid config: '${globalPrefix}' must be an object`)
    if (!isValidUrl(value.mqtt.url)) {
      throw new Error(`Invalid config: '${globalPrefix}.url' must be a valid mqtt/mqtts/ws/wss/tcp/tls URL`)
    }
    for (const field of ['username', 'password']) {
      if (value.mqtt[field] !== undefined && typeof value.mqtt[field] !== 'string') {
        throw new Error(`Invalid config: '${globalPrefix}.${field}' must be a string`)
      }
    }
  }
  if (!Array.isArray(value.instances)) throw new Error("Invalid config: 'instances' must be an array")

  const names = new Set<string>()
  const sensorSubTopics = new Set<string>()
  for (const [index, instance] of value.instances.entries()) {
    const prefix = `instances[${index}]`
    if (!isRecord(instance)) throw new Error(`Invalid config: '${prefix}' must be an object`)
    const name = instance.name ?? 'default'
    if (typeof name !== 'string' || name.trim() === '') throw new Error(`Invalid config: '${prefix}.name' must be a non-empty string`)
    if (names.has(name)) throw new Error(`Invalid config: duplicate instance name '${name}'`)
    names.add(name)

    if (instance.sensor !== undefined) {
      const sensorPrefix = `${prefix}.sensor`
      if (!isRecord(instance.sensor)) throw new Error(`Invalid config: '${sensorPrefix}' must be an object`)
      // calibrationOffsetC and maxAgeMs are optional runtime safeguards with safe
      // defaults applied at boot (DEFAULT_SENSOR_STALE_AFTER_MS); legacy configs
      // that omit them must still start.
      if (instance.sensor.calibrationOffsetC !== undefined &&
          (typeof instance.sensor.calibrationOffsetC !== 'number' || !Number.isFinite(instance.sensor.calibrationOffsetC))) {
        throw new Error(`Invalid config: '${sensorPrefix}.calibrationOffsetC' must be finite`)
      }
      if (instance.sensor.maxAgeMs !== undefined &&
          (!Number.isInteger(instance.sensor.maxAgeMs) || instance.sensor.maxAgeMs < 1)) {
        throw new Error(`Invalid config: '${sensorPrefix}.maxAgeMs' must be a positive integer`)
      }
    }

    if (instance.comfort !== undefined) {
      const comfortPrefix = `${prefix}.comfort`
      if (!isRecord(instance.comfort)) throw new Error(`Invalid config: '${comfortPrefix}' must be an object`)
      if (!isValidTimeZone(instance.comfort.timeZone)) {
        throw new Error(`Invalid config: '${comfortPrefix}.timeZone' must be a valid IANA timezone`)
      }
      if (!Array.isArray(instance.comfort.schedule)) {
        throw new Error(`Invalid config: '${comfortPrefix}.schedule' must be an array`)
      }
      const seen = new Set<string>()
      for (const [periodIndex, period] of instance.comfort.schedule.entries()) {
        const periodPath = `${comfortPrefix}.schedule[${periodIndex}]`
        if (!isRecord(period)) throw new Error(`Invalid config: '${periodPath}' must be an object`)
        if (!Array.isArray(period.daysOfWeek) || period.daysOfWeek.length === 0 ||
            period.daysOfWeek.some(day => !Number.isInteger(day) || day < 0 || day > 6)) {
          throw new Error(`Invalid config: '${periodPath}.daysOfWeek' must contain integers 0..6`)
        }
        if (typeof period.start !== 'string' || !HHMM.test(period.start)) {
          throw new Error(`Invalid config: '${periodPath}.start' must be a 24-hour HH:mm string`)
        }
        if (typeof period.targetTemperatureC !== 'number' || !Number.isFinite(period.targetTemperatureC) ||
            period.targetTemperatureC < 5 || period.targetTemperatureC > 40) {
          throw new Error(`Invalid config: '${periodPath}.targetTemperatureC' must be a finite temperature 5..40`)
        }
        const key = `${period.daysOfWeek.join(',')}@${period.start}`
        if (seen.has(key)) throw new Error(`Invalid config: duplicate schedule period '${periodPath}'`)
        seen.add(key)
      }
      for (const field of ['occupiedTargetC', 'awayTargetC']) {
        const v = instance.comfort[field]
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 5 || v > 40) {
          throw new Error(`Invalid config: '${comfortPrefix}.${field}' must be a finite temperature 5..40`)
        }
      }
      if (instance.comfort.humidityLowPct !== undefined &&
          (typeof instance.comfort.humidityLowPct !== 'number' || instance.comfort.humidityLowPct < 0 || instance.comfort.humidityLowPct > 100)) {
        throw new Error(`Invalid config: '${comfortPrefix}.humidityLowPct' must be 0..100`)
      }
      if (instance.comfort.humidityHighPct !== undefined &&
          (typeof instance.comfort.humidityHighPct !== 'number' || instance.comfort.humidityHighPct < 0 || instance.comfort.humidityHighPct > 100)) {
        throw new Error(`Invalid config: '${comfortPrefix}.humidityHighPct' must be 0..100`)
      }
      if (instance.comfort.humidityLowPct !== undefined && instance.comfort.humidityHighPct !== undefined &&
          instance.comfort.humidityHighPct <= instance.comfort.humidityLowPct) {
        throw new Error(`Invalid config: '${comfortPrefix}.humidityHighPct' must exceed humidityLowPct`)
      }
      if (instance.comfort.co2AdvisoryPpm !== undefined &&
          (!Number.isInteger(instance.comfort.co2AdvisoryPpm) || instance.comfort.co2AdvisoryPpm < 1)) {
        throw new Error(`Invalid config: '${comfortPrefix}.co2AdvisoryPpm' must be a positive integer`)
      }
    }
    if (instance.mqtt !== undefined) {
      const mqttPrefix = `${prefix}.mqtt`
      if (!isRecord(instance.mqtt)) throw new Error(`Invalid config: '${mqttPrefix}' must be an object`)
      if (instance.mqtt.url !== undefined && !isValidUrl(instance.mqtt.url)) {
        throw new Error(`Invalid config: '${mqttPrefix}.url' must be a valid mqtt/mqtts/ws/wss/tcp/tls URL`)
      }
      for (const field of ['username', 'password']) {
        if (instance.mqtt[field] !== undefined && typeof instance.mqtt[field] !== 'string') {
          throw new Error(`Invalid config: '${mqttPrefix}.${field}' must be a string`)
        }
      }
      if (!isRecord(instance.mqtt.topics)) throw new Error(`Invalid config: '${mqttPrefix}.topics' must be an object`)
      const topicKeys = ['sensor', 'thermostatCmd', 'thermostat', 'temperature', 'humidity']
      for (const key of topicKeys) {
        const topic = instance.mqtt.topics[key]
        if (topic === undefined) {
          if (key === 'sensor') {
            throw new Error(`Invalid config: '${mqttPrefix}.topics.sensor' is required`)
          }
          continue
        }
        if (!isValidTopic(topic)) {
          throw new Error(`Invalid config: '${mqttPrefix}.topics.${key}' must be a non-empty exact topic without wildcards`)
        }
      }
      if (sensorSubTopics.has(instance.mqtt.topics.sensor)) {
        throw new Error(`Invalid config: sensor topic '${instance.mqtt.topics.sensor}' is assigned to more than one zone`)
      }
      sensorSubTopics.add(instance.mqtt.topics.sensor)
    }
    if (!Array.isArray(instance.switches)) throw new Error(`Invalid config: '${prefix}.switches' must be an array`)
    const pins = new Set<number>()
    for (const [switchIndex, relay] of instance.switches.entries()) {
      const switchPath = `${prefix}.switches[${switchIndex}]`
      if (!isRecord(relay) || !Number.isInteger(relay.pinIndex) || relay.pinIndex < 1) {
        throw new Error(`Invalid config: '${switchPath}.pinIndex' must be a positive integer`)
      }
      if (pins.has(relay.pinIndex)) throw new Error(`Invalid config: duplicate pinIndex ${relay.pinIndex} in '${prefix}'`)
      pins.add(relay.pinIndex)
      if (!knownSwitchTypes.has(relay.type)) throw new Error(`Invalid config: unsupported switch type in '${switchPath}'`)
      // `active` is runtime state (persisted in state.json), not static config.
      // Legacy configs may still carry it; the value is honored if present.
      if (relay.active !== undefined && typeof relay.active !== 'boolean') {
        throw new Error(`Invalid config: '${switchPath}.active' must be boolean`)
      }
    }

    // thermostatState is runtime state (persisted in state.json). It is optional
    // in config; a valid legacy config may still carry it. Defaults are applied
    // at boot by the StateService.
    if (instance.thermostatState !== undefined) {
      const state = instance.thermostatState
      if (!isRecord(state)) throw new Error(`Invalid config: '${prefix}.thermostatState' must be an object`)
      for (const key of ['currentTemperature', 'currentRelativeHumidity', 'targetTemperature']) {
        if (typeof state[key] !== 'number' || !Number.isFinite(state[key])) {
          throw new Error(`Invalid config: '${prefix}.thermostatState.${key}' must be finite`)
        }
      }
      if (state.currentRelativeHumidity < 0 || state.currentRelativeHumidity > 100) {
        throw new Error(`Invalid config: '${prefix}.thermostatState.currentRelativeHumidity' must be 0..100`)
      }
      if (![0, 1, 2, 3].includes(state.currentHeatingCoolingState) ||
          ![0, 1, 2, 3].includes(state.targetHeatingCoolingState)) {
        throw new Error(`Invalid config: '${prefix}.thermostatState' has an invalid heating/cooling state`)
      }
      if (![0, 1].includes(state.temperatureDisplayUnits)) {
        throw new Error(`Invalid config: '${prefix}.thermostatState.temperatureDisplayUnits' is invalid`)
      }
    }
  }

  if (value.mongoDB !== undefined) {
    if (!isRecord(value.mongoDB)) throw new Error("Invalid config: 'mongoDB' must be an object when present")
    for (const key of ['url', 'db', 'username', 'password']) {
      if (typeof value.mongoDB[key] !== 'string') throw new Error(`Invalid config: 'mongoDB.${key}' must be a string`)
    }
    if (value.mongoDB.url.trim() && !value.mongoDB.db.trim()) {
      throw new Error("Invalid config: 'mongoDB.db' is required when mongoDB.url is configured")
    }
  }
}

export class ConfigService {
  private readonly filePath: string
  private readonly logger: ConfigLogger

  constructor(logger: ConfigLogger = console, filePath: string = path.resolve(process.cwd(), 'config.json')) {
    this.logger = logger
    this.filePath = path.resolve(filePath)
  }

  async load(): Promise<IConfigV3> {
    this.logger.debug?.(`ConfigService.load() -- start '${path.basename(this.filePath)}'`)
    let raw: unknown
    try {
      raw = JSON.parse(await fs.readFile(this.filePath, 'utf8'))
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') {
        const config = this.defaultConfig()
        validateConfig(config)
        await this.writeAtomically(config)
        this.logger.info?.('Config file was missing; wrote an inert default template')
        return config
      }
      if (error instanceof SyntaxError) {
        const parseError = new Error(`Config file '${this.filePath}' contains invalid JSON`)
        this.logger.error?.('ConfigService.load() -- failed to parse config JSON', parseError)
        throw parseError
      }
      this.logger.error?.('ConfigService.load() -- could not read config file', error)
      throw error
    }

    if (!isRecord(raw)) {
      const shapeError = new Error(`Config file '${this.filePath}' must contain a JSON object`)
      this.logger.error?.('ConfigService.load() -- invalid config shape', shapeError)
      throw shapeError
    }
    if (raw.version === 2) {
      const migrated = this.migrateV2(raw as unknown as IConfig)
      try {
        validateConfig(migrated)
      } catch (error) {
        this.logger.error?.('ConfigService.load() -- migrated config failed validation', error)
        throw error
      }
      const backupPath = `${this.filePath}.v2.${Date.now()}.${randomUUID()}.bak`
      await fs.copyFile(this.filePath, backupPath, fsConstants.COPYFILE_EXCL)
      await this.writeAtomically(migrated)
      this.logger.info?.(`Migrated config v2 to v3; preserved original config as '${path.basename(backupPath)}'`)
      return migrated
    }

    if (this.needsLegacyTopicMigration(raw)) {
      const migrated = this.migrateLegacyTopics(raw)
      try {
        validateConfig(migrated)
      } catch (error) {
        this.logger.error?.('ConfigService.load() -- migrated topic config failed validation', error)
        throw error
      }
      const backupPath = `${this.filePath}.v3-topics.${Date.now()}.${randomUUID()}.bak`
      await fs.copyFile(this.filePath, backupPath, fsConstants.COPYFILE_EXCL)
      await this.writeAtomically(migrated)
      this.logger.info?.(`Migrated v3 config to consolidated mqtt.topics; preserved original as '${path.basename(backupPath)}'`)
      return migrated
    }

    try {
      validateConfig(raw)
    } catch (error) {
      this.logger.error?.('ConfigService.load() -- config failed validation', error)
      throw error
    }
    this.logger.info?.('ConfigService.load() -- validated config v3')
    return raw
  }

  /** True when a v3 config still carries the legacy spread of MQTT/sensor fields. */
  private needsLegacyTopicMigration(config: any): boolean {
    return Array.isArray(config.instances) && config.instances.some((instance: any) =>
      isRecord(instance) && ('temperatureSensor' in instance || 'mqttTopics' in instance ||
        (isRecord(instance.sensor) && 'topic' in (instance.sensor as any)))
    )
  }

  private migrateLegacyTopics(config: IConfigV3): IConfigV3 {
    const instances = config.instances.map((instance) => {
      const raw = instance as any
      const legacyTopics = isRecord(raw.mqttTopics) ? raw.mqttTopics : {}
      const legacySensor = isRecord(raw.sensor) ? raw.sensor : undefined

      // Carry configured explicit topics across as single strings (no inference);
      // a legacy array collapses to its first configured entry.
      const topics: Record<string, string> = {}
      const sensorSub = legacySensor?.topic ?? legacyTopics.sensor ?? legacyTopics.temperature?.[0]
      if (typeof sensorSub === 'string' && sensorSub.length > 0) topics.sensor = sensorSub

      const thermostatPublish = legacyTopics.thermostat?.[0] ?? legacyTopics.thermostatStatus?.[0]
      if (typeof thermostatPublish === 'string' && thermostatPublish.length > 0) topics.thermostat = thermostatPublish

      const commandSub = legacyTopics.thermostatCmd?.[0] ?? legacyTopics.thermostatCommand?.[0]
      if (typeof commandSub === 'string' && commandSub.length > 0) topics.thermostatCmd = commandSub

      const temperaturePublish = legacyTopics.temperaturePublish ?? legacyTopics.temperature?.[0]
      if (typeof temperaturePublish === 'string' && temperaturePublish.length > 0) topics.temperature = temperaturePublish

      if (typeof legacyTopics.humidity === 'string' && legacyTopics.humidity.length > 0) topics.humidity = legacyTopics.humidity

      const migrated: Record<string, any> = { ...instance }
      delete migrated.temperatureSensor
      delete migrated.mqttTopics
      if (legacySensor !== undefined) {
        migrated.sensor = { calibrationOffsetC: legacySensor.calibrationOffsetC, maxAgeMs: legacySensor.maxAgeMs }
      }
      if (instance.mqtt === undefined && (Object.keys(topics).length > 0 || legacySensor !== undefined)) {
        migrated.mqtt = { topics }
      }
      return migrated as IThermostatInstanceConfig
    })
    return { ...config, instances }
  }

  async save(config: IConfigV3): Promise<boolean> {
    this.logger.debug?.('ConfigService.save() -- start')
    try {
      validateConfig(config)
      await this.writeAtomically(config)
      this.logger.debug?.(`ConfigService.save() -- wrote '${path.basename(this.filePath)}' atomically`)
      return true
    } catch (error) {
      this.logger.error?.('ConfigService.save() failed', error)
      return false
    } finally {
      this.logger.debug?.('ConfigService.save() -- end')
    }
  }

  private async writeAtomically(config: IConfigV3): Promise<void> {
    const directory = path.dirname(this.filePath)
    await fs.mkdir(directory, { recursive: true })
    const tempPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`
    try {
      await fs.writeFile(tempPath, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 })
      await fs.rename(tempPath, this.filePath)
    } catch (error) {
      await fs.unlink(tempPath).catch((): void => undefined)
      throw error
    }
  }

  private migrateV2(config: IConfig): IConfigV3 {
    if (!isRecord(config.relais) || !isRecord(config.thermostatState)) {
      throw new Error('Config v2 is missing relais or thermostatState')
    }
    const switches = Array.isArray(config.relais.switches) ? config.relais.switches : []
    return {
      version: 3,
      hostname: config.hostname,
      port: config.port,
      weatherMapApiKey: config.weatherMapApiKey,
      ...(config.mongoDB ? { mongoDB: config.mongoDB } : {}),
      relais: {
        hostname: config.relais.hostname,
        secure: config.relais.secure
      },
      instances: [{
        name: config.instance ?? 'default',
        // v2 carried no explicit MQTT topics; preserve the single legacy sensor
        // subscription so the migrated config still reads the same probe.
        mqtt: { topics: { sensor: legacySensorTopic(config.temperatureSensor) } },
        thermostatState: config.thermostatState,
        switches
      }]
    }
  }

  private defaultConfig(): IConfigV3 {
    return {
      version: 3,
      hostname: '0.0.0.0',
      port: 8080,
      weatherMapApiKey: '',
      relais: { hostname: 'localhost', secure: false },
      instances: []
    }
  }
}
