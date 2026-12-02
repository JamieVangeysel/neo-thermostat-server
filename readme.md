# Neo Thermostat Server

A personal home-automation project for reading temperature/humidity sensors and controlling heating/cooling relays. The main service is TypeScript/Node.js; the repository also contains older ESP8266/Arduino sketches and a few experimental dashboard/data files.

This software can switch real heating equipment. Treat it as a prototype until the safety, reliability, and security issues listed below are addressed and the complete system has been bench-tested. Do not expose its APIs or MQTT broker to the public internet.

## What is in the repository

- `src/` — Node.js service, thermostat control logic, filesystem/configuration, MQTT integration, HTTP listeners, and an incomplete Fastify API.
- `sensor/` — two historical ESP8266 sketches. They are not a maintained, verified firmware build.
- `relais-outlet/` — an ESP8266 relay/web-server sketch and a detached HTML response fragment.
- `index.html` — a local, experimental CO2/air-quality chart; it requests a development endpoint.
- `testing.csv` — sample/simulation data, not live telemetry.
- `index.min.js` — generated at `npm run build` from `src/index.ts`; it is a build artifact, so it is gitignored and it is no longer committed (remove `index.min.js` after building and use `node index.min.js` only for local runs from the build output).
- `config.json`, `data-log*.csv`, `temperature-history.json`, and `airQualityLog.csv` — runtime/local data. These are intentionally ignored by Git and must not be committed.

The original design notes described a shared heat element and hot-water relay. The current installation has changed: the Arduino now manages the shared heating element automatically from heat demand, and hot-water relay 4 is retired. `HEAT_ELEMENT` must not be commanded by the thermostat; the `WATER_VALVE` switch type has been removed entirely.

## Architecture and data flow

1. `src/index.ts` awaits `Platform.create()`; configuration is loaded and validated before services are constructed or listeners are opened.
2. `ConfigService.load()` parses and validates `./config.json`. Version-2 configs are backed up and atomically migrated to v3. A missing file gets an inert v3 template with no thermostat instances; malformed/invalid files fail before services start. A separate `StateService` (`state.json`) holds the mutable runtime state and is loaded/resepeated at boot; `config.json` is never rewritten by the running thermostat (only by configuration-version migrations).
3. Each configured thermostat's `start()` creates its relay/sensor MQTT clients and subscribes to the instance's configured `sensor` (probe reading) and `thermostatCmd` topics, and publishes the current heat-index temperature and relative humidity to the configured display topics plus a retained thermostat status/decision transcript.
4. Temperature messages update in-memory state, append a CSV row, enter a four-hour temperature window capped at 1,024 samples, and call `evaluateChanges()`. `temperature-history.json` snapshots are persisted no more than once every 15 minutes.
5. `evaluateChanges()` uses a fresh validated sensor sample and `HeatIndex` as the comfort/control value. Commands go to `relais.hostname/relais/<pin>` at QoS 1; incoming ON/OFF messages are the available MQTT-reported relay state. A broker PUBACK is not proof of physical relay actuation.
6. `WeatherInfoService` optionally polls OpenWeatherMap every five minutes. The coordinates are currently hard-coded in `src/services/weather-info.ts`.
7. The plain Node HTTP listener binds to the configured host/port. A separate Fastify server binds to `0.0.0.0` on `port + 1`.

The MQTT broker address and credentials are configured via the top-level `mqtt` block (global default) with per-instance overrides in each instance's `mqtt` block; if unset, both MQTT clients default to `mqtt://localhost:1883` without credentials. `relais.hostname` is used as a relay topic prefix, not as the broker hostname. The `secure` relay option is not used by the active MQTT code.

## Requirements and local commands

- Node.js and npm (Node 22 is required by the built-in test command; package metadata declares TypeScript 4.9 and Fastify 5).
- An MQTT broker on the same host, listening on port 1883, with topics/payloads matching the code and firmware.
- A local `config.json` with valid sensor IDs, switch assignments, target state, and relay topic prefix. Keep credentials and device identifiers out of Git.
- Optional: OpenWeatherMap key, subject to the limitations below.

Install dependencies and build the service bundle:

```sh
npm ci
npm test
npm run build
node index.min.js
```

`npm run build` emits `index.min.js`, which is gitignored (it is generated output, not source) so it is never committed. There is no lint or start script. The project has no checked-in Arduino build configuration, so the sketches have not been shown to compile as part of the Node build.

Development mode makes the Fastify route prefix `/test`; production uses `/v1` unless `APP_VERSION` is set. The Fastify listener is on port `config.port + 1` (default 8081 when `config.port` is 8080). The plain HTTP listener uses `config.hostname` and `config.port`.

Predictive preheat prototypes are shadow-only and issue no relay commands. The shadow temperature construction (read-only preheat/phase-response analysis and its retained transcript) is confirmed working and is a permanent part of the system — it stays advisory and never drives `Thermostat.evaluateChanges()` or relay commands. Run `npm run preheat:poc` for the synthetic threshold example; run `npm run thermal:phase-poc -- --csv /path/to/data-log.csv` for deterministic per-switch coast/lag analysis with January training and February holdout. The runtime shadow transcript is published retained (QoS 1) to the per-instance `mqtt.topics.thermostat` entry; the probe subscription is `mqtt.topics.sensor` and the display telemetry is published to `mqtt.topics.temperature` / `mqtt.topics.humidity`. Example home topics: `site/home/master-bedroom/climate/temperature` and `site/home/living-space/climate/thermostat`. See [`docs/preheat-poc.md`](docs/preheat-poc.md) and [`docs/thermal-response-poc.md`](docs/thermal-response-poc.md).

## Configuration

`config.json` is ignored by Git. Do not publish it: it can contain a weather API key, sensor/device identifiers, database credentials, and home network details. At runtime the thermostat does not rewrite `config.json`; mutable state (each instance's `thermostatState` and switch `active` flags) is persisted to `state.json` (also git-ignored) by the `StateService`, and the initial per-instance values in `config.json` seed that state file on first boot. Relevant version-3 fields are:

- `version`, `hostname`, and `port`
- `weatherMapApiKey`
- `relais.hostname` (legacy relay command/status topic prefix) and `relais.secure`
- `instances[]`: optional `name`, optional `sensor` (calibration/max-age), optional `comfort`, a `mqtt` block per instance, `switches[]` (kept at instance level, sibling of `mqtt`), and `thermostatState`
- `mqtt` (top-level, optional): global MQTT broker default — `url`, `username`, `password`. Applies to every instance's MQTT clients unless overridden. `url` must be an `mqtt://`, `mqtts://`, `ws://`, `wss://`, `tcp://` or `tls://` URL.
- Per-instance `mqtt` block: broker `url`/`username`/`password` override the global default when set; `topics` are the subscription/publish wiring.
- `mqtt.topics` — the single consolidated per-instance MQTT block. Every entry is one exact topic string (never an array); `sensor` is required, the rest optional. Roles:
  - `sensor` (SUBSCRIBE): read-only reading from the room probe
  - `thermostatCmd` (SUBSCRIBE): inbound setpoint/mode commands (see below)
  - `temperature` (PUBLISH): current heat-index temperature for the client display
  - `humidity` (PUBLISH): current relative humidity for the client display
  - `thermostat` (PUBLISH): retained status/decision transcript
- `thermostatState`: current/target temperature, current/target mode, humidity, and display units
- `mqtt.topics.thermostatCmd`: exact inbound MQTT topic the thermostat subscribes to for setpoint/mode control. Commands follow this payload contract:

  ```json
  // Set target temperature (°C, range 5–21)
  { "targetTemperature": 19.5 }
  // Set operating mode: OFF | HEAT | COOL | AUTO (string) or 0–3 (number)
  { "targetHeatingCoolingState": "HEAT" }
  // Both at once
  { "targetTemperature": 19.5, "targetHeatingCoolingState": "HEAT" }
  ```

  A bare payload is also accepted for convenience: `"19.5"` sets the target temperature, and `"HEAT"`/`"OFF"`/`"COOL"`/`"AUTO"` set the mode. Unknown fields, invalid JSON, out-of-range setpoints, and unrecognised modes are rejected and logged rather than applied. Commands are applied through the same setter path as the REST API, so the config is persisted, the relay state is re-evaluated, and a fresh shadow status is published afterwards. Command topics are an actuation surface: do not expose the MQTT broker to untrusted clients, and prefer a broker ACL that restricts write access to command topics.
- MongoDB persistence has been removed entirely (see the removal issue); the OpenWeatherMap key remains optional.

Switch types in `src/services/config.ts` include `HEAT`, `HEAT_VALVE`, `COOL`, `COOL_ELEMENT`, `COOL_VALVE`, and `VENT`. `HEAT_ELEMENT` remains only for legacy configuration; the Arduino controls it. The former `WATER_VALVE` type has been removed entirely. Carefully verify which zone output each `pinIndex` controls before enabling the service. MQTT-reported state may be `UNKNOWN` until a status message arrives.

## Operating modes

Each thermostat ignores the raw room probe for control and instead controls to the **apparent temperature (heat index)** computed from temperature + relative humidity (`Thermostat.HeatIndex`). The operating mode is set through `/<instance>/target-state` (REST), the `thermostatCmd` MQTT topic, or the legacy `targetHeatingCoolingState` field, and is persisted as part of the thermostat runtime state. Mode values follow the HVIP/HomeKit convention:

| Value | Enum (`HeatingCoolingStateEnum`) | Meaning |
|---|---|---|
| `0` | `OFF` | All HVAC outputs are forced off. |
| `1` | `HEAT` | Run a heating cycle. |
| `2` | `COOL` | Run a cooling cycle (requires cooling hardware; **not installed**). |
| `3` | `AUTO` | Automatic. Currently a **heating-only** cycle (see below). |

### OFF (0)
`evaluateChanges()` immediately commands every configured switch to OFF (`relais.activate(NONE)`) and records `currentHeatingCoolingState = OFF`. This is the only mode that never turns a relay on. Temperature readings and history still update; only actuation is disabled. Sensor-fault fail-safe (`deactivateForSensorFault`) additionally forces the zone's HVAC outputs off regardless of mode.

### HEAT (1)
Runs `handleHeatState()`. When `currentHeatingCoolingState` is OFF and the heat-index temperature drifts **below** `heatingMin`, it commands the heat outputs on (`relais.activate(HEAT)`) and sets `currentHeatingCoolingState = HEAT`. When already HEAT and the temperature reaches **`heatingMax`**, it commands everything off and returns to OFF. It also self-heals inconsistencies: detects heat relays that are off while it believes it is heating (re-activates them) and heat relays that are on while it believes it is off (deactivates). Any active `COOL` relay is killed first whenever pumping starts.

The hysteresis band is centred on the target:
- `heatingMin = target − 0.275 °C` (heat turns on at or below this)
- `heatingMax = target + 0.4125 °C` (heat turns off at or above this)

So in steady state the room cycles between roughly `target − 0.3 °C` and `target + 0.4 °C` rather than hunting around the setpoint.

### COOL (2)
Symmetry of the heating cycle but for cooling outputs (`relais.activate(COOL)`), using `coolingMin`/`coolingMax`. **This installation has no active cooling system**, so COOL is not exercised in practice; leaving it unconfigured means no relay is ever actuated for cooling. Do not enable a `COOL*` switch until real cooling hardware exists and its wiring is verified.

### AUTO (3)
AUTO is deliberately implemented as a **heating-only cycle** for now. There is no active cooling hardware, so AUTO must never engage cooling. Accordingly the AUTO branch does exactly what HEAT does (`handleHeatState()`), using the same `heatingMin`/`heatingMax` hysteresis described above. The intended weather/time-of-year AUTO logic is a future enhancement.

> **Why AUTO used to overheat (issue #178):** previously the AUTO case in `evaluateChanges()` was an empty stub (`// this code will be added in the future…`) and returned without touching the relays. So if heat was already running — e.g. the zone was in HEAT and the mode was switched to AUTO — nothing ever evaluated the setpoint, the heat stayed on, `currentHeatingCoolingState` stayed `HEAT`, and the room kept climbing well beyond the target. This was a structural bug, not an isolated glitch. Delegating AUTO to the heating cycle fixed it: switching to AUTO now re-runs the hysteresis and turns the heat off once `heatingMax` is reached.

## HTTP endpoints

The legacy plain HTTP listener exposes per-instance routes (for example, `/<instance>/...`):

- `GET /<instance>/` — thermostat state plus `errorStatus` (`null` when healthy).
- `GET /<instance>/error-status` — fault reason/time, last accepted sample and its age, requested OFF pins, broker publish failures, and last MQTT-reported relay states (`ON`, `OFF`, or `UNKNOWN`).
- `GET /<instance>/current-temperature` — returns the calculated heat-index value, not raw dry-bulb temperature.
- `GET /<instance>/current-relative-humidity`
- `GET` and `POST /<instance>/target-temperature`; POST body is `{"value": <number>}`.
- `GET` and `POST /<instance>/target-state`; POST body is `{"value": <mode>}` where modes are `OFF=0`, `HEAT=1`, `COOL=2`, `AUTO=3`.
- `GET /<instance>/current-state`.

The Fastify server currently registers only the valves controller under `/test/valves` in development or `/v1/valves` by default in production. Other controller files and plugin code exist but are not registered by `src/services/api/index.ts`. The valves routes are incomplete and should not be treated as a working, supported interface.

Neither listener implements authentication. Fastify binds to all interfaces; the legacy listener may also bind to all interfaces depending on configuration. CORS is not access control. Restrict these ports to a trusted network and add authentication before connecting clients outside the host/LAN.

## Arduino sketches: known state

These are historical experiments, not release firmware:

- `sensor/senors.ino` is an old DHT22-over-MQTT example with hard-coded network credentials and unfinished/mismatched deep-sleep code (including an undefined wake-up value and ESP-family-specific calls).
- `sensor/sensor_w_ota_mdns.ino` is actually an ESP8266 MQTT light/OTA example, not a temperature sensor. It contains a stray token in the MQTT callback, resets/formats persistent Wi-Fi settings during startup, and uses a fixed OTA password.
- `relais-outlet/relais-outlet.ino` is an unauthenticated HTTP relay experiment; its current source has a missing semicolon and hard-coded Wi-Fi credentials.
- `relais-outlet/webserver http code` is only a fragment, not a standalone sketch.

Do not flash these sketches to equipment without first removing secrets, fixing and compiling for the exact board/libraries, checking relay polarity and boot defaults, and testing with the heater disconnected.

## Important code limitations and recommended fixes

Highest priority:

1. **Credential handling.** Local/example credentials in source are not the production credentials; production secrets are managed separately. Do not copy deployment secrets into source, docs, logs, or this repository.
2. **Fail-safe sensor/relay behavior (implemented in source).** MQTT input is parsed and range/timestamp checked; automatic control is inhibited until a fresh valid sample arrives and a 15-minute watchdog timeout shuts down this zone's thermostat-controlled HVAC outputs. It reports error status at `/<instance>/error-status`. OFF commands are retried at most three times only after broker publish failures. QoS 1 confirms broker receipt, not physical actuation; status remains MQTT-reported/unknown because the relay controller has no command acknowledgement.
3. **Comfort control uses apparent temperature.** `evaluateChanges()` continues to use `HeatIndex` as the comfort/control value, as intended for this installation. Raw room temperature is validated for sensor safety and exposed separately; it does not replace the heat-index target.
4. **Deterministic startup/configuration (implemented).** `Platform.create()` awaits config validation, optional database initialization, thermostat startup, and both listeners; malformed config fails before clients/listeners are opened. Version-2 config is backed up and atomically migrated. Shutdown handles SIGINT/SIGTERM and closes listeners, MQTT clients, timers, and database resources.
5. **Validate the HTTP API.** Reject missing/unknown instances and malformed/out-of-range values with 4xx responses. Add authentication and network binding controls. Several API handlers assume undefined platform/thermostat properties; the Fastify reply helper plugin is not registered, and only the valves controller is currently attached.

Further improvements:

- The service awaits QoS 1 broker publish callbacks and serializes relay transitions, but cannot verify physical actuation. A separate device-side acknowledgement protocol is still needed if hardware confirmation becomes available. The Arduino, not this service, owns the shared heating element.
- Catch malformed MQTT JSON and sensor/API errors; validate finite temperature/humidity values, timestamps, and payload schema. Detect stale, duplicated, or out-of-order samples.
- Fix history handling: `Date` object identity is used for equality, persisted history is not loaded on startup, API timestamp parsing is inconsistent, and min/max over an empty window yields infinities. Use parsed epoch timestamps, bounded storage, and tests around empty windows/restarts.
- Extend automated tests to cover full thermostat/HTTP fault integration, hysteresis boundaries, and device-status behavior. `npm test` currently covers payload validation, stale watchdog logic, relay plans, and broker publish failures. Add a supported TypeScript/Fastify version combination; `tsconfig` uses TypeScript 4.9 while installed Fastify 5 declarations require newer syntax, so `npx tsc --noEmit` currently fails in dependency declarations. The esbuild bundle can still build.
- Remove unused/obsolete dependencies and unfinished files only after checking deployment use. In particular, `express`, `pino`, `@logtail/pino`, and the MSSQL plugin are not part of the active startup path; the MSSQL plugin imports `mssql`, which is not declared in `package.json`.
- Add health/readiness reporting, structured logs without secrets, bounded/rotated CSV logs, and explicit deployment/service-manager instructions.

## Living-comfort ideas

These are measured-control improvements, not a recommendation to raise/lower setpoints without household feedback:

- Use a calibrated temperature sensor in each occupied room, mounted away from direct sun, exterior walls, supply vents, kitchens, and electronics. Compare sensors periodically against a trusted reference.
- Give rooms independent targets and occupancy/time schedules. For slow radiant or underfloor heating, learn each room's warm-up/coast-down time and use gentle preheating rather than large, abrupt setbacks; tune based on comfort and energy measurements.
- Log room temperature, relative humidity, CO2, setpoint, occupancy, outdoor temperature, and relay state on one time base. Use CO2 as a ventilation indicator (not as a direct heating signal) and provide clear alerts when air quality or sensor freshness is poor.
- Use humidity/dew point separately from temperature. For cooling, prevent condensation and avoid over-cooling; for ventilation, prefer outdoor-air conditions that improve indoor humidity/temperature rather than blindly opening windows.
- Account for solar gains, drafts, cold surfaces, and vertical temperature stratification. If complaints persist despite a reasonable air temperature, measure operative/radiant temperature and air movement, not just room-air temperature.
- Optimize comfort with occupant feedback and trends: track when rooms feel too warm/cool, occupancy, and energy use; then adjust schedules, sensor placement, balancing, and hysteresis. Keep mechanical safety limits independent of software comfort logic.

The old room heat-loss notes in the original README are unverified drafts; have building heat loss and emitter capacity checked against actual room dimensions, insulation, ventilation, and design outdoor temperature before using them to size or control equipment.
