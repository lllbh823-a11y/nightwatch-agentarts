import { useId, useLayoutEffect, useRef } from 'react'
import type { ReactNode, RefObject } from 'react'
import { X } from 'lucide-react'
import { useFlipThumb } from '../motion.ts'

export function Segments<T extends string>({ options, value, onChange, label, disabled, className = '' }: {
  options: { id: T; title: string }[]; value: T; onChange: (value: T) => void; label: string; disabled?: boolean; className?: string
}) {
  const group = useRef<HTMLDivElement>(null)
  const id = useId()
  const select = useFlipThumb(group, value, onChange)
  const column = options.findIndex((option) => option.id === value) + 1
  return <div ref={group} className={'segments ' + className} role="group" aria-label={label}
    style={{ gridTemplateColumns: 'var(--segment-columns, repeat(' + options.length + ', minmax(0, 1fr)))' }}>
    {options.map((option, index) => <button key={option.id} style={{ gridColumn: index + 1 }} type="button" disabled={disabled}
      aria-pressed={value === option.id} onClick={() => select(option.id)}>{option.title}</button>)}
    <span className="segment-thumb" data-flip-id={id} aria-hidden="true" style={{ gridColumn: column + ' / ' + (column + 1) }} />
  </div>
}

export function useDialog(dialog: RefObject<HTMLDialogElement | null>, initial: RefObject<HTMLElement | null>, fallback = '#command-trigger') {
  const session = useRef(0)
  useLayoutEffect(() => {
    const element = dialog.current
    const trigger = document.activeElement
    session.current += 1
    element?.showModal()
    initial.current?.focus({ preventScroll: true })
    return () => {
      session.current += 1
      if (element?.open) element.close()
      queueMicrotask(() => {
        if (document.querySelector('dialog[open]')) return
        if (trigger instanceof HTMLElement && trigger !== document.body && trigger.isConnected && !trigger.matches(':disabled') && trigger.getClientRects().length) {
          trigger.focus({ preventScroll: true })
        } else {
          document.querySelector<HTMLElement>(fallback)?.focus({ preventScroll: true })
        }
      })
    }
  }, [dialog, initial, fallback])
  return (close: () => void) => {
    const element = dialog.current
    if (!element?.open) return
    const current = session.current
    // Release modal focus immediately. Keep the element mounted for its CSS exit.
    element.close()
    const exit = element.getAnimations().filter((animation) =>
      'transitionProperty' in animation && ['opacity', 'transform', 'overlay'].includes(String(animation.transitionProperty)))
    if (!exit.length) { close(); return }
    const finish = () => { if (current === session.current) close() }
    void Promise.allSettled(exit.map((animation) => animation.finished)).then(finish)
  }
}

export function Dialog({ title, close, children, toolbar, footer, className = '', fallback, initial }: {
  title: string; close: () => void; children: ReactNode; toolbar?: ReactNode; footer?: ReactNode; className?: string; fallback?: string; initial?: RefObject<HTMLElement | null>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const id = useId()
  const composing = useRef(false)
  const dismiss = useDialog(dialog, initial ?? closeButton, fallback)
  const requestClose = () => dismiss(close)
  useLayoutEffect(() => {
    if (dialog.current?.open && !dialog.current.contains(document.activeElement)) closeButton.current?.focus({ preventScroll: true })
  }, [title])
  return <dialog ref={dialog} aria-labelledby={id} className={'dialog ' + className}
    onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
    onKeyDown={(event) => { if (event.key === 'Escape' && (event.nativeEvent.isComposing || event.keyCode === 229 || composing.current)) event.preventDefault() }}
    onCancel={(event) => { event.preventDefault(); if (!composing.current) requestClose() }}
    onClick={(event) => { if (event.target === event.currentTarget) requestClose() }}>
    <div className={'dialog-shell' + (toolbar ? ' dialog-with-toolbar' : '')}>
      <header className="drawer-header"><h2 id={id}>{title}</h2><button ref={closeButton} className="icon-button" onClick={requestClose} aria-label={'关闭' + title}><X size={18} /></button></header>
      {toolbar}
      <div className="dialog-body">{children}</div>
      {footer && <footer className="dialog-footer">{footer}</footer>}
    </div>
  </dialog>
}
