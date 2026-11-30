/**
 * Consolidated per-instance MQTT topic configuration.
 *
 * Each thermostat instance now describes its entire MQTT wiring in one
 * `mqtt.topics` block. Every entry is a single exact topic string (never an
 * array, never inferred), which removes the old spread of `temperatureSensor`
 * + `mqttTopics.*[]` across the instance record.
 *
 * Roles:
 * - `sensor`       SUBSCRIBE  read-only reading from the room probe
 * - `thermostatCmd` SUBSCRIBE inbound setpoint/mode commands
 * - `temperature`  PUBLISH     current heat-index temperature (client display)
 * - `humidity`     PUBLISH     current relative humidity (client display)
 * - `thermostat`   PUBLISH     retained status/decision transcript
 */

export interface IMqttTopics {
  /** SUBSCRIBE — read-only reading from the room probe. */
  sensor: string
  /** SUBSCRIBE — inbound setpoint/mode commands. */
  thermostatCmd: string
  /** PUBLISH — current heat-index temperature for the client display. */
  temperature: string
  /** PUBLISH — current relative humidity for the client display. */
  humidity: string
  /** PUBLISH — retained status/decision transcript. */
  thermostat: string
}

/** Minimal structural type a consumer passes to the resolvers. */
export interface InstanceMqttTopicConfig {
  mqtt?: { url?: string; username?: string; password?: string; topics?: Partial<IMqttTopics> }
}

export interface MqttBrokerConfig {
  url: string
  username?: string
  password?: string
}

export const DEFAULT_BROKER_URL = 'mqtt://localhost:1883'

/**
 * Resolve the effective MQTT broker settings for one instance by merging the
 * global `mqtt` block (default) with the instance's own `mqtt` overrides.
 */
export function resolveMqttBrokerConfig(
  globalConfig: { mqtt?: MqttBrokerConfig } | undefined,
  instance: InstanceMqttTopicConfig
): MqttBrokerConfig {
  const global = globalConfig?.mqtt
  const local = instance.mqtt
  return {
    url: local?.url?.trim() && local.url !== '' ? local.url : (global?.url?.trim() !== '' && global?.url ? global.url : DEFAULT_BROKER_URL),
    ...(local?.username !== undefined ? { username: local.username } : global?.username !== undefined ? { username: global.username } : {}),
    ...(local?.password !== undefined ? { password: local.password } : global?.password !== undefined ? { password: global.password } : {})
  }
}

export function resolveSensorTopic(instance: InstanceMqttTopicConfig): string {
  return instance.mqtt?.topics?.sensor ?? ''
}

export function resolveThermostatCommandTopic(instance: InstanceMqttTopicConfig): string {
  return instance.mqtt?.topics?.thermostatCmd ?? ''
}

export function resolveTemperaturePublishTopic(instance: InstanceMqttTopicConfig): string {
  return instance.mqtt?.topics?.temperature ?? ''
}

export function resolveHumidityPublishTopic(instance: InstanceMqttTopicConfig): string {
  return instance.mqtt?.topics?.humidity ?? ''
}

export function resolveThermostatStatusTopic(instance: InstanceMqttTopicConfig): string {
  return instance.mqtt?.topics?.thermostat ?? ''
}