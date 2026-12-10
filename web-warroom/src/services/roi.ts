export interface RoiInputs {
  incidents: number
  manualMttr: number
  nightWatchMttr: number
  hoursSaved: number
  hourlyCost: number
  monthlyCost: number
}

export const roiScenarios = [
  { id: 'commerce', name: '中小企业交易链路', inputs: { incidents: 12, manualMttr: 70, nightWatchMttr: 35, hoursSaved: .5, hourlyCost: 150, monthlyCost: 300 } },
  { id: 'education', name: '高校实训与科研实验室', inputs: { incidents: 20, manualMttr: 55, nightWatchMttr: 25, hoursSaved: .4, hourlyCost: 100, monthlyCost: 200 } },
  { id: 'enterprise', name: '政企高可用多链路试点', inputs: { incidents: 45, manualMttr: 100, nightWatchMttr: 45, hoursSaved: .75, hourlyCost: 220, monthlyCost: 1200 } },
] as const

export function calculateRoi({ incidents, hoursSaved, hourlyCost, monthlyCost }: RoiInputs) {
  const monthlyHours = incidents * hoursSaved
  const monthlyGross = monthlyHours * hourlyCost
  return {
    monthlyHours, annualHours: monthlyHours * 12, monthlyNet: monthlyGross - monthlyCost,
    benefitCostRatio: monthlyCost > 0 ? monthlyGross / monthlyCost : null,
  }
}

// §6 names the stages. These editable-total distributions are illustrative only.
export const mttrStages = ['取证', '归因', '审批等待', '执行', '验收']
export function mttrBreakdown(manual: number, nightWatch: number) {
  return [
    { title: '人工流程', minutes: manual, stages: [25, 30, 20, 15, 10].map((share) => manual * (share / 100)) },
    { title: 'NightWatch', minutes: nightWatch, stages: [15, 20, 30, 20, 15].map((share) => nightWatch * (share / 100)) },
  ]
}
