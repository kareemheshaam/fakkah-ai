import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evaluateBudget, parseSnapshot } from '../new-api-poc/manual/check-sidrune-budget.mjs'

const snapshot = (remaining, actual) => ({
  isValid: true, unit: 'USD', remaining, usage: { today: { actual_cost: actual } },
})
const channels = (remaining, actual) => Array.from({ length: 7 }, () => parseSnapshot(snapshot(remaining, actual)))

test('Sidrune budget checks shared credit without adding it seven times', () => {
  assert.deepEqual(evaluateBudget(channels(4, 0.1), 5, 10), { creditLow: true, dailySpendHigh: false })
  assert.deepEqual(evaluateBudget(channels(5, 2), 5, 14), { creditLow: false, dailySpendHigh: true })
  assert.deepEqual(evaluateBudget(channels(6, 1), 5, 10), { creditLow: false, dailySpendHigh: false })
})

test('Sidrune budget refuses missing, invalid, or unexpected usage data', () => {
  for (const bad of [null, { ...snapshot(5, 1), unit: 'CNY' }, snapshot(Infinity, 0), snapshot(5, 'unknown'), snapshot(5, -1)]) {
    assert.throws(() => parseSnapshot(bad))
  }
  assert.throws(() => evaluateBudget(channels(5, 0).slice(0, 6), 5, 10))
})
