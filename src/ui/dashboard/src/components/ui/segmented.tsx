import { type KeyboardEvent, useRef } from 'react'
import { cn } from '../../lib/cn'

export interface SegmentedOption<T extends string> {
  value: T
  label: string
}

export interface SegmentedProps<T extends string> {
  value: T
  options: readonly SegmentedOption<T>[]
  onChange: (value: T) => void
  disabled?: boolean
  'aria-label'?: string
  'aria-labelledby'?: string
  'aria-describedby'?: string
}

/** A radio group drawn as joined buttons. One tab stop; the arrow keys move the choice. */
export function Segmented<T extends string>({ value, options, onChange, disabled, ...rest }: SegmentedProps<T>) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  const selected = options.findIndex((option) => option.value === value)

  function move(event: KeyboardEvent, from: number) {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
    if (step === 0) return
    event.preventDefault()
    const next = (from + step + options.length) % options.length
    const target = options[next]
    if (target === undefined) return
    onChange(target.value)
    buttons.current[next]?.focus()
  }

  return (
    <div role="radiogroup" className="inline-flex rounded-md border border-border bg-surface-2 p-0.5" {...rest}>
      {options.map((option, index) => {
        const checked = index === selected
        return (
          <button
            key={option.value}
            ref={(node) => { buttons.current[index] = node }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked || (selected === -1 && index === 0) ? 0 : -1}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => move(event, index)}
            className={cn('cursor-pointer rounded px-3 py-1 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50', checked ? 'bg-surface text-text shadow-sm' : 'text-muted hover:text-text')}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}
