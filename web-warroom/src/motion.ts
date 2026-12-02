import { Component, useLayoutEffect, useRef, useState } from 'react'
import type { DependencyList, ReactNode, RefObject } from 'react'
import { gsap } from 'gsap'
import { Flip } from 'gsap/Flip'

gsap.registerPlugin(Flip)

const motionQuery = '(prefers-reduced-motion: no-preference)'
type MotionSetup = () => void | (() => void)

function scopedMotion(scope: Element, setup: MotionSetup) {
  let played = !matchMedia(motionQuery).matches
  const media = gsap.matchMedia(scope)
  const context = gsap.context(() => {
    media.add(motionQuery, () => {
      if (played) return
      played = true
      return setup()
    })
  }, scope)
  return () => { media.revert(); context.revert() }
}

export function useMotion<T extends Element>(ref: RefObject<T | null>, setup: (scope: T) => ReturnType<MotionSetup>, deps: DependencyList) {
  useLayoutEffect(() => {
    const scope = ref.current
    if (scope) return scopedMotion(scope, () => setup(scope))
  }, deps)
}

export function useBoot(ref: RefObject<HTMLDivElement | null>) {
  useMotion(ref, (scope) => {
    gsap.from(scope.querySelectorAll('[data-boot]'), { y: 6, opacity: .92, duration: .24, stagger: .035, ease: 'power3.out' })
    gsap.from(scope.querySelectorAll('[data-boot-mark]'), { y: 4, opacity: .92, duration: .24, ease: 'power4.out' })
  }, [])
}

type FlipState = ReturnType<typeof Flip.getState>
function capture(targets: Element[]) {
  if (!targets.length || !matchMedia(motionQuery).matches) return
  // Complete any earlier Flip before measuring the current layout.
  Flip.killFlipsOf(targets, true)
  return Flip.getState(targets)
}

export function useFlipThumb<T>(ref: RefObject<HTMLDivElement | null>, value: T, onChange: (value: T) => void) {
  const pending = useRef<FlipState | undefined>(undefined)
  useMotion(ref, () => {
    const state = pending.current
    pending.current = undefined
    if (state) Flip.from(state, { duration: .175, ease: 'power3.out', scale: true })
  }, [value])
  return (next: T) => {
    const thumb = ref.current?.querySelector('.segment-thumb')
    if (next === value) return
    pending.current = thumb ? capture([thumb]) : undefined
    onChange(next)
  }
}

export class GateFlip extends Component<{ layoutKey: string; idle: boolean; scope: RefObject<HTMLDivElement | null>; children: ReactNode }> {
  private cleanup?: () => void
  private cancel = () => {
    this.cleanup?.()
    this.cleanup = undefined
  }
  componentDidMount() { window.addEventListener('resize', this.cancel) }
  getSnapshotBeforeUpdate(previous: Readonly<typeof this.props>) {
    if (previous.layoutKey === this.props.layoutKey) return null
    const scope = this.props.scope.current
    if (!scope) return null
    this.cancel()
    const gate = scope.querySelector('.gate-decoration')
    const chart = scope.querySelector('.telemetry-wrap')
    return { gate: gate ? capture([gate]) : undefined, chart: chart ? capture([chart]) : undefined }
  }
  componentDidUpdate(_: Readonly<typeof this.props>, _state: unknown, snapshot: ReturnType<GateFlip['getSnapshotBeforeUpdate']>) {
    const scope = this.props.scope.current
    if (!snapshot || !scope) return
    this.cleanup = scopedMotion(scope, () => {
      const duration = this.props.idle ? .22 : .28
      if (snapshot.gate) Flip.from(snapshot.gate, { duration, scale: true, ease: 'power3.out' })
      if (snapshot.chart) Flip.from(snapshot.chart, { duration, scale: true, ease: 'power3.out' })
    })
  }
  componentWillUnmount() {
    window.removeEventListener('resize', this.cancel)
    this.cancel()
  }
  render() { return this.props.children }
}

export function useMeasure<T extends Element>(ref: RefObject<T | null>) {
  const [size, setSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = () => {
      const { width, height } = element.getBoundingClientRect()
      const next = { width: Math.round(width), height: Math.round(height) }
      setSize((previous) => previous.width === next.width && previous.height === next.height ? previous : next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return size
}

export function useChartDraw(ref: RefObject<SVGPolylineElement | null>, seriesKey: string, ready: boolean) {
  useMotion(ref, (line) => {
    if (!ready) return
    const length = line.getTotalLength()
    if (length > 0) gsap.fromTo(line, { strokeDasharray: length, strokeDashoffset: length }, {
      strokeDashoffset: 0, duration: .38, ease: 'power3.out', clearProps: 'strokeDasharray,strokeDashoffset',
    })
  }, [seriesKey, ready])
}

export function useCounter(value: number | undefined, key: string, format: (value?: number) => string, duration = .18, animate = true) {
  const ref = useRef<HTMLSpanElement>(null)
  const last = useRef({ key, value })
  const displayed = useRef(value)
  useLayoutEffect(() => {
    const element = ref.current
    const from = last.current.key === key ? displayed.current : undefined
    last.current = { key, value }
    displayed.current = value
    if (!element) return
    const finish = () => { element.textContent = format(value); displayed.current = value }
    finish()
    if (value == null || from == null || from === value || !animate) return
    return scopedMotion(element, () => {
      const counter = { value: from }
      gsap.to(counter, { value, duration, ease: 'power3.out', onUpdate: () => {
        displayed.current = counter.value
        element.textContent = format(counter.value)
      }, onComplete: finish })
      return () => { element.textContent = format(value) }
    })
  }, [key, value, duration, animate])
  return ref
}

const speeds = { healthy: 54, degraded: 88, critical: 132 }
export function usePackets(ref: RefObject<SVGSVGElement | null>, geometry: string, signal: string, enabled: boolean) {
  const elapsed = useRef(0)
  useLayoutEffect(() => { elapsed.current = 0 }, [signal, enabled])
  useMotion(ref, (svg) => {
    if (!enabled || !svg.clientWidth || elapsed.current >= 4.8) return
    const packets = [...svg.querySelectorAll<SVGGElement>('[data-packet]')].slice(0, 6).flatMap((group) => {
      const path = group.querySelector('path')
      const dot = group.querySelector('circle')
      if (!path || !dot) return []
      const length = path.getTotalLength()
      const count = Math.max(2, Math.ceil(length / 4))
      const samples = Array.from({ length: count + 1 }, (_, i) => path.getPointAtLength(length * i / count))
      return [{ dot, samples, length, count, speed: speeds[group.dataset.packet as keyof typeof speeds] }]
    })
    if (!packets.length) return
    const hide = () => packets.forEach(({ dot }) => { dot.style.visibility = ''; dot.style.transform = '' })
    let visible = false
    let running = false
    const tick = (_: number, delta: number) => {
      elapsed.current += Math.min(delta, 50) / 1000
      if (elapsed.current >= 4.8) { sync(); return }
      packets.forEach(({ dot, samples, length, count, speed }, index) => {
        const position = ((elapsed.current * speed / Math.max(length, 1) + index / 6) % 1) * count
        const i = Math.floor(position)
        const t = position - i
        const a = samples[i], b = samples[i + 1]
        dot.style.visibility = 'visible'
        dot.style.transform = `translate(${a.x + (b.x - a.x) * t}px, ${a.y + (b.y - a.y) * t}px)`
      })
    }
    function sync() {
      const next = visible && !document.hidden && elapsed.current < 4.8
      if (next === running) return
      running = next
      if (next) gsap.ticker.add(tick)
      else { gsap.ticker.remove(tick); hide() }
    }
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync() })
    observer.observe(svg)
    document.addEventListener('visibilitychange', sync)
    return () => {
      gsap.ticker.remove(tick)
      observer.disconnect()
      document.removeEventListener('visibilitychange', sync)
      hide()
    }
  }, [enabled, geometry, signal])
}

export { gsap }
