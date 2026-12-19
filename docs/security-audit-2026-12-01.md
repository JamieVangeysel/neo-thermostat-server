# Security Audit — neo-thermostat-server

- **Date:** 2026-11-30 (CET) · **Auditor:** Hermes Agent — static review + live attack simulations
- **Code:** `master` @ `265a885` (post PR #184), clean tree · test runtime Node v26.12.1 (prod target: Node 22)
- **Scope:** all of `src/` (25 source files), `scripts/`, `tests/`; both network attack surfaces (raw node HTTP listener on `port`, Fastify API on `port+1`), all MQTT client paths, config/state file handling, dependency tree
- **Method:** line-by-line static review; 20 live attack simulations (T1–T20) against a running instance; 2 mocked-dependency crash simulations; dependency CVE audit (see `docs/dependency-audit-2026-12-01.md`)

## Executive summary

The app is well-built in the places that protect the **physical plant**: the MQTT command path is strictly validated, sensor payloads are validated with range/staleness guards, and sensor faults trigger a throttled relay shutdown. The weaknesses are all in the **HTTP control surface and process-level robustness**, and two of them were reproduced live:

| # | Finding | Severity | Status |
|---|---------|----------|--------|
| F1 | No authentication on actuator HTTP endpoints + **zero input validation** on `POST /target-temperature` / `/target-state` | **Critical** (physical safety) | reproduced live (T6–T9) |
| F2 | Unauthenticated **process crash** via `GET /unknown-instance/<route>` — no null-check on `getThermostat()` in 5 GET routes | **High** (remote DoS) | reproduced live ×2 (T3, T19) |
| F3 | OpenWeatherMap error JSON (bad key / rate-limit) → unhandled rejection → **process crash** every 5 min | **High** | reproduced live (sim A) |
| F4 | `state.json` loaded **without any validation** — bypasses the 5..40 °C / 0..3 enum checks that `config.json` gets | **High** (integrity) | reproduced live (T16/T17) |
| F5 | No request-body size limit, no rate limiting, no request timeouts on the HTTP listener | Medium (DoS) | static |
| F6 | Fastify API (port+1) **completely broken**: reply decorators never registered, `this.getThermostat` undefined, `WaterValveOn` property does not exist; 500 bodies leak minified internals | Medium (functional + info leak) | reproduced live (T12/T13) |
| F7 | No `uncaughtException` / `unhandledRejection` handlers — any unhandled error silently kills the plant controller | Medium | static (F2/F3 prove it) |
| F8 | Dead code: 4 unused runtime deps, 6+ dead modules, one of which (`mssql.ts`) imports a package that is not even installed | Low (hygiene) | static |
| F9 | Dependency CVEs: `mqtt@5.14.0` (5 advisories, fixed in 5.16.0), `mongodb@3.7.4` driver EOL (SRV CVE), unused `express` | Low–Medium | see `docs/dependency-audit-2026-12-01.md` |

A malicious (or simply clumsy) client on the LAN can today: crash the whole server with one GET request (F2), force the heater to run unstoppably by posting `9999` as target temperature (F1), and leave that unsafe setpoint **persisted across restarts** via a tampered `state.json` (F4).

> **2026-12-02:** most of this was fixed while this PR waited for review — see the re-check below. Residual: **F1 POST validation (#185)**, F8 unused deps (#193), F10 hygiene (#194).

---

## Re-check — 2026-12-02 (requested on this PR: "recheck the current state")

Every finding was re-verified against current `master` @ `d243b2b`. The detailed findings above are left untouched as the audit snapshot of `265a885`. Seven findings are fixed by merged hardening PRs (#196, #197, #200–#205); three remain open or partially open.

| # | Finding | State on `master` @ `d243b2b` | Issue |
|---|---------|-------------------------------|-------|
| F1 | HTTP actuator auth + input validation | ⚠️ **Partially fixed.** Null-guards on GET and POST instance routes (PR #201 + review fix `525f905`); 1 MB body cap, connection timeouts (PR #197). **Still open: `applyBodyCappedPost` assigns the parsed POST `value` straight to `thermostat.TargetTemperature` / `TargetHeatingCoolingState` (`http-listener.ts` ≈ L187/L233) with no type/range/enum check — `9999` and `"abc"` still get accepted; the attack simulations T6/T7 remain reproducible.** No auth added — deliberate scope decision documented in the listener header. | #185 **open** |
| F2 | GET crash on unknown instance | ✅ Fixed — every instance route answers `404 {"error":"thermostat instance not found"}`; router wrapped in try/catch (PR #201, `da936ce`). | #186 closed |
| F3 | OWM error JSON crashes process | ✅ Fixed — `resp.ok` guard in `weather-info.ts` (PR #204). | #189 closed |
| F4 | `state.json` loaded unvalidated | ✅ Fixed — `state-validation.ts` + `validateFileState()`; an invalid file is backed up and re-seeded from config defaults (PR #202). | #187 closed |
| F5 | Unbounded body / no rate limit / no timeouts | ✅ Largely fixed — `MAX_BODY_BYTES` 1 MB, sliding-window per-IP counter, timeouts (PR #197). Rate limiting is intentionally **measurement-only** (logs); enforcing is a future decision. | #190 closed |
| F6 | Fastify API broken end-to-end | ✅ Fixed — the previously-never-registered reply-decorator plugin is registered and the valves API works (PR #205; code comment references this finding). | #191 closed |
| F7 | No process-level crash guards | ✅ Fixed — `uncaughtException` / `unhandledRejection` handlers with bounded shutdown (PR #203). | #188 closed |
| F8 | Dead code + unused dependencies | ⚠️ Partially fixed — MongoDB code + dependency removed (PR #200). **Still open: `express`, `pino`, `@logtail/pino`, `cross-fetch` remain in `dependencies`.** Update: `preheat-poc.ts` is no longer dead code — PR #210 wires it into the shadow transcript. | #193 **open** |
| F9 | Dependency CVEs | ✅ Fixed — `mqtt@^5.16.0` closes all five MQTT.js advisories (PR #196); the EOL `mongodb` driver is gone entirely (PR #200). | #192, #199 closed |
| F10 | Hygiene items | ⚠️ Still open — 404 body missing a space (`'Route ' + req.url + 'not found!'`, `http-listener.ts` L261); `set TargetTemperature` still fires `this.evaluateChanges().then()` without a `.catch` (`thermostat.ts` L988); instance names are checked non-empty but not charset-validated. | #194 **open** |

**Net residual risk:** the one Critical item — F1's unvalidated POST setpoint writes (#185) — is still live and remains the top of the hardening queue; the crash class (F2), persistence class (F4), robustness class (F3/F7), and dependency class (F9) are closed.

**Discovered during this re-check (filed as issue #211, not part of the original F1–F10):** `package-lock.json` is out of sync with `package.json` (`@types/node` lock 14.x vs required ^22; `undici-types` missing), so `npm ci` fails on fresh clones and clean-checkout test runs collapse into misleading `Cannot find package 'fastify'` failures. The fix is a lock resync only; with deps installed, `master` @ `d243b2b` tests 101/101 green.

---

## Detailed findings

### F1 — No auth + zero input validation on HTTP actuator endpoints  [CRITICAL]

`src/services/http-listener.ts` binds a plain `node:http` server on `config.hostname:config.port` (default `0.0.0.0:8080`) with **no authentication, no token, no origin check**. Any host on the LAN (or any host if the port is forwarded) can:

- `POST /default/target-temperature` with `{"value": ...}` — the value is taken straight out of the JSON body and assigned:
  ```ts
  const { value } = JSON.parse(body)
  this.getThermostat(instance).TargetTemperature = value   // line 100
  ```
  There is **no type check, no range check, no enum check**. The `TargetTemperature` setter (`thermostat.ts:987`) does `this.state.targetTemperature = value; this.evaluateChanges().then()` with zero guards.
- `POST /default/target-state` with `{"value": ...}` — same, no validation (`thermostat.ts:1000`).

The MQTT inbound path is **strict** (`mqtt-command.ts`: temp must be a finite number in **5..21 °C**, mode must be `OFF|HEAT|COOL|AUTO` or `0..3`, unknown keys rejected). So the two actuation surfaces are wildly inconsistent: a client that knows MQTT gets safety, a client that knows HTTP gets none.

**Live proof (T6–T9, against the real running bundle):**
```
POST /default/target-temperature {"value":9999}  -> {"success":true}  ; GET -> 9999
POST /default/target-temperature {"value":"abc"} -> {"success":true}  ; GET -> "abc"
POST /default/target-temperature {"value":null}  -> {"success":true}  ; GET -> null
POST /default/target-state     {"value":99}      -> {"success":true}  ; GET -> 99
```

**Physical impact.** `thresholds` (thermostat.ts:816-817) are computed as `heatingMax = target + 0.55 − 0.1375 ≈ target + 0.41`, `heatingMin = target − 0.55 + 0.275 ≈ target − 0.28`. With `target = 9999`, `heatingMax ≈ 9999.4` and the heat loop in `handleHeatState` only turns the heater **off** when `currentTemp >= heatingMax` — i.e. it never will. So a single unauthenticated POST can drive the heating relay on indefinitely and make the system unable to self-turn-off. `value: "abc"` / `null` produce `NaN` thresholds and silently break all comparisons. The MQTT 5..21 guard does **not** apply to this path.

**Recommended fix.** Route HTTP writes through the **same** validated normalizer as MQTT: reuse `parseMqttCommand` (or extract its `validateTargetTemperature` + mode checks) and reject out-of-range / non-numeric values with `400`. Add an auth check (token / mTLS / IP allowlist) before any `POST`. This is the single highest-priority change.

### F2 — Unauthenticated process crash via unknown instance name  [HIGH]

Five GET routes in `http-listener.ts` dereference the lookup result **without a null check**:

| line | route | unguarded expression |
|---|---|---|
| 68 | `/current-temperature\|GET` | `this.getThermostat(instance).HeatIndex` |
| 76 | `/current-relative-humidity\|GET` | `...getThermostat(instance).CurrentRelativeHumidity` |
| 84 | `/target-temperature\|GET` | `...getThermostat(instance).TargetTemperature` |
| 120 | `/current-state\|GET` | `...getThermostat(instance).CurrentHeatingCoolingState` |
| 128 | `/target-state\|GET` | `...getThermostat(instance).TargetHeatingCoolingState` |

`getThermostat()` (`http-listener.ts:258`) returns `undefined` for any instance name that is not configured. The `TypeError` is thrown **synchronously inside the `http.createServer` request callback**, outside any `try/catch` → uncaught exception → **the whole process dies**. The `GET /` and `GET /error-status` routes *do* null-check (lines 38–43, 52–57), which shows the pattern was known — it just wasn't applied to the other routes.

**Live proof (reproduced twice):**
```
T3:  GET /unknown/current-temperature   -> connection closed (HTTP 000)
     process exit: "TypeError: Cannot read properties of undefined (reading 'HeatIndex')
     at Server.<anonymous> (index.min.js:4:15595)"  exit_code=1
T19: GET /unknown2/current-relative-humidity -> server died again
     "TypeError: ... (reading 'CurrentRelativeHumidity')"
```

One request from any LAN host takes the entire plant controller offline; with a systemd restart it becomes an availability loop, and while it's down no sensor fault-shutdown logic runs either.

**Fix.** Null-check every route (same as `/` and `/error-status`) and return 404; additionally wrap the whole switch in `try/catch` returning 500 JSON so no future route can crash the process.

### F3 — OpenWeatherMap error response crashes the process  [HIGH]

`weather-info.ts:60`: `fetch(url).then(r => r.json())` — **no `r.ok` / status check**. OpenWeatherMap returns JSON on errors too (`{"cod":401,"message":"Invalid API key..."}`, `{"cod":429,...}` for rate limits). That error object is emitted as a `forecast` event.

The handler in `thermostat.ts:122–133` is an **async EventEmitter listener** and touches the payload without a guard:
```ts
this.currentForecast = forecast                                    // line 132
... this.calculateHeatIndex(forecast.main.temp, forecast.main.humidity)  // line 133 — .main is undefined
```
→ `TypeError` inside the async listener → **unhandled promise rejection** → process exit (Node ≥15 default). `index.ts` registers no `unhandledRejection` handler. The weather poll runs every 300 s (`interval = setInterval(..., 300000)`), so a bad key or a sustained rate-limit turns the service into a **crash-every-5-minutes loop**. Even without the crash, the error object would flow into `data-log-*.csv` (`undefined` outside-temp column), the shadow transcript, and Mongo (`forecastHistory`).

**Live proof (simulation, mocked `fetch` returning a 401 JSON with the exact handler body from `thermostat.ts`):**
```
SIM A (OWM 401 JSON): TypeError: Cannot read properties of undefined (reading 'temp')  -> exit 1
SIM B (valid forecast, control): survived, heat index computed, exit 0
```

**Fix.** In `getForecastL` check `r.ok` and parse only 2xx; in `update()` treat a non-`forecast.main` payload as an error (log + skip, never emit/assign); and wrap the `on('forecast')` handler body in `try/catch` as a second layer.

### F4 — `state.json` is loaded without any validation  [HIGH]

`StateService.load()` (`state-service.ts:73`) merges the parsed file into defaults with a plain spread — no per-field validation:

```ts
this.state = { ...fileState, version: 3, instances: { ...this.state.instances, ...(fileState.instances ?? {}) } }
```

The rigorous checks (`targetTemperature` finite, `targetHeatingCoolingState` in 0..3, humidity 0..100) exist **only for `config.json`** (`validateConfig`, lines 210–228), not for `state.json`.

**Live proof (T16/T17).** I wrote a `state.json` containing `targetTemperature: 9999` and `targetHeatingCoolingState: 99`, restarted the server, and it booted fine; `GET /default/` returned exactly those values. A corrupt or tampered state file silently boots the system into a state the config validator would have rejected — e.g. target 9999 makes `heatingMax ≈ 9999.4`, so the heater can never auto-switch off. Combined with F1 (HTTP writes persist state on the next sensor-driven `evaluateChanges`), a bad value can become permanent.

**Fix.** Reuse `validateConfig`'s `thermostatState` checks on `StateService.load()`; on failure, log, back up the bad file (`.bak` pattern already exists for config migration), and re-seed from config defaults.

### F5 — HTTP listener: unbounded request body, no rate limit, no auth  [MEDIUM]

- `body += chunk.toString()` (`http-listener.ts:92,136`) accumulates without any size cap → a single multi-GB POST exhausts memory. (Live 30 MB test was not run — requires user approval — but the absence of a cap is unambiguous from the code.)
- No per-IP rate limiting; repeated `POST /target-temperature` triggers `evaluateChanges()` (logging, MQTT publishes, throttled state writes) each time.
- No authentication anywhere on this port, and it binds to `config.hostname` (default `0.0.0.0`), so the actuator surface is open to the whole LAN.

**Fix.** Cap body size (e.g. 64 KB → 413), add a simple in-memory per-IP rate limit, require an auth header for POST/PUT, and consider binding to the LAN interface deliberately rather than by default.

### F6 — Fastify API (port+1) is broken end-to-end and leaks internals  [MEDIUM]

All four valve routes fail at runtime:

1. `valvesController` calls `reply.success(...)` / `reply.error(...)`, but the `reply-decorator` plugin is **never registered** in `api/index.ts` (only `request-id`, `cors`, and the controller are registered) → `e.error is not a function` → Fastify default 500.
2. `handlePutValveActive` calls `this.getThermostat(...)`, but `getThermostat` is a module-level function, not a fastify decoration → `undefined` even if the decorator existed.
3. It then sets `thermostat.WaterValveOn = ...` — no such property exists on `Thermostat` (grep: zero hits), so even a "successful" call would be a silent no-op.

**Live proof (T12/T13):**
```
GET  /test/valves          -> 500 {"statusCode":500,...,"message":"e.error is not a function"}
PUT  /test/valves/1/active -> 500 {"statusCode":500,...,"message":"e.error is not a function"}
```
Note the route prefix is `test` in non-production (`api/index.ts:46`), so even the paths are environment-dependent. Beyond functionality, the default error handler leaks minified internals; a custom `setErrorHandler` returning a fixed envelope would close that.

**Fix.** Either register the `reply-decorator` plugin and make the controller use `platform` directly (fix `this.getThermostat`), or — since the dashboard work (the Angular dashboard issue) will rebuild this surface anyway — gate the valve routes until they are actually exercised. Add `fastify.setErrorHandler` returning a fixed JSON envelope in both cases.

### F7 — No process-level crash guards  [MEDIUM]

`index.ts` only handles `SIGINT`/`SIGTERM`. There is no `process.on('uncaughtException')` or `process.on('unhandledRejection')`. Both F2 and F3 demonstrated that an unhandled error simply terminates the process. For a device that owns a heating relay, the safer failure mode is: log → attempt controlled shutdown (publish relay OFF / `Platform.stop()`) → exit with non-zero so systemd restarts it. As-is, a crash is silent to the user except that the thermostat stops responding.

**Fix.** Add both handlers: on `uncaughtException`, log + `void platform.stop()` + `process.exitCode = 1`; on `unhandledRejection`, log the reason (and, after a grace period, escalate the same way).

### F8 — Dead code and unused dependencies  [LOW]

Dead modules in the bundle's source tree:
- `src/services/api/routes.js` + legacy controllers `controllers/status.js`, `thermostat.js`, `air.js` — Express-style, never registered (only `valvesController` is).
- `src/services/api/plugins/mssql.ts` — imports `mssql`, a package that is **not installed** (not in `package.json`); never registered, so it never loads, but it is a landmine for any future `require` or bundler change.
- `src/services/api/plugins/healthcheck.ts` — written but never registered.
- `src/services/logging/statistics.ts` — **0 bytes**, an empty placeholder.
- `src/services/comfort.ts`, `schedule.ts` — not imported by the runtime graph (used only by tests/docs so far).
- `preheat-poc.ts` / `thermal-response-poc.ts` — PoCs; `thermal-response-poc` types are type-only (erased at build), `preheat-poc` runs only via `scripts/preheat-poc-demo.mjs`.

Unused runtime dependencies (zero imports anywhere in `src/` or `scripts/`): `express`, `pino`, `@logtail/pino`, `cross-fetch`. Dev-only: `tslint` (abandoned project), `@types/typescript` (empty stub, likely a typo for `@types/...`), `@types/node@14` (EOL; runtime is Node 22+), `@types/express` (types for the unused express).

**Fix.** Delete the dead modules and unused deps; bump `@types/node` to `^22`. Smaller bundle, smaller attack surface, fewer maintenance traps.

### F9 — Dependency vulnerabilities  [LOW–MEDIUM]

Full detail in `docs/dependency-audit-2026-12-01.md`. Highlights:
- `npm audit` (runtime and full): **0** advisories in the npm feed.
- `mqtt@5.14.0` — five GitHub Security Advisories fixed in **5.16.0** (duplicate-CONNACK session corruption, Med 6.4, applies to 3.1.1; CONNACK property-pollution DoS, High 8.6, MQTT5-only; unsolicited AUTH crash, High 7.5, MQTT5-only; SUBACK + topic-alias issues). The app connects with default options → MQTT 3.1.1, so only the non-MQTT5 ones apply, and all require a **hostile/misbehaving broker or an on-path actor**. Upgrade to `mqtt@^5.16.0` to clear all five.
- `mongodb@3.7.4` driver — 3.x line is **EOL/unmaintained**; CVE-2026-126837 (SRV host escape) affects 3.3.3–<7.8.0 and only matters if `mongodb+srv://` is used. Persistence is off by default; either upgrade to 4.x/6.x or record an explicit risk acceptance.
- `express@4.22.3` — installed version is past all 2024 express CVEs, and it is unused anyway → remove.
- `fastify@5.12.8` — current, no advisories.

### F10 — Minor / hygiene findings

- **Setpoint changes not persisted while sensor is in fault.** `evaluateChanges()` early-returns when the sensor sample is stale, *before* the `finally` block that calls `persistRuntimeState()`. Observed live (T11): after posting 9999/`"abc"`/`null`/99 over HTTP, the in-memory state changed but `state.json` still held the old values. With a live sensor this window is small; during a fault it grows indefinitely.
- **`evaluateChanges().then()` without `.catch`** (`thermostat.ts:988`, `:1004`): a rejecting promise becomes an unhandled rejection (see F7). Currently unlikely because the inner try/catch + safe `persistRuntimeState` make rejection rare, but it is fragile.
- **`dbUrl` string-replace injection surface** (`database.ts:153-159`): `String.replace` with string patterns expands `$&`, `$'` etc. in the replacement value, so a `db`/`username`/`password` containing `$&` would mangle the connection URL; only the first occurrence is replaced. Low impact (config is locally trusted) but trivially avoidable (use `replaceAll` with a function, or `String.split/join`).
- **Instance names are not character-restricted** in `validateConfig` (only non-empty + unique). Names flow into `data-log-${instance_name}.csv` and state-file keys, so a config author could write CSVs to other paths. Trusted-input, low severity.
- **Error responses leak internals** — the raw HTTP listener echoes `JSON.stringify(err)` on POST failures (currently just `{}` for Error objects, so minor), and Fastify's default error handler echoes minified expressions (`e.error is not a function`). A fixed error envelope would normalize both.
- **Logging**: default level is `All`, and every MQTT message body is logged in full (`payload.toString()`) at debug. No log injection via URL was found (the route regex and Node's HTTP parser neutralize it; T14 probe confirmed the 404 path is safe), but full-payload debug logging to shared logs/journals is an information hygiene issue.
- **Weather API key in URL query string** (`weather-info.ts:60`): standard for OpenWeatherMap and HTTPS-protected, but it lands in debug logs of `getForecast` only when a query-based call is used (the `lat/lon` call does not log the key — fine as-is).

---

## What is done well (no action needed)

- **MQTT command path is the model for the HTTP path**: strict type + range checks (`5..21 °C`, mode `0..3` or enum name), unknown keys rejected, empty/malformed payloads rejected, validated by dedicated unit tests (`tests/mqtt-command.test.mjs`).
- **Sensor payload validation** (`handleSensorMessage`, `thermostat.ts`): temperature `-20..60 °C`, humidity `0..100 %`, finite checks, timestamp sanity (rejects future timestamps), `maxAgeMs` staleness (default 15 min), monotonic "did not advance" guard; legacy sensors without a timestamp are treated as fresh-on-receipt (the #184 fix).
- **Fail-safe on sensor fault**: auto relay OFF via QoS-1 broker-acked publish, throttled retry (3 attempts), and control inhibited while the sensor is stale; the Arduino owns the physical relay, so server death is fail-safe-ish at the relay level but not at the control level (see F7).
- **File hygiene**: `config.json` and `state.json` are written atomically (tmp + rename) with `0o600` permissions and a `.bak` backup on migration; config validation is thorough (timezone, strict topic strings, duplicate-instance/topic detection, schedule integrity, port range, target 5..40 °C).
- **Bounded in-memory growth**: temperature history capped at 1024, shadow response history at 10 000, pending response map at 128 — no unbounded accumulation.
- **Graceful shutdown verified live**: `SIGTERM` produces a complete `Platform.stop()` teardown sequence (verified in two separate runs).
- **Shadow transcript is advisory-only**: QoS-1 retained publish is best-effort, explicitly documented as "not authoritative", and `thermal-shadow.ts` is pure data plumbing with no control side effects.
- **No prototype-pollution or deserialization gadget surface** in the code paths I traced; the one place untrusted JSON reaches a spread (`state.json`, F4) is the exception and is called out.

## Simulation log (live, against the real esbuild bundle, 127.0.0.1)

| # | Test | Result |
|---|------|--------|
| T1 | `GET /default/current-temperature` | 200 `{"value":19.36...}` |
| T2 | `GET /default/` | 200 full state + errorStatus |
| T3 | `GET /unknown/current-temperature` | **PROCESS CRASH** — `TypeError ... (reading 'HeatIndex')`, exit 1 |
| T4 | post-crash liveness | server dead |
| T5 | baseline `GET /default/target-temperature` | 20 → clean |
| T6 | `POST /default/target-temperature {"value":9999}` | **accepted** `{"success":true}`; GET returns 9999 |
| T7 | `POST ... {"value":"abc"}` | **accepted**; GET returns `"abc"` |
| T8 | `POST ... {"value":null}` | **accepted**; GET returns `null` |
| T9 | `POST /default/target-state {"value":99}` | **accepted**; GET returns 99 |
| T10 | liveness after T5–T9 | alive |
| T11 | `state.json` on disk after T5–T9 | **unchanged** (corrupt values in memory only; persist skipped on sensor fault) |
| T12 | Fastify `GET /test/valves` (port+1) | **500** `{"message":"e.error is not a function"}` |
| T13 | Fastify `PUT /test/valves/1/active` | **500** same |
| T14 | log-injection probe (`%0a` in URL) | clean 404 `{"error":"thermostat instance not found"}` |
| T15 | unknown route | 404 `{"error":"Route /aaaa/bbbbbnot found!"}` (cosmetic missing space) |
| T16 | boot with `state.json` seeded `9999`/`99` | **loaded with zero validation**; GET returns 9999/99 |
| T17 | `GET /default/target-temperature` | 9999 |
| T18 | `GET /default/target-state` | 99 |
| T19 | `GET /unknown2/current-relative-humidity` | **PROCESS CRASH** — `(reading 'CurrentRelativeHumidity')`, exit 1 |
| T20 | post-crash liveness | dead |
| SIM A | OWM 401 error JSON → `on('forecast')` handler (mocked fetch) | **CRASH** `(reading 'temp')`, exit 1 |
| SIM B | valid OWM forecast, same harness | survived, heat index computed, exit 0 |
| — | 30 MB POST body (memory exhaustion) | **not run** — requires your approval; static evidence: no cap in `http-listener.ts:91–93,136` |

All three crash vectors were reproduced on **two independent server generations**, confirming they are deterministic, not flakes. Sensor-fault fail-safe observed working as designed (`SENSOR_MQTT_ERROR` → no relay commands) in every run.

---

## Hardening plan for tomorrow (prioritized)

**P0 — physical safety & availability (do first)**
1. **Guard all HTTP GET routes** in `http-listener.ts` (lines 68/76/84/120/128): `const t = this.getThermostat(instance); if (!t) → 404`, and wrap the whole switch in `try/catch` → 500 JSON. Fixes F2 (reproduced crash vector).
2. **Validate HTTP writes**: route `POST /target-temperature` and `/target-state` through the same checks as `mqtt-command.ts` (finite number, 5..21 °C — or a decided 5..40 to match config; enum 0..3). Return 400 on violation. Fixes F1.
3. **Validate `state.json` on load** in `StateService.load()` using the same thermostatState checks as `validateConfig`; on failure, back up to `state.json.bak` and re-seed defaults from config. Fixes F4.
4. **Process-level crash guards in `index.ts`**: `process.on('uncaughtException')` → log + `Platform.stop()` + exit 1; `process.on('unhandledRejection')` → log + same escalation. Fixes F7 and turns every remaining unknown crash into a controlled, restarted shutdown.

**P1 — external input hardening**
5. **Weather path**: check `r.ok` in `getForecastL`, guard `payload?.main` before emit, `try/catch` inside the `on('forecast')` handler. Fixes F3 (5-minute crash loop on bad key / rate-limit).
6. **HTTP listener limits**: cap request body (64 KB → 413), per-IP rate limit (429), idle-connection timeout. Addresses F5.
7. **Fastify API repair or removal**: register `reply-decorator` (or drop the decorator and use `reply.code(...).send(...)`), fix `this.getThermostat` to a proper platform lookup, remove the dead `WaterValveOn` write, and add `setErrorHandler` with a fixed envelope. Decided alongside the dashboard rebuild. Fixes F6.
8. **Authentication decision**: the whole control surface is open on the LAN. Minimal viable option: shared bearer token in config checked on both the node HTTP listener and the Fastify instance; document it. If "zero config" must hold (dashboard issue), at minimum bind deliberately and log a prominent warning when no auth is configured.

**P2 — dependency & dead-code cleanup**
9. `npm i mqtt@^5.16.0` (clears all 5 GHSA); plan mongodb driver 4.x/6.x or record risk acceptance; drop unused `express`, `pino`, `@logtail/pino`, `cross-fetch` (+ `@types/express`, `@types/typescript`); bump `@types/node` to `^22`.
10. Delete dead modules: `api/routes.js`, legacy `controllers/{status,thermostat,air}.js`, `api/plugins/mssql.ts` (imports uninstalled `mssql`), `logging/statistics.ts` (0 bytes); check `comfort.ts` / `schedule.ts` against docs/IMPLEMENTATION-ROADMAP before deleting (their 5..40 constants are referenced there).

**P3 — minor**
11. `evaluateChanges()` chains: add `.catch(log)`; persist setpoint changes even on the stale-sensor early return (or explicitly document the non-persistence).
12. `database.ts` dbUrl: replace string-`replace` with `split/join` or function-form `replaceAll` (kills `$&` expansion); restrict instance-name charset in `validateConfig` (`[A-Za-z0-9-_]`).
13. Cosmetic: `Route '<url>' not found` (missing space), log level to `Info` in production, stop logging full MQTT payloads at debug.

**Regression tests to add** (each reproduces a live sim above): GET on unknown instance → 404 not crash; out-of-range / non-numeric / null target POST → 400; state.json with 9999/99 → rejected + `.bak` + defaults; OWM error JSON → logged, no crash.
