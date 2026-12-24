import { useId, useState } from 'react'
import type { EntitySummary } from '../api/client'
import { savedSummary, type SavedConnection } from '../connectionForm'
import { paginate } from '../pagination'
import { TABLE_DRAG_TYPE } from '../sqlSuggestions'
import { Icon } from './Icon'
import { Pager } from './Pager'

/** Tables shown per page in the sidebar list. */
const TABLE_PAGE_SIZE = 50

export interface ConnectionSidebarProps {
  /** Connections saved during this page session, for reuse. */
  savedConnections: SavedConnection[]
  /** Name of the connection the session is currently opened with, if any. */
  activeName?: string
  /** Entities (tables) of the connected database; empty before connecting. */
  entities: EntitySummary[]
  /** The entity currently selected to work with. */
  selectedEntity: string
  /** Open the add-connection form in the middle column. */
  onAddConnection: () => void
  /** Load one into the connection form for editing. */
  onEdit: (entry: SavedConnection) => void
  /** Load one and connect with it right away. */
  onConnectNow: (entry: SavedConnection) => void
  /** Forget one saved connection. */
  onRemove: (name: string) => void
  /** Pick the table to work with from the list. */
  onSelectEntity: (entityName: string) => void
}

/**
 * The left sidebar: the way to add a connection, every connection saved this
 * session, and the tables of the connected database as a searchable list -
 * clicking one selects it for the rows editor instead of a dropdown in the
 * page. Passwords are never shown here.
 */
export function ConnectionSidebar({
  savedConnections,
  activeName,
  entities,
  selectedEntity,
  onAddConnection,
  onEdit,
  onConnectNow,
  onRemove,
  onSelectEntity,
}: ConnectionSidebarProps) {
  const headingId = useId()
  const tablesHeadingId = useId()
  const searchId = useId()
  const [search, setSearch] = useState('')
  const [tablePage, setTablePage] = useState(1)

  const query = search.trim().toLowerCase()
  const visibleEntities =
    query === ''
      ? entities
      : entities.filter(
          (entity) =>
            entity.entityName.toLowerCase().includes(query) ||
            entity.tableName.toLowerCase().includes(query),
        )
  const tableInfo = paginate(visibleEntities, tablePage, TABLE_PAGE_SIZE)

  return (
    <aside className="panel sidebar" aria-labelledby={headingId}>
      <h2 id={headingId}>Connections</h2>
      <button type="button" className="sidebar-add-button" onClick={onAddConnection}>
        <Icon name="plus" />
        Add connection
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
                  <Icon name="pencil" />
                  Edit
                </button>
                <button
                  type="button"
                  aria-label="Connect now"
                  onClick={() => onConnectNow(entry)}
                >
                  <Icon name="plug" />
                  Connect
                </button>
                <button type="button" onClick={() => onRemove(entry.name)}>
                  <Icon name="trash" />
                  Delete
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}

      <h2 id={tablesHeadingId} className="sidebar-tables-heading">
        Tables
      </h2>
      {entities.length === 0 ? (
        <p className="insert-hint">Connect to a database to list its tables.</p>
      ) : (
        <>
          <div className="table-search">
            <label htmlFor={searchId} className="visually-hidden">
              Search tables
            </label>
            <input
              id={searchId}
              type="search"
              value={search}
              placeholder={`Search ${entities.length} tables...`}
              onChange={(event) => {
                setSearch(event.target.value)
                setTablePage(1)
              }}
            />
          </div>
          {visibleEntities.length === 0 ? (
            <p className="insert-hint">No tables match “{search.trim()}”.</p>
          ) : (
            <>
              <ul className="table-list" aria-labelledby={tablesHeadingId}>
                {tableInfo.items.map((entity) => {
                  const selected = entity.entityName === selectedEntity
                  const label = entity.specialization
                    ? `${entity.entityName} (specialization - not supported yet)`
                    : entity.entityName
                  return (
                    <li key={entity.entityName}>
                      <button
                        type="button"
                        className={selected ? 'table-item is-selected' : 'table-item'}
                        data-entity={entity.entityName}
                        title={
                          entity.specialization
                            ? label
                            : `${label} — drag into the SQL Console to create a SELECT * query`
                        }
                        aria-pressed={selected}
                        disabled={entity.specialization}
                        draggable={!entity.specialization}
                        onDragStart={(event) => {
                          // Only our own type: a text/plain payload would also be
                          // dropped by CodeMirror's own text handler, inserting twice.
                          event.dataTransfer.setData(TABLE_DRAG_TYPE, entity.tableName)
                          event.dataTransfer.effectAllowed = 'copy'
                        }}
                        onClick={() => onSelectEntity(entity.entityName)}
                      >
                        <span className="table-item-name">{entity.entityName}</span>
                        <span className="table-item-table">{entity.tableName}</span>
                      </button>
                    </li>
                  )
                })}
              </ul>
              <Pager
                page={tableInfo.page}
                pageSize={TABLE_PAGE_SIZE}
                total={tableInfo.total}
                onPageChange={setTablePage}
                itemLabel="Tables"
                label="Table list pages"
              />
            </>
          )}
        </>
      )}
    </aside>
  )
}
