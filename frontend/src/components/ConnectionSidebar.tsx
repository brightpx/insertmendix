import { useId } from 'react'
import { savedSummary, type SavedConnection } from '../connectionForm'

export interface ConnectionSidebarProps {
  /** Connections saved during this page session, for reuse. */
  savedConnections: SavedConnection[]
  /** Name of the connection the session is currently opened with, if any. */
  activeName?: string
  /** Open the add-connection form in the middle column. */
  onAddConnection: () => void
  /** Load one into the connection form for editing. */
  onEdit: (entry: SavedConnection) => void
  /** Load one and connect with it right away. */
  onConnectNow: (entry: SavedConnection) => void
  /** Forget one saved connection. */
  onRemove: (name: string) => void
}

/**
 * The left sidebar: the way to add a connection, plus every connection saved
 * this session, ready to reuse - loaded into the form, connected with
 * directly, or removed. The active connection is marked. Passwords are never
 * shown here, and nothing is persisted beyond the page session.
 */
export function ConnectionSidebar({
  savedConnections,
  activeName,
  onAddConnection,
  onEdit,
  onConnectNow,
  onRemove,
}: ConnectionSidebarProps) {
  const headingId = useId()

  return (
    <aside className="panel sidebar" aria-labelledby={headingId}>
      <h2 id={headingId}>Connections</h2>
      <button type="button" className="sidebar-add-button" onClick={onAddConnection}>
        + Add connection
      </button>
      {savedConnections.length === 0 ? (
        <p className="insert-hint">
          No saved connections yet. Add one above - after a successful test or connect it is
          saved here automatically for reuse.
        </p>
      ) : (
        <ul className="saved-connection-list">
          {savedConnections.map((entry) => (
            <li
              key={entry.name}
              className={
                entry.name === activeName ? 'saved-connection is-active' : 'saved-connection'
              }
            >
              <span className="saved-connection-text">
                <strong>
                  {entry.name}{' '}
                  {entry.name === activeName && <span className="active-badge">Connected</span>}
                </strong>{' '}
                <span>{savedSummary(entry.value)}</span>
              </span>
              <span className="saved-connection-actions">
                <button type="button" onClick={() => onEdit(entry)}>
                  Edit
                </button>
                <button type="button" onClick={() => onConnectNow(entry)}>
                  Connect now
                </button>
                <button type="button" onClick={() => onRemove(entry.name)}>
                  Delete
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </aside>
  )
}
