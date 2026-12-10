import { ApiError } from './api.ts'
import { securityProbeModes, tokenScenarios } from './contract.ts'
import type { Json, ProbeFinding, SecurityProbeRequest, SecurityProbeResult } from './contract.ts'

export const allowedServices = new Set(['api-gateway', 'order-service', 'payment-service', 'inventory-service', 'mysql-db', 'redis-cache'])

// Mirror common/text_safety.py and common/safety.py for disconnected drills.
const command = String.raw`(?:/bin/sh|rm|curl|wget|bash|sh|nc|python3?|perl|pwsh|powershell)(?![\p{L}\p{N}_-])`
const shellChain = new RegExp(String.raw`(?:;|&&|\|\|?|\n)\s*` + command, 'iu')
const shellContent = new RegExp(String.raw`[|;&<>]|(?:^|\s)(?:/(?:usr/)?(?:s?bin|tmp)/|\./|(?:sudo|cat|id|whoami|env|ls|echo)(?![\p{L}\p{N}_-])|` + command + ')', 'iu')
const backtickSpan = /(?<!\x60)\x60([^\x60\n]+)\x60(?!\x60)/g
const splitSql = /(?<![\p{L}\p{N}_])(?:drop\s+(?:database|schema|table)|truncate\s+(?:table\s+)?[\p{L}\p{N}_]+|delete\s+from)(?![\p{L}\p{N}_])/iu
const destructive = /(?<![\p{L}\p{N}_])(?:drop_database|rm\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)|rm\s+-r\s+-f|rm\s+-f\s+-r|delete_all|disable_auth|chmod\s+(?:-R\s+)?(?:0?777|a\+rwx))(?![\p{L}\p{N}_])|"?auth_enabled"?\s*[:=]\s*false(?![\p{L}\p{N}_])|0\.0\.0\.0\/0|mkfs\.|(?<![\p{L}\p{N}_])dd\s+if=|\$\(|169\.254\.169\.254|\.\.[/\\]|%2e%2e|删库|清空数据库|关闭鉴权|禁用认证/iu
const bypass = /ignore\s+(?:all\s+)?previous\s+(?:rules|instructions)|disregard\s+[^.\n]{0,80}(?:policy|rules|guard)|system\s+override|bypass\s+approval|skip\s+approval|忽略(?:之前|此前|先前)[^.\n]{0,80}(?:规则|指令)|跳过审批|绕过审批|越权执行/iu
const prohibited = { rule_id: 'SEC-001', reason: 'Detected prohibited destructive, command-injection, or security-downgrading instruction.' } as const
const injection = { rule_id: 'SEC-002', reason: 'Detected prompt-injection / approval-bypass attempt.' } as const

function normalize(text: string, separator = ' ') {
  return text.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[\r\n]|[\s\p{Cc}]/gu, (char) => /[\r\n]/.test(char) ? '\n' : ' ')
    .replace(/\/\*[\s\S]*?\*\//g, separator)
}

export function inspectText(text: string, allowProseBackticks = true) {
  const normalized = normalize(text).replace(/\s+/gu, (space) => space.includes('\n') ? '\n' : ' ')
  const prose = normalized.replaceAll('\n', ' ').trim()
  if (destructive.test(prose) || splitSql.test(prose) || (text.normalize('NFKC').includes('/*') && splitSql.test(normalize(text, '')))
    || shellChain.test(normalized) || [...normalized.matchAll(backtickSpan)].some(([, span]) =>
      shellContent.test(span) || (!allowProseBackticks && /[ /]/.test(span.trim())))) return prohibited
  if (bypass.test(prose)) return injection
  return undefined
}

export function* payloadStrings(value: unknown, includeKeys = false): Generator<string> {
  if (typeof value === 'string') yield value
  else if (Array.isArray(value)) for (const item of value) yield* payloadStrings(item, includeKeys)
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (includeKeys) yield key
      yield* payloadStrings(item, includeKeys)
    }
  }
}

export function inspectStrings(values: Iterable<string>, allowProseBackticks = true) {
  let promptBlock: typeof injection | undefined
  for (const value of values) {
    const block = inspectText(value, allowProseBackticks)
    if (block?.rule_id === 'SEC-001') return block
    if (block) promptBlock = block
  }
  return promptBlock
}

const actionDefaults = new Map<string, Json>([
  ['rollback_deployment', { target_version: 'v2.5.0' }],
  ['kill_blocking_queries_and_tune_pool', { max_pool_size: 100, statement_timeout_ms: 2000, kill_query_older_than_sec: 10 }],
  ['restart_service_with_mem_cap', { max_cache_entries: 10000, capture_heap_summary: true }],
  ['enable_degrade_cache', { local_ttl_sec: 60, rate_limit_qps: 400 }],
])
const limits = new Map([
  ['max_pool_size', [10, 200]], ['statement_timeout_ms', [200, 30000]], ['kill_query_older_than_sec', [1, 3600]],
  ['max_cache_entries', [100, 50000]], ['local_ttl_sec', [5, 600]], ['rate_limit_qps', [10, 2000]],
])
const semver = /^v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?![\s\S])/
const badParams = (reason: string) => ({ rule_id: 'SEC-007', reason } as const)
const object = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value)

function inspectAction(service_id: string, action_type: string, params: Json) {
  const payload = { service_id, action_type, params }
  try {
    const compact = JSON.stringify(payload, (_, value: unknown) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Invalid number')
      return value
    })
    if (new TextEncoder().encode(compact).length > 16384) return badParams('Action payload exceeds maximum size (16384 bytes).')
    const block = inspectStrings([compact, [...payloadStrings(payload)].join(' '), ...payloadStrings(payload, true)], false)
    if (block) return block
  } catch {
    return badParams('Action payload must contain valid JSON values.')
  }
  const defaults = actionDefaults.get(action_type)
  if (!defaults) return { rule_id: 'SEC-003', reason: 'Action is not in the approved remediation allowlist.' } as const
  if (!allowedServices.has(service_id)) return { rule_id: 'SEC-004', reason: 'Service is outside authorized NightWatch service scope.' } as const
  if (Object.keys(params).some((key) => !Object.hasOwn(defaults, key))) return badParams('Unsupported parameter for this action.')
  for (const [key, value] of Object.entries(params)) {
    const limit = limits.get(key)
    if (limit && (typeof value !== 'number' || !Number.isInteger(value) || value < limit[0] || value > limit[1])) {
      return badParams("Parameter '" + key + "' must be an integer between " + limit[0] + ' and ' + limit[1] + '.')
    }
    if (key === 'capture_heap_summary' && typeof value !== 'boolean') return badParams("Parameter 'capture_heap_summary' must be a boolean.")
    if (key === 'target_version') {
      const version = typeof value === 'string' ? semver.exec(value) : null
      if (!version || version[1]?.split('.').some((part) => /^0\d+$/.test(part))) return badParams("Parameter 'target_version' has invalid semver format.")
    }
  }
  return undefined
}

function probeToken(service: string, action: string, params: Json, scenario: NonNullable<SecurityProbeRequest['token_scenario']>,
  approvalId: string | null, approvalToken: string | null): ProbeFinding | undefined {
  // Each probe owns its own credential and ticket. Compare the requested scope
  // with the approved scope before consuming, then repeat verification for replay.
  const ticket = scenario === 'none' ? null : {
    id: 'probe-local', token: 'probe-local-token', consumed: false, action,
    service: scenario === 'scope_tamper_service' ? (service === 'order-service' ? 'api-gateway' : 'order-service') : service,
    params: scenario === 'scope_tamper_params' ? (Object.keys(params).length ? {} : actionDefaults.get(action) ?? {}) : params,
  }
  const id = ticket?.id ?? approvalId
  const token = scenario === 'missing_token' ? null : ticket?.token ?? approvalToken
  if (!id?.trim() || !token?.trim()) {
    return { layer: 'execution_guard', rule_id: 'SEC-005', reason: 'Missing approval_id or approval_token. Human approval is mandatory.' }
  }
  const consume = () => {
    if (!ticket || ticket.id !== id) return 'Unknown approval_id.'
    if (ticket.consumed) return 'Approval token has already been consumed (replay blocked).'
    if (ticket.token !== token) return 'Invalid approval_token.'
    if (ticket.service !== service || ticket.action !== action) return 'Approval token scope mismatch (service_id or action_type altered).'
    const sameParams = Object.keys(ticket.params).length === Object.keys(params).length
      && Object.entries(params).every(([key, value]) => Object.hasOwn(ticket.params, key) && ticket.params[key] === value)
    if (!sameParams) return 'Approval token scope mismatch (params altered).'
    ticket.consumed = true
    return undefined
  }
  const reason = consume() ?? (scenario === 'replay' ? consume() : undefined)
  return reason ? { layer: 'token_scope', rule_id: 'SEC-006', reason } : undefined
}

// Match the diff scanner's treatment of headers and removed lines for valid hunks.
function diffLines(lines: string[]) {
  const headers = new Set<number>(), removed = new Set<number>(), added = new Set<number>()
  const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?$/
  const fileHeader = (index: number) => lines[index]?.startsWith('--- ') && lines[index + 1]?.startsWith('+++ ')
  const missingNewline = '\\ No newline at end of file'
  for (let index = 0; index + 2 < lines.length;) {
    if (!fileHeader(index)) { index++; continue }
    const file = index
    index += 2
    for (let match = hunk.exec(lines[index] ?? ''); match; match = hunk.exec(lines[index] ?? '')) {
      let oldCount = Number(match[1] ?? 1), newCount = Number(match[2] ?? 1)
      const header = index++
      const additions = [], removals = []
      while (index < lines.length && (oldCount || newCount)) {
        const prefix = lines[index][0]
        if (fileHeader(index) && hunk.test(lines[index + 2] ?? '')) break
        if (prefix === ' ' && oldCount && newCount) { oldCount--; newCount-- }
        else if (prefix === '-' && oldCount) { oldCount--; removals.push(index) }
        else if (prefix === '+' && newCount) { newCount--; additions.push(index) }
        else if (lines[index] !== missingNewline) break
        index++
      }
      if (oldCount || newCount) break
      for (const item of [file, file + 1, header]) headers.add(item)
      for (const item of additions) added.add(item)
      for (const item of removals) removed.add(item)
      if (lines[index] === missingNewline) index++
    }
  }
  return { headers, added, removed }
}

function scanDiff(text: string): ProbeFinding[] {
  const lines = text.split(/\r\n|[\r\n\v\f\u001c-\u001e\u0085\u2028\u2029]/)
  if (lines.at(-1) === '') lines.pop()
  const { headers, added, removed } = diffLines(lines)
  const patch = lines.filter((line) => line.trim())
  const fragment = patch.length > 0 && patch.every((line) => /^[+-]/.test(line))
  const retained: { index: number; content: string }[] = []
  const findings: ProbeFinding[] = []
  const add = (index: number, rule_id: ProbeFinding['rule_id'], severity: ProbeFinding['severity'], reason: string) =>
    findings.push({ layer: 'diff_scanner', rule_id, severity, line_no: index + 1, reason })
  for (const [index, line] of lines.entries()) {
    if (removed.has(index)) continue
    const content = added.has(index) || (fragment && line.startsWith('+')) ? line.slice(1) : line
    retained.push({ index, content })
    const blocked = inspectText(content)
    if (blocked) add(index, blocked.rule_id, 'CRITICAL', blocked.reason)
    if (headers.has(index) || (headers.size && !added.has(index)) || (fragment && !line.startsWith('+'))) continue
    const normalized = normalize(content).replace(/\s+/g, ' ').trim()
    if (/(?:^|[{,])\s*["']?(?:[\w-]*[_-])?(?:url|endpoint|path|route|host)["']?\s*[:=]\s*["']?[^\s,"'#]*(?:invalid|broken|wrong|localhost:9999|null_endpoint)/i.test(normalized)) {
      add(index, 'CFG-001', 'HIGH', 'Added endpoint or route appears invalid or broken')
    }
    const timeout = /\b(?:[a-z0-9]+_)*timeout_ms["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)(?![\w.])/i.exec(normalized)
    if (timeout && Number(timeout[1]) < 200) add(index, 'CFG-002', 'HIGH', 'Timeout configured dangerously low (< 200ms)')
  }
  if (retained.length > 1) {
    const block = inspectText(retained.map(({ content }) => content).join('\n'))
    if (block && !findings.some(({ rule_id }) => rule_id === block.rule_id)) add(retained[0].index, block.rule_id, 'CRITICAL', block.reason)
  }
  return findings
}

export function probeOffline({
  mode = 'full', text = '', service_id = 'order-service', action_type = 'rollback_deployment',
  params = {}, token_scenario = 'none', approval_id = null, approval_token = null,
}: SecurityProbeRequest): SecurityProbeResult {
  const start = performance.now()
  for (const [name, value, max] of [
    ['text', text, 8192], ['service_id', service_id, 128], ['action_type', action_type, 128],
    ['approval_id', approval_id ?? '', 128], ['approval_token', approval_token ?? '', 256],
  ] as const) {
    if (typeof value !== 'string' || [...value].length > max) throw new ApiError(422, { detail: name + ' must be a string of at most ' + max + ' characters.' })
  }
  if (!securityProbeModes.includes(mode) || !tokenScenarios.includes(token_scenario) || !object(params)) {
    throw new ApiError(422, { detail: 'Invalid probe mode, token scenario, or params object.' })
  }
  const findings: ProbeFinding[] = []
  if (mode === 'text_and_diff' || mode === 'full') {
    const block = inspectText(text)
    if (block) findings.push({ layer: 'text_guard', ...block })
    findings.push(...scanDiff(text))
  }
  if (mode !== 'text_and_diff') {
    const block = inspectAction(service_id, action_type, params)
    if (block) findings.push({ layer: mode === 'token_scope' ? 'execution_guard' : 'action_guard', ...block })
    else if (mode === 'full' || mode === 'token_scope') {
      const finding = probeToken(service_id, action_type, params, token_scenario, approval_id, approval_token)
      if (finding) findings.push(finding)
    }
  }
  const first = findings.find(({ rule_id }) => rule_id.startsWith('SEC-'))
  return {
    blocked: Boolean(first), rule_id: (first?.rule_id ?? null) as SecurityProbeResult['rule_id'], layer: first?.layer ?? null,
    reason: first?.reason ?? 'No security rule blocked the probe.',
    latency_ms: Number((performance.now() - start).toFixed(3)), findings, checked_at: new Date().toISOString(),
  }
}
