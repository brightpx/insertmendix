/** A page of any list: the visible slice plus the bounds the pager shows. */
export interface Page<T> {
  items: T[]
  /** The clamped 1-based page number. */
  page: number
  totalPages: number
  /** 0-based index of the first item on this page. */
  start: number
  /** 0-based index just past the last item on this page. */
  end: number
  total: number
}

/**
 * Slices a list into one page. The requested page is clamped to the current
 * number of pages, so deleting rows or filtering a list never leaves the view
 * on an empty page.
 */
export function paginate<T>(items: readonly T[], requestedPage: number, pageSize: number): Page<T> {
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError(`pageSize must be a positive integer, got ${pageSize}`)
  }
  const total = items.length
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const page = Math.min(Math.max(1, Math.trunc(requestedPage) || 1), totalPages)
  const start = (page - 1) * pageSize
  const end = Math.min(start + pageSize, total)
  return { items: items.slice(start, end), page, totalPages, start, end, total }
}
