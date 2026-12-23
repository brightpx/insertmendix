export interface ProgressBarProps {
  /** Current value for a determinate bar; omit for an indeterminate bar. */
  value?: number
  /** Maximum value matching `value`; omit for an indeterminate bar. */
  max?: number
  /** Accessible name for the progress bar. */
  label?: string
}

/** A slim progress bar: determinate when value/max are known, animated otherwise. */
export function ProgressBar({ value, max, label = 'Progress' }: ProgressBarProps) {
  const determinate =
    typeof value === 'number' &&
    typeof max === 'number' &&
    Number.isFinite(value) &&
    Number.isFinite(max) &&
    max > 0
  const clamped = determinate ? Math.min(Math.max(value, 0), max) : 0
  const percent = determinate ? Math.round((clamped / max) * 100) : 0
  return (
    <div
      className={determinate ? 'progress' : 'progress is-indeterminate'}
      role="progressbar"
      aria-label={label}
      aria-valuemin={determinate ? 0 : undefined}
      aria-valuemax={determinate ? max : undefined}
      aria-valuenow={determinate ? clamped : undefined}
    >
      <div
        className="progress-fill"
        style={determinate ? { width: `${percent}%` } : undefined}
      />
    </div>
  )
}
