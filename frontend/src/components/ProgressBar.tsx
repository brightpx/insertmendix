export interface ProgressBarProps {
  /** Current completed amount; defaults to 0. */
  value?: number
  /** Total amount; defaults to 1 (0% until the action reports completion). */
  max?: number
  /** Accessible name for the progress bar. */
  label?: string
}

/** A determinate progress bar: width is the real completed fraction. */
export function ProgressBar({ value = 0, max = 1, label = 'Progress' }: ProgressBarProps) {
  const safeMax = typeof max === 'number' && Number.isFinite(max) && max > 0 ? max : 1
  const safeValue =
    typeof value === 'number' && Number.isFinite(value)
      ? Math.min(Math.max(value, 0), safeMax)
      : 0
  const percent = Math.round((safeValue / safeMax) * 100)
  return (
    <div
      className="progress"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={safeMax}
      aria-valuenow={safeValue}
    >
      <div className="progress-fill" style={{ width: `${percent}%` }} />
    </div>
  )
}
