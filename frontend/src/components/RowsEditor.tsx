import { useId, useState } from 'react'
import type { AssociationMeta } from '../api/client'
import { attributeKind, type AttributeKind, type AttributeMeta, type RowDraft } from '../types'

/** Upper bound for a single bulk add; more rows at once is a mistake, not a plan. */
const MAX_BULK_ROWS = 1000

interface RowsEditorProps {
  attributes: AttributeMeta[]
  /** The entity's associations; only column storage on this table is editable. */
  associations?: AssociationMeta[]
  rows: RowDraft[]
  onChange: (rows: RowDraft[]) => void
  /** Known enumeration values per attribute name. */
  options?: Record<string, string[]>
}

/** One empty row with a stable key; keys are never reused or reordered. */
function emptyRow(): RowDraft {
  return { key: crypto.randomUUID(), values: {} }
}

/** Reads the bulk input as a count in 1..MAX_BULK_ROWS (1 when it is not a number). */
function bulkCount(value: string): number {
  const parsed = Math.trunc(Number(value))
  if (!Number.isFinite(parsed)) return 1
  return Math.min(Math.max(parsed, 1), MAX_BULK_ROWS)
}

function kindOf(attribute: AttributeMeta): AttributeKind {
  return attribute.kind ?? attributeKind(attribute.sqlType)
}

interface CellInputProps {
  attribute: AttributeMeta
  label: string
  value: string
  options: string[]
  onChange: (value: string) => void
}

/** The input for one cell, chosen by the attribute's kind. */
function CellInput({ attribute, label, value, options, onChange }: CellInputProps) {
  switch (kindOf(attribute)) {
    case 'boolean':
      return (
        <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
          <option value="">(not set)</option>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      )
    case 'number':
      return (
        <input
          aria-label={label}
          type="number"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )
    case 'date':
      return (
        <input
          aria-label={label}
          type="date"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )
    case 'enum': {
      const distinct = [...new Set(options)]
      if (distinct.length === 0) {
        // No known values: free text is the honest fallback.
        return (
          <input
            aria-label={label}
            type="text"
            value={value}
            onChange={(event) => onChange(event.target.value)}
          />
        )
      }
      // Keep a value that is not in the list selectable instead of dropping it.
      const choices = value !== '' && !distinct.includes(value) ? [...distinct, value] : distinct
      return (
        <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
          <option value="">(not set)</option>
          {choices.map((choice) => (
            <option key={choice} value={choice}>
              {choice}
            </option>
          ))}
        </select>
      )
    }
    case 'unsupported':
      return (
        <input
          aria-label={label}
          type="text"
          value={value}
          placeholder="Not supported"
          title="This attribute type is not supported yet"
          disabled
        />
      )
    case 'text':
    default:
      return (
        <input
          aria-label={label}
          type="text"
          value={value}
          maxLength={attribute.length ?? undefined}
          onChange={(event) => onChange(event.target.value)}
        />
      )
  }
}

/**
 * The editable rows table: one typed column per attribute, one target-id
 * column per column-storage association on this table, plus add, bulk add and
 * delete. It is controlled - every change is reported as a fresh array so the
 * parent owns the rows and their keys.
 */
export function RowsEditor({
  attributes,
  associations = [],
  rows,
  onChange,
  options = {},
}: RowsEditorProps) {
  const headingId = useId()
  const bulkId = useId()
  const [bulk, setBulk] = useState('1')

  // Only an association whose FK column is on this entity's table can be
  // written with the row; junction tables are separate rows.
  const editableAssociations = associations.filter(
    (association) => association.storage === 1 && association.column !== '',
  )
  const junctionAssociations = associations.filter((association) => association.storage === 2)
  const hasInputs =
    attributes.length > 0 || editableAssociations.length > 0 || junctionAssociations.length > 0

  function updateCell(rowKey: string, attributeName: string, value: string) {
    onChange(
      rows.map((row) =>
        row.key === rowKey
          ? { ...row, values: { ...row.values, [attributeName]: value } }
          : row,
      ),
    )
  }

  function updateAssociation(rowKey: string, associationName: string, value: string) {
    onChange(
      rows.map((row) =>
        row.key === rowKey
          ? { ...row, associations: { ...row.associations, [associationName]: value } }
          : row,
      ),
    )
  }

  function addRows(count: number) {
    onChange([...rows, ...Array.from({ length: count }, emptyRow)])
  }

  function deleteRow(rowKey: string) {
    onChange(rows.filter((row) => row.key !== rowKey))
  }

  return (
    <section className="panel rows-editor" aria-labelledby={headingId}>
      <h2 id={headingId}>Rows</h2>

      {!hasInputs ? (
        <p className="rows-hint">Select an entity to edit its rows.</p>
      ) : (
        <>
          <div className="table-scroll">
            <table className="rows-table">
              <thead>
              <tr>
                {attributes.map((attribute) => (
                  <th key={attribute.name} scope="col">
                    {attribute.name}
                  </th>
                ))}
                {editableAssociations.map((association) => (
                  <th key={association.name} scope="col">
                    {association.name}
                  </th>
                ))}
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={row.key}>
                  {attributes.map((attribute) => (
                    <td key={attribute.name}>
                      <CellInput
                        attribute={attribute}
                        label={`${attribute.name} row ${rowIndex + 1}`}
                        value={row.values[attribute.name] ?? ''}
                        options={options[attribute.name] ?? []}
                        onChange={(value) => updateCell(row.key, attribute.name, value)}
                      />
                    </td>
                  ))}
                  {editableAssociations.map((association) => (
                    <td key={association.name}>
                      <input
                        aria-label={`${association.name} row ${rowIndex + 1}`}
                        type="text"
                        inputMode="numeric"
                        placeholder="Target id"
                        value={row.associations?.[association.name] ?? ''}
                        onChange={(event) =>
                          updateAssociation(row.key, association.name, event.target.value)
                        }
                      />
                    </td>
                  ))}
                  <td>
                    <button
                      type="button"
                      aria-label={`Delete row ${rowIndex + 1}`}
                      onClick={() => deleteRow(row.key)}
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
              </tbody>
            </table>
          </div>

          {junctionAssociations.length > 0 && (
            <p className="rows-hint">
              Junction associations are read-only here (their rows live in a separate
              table): {junctionAssociations.map((association) => association.name).join(', ')}
            </p>
          )}

          <div className="rows-actions">
            <button type="button" onClick={() => addRows(1)}>
              Add row
            </button>
            <label htmlFor={bulkId}>Empty rows to add</label>
            <input
              id={bulkId}
              type="number"
              min={1}
              max={MAX_BULK_ROWS}
              value={bulk}
              onChange={(event) => setBulk(event.target.value)}
            />
            <button type="button" onClick={() => addRows(bulkCount(bulk))}>
              Add empty rows
            </button>
          </div>
        </>
      )}
    </section>
  )
}
