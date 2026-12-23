import { useId } from 'react'
import { savedSummary, type SavedConnection } from '../connectionForm'

export interface ConnectionSidebarProps {
  /** Connections saved during this page session, for reuse. */
  savedConnections: SavedConnection[]
  /** Load one into the connection form. */
  onUse: (entry: SavedConnection) => void
  /** Load one and connect with it right away. */
  onConnectNow: (entry: SavedConnection) => void
  /** Forget one saved connection. */
  onRemove: (name: string) => void
}

/**
 * The left sidebar: every connection saved this session, ready to reuse -
 * loaded into the form, connected with directly, or removed. Passwords are
 * never shown here, and nothing is persisted beyond the page session.
 */
export function ConnectionSidebar({ savedConnections, onUse, onConnectNow, onRemove }: ConnectionSidebarProps) {
  const headingId = useId()

  return (
    <aside className="panel sidebar" aria-labelledby={headingId}>
      <h2 id={headingId}>Connections</h2>
      {savedConnections.length === 0 ? (
        <p className="insert-hint">
          No saved connections yet. Connect with the form and the connection appears here for
          reuse.
        </p>
      ) : (
        <ul className="saved-connection-list">
          {savedConnections.map((entry) => (
            <li key={entry.name} className="saved-connection">
              <span className="saved-connection-text">
                <strong>{entry.name}</strong> <span>{savedSummary(entry.value)}</span>
              </span>
              <span className="saved-connection-actions">
                <button type="button" onClick={() => onUse(entry)}>
                  Use
                </button>
                <button type="button" onClick={() => onConnectNow(entry)}>
                  Connect now
                </button>
                <button type="button" onClick={() => onRemove(entry.name)}>
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </aside>
  )
}
