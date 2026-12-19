import { Relais } from './relais'
import { Platform } from '../platform'
import { FileSystem } from './filesystem'
import { OpenWeatherMapResponse, WeatherInfoService } from './weather-info'
import { isCoolType, isHeatType, IThermostatInstanceConfig, SwitchTypeEnum } from './config'
import { connect, MqttClient } from 'mqtt'
import type { ThermalTransitionResponse, ThermalTransitionSample } from './thermal-transition'
import { estimatePreheat, resolvePreheatTrigger } from './preheat-estimator'
import type { PreheatControlStatus, PreheatEstimate } from './preheat-estimator'
import { readThermostatCsvHistory } from './thermostat-csv'
import { heatingMaxC, heatingMinC } from './temperature-thresholds'
import { analyzeThermostatCsvFile, MAX_STORED_THERMAL_RESPONSES, ThermalResponseAccumulator } from './thermal-response-stream'
import { appendBoundedTemperatureSample, isTemperatureHistoryPersistDue } from './temperature-history'
import type { TemperatureHistorySample } from './temperature-history'
import { buildShadowTranscript } from './thermal-shadow'
import { resolveHumidityPublishTopic, resolveMqttBrokerConfig, resolveSensorTopic, resolveTemperaturePublishTopic, resolveThermostatCommandTopic, resolveThermostatStatusTopic } from './mqtt-topic-compat'
import { parseMqttCommand } from './mqtt-command'
import type { RuntimeInstanceState } from './state-service'
import {
  DEFAULT_SENSOR_STALE_AFTER_MS,
  hasFreshSensorSample,
  isSensorStale,
  validateSensorPayload
} from './sensor-safety'

/** Minimum interval between runtime-state file writes to the state service. */
const STATE_PERSIST_THROTTLE_MS = 2_000
const DEFAULT_PREHEAT_HISTORY_WINDOW_DAYS = 14
const DEFAULT_PREHEAT_REFRESH_MINUTES = 15
const PREHEAT_HISTORY_SAMPLE_LIMIT = 20_000
const PREHEAT_ESTIMATE_MIN_INTERVAL_MS = 5 * 60_000

export class Thermostat {
  private readonly platform: Platform
  private readonly fs: FileSystem = new FileSystem()
  private readonly relais: Relais
  private sensorClient?: MqttClient
  private weatherInfo?: WeatherInfoService
  private retries: number = 0
  private currentForecast: OpenWeatherMapResponse
  private temperatureHistory: TemperatureHistorySample[] = []
  private lastTemperatureHistoryPersistAtMs = 0
  private temperatureHistoryWriteInFlight = false
  private sensorStartedAtMs?: number
  private readonly sensorMaxAgeMs: number
  private lastValidSensorAtMs?: number
  private lastSampledAtMs?: number
  private sensorWatchdog?: NodeJS.Timeout
  private shadowProfileRefreshTimer?: NodeJS.Timeout
  private preheatHistory: ThermalTransitionSample[] = []
  private preheatHistoryStartAtMs: number | null = null
  private preheatHistoryEndAtMs: number | null = null
  private preheatEstimate: PreheatEstimate | null = null
  private preheatEstimateAtMs = 0
  private preheatEstimateBuiltAtMs: number | null = null
  private preheatRefreshInProgress = false
  private preheatRecomputeInFlight = false
  private preheatHistoryRefreshTimer?: NodeJS.Timeout
  private lastStatePersistAtMs = 0
  private shadowResponses: ThermalTransitionResponse[] = []
  private shadowResponseBufferIndex = 0
  private shadowHistorySampleCount = 0
  private shadowProfileBuiltAt: string | null = null
  private shadowProfileSource = 'not-loaded'
  private shadowHistoryStartAt: string | null = null
  private shadowHistoryEndAt: string | null = null
  private shadowAccumulator = new ThermalResponseAccumulator({
    binMinutes: 5,
    reversalThresholdC: 0.1,
    confirmationBins: 3,
    maxSampleGapMinutes: 5
  })
  private lastShadowSampleTimestampMs?: number
  private shadowProfileRefreshInProgress = false
  private pendingShadowSamples: ThermalTransitionSample[] = []
  private lastShadowDecisionSignature = ''
  private lastShadowPublishedAtMs = 0
  private shadowStatusTopicsWarningLogged = false
  private started = false
  private sensorErrorStatus: ThermostatErrorStatus | null = null
  private relayErrorStatus: ThermostatErrorStatus | null = null
  private faultShutdownAttempts: number = 0
  private lastFaultShutdownAttemptAtMs: number = 0
  private lastFaultShutdownFailures: { pinIndex: number; message: string }[] = []

  private readonly instance_name: string
  private readonly commandTopic: string
  /** Mutable runtime state (thermostatState + switch active) owned by StateService. */
  private readonly runtimeState: RuntimeInstanceState

  constructor(platform: Platform, instance_name: string = 'default') {
    this.platform = platform
    this.instance_name = instance_name
    this.commandTopic = resolveThermostatCommandTopic(platform.config.instances.find((config) => (config.name ?? 'default') === instance_name) ?? {})
    this.runtimeState = platform.stateService.getInstanceState(instance_name)
    this.sensorMaxAgeMs = this.instance.sensor?.maxAgeMs ?? DEFAULT_SENSOR_STALE_AFTER_MS

    this.platform.logger.debug(`Thermostat.constructor() -- Constructed new instance of Thermostat()`)

    this.relais = new Relais(this.platform, this.runtimeState.switches, this.instance.mqtt)

    this.relais.on('update', (switches) => {
      this.runtimeState.switches = switches
      void this.platform.stateService.save()
    })
    this.relais.on('relayCommandError', (failure: { pinIndex?: number; error: unknown }) => {
      const message = failure.error instanceof Error ? failure.error.message : String(failure.error)
      this.relayErrorStatus = {
        code: 'RELAY_COMMAND_FAILED',
        message: `MQTT relay command could not be published${failure.pinIndex === undefined ? '' : ` for pin ${failure.pinIndex}`}: ${message}`,
        at: new Date().toISOString()
      }
    })
    this.relais.on('commandPublished', () => {
      // This clears only a prior broker-publish error; it is not a physical relay acknowledgement.
      this.relayErrorStatus = null
    })

  }

  async start(): Promise<void> {
    if (this.started) return
    this.platform.logger.info(`Thermostat.start() -- starting instance '${this.instance_name}'`)
    this.sensorStartedAtMs = Date.now()

    const logPath = `data-log-${this.instance_name}.csv`
    if (!(await this.fs.exists(logPath))) {
      await this.fs.writeFile(logPath, Buffer.from('date,state,target-state,temperature,target-temperature,outside-temperature,heat-index\n'))
      await this.fs.writeAppendFile(logPath, Buffer.from(`${new Date().toISOString().replace('T', ' ').substring(0, 19)},${this.state.currentHeatingCoolingState},${this.state.targetHeatingCoolingState},${this.state.currentTemperature},${this.state.targetTemperature},${this.currentForecast ? this.currentForecast.main.temp : 0},${this.HeatIndex}\n`))
    }
    void this.refreshShadowPhaseProfile(logPath).then(() => this.publishShadowTranscript(true))
    this.shadowProfileRefreshTimer = setInterval(() => {
      void this.refreshShadowPhaseProfile(logPath).then(() => this.publishShadowTranscript(true))
    }, 24 * 60 * 60 * 1000)
    this.shadowProfileRefreshTimer.unref()

    if (this.instance.preheat?.enabled) {
      void this.refreshPreheatHistory(logPath)
      this.preheatHistoryRefreshTimer = setInterval(() => {
        void this.refreshPreheatHistory(logPath)
      }, (this.instance.preheat.refreshEveryMinutes ?? DEFAULT_PREHEAT_REFRESH_MINUTES) * 60 * 1000)
      this.preheatHistoryRefreshTimer.unref()
    }

    this.weatherInfo = new WeatherInfoService(this.platform)
    this.weatherInfo.on('error', err => this.platform.logger.error('Weather update failed', err))
    this.weatherInfo.on('forecast', async (forecast: OpenWeatherMapResponse) => {
      // F3 (issue #189): second line of defence — never let a malformed
      // forecast payload reject this async listener (an unhandled rejection
      // would crash the process). Log and skip instead.
      try {
        this.platform.logger.debug(`Thermostat.weatherInfo.on('forecast')`, forecast.main)
        this.currentForecast = forecast
        this.platform.logger.debug('Outside heat index:', this.calculateHeatIndex(forecast.main.temp, forecast.main.humidity))
        this.platform.logger.debug('Outside wind chill factor:', this.calculateWindChillFactor(forecast.main.temp, forecast.wind.speed))
        void this.publishShadowTranscript(true)
        void this.recomputePreheatEstimate()
      } catch (error) {
        this.platform.logger.error('Thermostat forecast handler failed; skipping this forecast update', error)
      }
    })

    await this.relais.start()
    await this.weatherInfo.start()

    const sensorTopic = resolveSensorTopic(this.instance)
    const subscribeTopics = [sensorTopic, this.commandTopic].filter(topic => typeof topic === 'string' && topic.length > 0)
    const broker = resolveMqttBrokerConfig({ mqtt: this.platform.config.mqtt }, this.instance)
    const sensorClient = connect(broker.url, {
      ...(broker.username !== undefined ? { username: broker.username } : {}),
      ...(broker.password !== undefined ? { password: broker.password } : {})
    })
    this.sensorClient = sensorClient
    sensorClient.on('connect', () => {
      this.platform.logger.info('Connected to MQTT server')
      if (subscribeTopics.length === 0) {
        this.platform.logger.warn(`No MQTT sensor or command topic configured for instance '${this.instance_name}'`)
        return
      }
      sensorClient.subscribe(subscribeTopics, err => {
        if (err) {
          this.platform.logger.error('Could not subscribe to thermostat topics', subscribeTopics, err)
          void this.enterSensorFault('SENSOR_MQTT_ERROR', `Could not subscribe to thermostat topics: ${err.message}`)
          return
        }
        this.platform.logger.debug(`Subscribed to thermostat topics: ${subscribeTopics.join(', ')}`)
      })
    })
    sensorClient.on('error', err => {
      this.platform.logger.error('Thermostat sensor MQTT client error', err)
      void this.enterSensorFault('SENSOR_MQTT_ERROR', `Sensor MQTT error: ${err.message}`)
    })
    sensorClient.on('message', (topic, payload, packet) => {
      this.platform.logger.debug('Received Message:', topic, payload.toString())
      if (this.commandTopic === topic) {
        void this.handleMqttCommand(payload, Boolean(packet?.retain)).catch(err => {
          this.platform.logger.error('Failed to process thermostat command message', err)
        })
        return
      }
      void this.handleSensorMessage(payload, Boolean(packet?.retain)).catch(err => {
        this.platform.logger.error('Failed to process thermostat sensor message', err)
        void this.enterSensorFault('SENSOR_INVALID', 'Sensor message processing failed')
      })
    })

    this.sensorWatchdog = setInterval(() => {
      const now = Date.now()
      if (this.sensorStartedAtMs !== undefined && isSensorStale(this.lastValidSensorAtMs, this.sensorStartedAtMs, now, this.sensorMaxAgeMs)) {
        void this.enterSensorFault('SENSOR_STALE', 'No fresh valid sensor sample received before the timeout')
      }
    }, 30_000)
    this.sensorWatchdog.unref()
    this.started = true
    this.platform.logger.info(`Thermostat.start() -- instance '${this.instance_name}' started`)
    void this.publishShadowTranscript(true)
  }

  private async refreshShadowPhaseProfile(logPath: string): Promise<void> {
    if (this.shadowProfileRefreshInProgress) return
    this.shadowProfileRefreshInProgress = true
    this.pendingShadowSamples = []
    try {
      if (!(await this.fs.exists(logPath))) return
      const cutoffMs = Date.now() - 365 * 24 * 60 * 60 * 1000
      const profile = await analyzeThermostatCsvFile(logPath, {
        cutoffMs,
        options: {
          binMinutes: 5,
          reversalThresholdC: 0.1,
          confirmationBins: 3,
          maxSampleGapMinutes: 5
        },
        maxStoredResponses: MAX_STORED_THERMAL_RESPONSES
      })
      const pending = this.pendingShadowSamples.slice()
      this.shadowResponses = profile.responses
      this.shadowResponseBufferIndex = 0
      this.shadowHistorySampleCount = profile.sampleCount
      this.shadowHistoryStartAt = profile.historyStartAtMs === null
        ? null
        : new Date(profile.historyStartAtMs).toISOString()
      this.shadowHistoryEndAt = profile.historyEndAtMs === null
        ? null
        : new Date(profile.historyEndAtMs).toISOString()
      this.shadowProfileBuiltAt = new Date().toISOString()
      this.shadowProfileSource = `data-log-${this.instance_name}.csv (streamed rolling 365 days)`
      this.shadowAccumulator = profile.accumulator
      if (this.state.targetHeatingCoolingState !== HeatingCoolingStateEnum.HEAT) {
        this.shadowAccumulator.resetCurrentPhase()
      }
      if (profile.historyEndAtMs !== null) {
        this.lastShadowSampleTimestampMs = Math.max(this.lastShadowSampleTimestampMs ?? 0, profile.historyEndAtMs)
      }
      for (const sample of pending) {
        if (this.state.targetHeatingCoolingState !== HeatingCoolingStateEnum.HEAT) break
        if (profile.historyEndAtMs !== null && sample.timestampMs <= profile.historyEndAtMs) continue
        this.ingestShadowSample(sample)
      }
      this.platform.logger.info('Thermostat shadow phase profile refreshed', {
        instance: this.instance_name,
        samples: this.shadowHistorySampleCount,
        transitions: profile.totalResponseCount,
        retainedTransitions: this.shadowResponses.length
      })
    } catch (error) {
      this.platform.logger.warn('Could not refresh thermostat shadow phase profile; using previously loaded profile', error)
    } finally {
      this.shadowProfileRefreshInProgress = false
      this.pendingShadowSamples = []
    }
  }

  private recordShadowSample(timestampMs: number): void {
    if (this.state.targetHeatingCoolingState !== HeatingCoolingStateEnum.HEAT) {
      this.shadowAccumulator.resetCurrentPhase()
      return
    }

    const monotonicTimestampMs = this.lastShadowSampleTimestampMs !== undefined && timestampMs <= this.lastShadowSampleTimestampMs
      ? this.lastShadowSampleTimestampMs + 1
      : timestampMs
    this.lastShadowSampleTimestampMs = monotonicTimestampMs
    const sample: ThermalTransitionSample = {
      timestampMs: monotonicTimestampMs,
      heatIndexC: this.HeatIndex,
      rawTemperatureC: this.CurrentTemperature,
      outdoorTempC: this.currentForecast?.main?.temp ?? 0,
      targetTemperatureC: this.TargetTemperature,
      heatingOn: this.state.currentHeatingCoolingState === HeatingCoolingStateEnum.HEAT
    }
    if (this.shadowProfileRefreshInProgress) {
      if (this.pendingShadowSamples.length >= 128) this.pendingShadowSamples.shift()
      this.pendingShadowSamples.push(sample)
    }
    this.ingestShadowSample(sample)
  }

  private ingestShadowSample(sample: ThermalTransitionSample): void {
    const completed = this.shadowAccumulator.addSample(sample)
    if (completed === null) return
    this.shadowHistorySampleCount++
    if (this.shadowHistoryStartAt === null) this.shadowHistoryStartAt = new Date(sample.timestampMs).toISOString()
    if (this.shadowHistoryEndAt === null || sample.timestampMs > Date.parse(this.shadowHistoryEndAt)) {
      this.shadowHistoryEndAt = new Date(sample.timestampMs).toISOString()
    }
    for (const response of completed) {
      this.retainShadowResponse(response)
      this.shadowProfileBuiltAt = new Date().toISOString()
    }
  }

  private retainShadowResponse(response: ThermalTransitionResponse): void {
    if (this.shadowResponses.length < MAX_STORED_THERMAL_RESPONSES) {
      this.shadowResponses.push(response)
      return
    }
    this.shadowResponses[this.shadowResponseBufferIndex] = response
    this.shadowResponseBufferIndex = (this.shadowResponseBufferIndex + 1) % MAX_STORED_THERMAL_RESPONSES
  }

  /**
   * Re-read the CSV data log for the preheat estimator (issue #208). Only
   * runs when `preheat.enabled`; failures keep the previous history so a
   * transient file error never degrades control below baseline behavior.
   */
  private async refreshPreheatHistory(logPath: string): Promise<void> {
    const preheat = this.instance.preheat
    if (!preheat?.enabled || this.preheatRefreshInProgress) return
    this.preheatRefreshInProgress = true
    try {
      if (!(await this.fs.exists(logPath))) return
      const windowDays = preheat.historyWindowDays ?? DEFAULT_PREHEAT_HISTORY_WINDOW_DAYS
      const result = await readThermostatCsvHistory(logPath, {
        cutoffMs: Date.now() - windowDays * 24 * 60 * 60 * 1000,
        limit: PREHEAT_HISTORY_SAMPLE_LIMIT
      })
      if (result.samples.length > 0) {
        this.preheatHistory = result.samples
        this.preheatHistoryStartAtMs = result.startAtMs
        this.preheatHistoryEndAtMs = result.endAtMs
        this.platform.logger.info('Thermostat.refreshPreheatHistory() -- preheat history refreshed', {
          retained: result.samples.length,
          parsed: result.sampleCount,
          truncated: result.truncated,
          windowDays
        })
      }
      await this.recomputePreheatEstimate()
    } catch (error) {
      this.platform.logger.warn('Thermostat.refreshPreheatHistory() -- failed; keeping previous preheat history', error)
    } finally {
      this.preheatRefreshInProgress = false
    }
  }

  /**
   * Recompute the preheat estimate from the loaded history. Never throws:
   * an unready or failed estimate resolves the control trigger to the
   * baseline, i.e. the original thermostat behavior.
   */
  private async recomputePreheatEstimate(): Promise<void> {
    const preheat = this.instance.preheat
    if (!preheat?.enabled || this.preheatRecomputeInFlight) return
    if (this.preheatHistory.length === 0) return
    const outdoorTempC = this.currentForecast?.main?.temp
    if (!Number.isFinite(outdoorTempC)) return
    this.preheatRecomputeInFlight = true
    try {
      const estimate = estimatePreheat({
        history: this.preheatHistory,
        current: {
          heatIndexC: this.HeatIndex,
          outdoorTempC,
          heatingOn: this.state.currentHeatingCoolingState === HeatingCoolingStateEnum.HEAT
        },
        targetHeatIndexC: this.TargetTemperature,
        baselineHeatingMinC: this.thresholds.heatingMin,
        outdoorMatchRangeC: preheat.outdoorMatchRangeC,
        maxAdvanceC: preheat.maxAdvanceC,
        maxLeadMinutes: preheat.maxLeadMinutes
      })
      const changed = (estimate.ready !== (this.preheatEstimate?.ready ?? false)) ||
        (estimate.preheatTriggerC !== this.preheatEstimate?.preheatTriggerC)
      this.preheatEstimate = estimate
      this.preheatEstimateAtMs = Date.now()
      if (estimate.ready) this.preheatEstimateBuiltAtMs = Date.now()
      if (changed) {
        this.platform.logger.info('Thermostat.recomputePreheatEstimate() -- preheat estimate updated', {
          ready: estimate.ready,
          reason: estimate.reason ?? null,
          preheatTriggerC: estimate.preheatTriggerC,
          baselineTriggerC: estimate.baselineTriggerC,
          advanceC: estimate.advanceC,
          heatingLeadMinutes: estimate.heatingLeadMinutes,
          coolingRateCPerHour: estimate.coolingRateCPerHour,
          heatUpRateCPerHour: estimate.heatUpRateCPerHour,
          matchedCoolingSegments: estimate.matchedCoolingSegments,
          matchedHeatingSegments: estimate.matchedHeatingSegments
        })
      }
    } catch (error) {
      this.platform.logger.warn('Thermostat.recomputePreheatEstimate() -- failed; keeping previous estimate', error)
      this.preheatEstimateAtMs = Date.now()
    } finally {
      this.preheatRecomputeInFlight = false
    }
  }

  /** Throttled background refresh so a hot control cycle never blocks on estimation. */
  private ensurePreheatEstimateFresh(): void {
    if (!this.instance.preheat?.enabled || this.preheatHistory.length === 0) return
    if (this.preheatRecomputeInFlight) return
    if (Date.now() - this.preheatEstimateAtMs < PREHEAT_ESTIMATE_MIN_INTERVAL_MS) return
    void this.recomputePreheatEstimate()
  }

  /** Snapshot for the shadow transcript; null when preheat is not configured. */
  private preheatControlSnapshot(baselineHeatingMinC: number): PreheatControlStatus | null {
    if (!this.instance.preheat?.enabled) return null
    const decision = resolvePreheatTrigger({
      enabled: true,
      estimate: this.preheatEstimate,
      baselineHeatingMinC,
      targetHeatIndexC: this.TargetTemperature
    })
    const estimate = this.preheatEstimate
    return {
      enabled: true,
      usedByControlPath: true,
      ready: estimate?.ready ?? false,
      reason: estimate?.reason ?? 'No preheat history loaded yet.',
      baselineHeatingMinC,
      activeTriggerC: decision.triggerC,
      activeSource: decision.source,
      preheatTriggerC: estimate?.ready ? estimate.preheatTriggerC : null,
      heatingLeadMinutes: estimate?.ready ? estimate.heatingLeadMinutes : null,
      advanceC: estimate?.ready ? estimate.advanceC : null,
      coolingRateCPerHour: estimate?.coolingRateCPerHour ?? null,
      heatUpRateCPerHour: estimate?.heatUpRateCPerHour ?? null,
      matchedCoolingSegments: estimate?.matchedCoolingSegments ?? null,
      matchedHeatingSegments: estimate?.matchedHeatingSegments ?? null,
      historyEndAt: this.preheatHistoryEndAtMs === null ? null : new Date(this.preheatHistoryEndAtMs).toISOString(),
      estimateBuiltAt: this.preheatEstimateBuiltAtMs === null ? null : new Date(this.preheatEstimateBuiltAtMs).toISOString()
    }
  }

  private async publishShadowTranscript(force: boolean = false, lifecycle?: 'starting' | 'running' | 'stopping' | 'stopped'): Promise<void> {
    try {
      const statusTopic = resolveThermostatStatusTopic(this.instance)
      if (!statusTopic) {
        if (!this.shadowStatusTopicsWarningLogged) {
          this.platform.logger.warn(`No MQTT thermostat status topic configured for instance '${this.instance_name}'`)
          this.shadowStatusTopicsWarningLogged = true
        }
        return
      }
      const now = Date.now()
      const currentLifecycle = lifecycle ?? (this.started ? 'running' : 'starting')
      const thresholds = this.thresholds
      const sensorFresh = hasFreshSensorSample(this.lastValidSensorAtMs, now, this.sensorMaxAgeMs)
      const transcript = buildShadowTranscript({
        instanceName: this.instance_name,
        nowMs: now,
        lifecycle: currentLifecycle,
        currentRawTemperatureC: this.CurrentTemperature,
        currentHeatIndexC: this.HeatIndex,
        relativeHumidityPct: this.CurrentRelativeHumidity,
        targetHeatIndexC: this.TargetTemperature,
        outdoorTempC: this.currentForecast?.main?.temp ?? null,
        targetMode: this.heatingCoolingStateName(this.state.targetHeatingCoolingState),
        currentState: this.heatingCoolingStateName(this.state.currentHeatingCoolingState),
        sensorFresh,
        sampleAgeMs: this.lastValidSensorAtMs === undefined ? null : Math.max(0, now - this.lastValidSensorAtMs),
        baselineHeatingMinC: thresholds.heatingMin,
        baselineHeatingMaxC: thresholds.heatingMax,
        phaseResponses: this.shadowResponses,
        profileBuiltAt: this.shadowProfileBuiltAt,
        historySampleCount: this.shadowHistorySampleCount,
        historySource: this.shadowProfileSource,
        historyStartAt: this.shadowHistoryStartAt,
        historyEndAt: this.shadowHistoryEndAt,
        currentPhase: this.shadowAccumulator.currentPhaseSummary(now, this.HeatIndex, this.CurrentTemperature),
        mqttReportedRelays: this.relais.mqttReportedRelays,
        errorStatus: this.ErrorStatus,
        preheatControl: this.preheatControlSnapshot(thresholds.heatingMin)
      })
      const signature = JSON.stringify({
        lifecycle: transcript.lifecycle,
        targetMode: transcript.targetMode,
        currentState: transcript.currentState,
        sensorFresh: transcript.sensorFresh,
        baselineAction: transcript.baselineAction,
        shadowAction: transcript.shadowAction,
        thresholds: transcript.thresholds.shadow,
        profileReady: transcript.profile.ready,
        preheatSource: transcript.preheat?.activeSource ?? null,
        preheatReady: transcript.preheat?.ready ?? null,
        error: this.ErrorStatus?.code ?? null
      })
      if (!force && signature === this.lastShadowDecisionSignature && now - this.lastShadowPublishedAtMs < 5 * 60_000) return
      this.lastShadowDecisionSignature = signature
      this.lastShadowPublishedAtMs = now
      await this.relais.publishShadowStatus([statusTopic], transcript)
    } catch (error) {
      // Shadow telemetry must never affect thermostat control.
      this.platform.logger.warn('Thermostat shadow transcript publish failed; control is unchanged', error)
    }
  }

  private heatingCoolingStateName(state: HeatingCoolingStateEnum): string {
    switch (state) {
      case HeatingCoolingStateEnum.OFF: return 'OFF'
      case HeatingCoolingStateEnum.HEAT: return 'HEAT'
      case HeatingCoolingStateEnum.COOL: return 'COOL'
      case HeatingCoolingStateEnum.AUTO: return 'AUTO'
      default: return 'UNKNOWN'
    }
  }

  private async handleMqttCommand(payload: Buffer, retained: boolean): Promise<void> {
    const parsed = parseMqttCommand(payload)
    if (!parsed.ok) {
      this.platform.logger.warn('Thermostat MQTT command rejected', { instance: this.instance_name, reason: parsed.reason })
      return
    }
    if (retained) {
      // A retained command would be re-applied on every reconnect; treat it as an
      // intent declaration rather than a fire-and-forget actuation, and log it.
      this.platform.logger.info('Thermostat MQTT command received as a retained message; applying as a one-time setpoint/mode change', {
        instance: this.instance_name,
        actions: parsed.actions
      })
    }
    this.platform.logger.info('Thermostat MQTT command applied', {
      instance: this.instance_name,
      actions: parsed.actions
    })
    const { targetTemperature, targetHeatingCoolingState } = parsed.actions
    if (typeof targetHeatingCoolingState === 'number') {
      this.TargetHeatingCoolingState = targetHeatingCoolingState
    }
    if (typeof targetTemperature === 'number') {
      this.TargetTemperature = targetTemperature
    }
  }

  private async handleSensorMessage(payload: Buffer, retained: boolean): Promise<void> {
    const now = Date.now()
    const checked = validateSensorPayload(payload, now, this.sensorMaxAgeMs, retained)
    if (checked.ok === false) {
      await this.enterSensorFault(checked.code, checked.message)
      return
    }
    if (this.lastSampledAtMs !== undefined && checked.sample.sampledAtMs <= this.lastSampledAtMs) {
      await this.enterSensorFault('SENSOR_STALE', 'Sensor sample timestamp did not advance')
      return
    }

    this.lastValidSensorAtMs = checked.sample.receivedAtMs
    this.lastSampledAtMs = checked.sample.sampledAtMs
    this.sensorErrorStatus = null
    this.faultShutdownAttempts = 0
    this.lastFaultShutdownFailures = []

    const date = new Date(checked.sample.receivedAtMs)
    this.state.currentTemperature = checked.sample.temperatureC
    this.state.currentRelativeHumidity = checked.sample.relativeHumidityPct

    await this.fs.writeAppendFile(`data-log-${this.instance_name}.csv`, Buffer.from(`${date.toISOString().replace('T', ' ').substring(0, 19)},${this.state.currentHeatingCoolingState},${this.state.targetHeatingCoolingState},${this.state.currentTemperature},${this.state.targetTemperature},${this.currentForecast ? this.currentForecast.main.temp : 0},${this.HeatIndex}\n`))
    this.recordShadowSample(date.getTime())
    this.publishDisplayValues()

    try {
      await this.addHistoryEntry(date, checked.sample.temperatureC)
    } catch (err) {
      this.platform.logger.error(`Could not add temperature into History, temp delta's might be faulty!`)
    }

    await this.evaluateChanges()
  }

  /** Publish the current heat-index temperature and relative humidity to their
   * configured display topics. Non-retained, best-effort: display telemetry must
   * never affect control. */
  private publishDisplayValues(): void {
    const topics = {
      temperature: resolveTemperaturePublishTopic(this.instance),
      humidity: resolveHumidityPublishTopic(this.instance)
    }
    const client = this.sensorClient
    if (!client?.connected || !topics.temperature && !topics.humidity) return
    const payloads: { topic: string; value: number }[] = []
    if (topics.temperature) payloads.push({ topic: topics.temperature, value: this.HeatIndex })
    if (topics.humidity) payloads.push({ topic: topics.humidity, value: this.CurrentRelativeHumidity })
    for (const { topic, value } of payloads) {
      client.publish(topic, String(value), { qos: 0, retain: false }, (err) => {
        if (err) this.platform.logger.debug('Thermostat.publishDisplayValues() -- publish failed (best-effort)', topic, err)
      })
    }
  }

  private async enterSensorFault(code: 'SENSOR_INVALID' | 'SENSOR_STALE' | 'SENSOR_MQTT_ERROR', message: string): Promise<void> {
    const now = Date.now()
    if (!this.sensorErrorStatus) {
      this.sensorErrorStatus = { code, message, at: new Date(now).toISOString() }
      this.faultShutdownAttempts = 0
      this.lastFaultShutdownFailures = []
    }

    const retryDue = now - this.lastFaultShutdownAttemptAtMs >= 30_000
    if (this.faultShutdownAttempts >= 3 ||
        (this.faultShutdownAttempts > 0 && (!retryDue || this.lastFaultShutdownFailures.length === 0))) {
      return
    }

    this.faultShutdownAttempts++
    this.lastFaultShutdownAttemptAtMs = now
    const result = await this.relais.deactivateForSensorFault()
    this.lastFaultShutdownFailures = result.failures
    this.sensorErrorStatus = {
      ...this.sensorErrorStatus,
      requestedOffPinIndexes: result.requestedPinIndexes,
      relayCommandFailures: result.failures,
      relayCommandConfirmation: result.requestedPinIndexes.length === 0
        ? 'No thermostat-controlled HVAC relays are configured for this zone; no relay command was published'
        : result.failures.length === 0
          ? 'MQTT broker accepted QoS 1 publishes; physical relay acknowledgement is unavailable'
          : 'One or more OFF commands failed at the MQTT broker; physical relay state is unknown'
    }
    void this.publishShadowTranscript(true)
  }

  public async stop(): Promise<void> {
    this.platform.logger.info(`Thermostat.stop() -- stopping instance '${this.instance_name}'`)
    if (this.sensorWatchdog) clearInterval(this.sensorWatchdog)
    if (this.shadowProfileRefreshTimer) clearInterval(this.shadowProfileRefreshTimer)
    if (this.preheatHistoryRefreshTimer) clearInterval(this.preheatHistoryRefreshTimer)
    this.sensorWatchdog = undefined
    this.shadowProfileRefreshTimer = undefined
    this.preheatHistoryRefreshTimer = undefined
    const sensorClient = this.sensorClient
    this.sensorClient = undefined
    if (sensorClient) await new Promise<void>(resolve => sensorClient.end(true, {}, () => resolve()))
    await this.weatherInfo?.stop()
    this.started = false
    await this.publishShadowTranscript(true, 'stopped')
    await this.relais.stop()
    this.platform.logger.info(`Thermostat.stop() -- instance '${this.instance_name}' stopped`)
  }

  async addHistoryEntry(date: Date, temperature: number): Promise<void> {
    this.platform.logger.info(`Thermostat.addHistoryEntry() -- data is from ${date.toISOString().replace('T', ' ').substring(0, 19)}.`)
    const added = appendBoundedTemperatureSample(this.temperatureHistory, date, temperature, Date.now())
    if (!added) {
      this.platform.logger.warn('Thermostat.addHistoryEntry() -- duplicate or out-of-order sample, skipping history insert')
      return
    }
    this.platform.logger.info('Thermostat.addHistoryEntry() -- added sample to bounded temperatureHistory.')
    if (await this.writeTemperatureHistoryIfDue(Date.now())) {
      this.platform.logger.info('Thermostat.addHistoryEntry() -- persisted bounded temperature history snapshot.')
    }
  }

  async evaluateChanges() {
    this.platform.logger.debug('Thermostat.evaluateChanges() -- start')
    const now = Date.now()
    const currentStateBeforeEvaluation = this.state.currentHeatingCoolingState
    if (!hasFreshSensorSample(this.lastValidSensorAtMs, now, this.sensorMaxAgeMs)) {
      const startupAgeExpired = this.sensorStartedAtMs !== undefined && now - this.sensorStartedAtMs >= this.sensorMaxAgeMs
      if (this.lastValidSensorAtMs !== undefined || startupAgeExpired) {
        await this.enterSensorFault('SENSOR_STALE', 'Automatic control is inhibited because the sensor sample is stale')
      }
      void this.publishShadowTranscript(true)
      return
    }

    // The thermostat intentionally controls to apparent temperature (heat index), per the comfort policy.
    const currentTemp = this.HeatIndex
    const thresholds = this.thresholds
    const temperatureDeltas = this.temperatureDeltas

    try {
      this.platform.logger.debug(`Thermostat.evaluateChanges() -- Current temperature: ${this.state.currentTemperature}`)
      this.platform.logger.debug(`Thermostat.evaluateChanges() -- Current HEATINDEX temperature: ${this.HeatIndex}`)
      this.platform.logger.debug(`Thermostat.evaluateChanges() -- Target temperature: ${this.state.targetTemperature}`)
      this.platform.logger.debug(`Thermostat.evaluateChanges() -- State info Current: ${this.state.currentHeatingCoolingState}, Target: ${this.state.targetHeatingCoolingState}`)
      this.platform.logger.debug(`Thermostat.evaluateChanges() -- Temp thresholds's: ${JSON.stringify(thresholds)}`)

      this.platform.logger.debug(`Thermostat.evaluateChanges() -- Temp delta's: ${JSON.stringify(temperatureDeltas)}`)

      // report if delta's have been reached, inform user of this behaviour
      if (temperatureDeltas.quarterTemperatureDelta.delta > thresholds.deltaMax.quarter) {
        this.platform.logger.warn('Thermostat.evaluateChanges() -- thresholds.deltaMax.quarter has been exceeded!')
      }
      if (temperatureDeltas.halfHourTemperatureDelta.delta > thresholds.deltaMax.halfHour) {
        this.platform.logger.warn('Thermostat.evaluateChanges() -- thresholds.deltaMax.halfHour has been exceeded!')
      }
      if (temperatureDeltas.oneHourTemperatureDelta.delta > thresholds.deltaMax.oneHour) {
        this.platform.logger.warn('Thermostat.evaluateChanges() -- thresholds.deltaMax.oneHour has been exceeded!')
      }
      if (temperatureDeltas.twoHourTemperatureDelta.delta > thresholds.deltaMax.twoHours) {
        this.platform.logger.warn('Thermostat.evaluateChanges() -- thresholds.deltaMax.twoHours has been exceeded!')
      }
      if (temperatureDeltas.fourHourTemperatureDelta.delta > thresholds.deltaMax.fourHours) {
        this.platform.logger.warn('Thermostat.evaluateChanges() -- thresholds.deltaMax.fourHours has been exceeded!')
      }

      this.platform.logger.debug(`Thermostat.evaluateChanges() -- switch this.state.targetHeatingCoolingState`)
      switch (this.state.targetHeatingCoolingState) {
        case HeatingCoolingStateEnum.OFF:
          this.platform.logger.debug('Thermostat.evaluateChanges() -- targetHeatingCoolingState is OFF, set current state to OFF')

          // If any relais is still powered on, turn them off
          await this.relais.activate(SwitchTypeEnum.NONE)
          this.state.currentHeatingCoolingState = this.state.targetHeatingCoolingState
          return

        case HeatingCoolingStateEnum.HEAT:
          this.platform.logger.debug(`Thermostat.evaluateChanges() -- handleHeatState`)
          await this.handleHeatState(currentTemp)
          return

        case HeatingCoolingStateEnum.COOL:
          this.platform.logger.debug('Thermostat.evaluateChanges() -- Target is cooling, check if currently cooling')
          await this.relais.activate(SwitchTypeEnum.NONE)
          if (this.state.currentHeatingCoolingState === HeatingCoolingStateEnum.COOL) {
            this.platform.logger.debug('Thermostat.evaluateChanges() -- Check if target temperature has been reached')
            if (currentTemp <= this.thresholds.coolingMin) {
              this.platform.logger.debug('Thermostat.evaluateChanges() -- turn off cooling since target has been reached, don\'t change target')
              try {
                await this.relais.activate(SwitchTypeEnum.NONE)
                this.state.currentHeatingCoolingState = HeatingCoolingStateEnum.OFF
                this.retries = 0
              } catch {
                this.platform.logger.error('Thermostat.evaluateChanges() -- Error while turning off the heater, try again next cycle.')
                this.retries++
              }
            }
          } else if (this.state.currentHeatingCoolingState === HeatingCoolingStateEnum.OFF) {
            this.platform.logger.debug('Thermostat.evaluateChanges() -- check if maximum temperature has been reached')
            if (currentTemp >= this.thresholds.coolingMax) {
              this.platform.logger.debug('Thermostat.evaluateChanges() -- turn on heating since min target has been reached, don\'t change target')
              try {
                await this.relais.activate(SwitchTypeEnum.COOL)
                this.state.currentHeatingCoolingState = HeatingCoolingStateEnum.COOL
                this.retries = 0
              } catch {
                this.platform.logger.error('Thermostat.evaluateChanges() -- Error while turning off the cooling, try again next cycle.')
                this.retries++
              }
            }
          }
          return

        case HeatingCoolingStateEnum.AUTO:
          // AUTO is currently a heating-only cycle. COOL is not implemented and
          // there is no active cooling hardware installed (issue #178), so AUTO
          // must never engage cooling. Until the weather/time-of-year AUTO logic
          // lands, AUTO behaves exactly like HEAT: it turns heating on when the
          // (heat-index) temperature drifts below `heatingMin` and off once it
          // reaches `heatingMax`. This also fixes severe overheating: previously
          // the AUTO branch was a no-op stub, so heat left running from an earlier
          // HEAT/COOL mode was never switched off at the setpoint.
          this.platform.logger.debug('Thermostat.evaluateChanges() -- target is AUTO, running the heating-only cycle (handleHeatState)')
          await this.handleHeatState(currentTemp)
          return
      }
    } catch (err) {
      this.platform.logger.error('Thermostat.evaluateChanges() -- error while updating relais state', err)
    } finally {
      this.platform.logger.debug(`Thermostat.evaluateChanges() -- finished running evaluateChanges()`, 'retries:', this.retries)
      if (this.retries > 5) {
        this.platform.logger.error(`Thermostat.evaluateChanges() -- Relais communication has been unsuccessfull 5 Times! Send warning To user to power off master switch`)
      }

      // config.json is never rewritten by the running thermostat: mutable runtime
      // state (thermostatState + switch active) is persisted separately via the
      // StateService. config.json is only written by configuration-version migrations.
      if (this.state.currentHeatingCoolingState !== currentStateBeforeEvaluation) {
        this.recordShadowSample(Date.now())
      }
      await this.persistRuntimeState()
      void this.publishShadowTranscript()
    }
  }

  /** Persist mutable runtime state to the state file (throttled) instead of rewriting config.
   * `config.json` is only written by configuration-version migrations, never by the thermostat. */
  private async persistRuntimeState(): Promise<void> {
    const now = Date.now()
    if (now - this.lastStatePersistAtMs < STATE_PERSIST_THROTTLE_MS) return
    this.lastStatePersistAtMs = now
    const ok = await this.platform.stateService.save()
    if (ok) {
      this.platform.logger.debug('Thermostat.persistRuntimeState() -- saved runtime state')
    } else {
      this.platform.logger.error('Thermostat.persistRuntimeState() -- failed to save runtime state')
    }
  }

  private async handleHeatState(currentTemp: number) {
    this.platform.logger.debug('Thermostat.handleHeatState() -- start')

    this.platform.logger.debug('Thermostat.handleHeatState() -- targetHeatingCoolingState is HEAT, check if currently heating')
    this.platform.logger.debug('Thermostat.handleHeatState() -- config ', this.relais.switches)
    if (this.relais.switches.some(e => isCoolType(e.type) && e.active)) {
      this.platform.logger.debug('system state is heating, turn off COOL')
      await this.relais.activate(SwitchTypeEnum.NONE)
    }
    // The system is currently heating
    if (this.state.currentHeatingCoolingState === HeatingCoolingStateEnum.HEAT) {
      this.platform.logger.debug('Thermostat.handleHeatState() -- The system is currently heating')
      // check if all relais are active
      if (this.relais.switches.some(e => isHeatType(e.type) && !e.active)) {
        this.platform.logger.warn('Thermostat.handleHeatState() -- HEAT is active but some relais are not activated!')
        await this.relais.activate(SwitchTypeEnum.HEAT)
      }
      // check if we need to shutdown heater for reaching maximum temperature
      this.platform.logger.debug('Thermostat.handleHeatState() -- Check if target temperature has not been reached')
      if (currentTemp >= this.thresholds.heatingMax) {
        this.platform.logger.debug('Thermostat.handleHeatState() -- turn off heating since target has been reached, don\'t change target')
        try {
          await this.relais.activate(SwitchTypeEnum.NONE)
          this.state.currentHeatingCoolingState = HeatingCoolingStateEnum.OFF
          this.retries = 0
        } catch {
          this.platform.logger.error('Thermostat.handleHeatState() -- Error while turning off the heater, try again next cycle.')
          this.retries++
        }
      }
    }
    // The system is currently off
    else if (this.state.currentHeatingCoolingState === HeatingCoolingStateEnum.OFF) {
      this.platform.logger.debug('Thermostat.handleHeatState() -- The system is currently off')
      // check if all relais are inactive
      if (this.relais.switches.some(e => isHeatType(e.type) && e.active)) {
        this.platform.logger.warn('Thermostat.handleHeatState() -- NONE is active but some relais are activated!')
        await this.relais.activate(SwitchTypeEnum.NONE)
      }
      // check if temperature has drifted below an acceptable temperature.
      this.platform.logger.debug('Thermostat.handleHeatState() -- Check if temperature has drifted below an acceptable temperature range')
      const preheatDecision = resolvePreheatTrigger({
        enabled: this.instance.preheat?.enabled ?? false,
        estimate: this.preheatEstimate,
        baselineHeatingMinC: this.thresholds.heatingMin,
        targetHeatIndexC: this.TargetTemperature
      })
      void this.ensurePreheatEstimateFresh()
      if (currentTemp <= preheatDecision.triggerC) {
        if (preheatDecision.source === 'preheat') {
          this.platform.logger.info(
            'Thermostat.handleHeatState() -- preheat assist requests heat early: ' +
            `trigger=${preheatDecision.triggerC.toFixed(2)}°C HeatIndex (baseline ${this.thresholds.heatingMin.toFixed(2)}°C), ` +
            `lead ${this.preheatEstimate?.heatingLeadMinutes ?? 0}min, ` +
            `cooling ${this.preheatEstimate?.coolingRateCPerHour.toFixed(3)}°C/h, ` +
            `recovery ${this.preheatEstimate?.heatUpRateCPerHour.toFixed(3)}°C/h`)
        } else {
          // tslint:disable-next-line: max-line-length
          this.platform.logger.debug('Thermostat.handleHeatState() -- turn on heating since min target has been reached, don\'t change target')
        }
        try {
          await this.relais.activate(SwitchTypeEnum.HEAT)
          this.state.currentHeatingCoolingState = HeatingCoolingStateEnum.HEAT
          this.retries = 0
        } catch {
          this.platform.logger.error('Thermostat.handleHeatState() -- Error while turning off the heater, try again next cycle.')
          this.retries++
        }
      }
    }

    this.platform.logger.debug('Thermostat.handleHeatState() -- end')
  }

  private calculateHeatIndex(temperature: number, relativeHumidity: number): number {
    const T = (temperature * 1.8) + 32
    const RH = relativeHumidity
    let ADJUSTMENT = 0
    let HI = 0.5 * (T + 61.0 + ((T - 68.0) * 1.2) + (RH * 0.094))

    if ((HI + T) / 2 >= 80) {
      // tslint:disable-next-line: max-line-length
      HI = -42.379 + 2.04901523 * T + 10.14333127 * RH - .22475541 * T * RH - .00683783 * T * T - .05481717 * RH * RH + .00122874 * T * T * RH + .00085282 * T * RH * RH - .00000199 * T * T * RH * RH

      if (T >= 80 && T <= 112 && RH <= 13) {
        ADJUSTMENT = -1 * (((13 - RH) / 4) * Math.sqrt((17 - Math.abs(T - 95.)) / 17))
      } else if (T >= 80 && T <= 87 && RH >= 85) {
        ADJUSTMENT = ((RH - 85) / 10) * ((87 - T) / 5)
      }
    }

    return ((HI + ADJUSTMENT - 32) / 1.8)
  }

  private calculateWindChillFactor(temperature: number, velocity: number) {
    const T: number = temperature
    const V: number = velocity * 3.6
    return 13.12 + (0.6215 * T) - 11.37 * Math.pow(V, 0.16) + (0.3965 * T) * Math.pow(V, 0.16)
  }

  private async writeTemperatureHistoryIfDue(nowMs: number): Promise<boolean> {
    if (!isTemperatureHistoryPersistDue(this.lastTemperatureHistoryPersistAtMs, nowMs, this.temperatureHistoryWriteInFlight)) return false
    this.temperatureHistoryWriteInFlight = true
    try {
      await this.fs.writeFile('temperature-history.json', Buffer.from(JSON.stringify(this.temperatureHistory)))
      this.lastTemperatureHistoryPersistAtMs = nowMs
      return true
    } finally {
      this.temperatureHistoryWriteInFlight = false
    }
  }

  /**
   * @description
   * https://shop.hellowynd.com/products/halo-home-purifier-bundle
   * https://airthinx.io/iaq/
   * @readonly
   * @private
   * @type {TemperatureThresholds}
   * @memberof Thermostat
   */
  private get thresholds() {
    // 5.2.3.3.2

    // We have forecast data, we will add this data to out calculation to ensure nicer living conditions
    // temperature sensor heights .1m, .6m, 1.1m, 1.7m
    // vertical temp difference
    // const tempVerticalDeltaStanding = 4.0
    // const tempVerticalDeltaSitting = 3.0

    // fan speed calculations for temperature
    // const maxFanSpeed = 0.8 // at temperature 25.5
    // const minFanSpeed = 0.15 // at temperature 22.5

    // const minFloorTemp = 19
    // const maxFloorTemp = 29
    // Maximum temperature delta during cycling temperature when cycle in 15minutes, otherwise use ramp stats
    // (maxTemperatureCycleDelta/correctionTemp now live in temperature-thresholds.ts)
    // Temperature drift(ramp) max during warming up or cooling down.
    const maxQuarterTemperatureDelta = 1.1
    const maxHalfHourTemperatureDelta = 1.7
    const maxOneHourTemperatureDelta = 2.2
    const maxTwoHourTemperatureDelta = 2.8
    const maxFourHourTemperatureDelta = 3.3

    const Ta = this.CurrentTemperature // air temperature measured with dry bulb
    const currentTemp = this.CurrentTemperature // air temperature measured with dry bulb
    if (this.currentForecast) {
      const Tr = this.CurrentTemperature // median temperature

      const v = 50.49 - (4.4047 * Ta) + (0.096425 * Math.pow(Ta, 2))
      this.platform.logger.debug(`Thermostat.thresholds -- Desired fan speed: ${v}m/s.`)

      /** @type {number} Operating temperature */
      let To
      if (v < 0.1) {
        To = (Ta + Tr) / 2
      } else {
        To = (Tr + (Ta * Math.sqrt(10 * v))) / (1 + Math.sqrt(10 * v))
      }
      this.platform.logger.debug(`Thermostat.thresholds -- Operating Temperature: ${To}`)

    } else {
      // There is no forecast data, apiKey is not set or there are connection issues.
    }
    // const setTemp = this.TargetTemperature + (this.outsideWeather.main.temp * 0.0633)
    // const tempLow = this.CurrentTemperature <= (setTemp - maxTemperatureCycleDelta / 2)
    // const tempHigh = this.CurrentTemperature > (setTemp + maxTemperatureCycleDelta / 2)

    // calculate min and max HEAT and COOL thresholds based on target temperature.
    // Later we will add integrations with outside temperature, humidity and history
    // cool down and warm up periods and future weather forecast
    // The band formula itself lives in temperature-thresholds.ts (heatingMinC/
    // heatingMaxC, i.e. target ∓ the 1.1°C cycle-delta correction), shared with
    // the preheat estimator (issue #208) so the two can no longer drift apart.
    const heatingMax = heatingMaxC(this.TargetTemperature)
    const heatingMin = heatingMinC(this.TargetTemperature)
    // COOL shares the HEAT band verbatim: no cooling hardware is installed
    // (issue #178) and the old getter repeated the identical formula for both.
    const coolingMax = heatingMax
    const coolingMin = heatingMin

    // calculate dynamic heating and colling min and max based on delta's

    // let heatingMinTH = 0
    // let heatingMaxTH = 0
    // let coolingMinTH = 0
    // let coolingMaxTH = 0

    const deltas = this.temperatureDeltas

    // check if there is a delta history if not run cold start
    if (this.temperatureHistory.length > 0) {
      // calculate the heating Minimum based on temperature delta's and normal operating temperatures
      // if history min temp is lower than allowed min set history min to current min
      const lowestDelta = Math.min(
        deltas.quarterTemperatureDelta.min,
        deltas.halfHourTemperatureDelta.min,
        deltas.oneHourTemperatureDelta.min,
        deltas.twoHourTemperatureDelta.min,
        deltas.fourHourTemperatureDelta.min
      )
      if (lowestDelta < heatingMin) {
        // heatingMinTH = lowestDelta
        // heatingMaxTH = heatingMinTH + maxTemperatureCycleDelta - correctionTemp
      }
    } else {
      // HEATING cold start set min to current temp is lower than allowed min temp
      if (currentTemp < heatingMin) {
        // curent temp is lower then allowed minimum
        // heatingMinTH = currentTemp
        // heatingMaxTH = heatingMinTH + maxTemperatureCycleDelta - correctionTemp
      } else {
        // heatingMinTH = heatingMin
        // heatingMaxTH = heatingMax
      }

      // COOLING cold start set max to current temp is higher than allowed max temp
      // if (currentTemp > coolingMax) {
      //   coolingMaxTH = currentTemp
      //   coolingMinTH = coolingMaxTH - maxTemperatureCycleDelta + correctionTemp
      // } else {
      //   coolingMinTH = coolingMin
      //   coolingMaxTH = coolingMax
      // }
    }

    return {
      heatingMax, // : heatingMaxTH,
      heatingMin, // : heatingMinTH,
      coolingMax,
      coolingMin,
      deltaMax: {
        quarter: maxQuarterTemperatureDelta,
        halfHour: maxHalfHourTemperatureDelta,
        oneHour: maxOneHourTemperatureDelta,
        twoHours: maxTwoHourTemperatureDelta,
        fourHours: maxFourHourTemperatureDelta
      }
    }
  }

  private get instance(): IThermostatInstanceConfig {
    const thisInstance = (config: IThermostatInstanceConfig) => (config.name ?? 'default') === this.instance_name
    return this.platform.config.instances.find(thisInstance)
  }

  private get temperatureDeltas() {
    /** @type {number} */
    const now = new Date().getTime()
    const hisAll = this.temperatureHistory
    const hisLFH = hisAll.filter(e => e.date >= new Date(now - 14400000))
    const hisLTH = hisLFH.filter(e => e.date >= new Date(now - 7200000))
    const hisLOH = hisLTH.filter(e => e.date >= new Date(now - 3600000))
    const hisLHH = hisLOH.filter(e => e.date >= new Date(now - 1800000))
    const hisLQu = hisLHH.filter(e => e.date >= new Date(now - 900000))

    // tslint:disable-next-line: max-line-length
    const quTDm = Math.min(...hisLQu.map(e => e.temperature))
    const quTDM = Math.max(...hisLQu.map(e => e.temperature))
    const hHTDm = Math.min(...hisLHH.map(e => e.temperature))
    const hHTDM = Math.max(...hisLHH.map(e => e.temperature))
    const oHTDm = Math.min(...hisLOH.map(e => e.temperature))
    const oHTDM = Math.max(...hisLOH.map(e => e.temperature))
    const tHTDm = Math.min(...hisLTH.map(e => e.temperature))
    const tHTDM = Math.max(...hisLTH.map(e => e.temperature))
    const fHTDm = Math.min(...hisLFH.map(e => e.temperature))
    const fHTDM = Math.max(...hisLFH.map(e => e.temperature))

    return {
      quarterTemperatureDelta: {
        min: quTDm,
        max: quTDM,
        delta: quTDM - quTDm
      },
      halfHourTemperatureDelta: {
        min: hHTDm,
        max: hHTDM,
        delta: hHTDM - hHTDm
      },
      oneHourTemperatureDelta: {
        min: oHTDm,
        max: oHTDM,
        delta: oHTDM - oHTDm
      },
      twoHourTemperatureDelta: {
        min: tHTDm,
        max: tHTDM,
        delta: tHTDM - tHTDm
      },
      fourHourTemperatureDelta: {
        min: fHTDm,
        max: fHTDM,
        delta: fHTDM - fHTDm
      }
    }
  }

  /**
   * https://www.wrh.noaa.gov/psr/general/safety/heat/heatindex.png
   * https://www.wpc.ncep.noaa.gov/html/heatindex_equation.shtml
   */
  get HeatIndex() {
    return this.calculateHeatIndex(this.CurrentTemperature, this.CurrentRelativeHumidity)
  }

  private get state(): ThermostatState {
    return this.runtimeState.thermostatState
  }

  // private set state(value: ThermostatState) {
  //   this.instance.thermostatState = value
  // }

  public get Name(): string {
    return this.instance_name
  }

  get State(): ThermostatState {
    return this.state
  }

  get ErrorStatus(): ThermostatErrorStatus | null {
    const error = this.sensorErrorStatus ?? this.relayErrorStatus
    if (!error) return null
    return {
      ...error,
      sensorMaxAgeMs: this.sensorMaxAgeMs,
      lastValidSampleAt: this.lastValidSensorAtMs === undefined
        ? null
        : new Date(this.lastValidSensorAtMs).toISOString(),
      sampleAgeMs: this.lastValidSensorAtMs === undefined
        ? null
        : Math.max(0, Date.now() - this.lastValidSensorAtMs),
      mqttReportedRelays: this.relais.mqttReportedRelays
    }
  }

  get CurrentTemperature(): number {
    return this.state.currentTemperature
  }

  get CurrentRelativeHumidity(): number {
    return this.state.currentRelativeHumidity
  }

  get TargetTemperature(): number {
    return this.state.targetTemperature
  }

  set TargetTemperature(value: number) {
    this.state.targetTemperature = value
    this.evaluateChanges().then()
  }

  get CurrentHeatingCoolingState(): HeatingCoolingStateEnum {
    return this.state.currentHeatingCoolingState
  }

  get TargetHeatingCoolingState(): HeatingCoolingStateEnum {
    return this.state.targetHeatingCoolingState
  }

  set TargetHeatingCoolingState(value: HeatingCoolingStateEnum) {
    const changed = this.state.targetHeatingCoolingState !== value
    this.state.targetHeatingCoolingState = value
    if (changed) this.recordShadowSample(Date.now())
    this.evaluateChanges()
  }

}

export interface ThermostatState {
  currentTemperature: number
  currentRelativeHumidity: number
  targetTemperature: number
  currentHeatingCoolingState: HeatingCoolingStateEnum
  targetHeatingCoolingState: HeatingCoolingStateEnum
  temperatureDisplayUnits: TemperatureDisplayUnits
}

export interface ThermostatErrorStatus {
  code: 'SENSOR_INVALID' | 'SENSOR_STALE' | 'SENSOR_MQTT_ERROR' | 'RELAY_COMMAND_FAILED'
  message: string
  at: string
  requestedOffPinIndexes?: number[]
  relayCommandFailures?: { pinIndex: number; message: string }[]
  relayCommandConfirmation?: string
  sensorMaxAgeMs?: number
  lastValidSampleAt?: string | null
  sampleAgeMs?: number | null
  mqttReportedRelays?: { pinIndex: number; type: string; state: 'ON' | 'OFF' | 'UNKNOWN'; reportedAt?: string }[]
}

export interface TemperatureThresholds {
  heatingMin: number
  heatingMax: number
  coolingMin: number
  coolingMax: number
  deltaMax: {
    quarter: number
    halfHour: number
    oneHour: number
    twoHours: number
    fourHours: number
  }
}

export enum HeatingCoolingStateEnum {
  OFF = 0,
  HEAT = 1,
  COOL = 2,
  AUTO = 3
}

export enum TemperatureDisplayUnits {
  CELSIUS = 0,
  FAHRENHEIT = 1
}

/**
 * @description Device Response from Neo Api
 * @class DeviceReponse
 */
export interface DeviceReponse {
  uuid: string
  name: string
  mac: string
  firstSeen: Date
  lastSeen: Date
  localIp: string
  ipv4: string
  ipv6: string
  ownerUuid: string
  temperature: number
  humidity: number
  pressure: number
  icon: string
  hwVersion: string
  fwVersion: string
  checkUpdates: boolean
  autoUpdate: number
  logLevel: number
  hwSupported: boolean
}

export interface TemperatureDeltaHistory {
  quarterTemperatureDelta: TemperatureDeltaHistoryEntry
  halfHourTemperatureDelta: TemperatureDeltaHistoryEntry
  oneHourTemperatureDelta: TemperatureDeltaHistoryEntry
  twoHourTemperatureDelta: TemperatureDeltaHistoryEntry
  fourHourTemperatureDelta: TemperatureDeltaHistoryEntry
}

export interface TemperatureDeltaHistoryEntry {
  min: number
  max: number
  delta: number
}
