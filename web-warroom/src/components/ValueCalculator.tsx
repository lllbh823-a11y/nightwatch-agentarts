import { useState } from 'react'
import { calculateRoi, mttrBreakdown, mttrStages, roiScenarios } from '../services/roi.ts'
import type { RoiInputs } from '../services/roi.ts'
import { number, percent } from './shared.tsx'

const fields: [keyof RoiInputs, string, string][] = [
  ['incidents', '每月事故或演练次数', '1'], ['hoursSaved', '单次净节省人时', 'any'],
  ['hourlyCost', '综合工程成本（元/人时）', 'any'], ['monthlyCost', '每月增量模型、ECS 与维护成本（元）', 'any'],
  ['manualMttr', '人工 MTTR（分钟）', 'any'], ['nightWatchMttr', 'NightWatch MTTR（分钟）', 'any'],
]
const toDraft = (inputs: RoiInputs) => Object.fromEntries(fields.map(([key]) => [key, String(inputs[key])])) as Record<keyof RoiInputs, string>
const currency = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' })
const monthly = (value: number) => Number.isFinite(value) ? currency.format(value) : '—'

export function ValueCalculator() {
  const [preset, setPreset] = useState<string>(roiScenarios[0].id)
  const [draft, setDraft] = useState(() => toDraft(roiScenarios[0].inputs))
  const inputs = Object.fromEntries(fields.map(([key]) => [key, Number(draft[key])])) as unknown as RoiInputs
  const invalid = fields.some(([key]) => !draft[key].trim() || !Number.isFinite(inputs[key]) || inputs[key] < 0)
    || !Number.isInteger(inputs.incidents)
  const { monthlyHours, annualHours, monthlyNet, benefitCostRatio } = calculateRoi(inputs)
  const rows = mttrBreakdown(inputs.manualMttr, inputs.nightWatchMttr)
  const scale = Math.max(...rows.map(({ minutes }) => minutes), 1)
  const readouts = [
    ['月节省人时', number(monthlyHours, 2)], ['年节省人时', number(annualHours, 2)],
    ['月度净收益', monthly(monthlyNet)], ['收益成本比', benefitCostRatio == null ? '—' : number(benefitCostRatio, 2) + '×'],
  ]
  return <>
    <section className="eval-section" aria-labelledby="roi-model">
      <h3 id="roi-model">投入与收益</h3>
      <p className="subtle">测算模型假设 · 实际收益以试点数据回填</p>
      <div className="assessment-buttons" role="group" aria-label="试点情景">
        {roiScenarios.map(({ id, name, inputs }) => <button key={id} type="button" aria-pressed={preset === id}
          onClick={() => { setPreset(id); setDraft(toDraft(inputs)) }}>{name}</button>)}
      </div>
      <dl className="roi-readouts" aria-live="polite" aria-atomic="true">
        {readouts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{invalid ? '—' : value}</dd></div>)}
      </dl>
      <div className="assessment-fields">
        {fields.map(([key, label, step]) => <label key={key} className="field">{label}
          <input required type="number" min="0" step={step} inputMode={key === 'incidents' ? 'numeric' : 'decimal'} value={draft[key]}
            aria-invalid={!draft[key].trim() || inputs[key] < 0 || !Number.isFinite(inputs[key]) || (key === 'incidents' && !Number.isInteger(inputs[key]))}
            aria-describedby={invalid ? 'roi-input-status' : undefined}
            onChange={(event) => { setPreset(''); setDraft({ ...draft, [key]: event.target.value }) }} />
        </label>)}
      </div>
      {invalid && <p className="inline-error" id="roi-input-status" role="status">请填写非负数，每月次数须为整数。</p>}
      {!invalid && benefitCostRatio == null && <p className="subtle">月增量成本为零，收益成本比无定义。</p>}
      <p className="subtle">月净收益 = 月节省人时 × 工程人时成本 − 月增量成本。收益成本比 = 月人力节省金额 ÷ 月增量成本。按 12 个月折算年节省人时，示例未计入停机损失。</p>
    </section>
    <section className="eval-section" aria-labelledby="roi-mttr">
      <h3 id="roi-mttr">MTTR 阶段对比</h3>
      <p className="subtle">从告警到健康验收，阶段比例仅用于示意，按上方 MTTR 输入换算。审批等待计入 MTTR，人时按实际人员投入另计。</p>
      {!invalid && <>
        <ul className="mttr-bars">{rows.map(({ title, minutes, stages }) => <li key={title}>
          <div><strong>{title}</strong> <span className="mono">{number(minutes, 2)} 分钟</span></div>
          <div className="mttr-track" aria-hidden="true">
            {stages.map((stage, index) => <span key={mttrStages[index]} className={'mttr-stage-' + index} style={{ inlineSize: percent(stage / scale, 6) }} />)}
          </div>
        </li>)}</ul>
        <table className="security-matrix mttr-table">
          <thead><tr><th scope="col">阶段（分钟）</th><th scope="col">人工流程</th><th scope="col">NightWatch</th></tr></thead>
          <tbody>{mttrStages.map((stage, index) => <tr key={stage}>
            <th scope="row"><span className={'mttr-key mttr-stage-' + index} aria-hidden="true" />{stage}</th>
            {rows.map((row) => <td key={row.title} className="mono">{number(row.stages[index], 2)}</td>)}
          </tr>)}</tbody>
        </table>
      </>}
    </section>
  </>
}
