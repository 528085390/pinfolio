import { shanghaiDay as at } from './shanghai-day.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { daysLeft } from '../../server/dates.js'


test('daysLeft：今天 = 0', () => {
  assert.equal(daysLeft(at(0)), 0)
})

test('daysLeft：明天 = 1，昨天 = -1', () => {
  assert.equal(daysLeft(at(1)), 1)
  assert.equal(daysLeft(at(-1)), -1)
})

test('daysLeft：30 天后', () => {
  assert.equal(daysLeft(at(30)), 30)
})

test('daysLeft：解析不了给 null', () => {
  assert.equal(daysLeft('2026-13-45'), null)
  assert.equal(daysLeft('不是日期'), null)
})
