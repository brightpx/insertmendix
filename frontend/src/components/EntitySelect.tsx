import { useId } from 'react'
import type { EntitySummary } from '../api/client'

interface EntitySelectProps {
  entities: EntitySummary[]
  value: string
  onChange: (entityName: string) => void
}

/**
 * Picks one entity from the connected database's catalog. Specializations are
 * listed but disabled: inserting across an inheritance chain is not supported
 * yet, and the option says so instead of silently vanishing.
 */
export function EntitySelect({ entities, value, onChange }: EntitySelectProps) {
  const id = useId()

  return (
    <div className="entity-select">
      <label htmlFor={id}>Entity</label>
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)}>
        {entities.map((entity) => (
          <option
            key={entity.entityName}
            value={entity.entityName}
            disabled={entity.specialization}
          >
            {entity.specialization
              ? `${entity.entityName} (specialization - not supported yet)`
              : entity.entityName}
          </option>
        ))}
      </select>
    </div>
  )
}
