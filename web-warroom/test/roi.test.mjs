import assert from 'node:assert/strict'
import test from 'node:test'
import { calculateRoi, mttrBreakdown, roiScenarios } from '../src/services/roi.ts'

test('section 6 commerce example saves 6 person-hours and nets ¥600 per month', () => {
  const { inputs } = roiScenarios[0]
  assert.deepEqual(calculateRoi(inputs), { monthlyHours: 6, annualHours: 72, monthlyNet: 600, benefitCostRatio: 3 })
  assert.deepEqual(roiScenarios.slice(1).map(({ inputs }) => calculateRoi(inputs).monthlyNet), [600, 6225])
})

test('unfunded and loss scenarios keep meaningful net benefit and cost ratios', () => {
  const { inputs } = roiScenarios[0]
  assert.deepEqual(calculateRoi({ ...inputs, monthlyCost: 0 }),
    { monthlyHours: 6, annualHours: 72, monthlyNet: 900, benefitCostRatio: null })
  assert.deepEqual(calculateRoi({ ...inputs, incidents: 0, manualMttr: 120 }),
    { monthlyHours: 0, annualHours: 0, monthlyNet: -300, benefitCostRatio: 0 })
  assert.equal(calculateRoi({ ...inputs, nightWatchMttr: 95 }).monthlyNet, 600)
})

test('the five stage durations add up to the entered elapsed MTTR for each workflow', () => {
  for (const { minutes, stages } of mttrBreakdown(72, 31.5)) {
    assert.equal(stages.length, 5)
    assert.ok(Math.abs(stages.reduce((sum, value) => sum + value, 0) - minutes) < 1e-9)
  }
})
