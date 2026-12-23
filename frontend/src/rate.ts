/**
 * A speed readout for a running job, e.g. "312 rows/s", from the work done so
 * far and the time it took. Returns '' before anything is measurable, and
 * "<1 rows/s" when the work is slower than one unit per second.
 */
export function rateText(
  completed: number,
  elapsedMs: number,
  singular = 'row',
  plural = 'rows',
): string {
  if (!Number.isFinite(completed) || !Number.isFinite(elapsedMs)) return ''
  if (completed <= 0 || elapsedMs <= 0) return ''
  const rate = (completed / elapsedMs) * 1000
  if (rate < 1) return `<1 ${plural}/s`
  const rounded = Math.round(rate)
  return `${rounded.toLocaleString('en-US')} ${rounded === 1 ? singular : plural}/s`
}
