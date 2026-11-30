import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { IThermostatInstanceConfig } from './config'
import type { ThermostatState } from './thermostat'
import type { ConfigLogger } from './config-service'

/**
 * Runtime thermostat state, persisted separately from the static config.
 *
 * History: `thermostatState` and each switch's `active` flag used to live in
 * `config.json` and the config was rewritten on every control cycle. That made
 * the config high-I/O and kept overwriting it whenever the thermostat ran.
 * The state split (issue #177) moves both out of the config so `config.json`
 * is loaded once at boot and never rewritten by the thermostat (only by config
 * version migrations). Runtime values are now persisted here instead.
 */
export interface IStateFile {
  /** State-file schema version. */
  version: 1
  /** Per-instance runtime state, keyed by instance name. */
  instances: Record<string, IInstanceState>
}

export interface IInstanceState {
  thermostatState: ThermostatState
  /** Relais `active` flag keyed by pinIndex. */
  switchActive: Record<string, boolean>
}

/** Inert defaults so control never reads an undefined thermostat state. */
export function defaultThermostatState(): ThermostatState {
  return {
    currentTemperature: 0,
    currentRelativeHumidity: 0,
    targetTemperature: 20,
    currentHeatingCoolingState: 0,
    targetHeatingCoolingState: 0,
    temperatureDisplayUnits: 0
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reads and writes a per-instance runtime state file (default `state.json`
 * next to the config file). The state holds only runtime values
 * (thermostatState + switch `active`); static configuration stays in config.
 */
export class StateService {
  private readonly filePath: string
  private readonly logger: ConfigLogger

  constructor(logger: ConfigLogger = console, configFilePath: string = path.resolve(process.cwd(), 'config.json')) {
    this.logger = logger
    this.filePath = path.resolve(path.dirname(configFilePath), 'state.json')
  }

  get stateFilePath(): string {
    return this.filePath
  }

  /** Ensure every instance has an inert thermostat state when the state file is absent/unreadable. */
  private seedDefaults(instances: IThermostatInstanceConfig[]): void {
    for (const instance of instances) {
      if (instance.thermostatState === undefined) instance.thermostatState = defaultThermostatState()
    }
  }

  /**
   * Load persisted runtime state and overlay it onto the in-memory config
   * instances so existing control/telemetry code reads the restored values.
   * Values not present in the state file keep their config/default values.
   * Missing/invalid state files are ignored (never fail boot on state).
   */
  async load(instances: IThermostatInstanceConfig[]): Promise<void> {
    this.logger.debug?.(`StateService.load() -- start '${path.basename(this.filePath)}'`)
    let raw: unknown
    try {
      raw = JSON.parse(await fs.readFile(this.filePath, 'utf8'))
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') {
        this.logger.debug?.('StateService.load() -- no state file yet; using config defaults')
        this.seedDefaults(instances)
        return
      }
      this.logger.warn?.('StateService.load() -- could not read state file; using config defaults', error)
      this.seedDefaults(instances)
      return
    }

    if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.instances)) {
      this.logger.warn?.(`State file '${path.basename(this.filePath)}' has an unsupported shape; using config defaults`)
      this.seedDefaults(instances)
      return
    }

    for (const instance of instances) {
      const name = instance.name ?? 'default'
      const state = raw.instances[name]
      if (isRecord(state) && isRecord(state.thermostatState) && typeof state.thermostatState.targetTemperature === 'number') {
        instance.thermostatState = { ...defaultThermostatState(), ...state.thermostatState }
      } else if (instance.thermostatState === undefined) {
        // Config omits runtime state and the state file has no entry for this
        // instance: seed an inert default so control never reads an undefined state.
        instance.thermostatState = defaultThermostatState()
      }
      if (isRecord(state) && isRecord(state.switchActive)) {
        for (const sw of instance.switches) {
          const active = state.switchActive[String(sw.pinIndex)]
          if (typeof active === 'boolean') sw.active = active
        }
      }
    }
    this.logger.debug?.(`StateService.load() -- restored runtime state from '${path.basename(this.filePath)}'`)
  }

  /**
   * Persist the current runtime state (thermostatState + switch active) of the
   * given config instances to the state file, atomically. Safe to call on every
   * control cycle; the config file is never touched here.
   */
  async save(instances: IThermostatInstanceConfig[]): Promise<boolean> {
    this.logger.debug?.(`StateService.save() -- start '${path.basename(this.filePath)}'`)
    const state: IStateFile = {
      version: 1,
      instances: {}
    }
    for (const instance of instances) {
      const switchActive: Record<string, boolean> = {}
      for (const sw of instance.switches) switchActive[String(sw.pinIndex)] = sw.active
      state.instances[instance.name ?? 'default'] = {
        thermostatState: instance.thermostatState ?? defaultThermostatState(),
        switchActive
      }
    }
    try {
      const directory = path.dirname(this.filePath)
      await fs.mkdir(directory, { recursive: true })
      const tempPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`
      try {
        await fs.writeFile(tempPath, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 })
        await fs.rename(tempPath, this.filePath)
      } catch (error) {
        await fs.unlink(tempPath).catch((): void => undefined)
        throw error
      }
      this.logger.debug?.(`StateService.save() -- wrote '${path.basename(this.filePath)}' atomically`)
      return true
    } catch (error) {
      this.logger.error?.('StateService.save() failed', error)
      return false
    }
  }
}