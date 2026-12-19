# Predictive preheat estimator

## Status

**Wired into the control path** under [issue #208](https://github.com/JamieVangeysel/neo-thermostat-server/issues/208). The estimator itself (`src/services/preheat-estimator.ts`) stays a pure function; the thermostat (`src/services/thermostat.ts`) feeds it the last `historyWindowDays` (default 14) of its own CSV data log — re-read every `refreshEveryMinutes` (default 15) and on each forecast update — and applies the result at exactly one point: the heat-ON request gate in `handleHeatState()`, via `resolvePreheatTrigger()`.

The applied trigger can only move UP: never below the existing `thresholds.heatingMin`, never at/above the target, and the estimate contributes only when `ready`. Disabled (config absent or `enabled: false`), history missing, weather unavailable, or estimate not ready ⇒ byte-for-byte the original threshold behavior. The live decision is published in the shadow transcript's `preheat` block on the thermostat status topic (`activeSource`, `activeTriggerC`, lead/rates) and logged at info level whenever heat is requested early.

Enablement config (per instance):

```json
{
  "name": "living-room",
  "preheat": {
    "enabled": true,
    "historyWindowDays": 14,
    "refreshEveryMinutes": 15,
    "maxAdvanceC": 0.6,
    "maxLeadMinutes": 120,
    "outdoorMatchRangeC": 5
  }
}
```

All keys optional; validated at startup with the bounds in `IPreheatConfig`.

This file previously described the estimator as an offline, read-only POC that must "never" reach control. That gate was superseded by issue #208 and the review on PR #210 (2026-12): shadow-only visibility was rejected as insufficient; the estimate must reach a control decision. The original POC module (`preheat-poc.ts`) and its demo script were retired in the refactor; the algorithm, its caveats, and its tests carried over. For the phase-by-phase analysis the live thermostat uses, see [`thermal-response.md`](thermal-response.md).

## Model

- Uses `heat-index` as the indoor comfort/control value, not the CSV's raw `temperature` column.
- Treats logged `state=0` as heat OFF and `state=1` as heat ON, and includes only rows with `target-state=1` (HEAT demand); other target modes and COOL state rows are ignored.
- Splits the history into continuous state periods (minimum 30 minutes; gaps over 60 minutes split periods), then estimates heat-index slopes with linear regression.
- Uses median cooling slopes from OFF periods and median recovery slopes from HEAT periods within 5°C of the current outdoor temperature.
- Calculates response lead as `(target HeatIndex - existing lower threshold) / observed heat-up rate`, capped at 120 minutes.
- Raises the trigger by `min(0.6°C, cooling rate × response lead)`, capped at the target. If suitable ON and OFF periods are missing, the estimate is `ready: false` and its trigger equals the baseline — consumers must treat not-ready as "behave as before".

The baseline lower trigger comes from `src/services/temperature-thresholds.ts`, the same module `Thermostat.thresholds` uses (`target - 0.275°C` with the current 1.1°C cycle delta). The estimator advances that shared value rather than mirroring the formula, and `tests/temperature-thresholds.test.mjs` guards against drift. The caps (0.6°C advance, 120-minute lead, 5°C outdoor match) are prototype defaults, not calibrated settings.

## Synthetic demonstration

The fixture (`tests/fixtures/preheat-synthetic.*`) is fabricated: outside `-5°C`, OFF cooling `0.30°C/hour`, HEAT recovery `0.45°C/hour`, target HeatIndex `20°C`, current HeatIndex `19.80°C`. It estimates a 37-minute recovery lead and suggests `19.91°C` instead of the baseline `19.725°C`; the baseline would wait, while the estimator says request heat now. This demonstrates the arithmetic, not expected performance in the home.

For historical CSV analysis, the streaming phase analyzer (`npm run thermal:analyze -- --csv /absolute/path/to/data-log.csv [--days N] [--out report.json]`) reports the same rates per phase band that the estimator consumes.

## Data caveats before trusting an estimate

The existing app writes `state` from its thermostat heating state after a broker publish; it is not independent proof that the circulation pump physically ran. If the offered log has a separate pump feedback column, the parser should use that instead. The app also writes outside temperature as `0` when no forecast is available, which is indistinguishable from a genuine 0°C reading in the current CSV format. Inspect these fields and data gaps before interpreting rates.

## Caveats now that it reaches control (#208)

The January/February log review (see [`thermal-response.md`](thermal-response.md)) measured a median ~10-minute heat-on landing lag in freezing weather but a long tail of ~7.4 hours, and OFF-phase coast up to ~0.85°C over ~88 minutes. The estimator's caps (max advance 0.6°C, max lead 120 minutes) bound how early heat can start relative to the baseline trigger; they do not and cannot promise a specific comfort outcome, because delivered heat — not requested heat — is what the log records. The #208 enablement keeps a safety net by design: the estimator may only advance a request that would otherwise wait (`shouldRequestHeat` ⊃ `baselineWouldRequestHeat`), never delay or prevent a baseline ON, and never touches the OFF threshold.
