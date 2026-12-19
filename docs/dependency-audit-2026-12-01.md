# Dependency Security Audit — neo-thermostat-server

Date: 2026-11-30 · Repo: `JamieVangeysel/neo-thermostat-server` (master @ 265a885) · Runtime: Node.js (audit on v26, prod targets 22)
Scope: trusted LAN, single-user home-automation thermostat, no public exposure intended. MongoDB optional (on only if config has `mongoDB.url`).

## Executive summary

`npm audit --omit=dev` and full `npm audit` both report **0 known vulnerabilities** in the npm advisory feed. Manual CVE research adds a few items the feed has not yet reflected (all affecting `mqtt` and the MongoDB driver). **No vulnerability is remotely reachable by an unauthenticated attacker from the internet** — every finding here requires either (a) a malicious/misbehaving broker or an on-path actor on your own LAN/loopback, or (b) a dev/build-time component that never ships in `index.min.js`.

The larger hygiene issues are **four unused runtime dependencies** (`express`, `pino`, `@logtail/pino`, `cross-fetch`), an **EOL MongoDB driver**, and an **old but still vulnerable `mqtt`** (upgrade past 5.15.2).

### Re-check — 2026-12-02 (`master` @ `d243b2b`)

- ✅ `mqtt` bumped to `^5.16.0` (merged PR #196) — all five MQTT.js advisories closed.
- ✅ `mongodb` removed from the tree entirely (code + dependency, merged PR #200) — the EOL 3.x driver and its SRV CVE are gone.
- ❌ Still present: unused runtime deps `express`, `pino`, `@logtail/pino`, `cross-fetch` (tracked by issue #193).
- Recommendation 3 (MongoDB) is now moot; recommendations 1 and 5 are done; recommendation 2 remains open.

## Audit results

- `npm audit --omit=dev` → **0 vulnerabilities**
- `npm audit` (full) → **0 vulnerabilities**
- Installed versions (`npm ls --depth=0`) shown per line in the table.

## Runtime dependencies (shipped in `index.min.js`)

| Package | Installed | Latest | Used? | Known CVEs / advisories (severity) | Exploitable here? | Fix |
|---|---|---|---|---|---|---|
| fastify | 5.12.8 | 5.12.8 | ✅ yes | none known | n/a | none — current |
| @fastify/cors | 11.1.0 | 11.4.3 | ✅ yes | none known | n/a | none required |
| fastify-plugin | 5.0.1 | 6.0.1 | ✅ yes | none known | n/a | none required |
| **mongodb (driver)** | **3.7.4** | 7.9.1 | ✅ yes | **CVE-2026-126837** SRV-target host escape (affects 3.3.3–<7.8.0). No fixed version for 3.x (line upstream **EOL/unmaintained**). | **Low.** Only matters if you use `mongodb+srv://` (SRV host discovery) — driver is on 3.x EOL line, cold border on GitHub as "legacy, no longer maintained". No 3.x security fix path exists. Also only exercised when `mongoDB.url` is configured (feature is optional and off by default). | **Upgrade** to `mongodb@4.x` (minimal API change, needs Node ≥12.9) or **6.x**, when convenient. Otherwise **accept-risk** given LAN + optional feature + typical `mongodb://` endpoint. |
| **mqtt** | **5.14.0** | 5.17.0 | ✅ yes | **GHSA-8phv-jwjm-93rr** duplicate-CONNACK session corruption (Med 6.4, affects ≤5.15.2, *all* MQTT versions); **GHSA-gfxc-3w7m-8ch4** CONNACK property pollution → permanent DoS (High 8.6, MQTT5-only); **GHSA-fwrw-4mhv-wxvm** unsolicited AUTH → process crash (High 7.5, MQTT5-only); prior **GHSA-rj8f-4655-cgg2** (SUBACK) / **GHSA-5vmf-27rw-vgmp** (topic alias). All fixed in **5.16.0**. | **Low-to-Moderate.** All require a **malicious or misbehaving broker** or an on-path actor injecting packets into the TCP stream. Your MQTT clients (`relais.ts`, `thermostat.ts`) connect with **default options → MQTT 3.1.1 (protocol v4)**, so the MQTT5-only issues (pollution, AUTH crash) do **not** apply; the duplicate-CONNACK issue applies to 3.1.1 too but still needs a hostile broker. If your broker is trusted and on the same LAN, exposure is minimal; a compromised/rogue sensor or off-LAN `mqtt://` hop would change that. | **Upgrade to `mqtt@^5.16.0`** (latest 5.17.0). Low effort, removes all five advisories. |
| express | 4.22.3 | 5.3.0 | ❌ **unused** | CVE-2024-29041 (open redirect, fixed 4.19.2), CVE-2024-43796 (XSS redirect, fixed 4.20.0), CVE-2024-45296 / CVE-2024-52798 (path-to-regexp ReDoS, fixed 4.20.0/4.21.2), CVE-2024-51999 (prototype pollution, fixed 4.22.0). Installed 4.22.3 is **past all fixes**. | **No** — never imported in `src/`/`scripts/` (grep confirms zero references). Dead weight. | **Remove** from `dependencies`. |
| pino | 9.9.0 | 10.4.0 | ❌ **unused** | none significant | **No** — app uses its own `Logger` class (`services/logging/logger.ts`), pino never imported. | **Remove**. |
| @logtail/pino | 0.5.5 | 0.6.1 | ❌ **unused** | (transport for the above) | **No** — never imported. | **Remove**. |
| cross-fetch | 3.2.0 | 4.1.0 | ❌ **unused** | none | **No** — never imported. | **Remove**. |

## Dev dependencies (never shipped; build/test only)

| Package | Installed | Latest | Notes / risk | Fix |
|---|---|---|---|---|
| esbuild | 0.25.8 | 0.28.2 | GHSA-67mh-4wv8-2f99 (dev-server CORS → source theft, Med 5.3) **fixed in 0.25.0** — installed 0.25.8 is safe. Only mentioned for completeness; you use esbuild as a bundler, not as a dev server. | none |
| typescript | 4.9.5 | 7.0.2 | **EOL line** (4.9 predates TS 5.0). Dev-only. | bump to a supported TS (5.x/6.x) when convenient |
| tslint | 6.1.3 | — (deprecated) | **Abandoned** project (superseded by ESLint + typescript-eslint, 2019). No security patching. Dev-only. | replace or remove |
| @types/node | 14.18.63 | 26.6.11 | **Stale vs runtime**: types target Node 14 (EOL) while the app runs Node 22+. Dev-only; can mask types for newer APIs but not a runtime risk. | bump to `@types/node@^22` to match runtime |
| @types/typescript | 2.0.0 | — | This is an empty stub; the real types ship inside `typescript` itself. Appears to be a typo. Harnessless. | remove |
| @types/express | 4.17.23 | — | Types for `express`, which is unused. | remove |
| @types/mongodb | 3.6.20 | 3.6.20 (type-only) | Types for the 3.x driver you use. Fine. | keep alongside driver upgrade |

## Verdict / recommended actions (priority order)

1. **`npm i mqtt@^5.16.0`** — closes all five MQTT.js advisories; only substantive "real" fix needed. (Risks: needs MQTT broker; a current 3.1.1 session is fine.)
2. **Remove unused runtime deps** `express`, `pino`, `@logtail/pino`, `cross-fetch`, plus dev stubs `@types/express` and `@types/typescript`. Shrinks attack surface and bundle to near-zero. Confirm nothing in `scripts/` or `tests/` imports them first (grep shows none).
3. **MongoDB driver** — optional feature, EOL 3.x line, CVE-2026-126837 only if using SRV. Upgrade to 4.x/6.x when convenient; otherwise explicitly **accept-risk** (LAN + off by default). If you ever use `mongodb+srv://`, upgrade before that.
4. **Dev hygiene** (no runtime impact): bump `@types/node` to match Node 22, move off `tslint`→ESLint, retire TypeScript 4.9 when building elsewhere permits.
5. **No HTTP/API dependency** is exposed to an unauthenticated remote attacker: Fastify is current, CORS is fine, and Express (the historical CVE cluster) is present but unused and will be removed.

## Notes / assumptions

- "Exploitable?" is judged for this specific deployment: trusted LAN, single user, trusted MQTT broker, MongoDB off by default, no public internet exposure. Any of those assumptions changing (e.g. broker reachable off-LAN, or MongoDB enabled with `+srv`) would raise the risk of the listed items.
- The `mqtt` and MongoDB advisories post-date the npm advisory feed snapshot `npm audit` uses, which is why they did not appear in `npm audit`; they are confirmed against the vendor GitHub advisories.
- MQTT references/topics in `config-service.ts` and `mqtt-topic-compat.ts` are configuration strings, not library imports — correctly excluded.