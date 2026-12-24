import { useId, useState } from 'react'
import { runConsoleQuery, type ConsoleQueryResult } from '../api/client'
import { BusyButton } from './BusyButton'
import { Icon } from './Icon'

export interface SqlConsoleProps {
  /** The connected database's name; empty until connected. */
  databaseName: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function csvCell(value: string | null): string {
  if (value === null) return ''
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

/**
 * The SQL Console menu: run SELECT queries and view the result grid, export
 * it as CSV, or run write/DDL statements after typing the connected database's
 * name in confirmation.
 */
export function SqlConsole({ databaseName }: SqlConsoleProps) {
  const queryFieldId = useId()
  const confirmFieldId = useId()

  const [sql, setSql] = useState('')
  const [confirmName, setConfirmName] = useState('')
  const [result, setResult] = useState<ConsoleQueryResult | null>(null)
  const [error, setError] = useState('')
  const [running, setRunning] = useState(false)

  async function handleRun() {
    if (sql.trim() === '') {
      setError('Enter a SQL query')
      return
    }
    setRunning(true)
    setError('')
    setResult(null)
    try {
      setResult(await runConsoleQuery(sql, confirmName.trim()))
    } catch (queryError) {
      setError(errorMessage(queryError))
    } finally {
      setRunning(false)
    }
  }

  function resultDownloadHref(): string {
    if (result === null || result.kind !== 'select' || result.columns === undefined) return ''
    const lines = [
      result.columns.map(csvCell).join(','),
      ...(result.rows ?? []).map((row) => row.map(csvCell).join(',')),
    ]
    return `data:text/csv;charset=utf-8,${encodeURIComponent(lines.join('\r\n'))}`
  }

  if (databaseName === '') {
    return (
      <section className="panel sql-console">
        <h2>SQL Console</h2>
        <p className="insert-hint">Connect to a database first.</p>
      </section>
    )
  }

  const downloadHref = resultDownloadHref()

  return (
    <section className="panel sql-console">
      <h2>SQL Console</h2>
      <p className="insert-hint">
        Run a query against <strong>{databaseName}</strong>. SELECT queries run directly; write
        statements (INSERT, UPDATE, DELETE, DDL) require typing the database name below.
      </p>

      <div className="form-field console-query-field">
        <label htmlFor={queryFieldId}>SQL query</label>
        <textarea
          id={queryFieldId}
          className="sql-editor"
          rows={7}
          value={sql}
          placeholder="SELECT * FROM ..."
          spellCheck={false}
          onChange={(event) => setSql(event.target.value)}
        />
      </div>

      <div className="console-actions">
        <BusyButton
          type="button"
          onClick={() => void handleRun()}
          disabled={running || sql.trim() === ''}
          busy={running}
          progressLabel="Query progress"
        >
          <Icon name="play" />
          {running ? 'Running...' : 'Run query'}
        </BusyButton>
        <div className="form-field console-confirm-field">
          <label htmlFor={confirmFieldId}>Confirm database name (for writes)</label>
          <input
            id={confirmFieldId}
            value={confirmName}
            placeholder={`Type "${databaseName}" to allow writes`}
            onChange={(event) => setConfirmName(event.target.value)}
          />
        </div>
      </div>

      {error !== '' && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}

      {result !== null && result.kind === 'write' && (
        <p className="result-message">
          Executed: {result.affected ?? 0} {(result.affected ?? 0) === 1 ? 'row' : 'rows'} affected
          {' '}({result.durationMs} ms)
        </p>
      )}

      {result !== null && result.kind === 'select' && (
        <>
          <p className="result-message">
            {result.rowCount ?? 0} {(result.rowCount ?? 0) === 1 ? 'row' : 'rows'} in{' '}
            {result.durationMs} ms
            {result.truncated === true && ' (showing the first 1,000 rows)'}
          </p>
          {(result.columns?.length ?? 0) > 0 && (
            <div className="table-scroll">
              <table className="data-table console-result">
                <thead>
                  <tr>
                    {result.columns!.map((column, index) => (
                      <th key={`${column}-${index}`}>{column}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {(result.rows ?? []).map((row, rowIndex) => (
                    <tr key={rowIndex}>
                      {row.map((cell, cellIndex) =>
                        cell === null ? (
                          <td key={cellIndex}>
                            <span className="cell-null">NULL</span>
                          </td>
                        ) : (
                          <td key={cellIndex}>{cell}</td>
                        ),
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="console-download">
            <a className="download-link" href={downloadHref} download="query-result.csv">
              Download CSV
            </a>
          </div>
        </>
      )}
    </section>
  )
}
