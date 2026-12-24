import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { searchSystemUsers, type SystemUserSummary } from '../api/client'
import { Icon } from './Icon'

export interface SystemUserPickerProps {
  /** The input's id, so an external label can point at it (optional). */
  id?: string
  /** The chosen Mendix user id (decimal string), or '' when none is chosen. */
  value: string
  onChange: (id: string) => void
}

/** Users fetched per lazy page. */
const PAGE_SIZE = 20
/** Typing quiet time before the next search request. */
const SEARCH_DELAY_MS = 200

/** How one user reads in the input once selected: `Name (id)`. */
function systemUserLabel(user: SystemUserSummary): string {
  return user.name !== '' ? `${user.name} (${user.id})` : user.id
}

/**
 * The System user picker: a combobox that searches the connected app's
 * `System.User` table lazily as the user types (by name or id), offers a
 * dropdown of matches with Load more for further pages, and autocorrects an
 * exact name or id to the catalog's user and id. A numeric id typed directly
 * is also accepted as the value.
 */
export function SystemUserPicker({ id: idProp, value, onChange }: SystemUserPickerProps) {
  const generatedId = useId()
  const inputId = idProp ?? generatedId
  const listId = `${inputId}-users`

  const [query, setQuery] = useState(value)
  const [selected, setSelected] = useState<SystemUserSummary | null>(null)
  const [open, setOpen] = useState(false)
  const [users, setUsers] = useState<SystemUserSummary[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const sequence = useRef(0)
  const onChangeRef = useRef(onChange)
  useEffect(() => {
    onChangeRef.current = onChange
  }, [onChange])

  const selectedLabel = selected === null ? null : systemUserLabel(selected)
  // While a selected user's canonical label is shown, opening the list shows
  // the first page instead of searching for the label itself.
  const searchText = selectedLabel !== null && query === selectedLabel ? '' : query.trim()

  useEffect(() => {
    if (!open) return
    const seq = sequence.current + 1
    sequence.current = seq
    const timer = setTimeout(() => {
      searchSystemUsers(searchText, PAGE_SIZE, 0)
        .then((page) => {
          if (sequence.current !== seq) return
          setUsers(page.users)
          setHasMore(page.hasMore)
          setError('')
          if (searchText !== '') {
            const wanted = searchText.toLowerCase()
            const exact = page.users.find(
              (user) => user.id === searchText || user.name.toLowerCase() === wanted,
            )
            if (exact !== undefined) {
              setSelected(exact)
              setQuery(systemUserLabel(exact))
              onChangeRef.current(exact.id)
              setOpen(false)
            }
          }
        })
        .catch((searchError: unknown) => {
          if (sequence.current !== seq) return
          setError(searchError instanceof Error ? searchError.message : String(searchError))
          setUsers([])
          setHasMore(false)
        })
        .finally(() => {
          if (sequence.current === seq) setLoading(false)
        })
    }, SEARCH_DELAY_MS)
    return () => clearTimeout(timer)
  }, [open, searchText])

  function choose(user: SystemUserSummary) {
    setSelected(user)
    setQuery(systemUserLabel(user))
    onChangeRef.current(user.id)
    setOpen(false)
    setLoading(false)
    setError('')
  }

  function handleFocus() {
    setOpen(true)
    setLoading(true)
  }

  function handleChange(next: string) {
    setQuery(next)
    setOpen(true)
    setLoading(true)
    setError('')
    if (selected !== null && next === systemUserLabel(selected)) {
      return
    }
    if (selected !== null) setSelected(null)
    const trimmed = next.trim()
    // A numeric id can be typed directly (and still autocorrects once found).
    if (/^\d+$/.test(trimmed)) {
      onChangeRef.current(trimmed)
    } else {
      onChangeRef.current('')
    }
  }

  function handleBlur() {
    setOpen(false)
    setLoading(false)
    if (selected !== null) setQuery(systemUserLabel(selected))
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape') {
      setOpen(false)
      setLoading(false)
      if (selected !== null) setQuery(systemUserLabel(selected))
    }
  }

  function loadMore() {
    const seq = sequence.current
    setLoadingMore(true)
    setError('')
    searchSystemUsers(searchText, PAGE_SIZE, users.length)
      .then((page) => {
        if (sequence.current !== seq) return
        setUsers((current) => {
          const known = new Set(current.map((user) => user.id))
          return [...current, ...page.users.filter((user) => !known.has(user.id))]
        })
        setHasMore(page.hasMore)
      })
      .catch((moreError: unknown) => {
        if (sequence.current !== seq) return
        setError(moreError instanceof Error ? moreError.message : String(moreError))
      })
      .finally(() => {
        if (sequence.current === seq) setLoadingMore(false)
      })
  }

  return (
    <div className="form-field system-user-picker">
      <label htmlFor={inputId}>System user id</label>
      <div className="system-user-input">
        <input
          id={inputId}
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          autoComplete="off"
          value={query}
          placeholder="Search by name or id…"
          onFocus={handleFocus}
          onBlur={handleBlur}
          onChange={(event) => handleChange(event.target.value)}
          onKeyDown={handleKeyDown}
        />
        {open && (
          <ul id={listId} role="listbox" aria-label="System users" className="system-user-dropdown">
            {loading && <li className="system-user-status">Loading users…</li>}
            {!loading && error !== '' && (
              <li className="system-user-status system-user-error">{error}</li>
            )}
            {!loading && error === '' && users.length === 0 && (
              <li className="system-user-status">No matching users.</li>
            )}
            {!loading &&
              users.map((user) => (
                <li
                  key={user.id}
                  role="option"
                  aria-selected={selected?.id === user.id}
                  className="system-user-option"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(user)}
                >
                  <span className="system-user-name">{user.name !== '' ? user.name : '(no name)'}</span>
                  <span className="system-user-id">{user.id}</span>
                </li>
              ))}
            {!loading && hasMore && (
              <li className="system-user-more">
                <button
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={loadMore}
                  disabled={loadingMore}
                >
                  <Icon name="chevron-down" />
                  {loadingMore ? 'Loading more…' : 'Load more'}
                </button>
              </li>
            )}
          </ul>
        )}
      </div>
      <span className="insert-hint">Type a name or id — users load as you type.</span>
    </div>
  )
}
