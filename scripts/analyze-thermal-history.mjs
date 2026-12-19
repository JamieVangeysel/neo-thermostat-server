/**
 * Offline thermal history analysis CLI.
 *
 * Streams the CSV export and reports, per phase, when heat actually lands after
 * a switch-on and when the room finally turns down after a switch-off. This is
 * the replacement for the two POC demos (`preheat:poc`, `thermal:phase-poc`)
 * whose batch implementations were retired in favour of the streaming
 * accumulator the thermostat itself uses.
 *
 * Usage:
 *   npm run thermal:analyze -- --csv ./data-log.csv [--days 30] [--out report.json]
 */
import { readFile, writeFile } from 'node:fs/promises'
import { analyzeThermostatCsvFile } from '../src/services/thermal-response-stream.ts'

function parseArgs(argv) {
  const args = { csv: './data-log.csv', days: 30, out: null }
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index]
    if (value === '--csv') args.csv = argv[++index]
    else if (value === '--days') args.days = Number(argv[++index])
    else if (value === '--out') args.out = argv[++index]
  }
  if (!Number.isFinite(args.days) || args.days < 1) throw new Error('--days must be a positive number')
  return args
}

function summarize(report) {
  const lines = []
  for (const bucket of report.bands) {
    for (const kind of ['HEAT_ON', 'HEAT_OFF']) {
      const entry = bucket.byTransition?.[kind]
      if (!entry || !entry.confirmedCases) continue
      lines.push(`${bucket.label} ${kind}: n=${entry.confirmedCases}` +
        ` heatLandingMedian=${entry.responseLagMedianCensoredOnly?.toFixed(1)}m` +
        ` p90=${entry.responseLagP90CensoredOnly?.toFixed(1)}m` +
        ` extremeDriftMedian=${entry.extremeDriftMedian?.toFixed(2)}°C` +
        ` adverseP90=${entry.adverseDriftP90?.toFixed(2)}°C` +
        ` censored=${entry.censoredCases}`)
    }
  }
  return lines
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const cutoffMs = Date.now() - args.days * 24 * 60 * 60 * 1000
  const report = await analyzeThermostatCsvFile(args.csv, { historyWindowCutoffMs: cutoffMs })
  console.log(`history: ${report.historyStartAt ?? 'n/a'} .. ${report.historyEndAt ?? 'n/a'} (${report.sampleCount} samples)`)
  for (const line of summarize(report)) console.log(line)
  if (args.out) {
    await writeFile(args.out, JSON.stringify(report, null, 2))
    console.log(`full report written to ${args.out}`)
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
