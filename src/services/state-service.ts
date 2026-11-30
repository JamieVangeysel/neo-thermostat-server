import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { IConfigV3, SwitchTypeEnum } from './config'
import type { ThermostatState } from './thermostat'
import type { ConfigLogger } from './config-service'

/** Per-switch runtime state (the mutable `active` flag lives here, not in config). */
export interface RuntimeSwitchState {
  pinIndex: number
  type: SwitchTypeEnum
  active: boolean
}

/** Mutable runtime state for one thermostat instance. */
export interface RuntimeInstanceState {
  thermostatState: ThermostatState
  switches: RuntimeSwitchState[]
}

export interface RuntimeStateFile {
  version: 3
  instances: Record<string, RuntimeInstanceState>
}

export const DEFAULT_STATE_FILE = 'state.json'

/** Sensible defaults so control never reads an undefined thermostat state. */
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

/**
 * Owns the mutable thermostat runtime state (per-instance `thermostatState` and
 * `switches[].active`) in a file separate from `config.json`.
 *
 * `config.json` carries only static/invariant configuration and is never
 * rewritten by the running thermostat; this service is written instead whenever
 * runtime state changes, keeping config I/O once-per-boot and moving the
 * high-frequency writes off the config file.
 */
export class StateService {
  private readonly filePath: string
  private readonly logger: ConfigLogger
  private state: RuntimeStateFile

  constructor(logger: ConfigLogger, config: IConfigV3, filePath: string = DEFAULT_STATE_FILE) {
    this.logger = logger
    this.filePath = filePath
    this.state = this.seedFromConfig(config)
  }

  /** Build an initial runtime state for every configured instance. */
  private seedFromConfig(config: IConfigV3): RuntimeStateFile {
    const instances: Record<string, RuntimeInstanceState> = {}
    for (const instance of config.instances) {
      const name = instance.name ?? 'default'
      instances[name] = {
        thermostatState: instance.thermostatState ?? defaultThermostatState(),
        switches: (instance.switches ?? []).map(sw => ({ pinIndex: sw.pinIndex, type: sw.type, active: sw.active ?? false }))
      }
    }
    return { version: 3, instances }
  }

  async load(): Promise<RuntimeStateFile> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') throw new Error('state.json must contain an object')
      const fileState = parsed as Partial<RuntimeStateFile>
      this.state = {
        ...fileState,
        version: 3,
        instances: {
          ...this.state.instances,
          ...(fileState.instances ?? {})
        }
      }
      this.logger.debug?.('StateService.load() -- loaded runtime state', this.filePath)
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        this.logger.info?.('StateService.load() -- no state file yet; seeding default runtime state from config')
        await this.save()
      } else {
        this.logger.warn?.('StateService.load() -- could not load runtime state; falling back to config-seeded defaults', String(err))
        await this.save()
      }
    }
    return this.state
  }

  getInstanceState(name: string): RuntimeInstanceState {
    return this.state.instances[name] ?? (this.state.instances[name] = {
      thermostatState: defaultThermostatState(),
      switches: []
    })
  }

  allInstanceStates(): Record<string, RuntimeInstanceState> {
    return this.state.instances
  }

  /** All runtime switches across every instance, merged with their instance name. */
  allRuntimeSwitches(): { instanceName: string; pinIndex: number; type: SwitchTypeEnum; active: boolean }[] {
    const out: { instanceName: string; pinIndex: number; type: SwitchTypeEnum; active: boolean }[] = []
    for (const [name, state] of Object.entries(this.state.instances)) {
      for (const sw of state.switches) out.push({ instanceName: name, pinIndex: sw.pinIndex, type: sw.type, active: sw.active })
    }
    return out
  }

  findRuntimeSwitch(pinIndex: number): { instanceName: string; pinIndex: number; type: SwitchTypeEnum; active: boolean } | undefined {
    return this.allRuntimeSwitches().find(sw => sw.pinIndex === pinIndex)
  }

  async save(): Promise<boolean> {
    try {
      await this.writeAtomically()
      return true
    } catch (error) {
      this.logger.error?.('StateService.save() failed', error)
      return false
    }
  }

  private async writeAtomically(): Promise<void> {
    const directory = path.dirname(this.filePath)
    await fs.mkdir(directory, { recursive: true })
    const tempPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`
    try {
      await fs.writeFile(tempPath, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 })
      await fs.rename(tempPath, this.filePath)
    } catch (error) {
      await fs.unlink(tempPath).catch((): void => undefined)
      throw error
    }
  }
}