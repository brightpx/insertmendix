import { useId, useState } from 'react'
import type { EntitySummary } from '../api/client'

interface EntitySelectProps {
  entities: EntitySummary[]
  value: string
  onChange: (entityName: string) => void
}

/**
 * Picks one entity from the connected database's catalog by typing: the
 * input filters the suggestions as you type (native datalist autocomplete),
 * and a complete name corrects itself to the catalog's exact spelling and
 * selects that entity. Leaving the field with a partial or unknown name
 * falls back to the current selection. Specializations are listed but
 * disabled: inserting across an inheritance chain is not supported yet.
 */
export function EntitySelect({ entities, value, onChange }: EntitySelectProps) {
  const id = useId()
  const listId = `${id}-entities`
  // The typed text while the user edits; null follows the selected value, so
  // an outside selection (the first entity auto-picked on connect) shows up.
  const [draft, setDraft] = useState<string | null>(null)
  const text = draft ?? value

  function exactMatch(name: string): string | undefined {
    return entities.find(
      (entity) =>
        !entity.specialization && entity.entityName.toLowerCase() === name.trim().toLowerCase(),
    )?.entityName
  }

  function handleChange(next: string) {
    setDraft(next)
    const exact = exactMatch(next)
    if (exact !== undefined && exact !== value) {
      onChange(exact)
    }
  }

  function handleBlur() {
    setDraft(null)
  }

  return (
    <div className="entity-select">
      <label htmlFor={id}>Entity</label>
      <input
        id={id}
        list={listId}
        value={text}
        placeholder="Type to search entities…"
        autoComplete="off"
        onChange={(event) => handleChange(event.target.value)}
        onBlur={handleBlur}
      />
      <datalist id={listId}>
        {entities.map((entity) => (
          <option
            key={entity.entityName}
            value={entity.entityName}
            label={
              entity.specialization
                ? `${entity.entityName} (specialization - not supported yet)`
                : entity.entityName
            }
            disabled={entity.specialization}
          />
        ))}
      </datalist>
    </div>
  )
}
