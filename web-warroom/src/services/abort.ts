export function requestSignal(signals: AbortSignal[], timeoutMs?: number) {
  const controller = new AbortController()
  const attached = new Map<AbortSignal, () => void>()
  let timer: ReturnType<typeof setTimeout> | undefined
  function dispose() {
    clearTimeout(timer)
    for (const [signal, listener] of attached) signal.removeEventListener('abort', listener)
    attached.clear()
  }
  for (const signal of new Set(signals)) {
    const abort = () => { controller.abort(signal.reason); dispose() }
    if (signal.aborted) { abort(); break }
    signal.addEventListener('abort', abort, { once: true })
    attached.set(signal, abort)
  }
  if (timeoutMs !== undefined && !controller.signal.aborted) {
    timer = setTimeout(() => {
      controller.abort(new DOMException('请求超时', 'TimeoutError'))
      dispose()
    }, timeoutMs)
  }
  return { signal: controller.signal, dispose }
}
