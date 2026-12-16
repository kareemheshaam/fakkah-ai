import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const families = ['GPT', 'CLAUDE', 'DEEPSEEK', 'GLM', 'KIMI', 'GEMINI', 'GROK']

export function parseSnapshot(payload) {
  if (payload?.isValid !== true || payload.unit !== 'USD' ||
      typeof payload.remaining !== 'number' || !Number.isFinite(payload.remaining)) {
    throw new Error('Provider did not return valid USD credit')
  }
  const actual = payload.usage?.today?.actual_cost
  if (typeof actual !== 'number' || !Number.isFinite(actual) || actual < 0) {
    throw new Error('Provider did not return a valid daily usage cost')
  }
  return { remaining: payload.remaining, actual }
}

export function evaluateBudget(rows, floor, dailyCap) {
  if (rows.length !== families.length) throw new Error('Incomplete channel coverage')
  const lowest = Math.min(...rows.map((row) => row.remaining))
  const spend = rows.reduce((sum, row) => sum + row.actual, 0)
  return { creditLow: lowest < floor, dailySpendHigh: spend >= dailyCap }
}

async function main() {
  const [keyFile = '.sidrune_models_keys', floorInput = '5', capInput = '10'] = process.argv.slice(2)
  const floor = Number(floorInput)
  const dailyCap = Number(capInput)
  if (!Number.isFinite(floor) || floor <= 0 || !Number.isFinite(dailyCap) || dailyCap <= 0) {
    throw new Error('Expected positive credit floor and daily spend cap')
  }
  const bytes = await readFile(keyFile).catch(() => { throw new Error('Cannot read provider key file') })
  const raw = new TextDecoder(bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le' : 'utf-8').decode(bytes)
  const keys = new Map()
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*([A-Z]+)=(\S+)\s*$/.exec(line)
    if (!match || !families.includes(match[1])) continue
    if (keys.has(match[1])) throw new Error('Duplicate channel family')
    keys.set(match[1], match[2])
  }
  if (keys.size !== families.length || new Set(keys.values()).size !== keys.size) {
    throw new Error('Expected distinct keys for all seven Sidrune families')
  }
  const rows = await Promise.all(families.map(async (family) => {
    try {
      const res = await fetch('https://cn.sidrune.ai/v1/usage', {
        headers: { Authorization: `Bearer ${keys.get(family)}`, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      })
      if (!res.ok) throw new Error('Provider returned HTTP ' + res.status)
      return parseSnapshot(await res.json())
    } catch {
      // Never echo response bodies, addresses or credentials to logs.
      console.error(family + ': no valid credit/usage result')
      return null
    }
  }))
  const decision = evaluateBudget(rows.filter(Boolean), floor, dailyCap)
  console.log(JSON.stringify({ checked: rows.length, ...decision }))
  if (decision.creditLow || decision.dailySpendHigh) process.exitCode = 2
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
