import { Icon } from './Icon'

export interface PagerProps {
  /** Current 1-based page (already clamped by paginate). */
  page: number
  pageSize: number
  total: number
  onPageChange: (page: number) => void
  /** What one item is called in the counter, e.g. "Rows" or "Tables". */
  itemLabel?: string
  /** Accessible name for the pager region. */
  label?: string
}

/** Previous/Next controls with a "Rows 1–50 of 1000 · Page 1 of 20" counter. */
export function Pager({
  page,
  pageSize,
  total,
  onPageChange,
  itemLabel = 'Rows',
  label = 'Pagination',
}: PagerProps) {
  if (total <= pageSize) return null
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const current = Math.min(Math.max(1, page), totalPages)
  const start = (current - 1) * pageSize + 1
  const end = Math.min(current * pageSize, total)
  return (
    <div className="pager" aria-label={label}>
      <button
        type="button"
        onClick={() => onPageChange(Math.max(1, current - 1))}
        disabled={current <= 1}
      >
        <Icon name="chevron-left" />
        Previous
      </button>
      <span className="rows-page-info">
        {itemLabel} {start}–{end} of {total} · Page {current} of {totalPages}
      </span>
      <button
        type="button"
        onClick={() => onPageChange(Math.min(totalPages, current + 1))}
        disabled={current >= totalPages}
      >
        Next
        <Icon name="chevron-right" />
      </button>
    </div>
  )
}
