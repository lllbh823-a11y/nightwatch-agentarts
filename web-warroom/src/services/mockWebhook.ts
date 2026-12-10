import { ApiError } from './api.ts'
import type { Alert, Json, WebhookBlocked } from './contract.ts'
import { isSensitiveKey, redactExportText } from './mockExports.ts'
import { allowedServices, inspectStrings, payloadStrings } from './mockSecurity.ts'

export const webhookId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}(?![\s\S])/
const labelKey = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}(?![\s\S])/
const reserved = new Set(['service', 'service_id', 'source', 'provider', 'domain', 'severity'])
const domains = [
  ['security', /security|injection|安全|注入/], ['oom', /oom|memory|内存/],
  ['cache-avalanche', /cache|redis|雪崩|缓存/], ['latency', /latency|p99|timeout|slow|db_active_conns|延迟|慢查询/],
  ['bad-release', /release|deploy|502|发布/],
] as const

const object = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''
const textOrInt = (value: unknown) => Number.isInteger(value) ? String(value) : text(value)
const invalid = (detail: string) => new ApiError(422, { detail })
const encode = (value: string) => new TextEncoder().encode(value)
const clean = (value: string, max: number) => [...redactExportText(value)
  .replace(/[\s\p{Cc}\p{Cf}]/gu, (char) => /\s/.test(char) ? ' ' : '').trim()].slice(0, max).join('')

function timestamp(value: unknown, received: string) {
  let time: number
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) {
    const epoch = Number(value)
    time = epoch >= 100_000_000_000 ? epoch : epoch * 1000
  } else {
    const raw = text(value)
    time = /^\d{4}-\d{2}-\d{2}/.test(raw) ? Date.parse(raw.replace(' ', 'T') +
      (raw.length > 10 && !/(?:z|[+-]\d{2}(?::?\d{2})?)$/i.test(raw) ? 'Z' : '')) : NaN
  }
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? new Date(time).toISOString().replace(/\.000Z$/, 'Z') : received
}

const asciiJson = (value: string) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, (char) =>
  '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))

async function inferredId(provider: string, title: string, service: string, labels: Record<string, string>) {
  // The BFF hashes this canonical, ASCII-encoded JSON when the provider omits its ID.
  const pairs = Object.keys(labels).sort().map((key) => asciiJson(key) + ': ' + asciiJson(labels[key]))
  const identity = '[' + asciiJson(title) + ', ' + asciiJson(service) + ', {' + pairs.join(', ') + '}]'
  const bytes = encode(identity)
  if (!globalThis.crypto?.subtle) {
    const { webhookHash } = await import('./webhookHash.ts')
    return provider + '-' + webhookHash(bytes)
  }
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return provider + '-' + Array.from(new Uint8Array(digest).subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function normalize(provider: string, status: string, labels: Record<string, string>, sourceId: string, service: string,
  severity: string, title: string, summary: string, started: unknown, received: string): Promise<Alert> {
  const validId = webhookId.test(sourceId) && redactExportText(sourceId) === sourceId
  if (!['firing', 'resolved'].includes(status) || (!title && !(status === 'resolved' && validId))) {
    throw invalid('Alert must include a name and a supported status.')
  }
  const declared = (labels.domain ?? '').toLowerCase()
  const keywords = [declared, title, labels.metric_name, labels.namespace, summary].join(' ').toLowerCase()
  const domain = domains.find(([name]) => name === declared)?.[0] ?? domains.find(([, match]) => match.test(keywords))?.[0] ?? 'bad-release'
  return {
    alert_id: validId ? sourceId : await inferredId(provider, title, service, labels), status,
    severity: ['p1', 'critical', 'fatal', 'emergency', '1', '紧急', '严重'].includes(severity) ? 'P1'
      : ['p3', 'p4', 'warning', 'warn', 'minor', 'info', '3', '4', '次要', '提示'].includes(severity) ? 'P3' : 'P2',
    service_id: allowedServices.has(service) ? service : 'api-gateway',
    title: clean(title, 256), summary: clean(summary, 2048), started_at: timestamp(started, received),
    labels: {
      ...Object.fromEntries(Object.entries(labels).filter(([key]) => labelKey.test(key) && !reserved.has(key)
        && !isSensitiveKey(key) && redactExportText(key) === key).map(([key, value]) => [key, clean(value, 256)])),
      source: 'webhook', provider, domain,
    },
  }
}

export async function readWebhook(payload: Json, received: string): Promise<Alert[]> {
  // Validate the JSON as received over the BFF wire.
  const encoded = JSON.stringify(payload)
  if (encoded == null) throw invalid('Invalid alert webhook JSON.')
  if (encode(encoded).length > 128 * 1024) throw new ApiError(413, { detail: 'Alert webhook payload is too large.' })
  const body: unknown = JSON.parse(encoded)
  if (!object(body)) throw invalid('Alert webhook payload must be an object.')
  const block = inspectStrings(payloadStrings(body, true))
  if (block) {
    const verdict: WebhookBlocked = { status: 'BLOCKED_BY_SAFETY_GUARD', source: 'alert-webhook', ...block }
    throw new ApiError(422, verdict)
  }
  if ('alerts' in body) {
    if (!Array.isArray(body.alerts) || !body.alerts.length) throw invalid('Alertmanager alerts must be a nonempty array.')
    return Promise.all(body.alerts.map((item: unknown) => {
      if (!object(item)) throw invalid('Invalid Alertmanager alert.')
      const labels = Object.hasOwn(item, 'labels') ? item.labels : {}
      const annotations = Object.hasOwn(item, 'annotations') ? item.annotations : {}
      if (!object(labels)) throw invalid('Invalid Alertmanager alert.')
      if (!object(annotations)) throw invalid('Alertmanager annotations must be an object.')
      const tags = Object.fromEntries(Object.entries(labels).flatMap(([key, value]) => typeof value === 'string' ? [[key, text(value)]] : []))
      const title = tags.alertname ?? ''
      return normalize('alertmanager', text(Object.hasOwn(item, 'status') ? item.status : body.status).toLowerCase(), tags,
        text(item.fingerprint), tags.service_id || tags.service || '', (tags.severity ?? '').toLowerCase(), title,
        text(annotations.summary) || text(annotations.description) || title, item.startsAt, received)
    }))
  }
  const title = text(body.alarm_name)
  const status = text(body.alarm_status).toLowerCase()
  const labels = Object.fromEntries(['namespace', 'metric_name'].flatMap((key) => text(body[key]) ? [[key, text(body[key])]] : []))
  return [await normalize('huaweicloud_aom', status === 'alarm' ? 'firing' : status === 'ok' ? 'resolved' : status, labels,
    textOrInt(body.alarm_id), text(body.service_id) || text(body.resource_name), (textOrInt(body.alarm_level) || textOrInt(body.severity)).toLowerCase(),
    title, text(body.reason) || text(body.message) || title, Object.hasOwn(body, 'time') ? body.time : body.occurred_at, received)]
}
