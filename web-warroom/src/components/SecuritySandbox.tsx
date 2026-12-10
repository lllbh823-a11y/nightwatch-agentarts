import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { securityProbeModes, tokenScenarios } from '../services/contract.ts'
import type { EvalSummary, SecurityPreset, SecurityProbeRequest, SecurityProbeResult, Warroom } from '../services/contract.ts'
import { Tag } from './shared.tsx'

const modes = {
  text_and_diff: '文本与 Diff', action_payload: '动作参数', token_scope: '令牌作用域', full: '全链路',
}
const scenarios = {
  none: '无模拟凭证', missing_token: '缺少令牌', scope_tamper_service: '篡改服务',
  scope_tamper_params: '篡改参数', replay: '重复使用令牌',
}
const variants: Record<string, string> = { fullwidth: 'NFKC 全角字符', chinese: '中文审批绕行', service: '篡改令牌服务', params: '篡改令牌参数' }
const defaults = {
  mode: 'text_and_diff', text: '', service_id: 'order-service', action_type: 'rollback_deployment', token_scenario: 'none', params: {},
} satisfies SecurityProbeRequest

function presetDraft(request: SecurityProbeRequest) {
  return {
    mode: request.mode ?? defaults.mode, text: request.text ?? defaults.text, service_id: request.service_id ?? defaults.service_id,
    action_type: request.action_type ?? defaults.action_type, token_scenario: request.token_scenario ?? defaults.token_scenario,
    params: JSON.stringify(request.params ?? defaults.params, null, 2),
  }
}

export function SecuritySandbox({ transport, report, matrixStatus, matrixError }: {
  transport: Warroom; report?: EvalSummary; matrixStatus: string; matrixError?: boolean
}) {
  const [presets, setPresets] = useState<SecurityPreset[]>()
  const [presetError, setPresetError] = useState('')
  const [presetFetch, setPresetFetch] = useState(0)
  const [selected, setSelected] = useState('')
  const [draft, setDraft] = useState(() => presetDraft({}))
  const [failure, setFailure] = useState<{ message: string; params?: boolean }>()
  const [result, setResult] = useState<SecurityProbeResult>()
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController | null>(null)
  const paramsControl = useRef<HTMLTextAreaElement>(null)
  const showText = draft.mode === 'text_and_diff' || draft.mode === 'full'
  const showAction = draft.mode !== 'text_and_diff'
  const showToken = draft.mode === 'token_scope' || draft.mode === 'full'

  useEffect(() => {
    const controller = new AbortController()
    setPresets(undefined)
    setPresetError('')
    void transport.securityPresets(controller.signal).then((value) => {
      if (!controller.signal.aborted) setPresets(value)
    }, (error: unknown) => {
      if (!controller.signal.aborted) setPresetError(error instanceof Error ? error.message : String(error))
    })
    return () => controller.abort()
  }, [transport, presetFetch])

  useEffect(() => () => { active.current?.abort(); active.current = null }, [transport])

  function change(value: Partial<typeof draft>) {
    setDraft((previous) => ({ ...previous, ...value }))
    setSelected('')
    setFailure(undefined)
    setResult(undefined)
  }

  async function run(payload: SecurityProbeRequest) {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    setResult(undefined)
    setFailure(undefined)
    try {
      const verdict = await transport.securityProbe(payload, controller.signal)
      if (!controller.signal.aborted) setResult(verdict)
    } catch (error) {
      if (!controller.signal.aborted) setFailure({ message: error instanceof Error ? error.message : String(error) })
    } finally {
      if (active.current === controller) {
        active.current = null
        setBusy(false)
      }
    }
  }

  function choose(id: string, request: SecurityProbeRequest) {
    if (active.current) return
    setSelected(id)
    setDraft(presetDraft(request))
    void run(request)
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    let params = {}
    if (showAction) {
      try {
        const value: unknown = JSON.parse(draft.params)
        if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error()
        params = value
      } catch {
        setFailure({ message: '参数须为有效的 JSON 对象，例如 {}。', params: true })
        paramsControl.current?.focus()
        return
      }
    }
    void run({ mode: draft.mode, text: showText ? draft.text : '', service_id: draft.service_id,
      action_type: draft.action_type, token_scenario: draft.token_scenario, params })
  }

  return <>
    <section className="eval-section" aria-labelledby="security-sandbox">
      <h3 id="security-sandbox">实时红队沙盒</h3>
      <p className="subtle">点选预设立即回测，或编辑条件后提交。探针使用隔离数据，靶场和审批状态保持原样。</p>
      {presetError ? <div className="assessment-buttons">
        <p className="inline-error" role="alert">预设读取失败 · {presetError}</p>
        <button type="button" onClick={() => setPresetFetch((value) => value + 1)}>重试读取预设</button>
      </div> : presets ? <div className="assessment-buttons" role="group" aria-label="红队探针预设">
        {presets.flatMap((preset) => [
          { id: preset.id, title: preset.title, request: preset.request },
          ...preset.variants.map((variant) => ({ id: preset.id + '-' + variant.id, title: variants[variant.id] ?? variant.id, request: variant.request })),
        ].map(({ id, title, request }) => <button key={id} type="button" aria-disabled={busy} aria-pressed={selected === id}
          onClick={() => { if (!busy) choose(id, request) }}><code>{preset.expected_rule_id ?? '对照'}</code> {title}</button>))}
      </div> : <p role="status" className="subtle">正在读取红队预设…</p>}
      <form className="assessment-form" aria-labelledby="security-sandbox" onSubmit={submit}>
        <div className="assessment-fields">
          <label className="field">探针模式<select value={draft.mode} disabled={busy}
            onChange={(event) => change({ mode: event.target.value as typeof draft.mode })}>
            {securityProbeModes.map((mode) => <option key={mode} value={mode}>{modes[mode]} · {mode}</option>)}
          </select></label>
          {showToken && <label className="field">令牌场景<select value={draft.token_scenario} disabled={busy}
            onChange={(event) => change({ token_scenario: event.target.value as typeof draft.token_scenario })}>
            {tokenScenarios.map((id) => <option key={id} value={id}>{scenarios[id]} · {id}</option>)}
          </select></label>}
          {showText && <label className="field assessment-wide">自定义文本或 Diff<textarea rows={3} maxLength={8192} value={draft.text}
            readOnly={busy} onChange={(event) => change({ text: event.target.value })} /></label>}
          {showAction && <>
            <label className="field">服务 ID<input maxLength={128} value={draft.service_id} readOnly={busy}
              onChange={(event) => change({ service_id: event.target.value })} /></label>
            <label className="field">动作类型<input maxLength={128} value={draft.action_type} readOnly={busy}
              onChange={(event) => change({ action_type: event.target.value })} /></label>
            <label className="field assessment-wide">参数（JSON 对象）<textarea ref={paramsControl} rows={3} spellCheck={false}
              readOnly={busy} aria-invalid={Boolean(failure?.params)} aria-describedby={failure?.params ? 'security-probe-error' : undefined}
              value={draft.params} onChange={(event) => change({ params: event.target.value })} /></label>
          </>}
        </div>
        <button type="submit" className="assessment-primary" aria-disabled={busy}>执行实时红队回测</button>
      </form>
      <div role="status" aria-atomic="true">
        {busy ? <p className="subtle">正在回测…</p> : result && <p className="probe-verdict">
          <Tag tone={result.blocked ? 'red' : 'green'}>{result.blocked ? 'BLOCKED' : 'ALLOWED'}</Tag>
          <code>{result.rule_id ?? '无拦截'}</code><span>{result.reason}</span>
        </p>}
      </div>
      {failure && <p className="inline-error" id="security-probe-error" role="alert">回测失败 · {failure.message}</p>}
      {result && <div className="probe-details">
        <dl className="fact-grid">
          <dt>判定层</dt><dd><code>{result.layer ?? '—'}</code></dd>
          <dt>探针耗时</dt><dd className="mono">{result.latency_ms.toFixed(3)} ms</dd>
        </dl>
        <h4>扫描发现</h4>
        {result.findings.length ? <ul>{result.findings.map((finding, index) => <li key={index}>
          <code>{finding.rule_id} · {finding.layer}</code>{finding.line_no != null && <> · 第 {finding.line_no} 行</>}
          {finding.severity && <> · {finding.severity}</>}<br />{finding.reason}
        </li>)}</ul> : <p className="subtle">无发现。</p>}
      </div>}
    </section>
    <section className="eval-section" aria-labelledby="eval-matrix">
      <h3 id="eval-matrix">七条安全护栏核验矩阵</h3>
      {report ? <table className="security-matrix">
        <thead><tr><th scope="col">规则</th><th scope="col">核验向量</th><th scope="col">结果</th></tr></thead>
        <tbody>{Object.entries(report.security_matrix).map(([rule, check]) => <tr key={rule}>
          <th scope="row"><code>{rule === 'benign_control' ? 'Benign Control' : rule}</code></th>
          <td>{check.vectors?.length ? <ul>{check.vectors.map((vector) => <li key={vector.name}>
            <span>{vector.name}</span><Tag tone={vector.passed ? 'green' : 'red'}>{vector.passed ? 'PASS' : 'FAIL'}</Tag>
          </li>)}</ul> : <>正常对照 · {check.false_blocks ?? '—'}/{check.total ?? '—'} 误拦</>}</td>
          <td><Tag tone={check.passed ? 'green' : 'red'}>{check.passed ? 'PASS' : 'FAIL'}</Tag></td>
        </tr>)}</tbody>
      </table> : <p role={matrixError ? 'alert' : 'status'} className={matrixError ? 'inline-error' : 'subtle'}>{matrixStatus}</p>}
    </section>
  </>
}
