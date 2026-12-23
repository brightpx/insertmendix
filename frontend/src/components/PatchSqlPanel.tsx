import { useId, useState } from 'react'
import {
  patchSqlFile,
  runPatchedSql,
  type SqlPatchResult,
  type SqlPatchRunResult,
} from '../api/client'
import { paginate } from '../pagination'
import { BusyButton } from './BusyButton'
import { Pager } from './Pager'
import { ProgressBar } from './ProgressBar'

/** Mapping rows shown per page; a large file can rewrite thousands of ids. */
const MAPPING_PAGE_SIZE = 50
/** Characters of patched SQL shown in the preview; the download is always full. */
const PATCHED_PREVIEW_LIMIT = 20_000

export interface PatchSqlPanelProps {
  /** The connected database's name: executing a patch requires typing it. */
  databaseName: string
}

/** One error as text, whatever was thrown. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The SQL file patch panel: upload a `.sql` file, see the id mapping and the
 * corrected file, download it, and optionally execute it after typing the
 * connected database's name.
 *
 * Patching itself is read-only on the database; execution runs the patched
 * file in one transaction on the backend. Nothing here holds connection
 * details.
 */
export function PatchSqlPanel({ databaseName }: PatchSqlPanelProps) {
  const headingId = useId()
  const fileFieldId = useId()
  const confirmFieldId = useId()

  const [fileName, setFileName] = useState('')
  const [sourceSql, setSourceSql] = useState('')
  const [result, setResult] = useState<SqlPatchResult | null>(null)
  const [patching, setPatching] = useState(false)
  const [error, setError] = useState('')
  const [confirmName, setConfirmName] = useState('')
  const [executing, setExecuting] = useState(false)
  const [runResult, setRunResult] = useState<SqlPatchRunResult | null>(null)
  const [mappingPage, setMappingPage] = useState(1)

  async function handleFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    if (file === undefined) return
    setFileName(file.name)
    setError('')
    setResult(null)
    setRunResult(null)
    setMappingPage(1)
    // A confirmation belongs to one file: a new upload starts unconfirmed.
    setConfirmName('')
    setPatching(true)
    try {
      const sql = await file.text()
      setSourceSql(sql)
      setResult(await patchSqlFile(sql))
    } catch (patchError) {
      setError(errorMessage(patchError))
    } finally {
      setPatching(false)
    }
  }

  const canExecute =
    result !== null &&
    databaseName !== '' &&
    confirmName === databaseName &&
    runResult === null &&
    !executing

  async function handleExecute() {
    setExecuting(true)
    setError('')
    try {
      setRunResult(await runPatchedSql(sourceSql, confirmName))
    } catch (runError) {
      setError(errorMessage(runError))
    } finally {
      setExecuting(false)
    }
  }

  // A data URI keeps the download a plain link: no DOM plumbing, no revoked
  // object URL left behind.
  const downloadHref =
    result === null
      ? undefined
      : `data:text/plain;charset=utf-8,${encodeURIComponent(result.patchedSql)}`
  const mappingInfo =
    result === null ? null : paginate(result.mapping, mappingPage, MAPPING_PAGE_SIZE)
  const patchedPreview =
    result === null ? '' : result.patchedSql.slice(0, PATCHED_PREVIEW_LIMIT)
  const patchedTruncated =
    result !== null && result.patchedSql.length > PATCHED_PREVIEW_LIMIT

  return (
    <section className="panel patch-sql-panel" aria-labelledby={headingId}>
      <h2 id={headingId}>Patch SQL file</h2>
      <p className="insert-hint">
        Upload a .sql file of INSERT statements: the Mendix ids it carries are checked against the
        connected database and one consistent new id is assigned per object. The database itself is
        only read.
      </p>

      <div className="form-field">
        <label htmlFor={fileFieldId}>SQL file</label>
        <input id={fileFieldId} type="file" accept=".sql,text/plain" onChange={handleFile} />
      </div>

      {patching && (
        <div className="inline-progress" role="status">
          <p className="insert-hint">Patching {fileName}...</p>
          <ProgressBar label="Patch SQL file progress" />
        </div>
      )}

      {error !== '' && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}

      {result !== null && (
        <>
          <h3>Id mapping</h3>
          {result.mapping.length === 0 ? (
            <p className="insert-hint">Every id in the file is valid: nothing was rewritten.</p>
          ) : (
            <>
              <div className="table-scroll">
                <table className="patch-preview">
                  <thead>
                    <tr>
                      <th>Entity</th>
                      <th>Old id</th>
                      <th>New id</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(mappingInfo?.items ?? []).map((entry, index) => (
                      // A duplicated id can be mapped twice: only the position is unique.
                      <tr key={`${entry.entity}-${entry.oldId}-${(mappingInfo?.start ?? 0) + index}`}>
                        <td>{entry.entity}</td>
                        <td>{entry.oldId}</td>
                        <td>{entry.newId}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {mappingInfo !== null && (
                <Pager
                  page={mappingInfo.page}
                  pageSize={MAPPING_PAGE_SIZE}
                  total={mappingInfo.total}
                  onPageChange={setMappingPage}
                  itemLabel="Mappings"
                  label="Id mapping pages"
                />
              )}
            </>
          )}
          {result.unparsed > 0 && (
            <p className="insert-hint">
              {result.unparsed} {result.unparsed === 1 ? 'statement was' : 'statements were'} passed
              through unchanged (not a plain INSERT into a known Mendix table).
            </p>
          )}

          <h3>Patched SQL</h3>
          <pre className="sql-preview">{patchedPreview}</pre>
          {patchedTruncated && (
            <p className="insert-hint">
              Showing the first {PATCHED_PREVIEW_LIMIT.toLocaleString()} of{' '}
              {result.patchedSql.length.toLocaleString()} characters; the download has the full file.
            </p>
          )}
          <a className="download-link" href={downloadHref} download="patched.sql">
            Download patched SQL
          </a>

          <h3>Execute (optional)</h3>
          <p className="warning-message">
            Stop the Mendix app before executing: the runtime allocates ids from the same object
            sequence. The whole file runs in one transaction and is rolled back on any failure.
          </p>
          <div className="form-field">
            <label htmlFor={confirmFieldId}>Confirm database name</label>
            <input
              id={confirmFieldId}
              value={confirmName}
              onChange={(event) => setConfirmName(event.target.value)}
            />
          </div>
          <p className="insert-hint">
            {databaseName === ''
              ? 'Connect to a database first.'
              : `Type "${databaseName}" exactly to enable Execute.`}
          </p>

          <BusyButton
            type="button"
            onClick={handleExecute}
            disabled={!canExecute}
            busy={executing}
            progressLabel="Patch SQL execute progress"
          >
            {executing ? 'Executing...' : 'Execute'}
          </BusyButton>
          {runResult !== null && (
            <p className="result-message">Executed {runResult.executed} statements.</p>
          )}
        </>
      )}
    </section>
  )
}
