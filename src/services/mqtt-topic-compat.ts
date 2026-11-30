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
  mqtt?: { topics?: Partial<IMqttTopics> }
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