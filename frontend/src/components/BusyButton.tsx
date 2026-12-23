import type { ButtonHTMLAttributes } from 'react'
import { ProgressBar } from './ProgressBar'

export interface BusyButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** True while the action runs; disables the button and shows a progress bar. */
  busy?: boolean
  /** Known progress for a determinate bar; omitted means indeterminate. */
  progress?: { value: number; max: number } | null
  /** Accessible name for the progress bar shown while busy. */
  progressLabel?: string
}

/**
 * An action button that shows a progress bar underneath while its work is
 * running. The bar is determinate when the caller knows the row counts and
 * animated otherwise - one pattern for every long-running button in the app.
 */
export function BusyButton({
  busy = false,
  progress = null,
  progressLabel,
  disabled,
  children,
  ...rest
}: BusyButtonProps) {
  return (
    <span className={busy ? 'busy-button is-busy' : 'busy-button'}>
      <button {...rest} disabled={disabled || busy}>
        {children}
      </button>
      {busy && (
        <ProgressBar
          value={progress?.value ?? 0}
          max={progress?.max ?? 1}
          label={progressLabel ?? 'Action progress'}
        />
      )}
    </span>
  )
}
