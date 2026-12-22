import { useEffect, useId, useState } from 'react'
import {
  insertRows,
  mxcliRun,
  mxcliScript,
  previewSql,
  stageRows,
  type InsertResult,
  type MxcliRequest,
  type MxcliRunResult,
  type SqlPreview,
  type StageResult,
} from '../api/client'
import { emptyConnection, toConnectionRequest, type ConnectionFormValue } from '../connectionForm'
import type { AttributeMeta, RowDraft } from '../types'
import { ConnectionFields } from './ConnectionFields'

/** How long the rows must be quiet before the advisory preview is requested. */
const PREVIEW_DELAY_MS = 150

export interface InsertPanelProps {
  /** The selected entity's name, qualified as the backend catalog lists it. */
  entity: string
  /** The selected entity's attributes; none means there is nothing to insert yet. */
  attributes: AttributeMeta[]
  /** The rows to insert, as edited in the rows editor. */
  rows: RowDraft[]
  /** The connected database's name: a direct insert requires typing it. */
  databaseName: string
  /**
   * The Mendix system user id for owner/changed_by columns. The field starts
   * empty and follows this value until the user edits it - so the page can
   * fill in the first admin id whenever it finds it.
   */
  systemUserId?: string
}

type Tab = 'direct' | 'mxcli'

/** Which mxcli action is running, so only it is disabled. */
type MxcliBusy = '' | 'stage' | 'script' | 'run'

/**
 * A preview and the inputs it was computed for. It is only shown while those
 * inputs still match the panel, so a slow response can never display SQL for
 * rows that have since changed.
 */
interface PreviewState {
  entity: string
  rows: RowDraft[]
  systemUserId: string
  result: SqlPreview | null
  error: string
}

/** One error as text, whatever was thrown. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Rows as the API takes them: values only, keyed by attribute name. */
function rowValues(rows: RowDraft[]): Record<string, string>[] {
  return rows.map((row) => row.values)
}

/**
 * The insert panel, with one tab per insert path:
 *
 * - Direct: the advisory SQL preview, the system user id, the typed database
 *   name confirmation and Execute.
 * - mxcli: the staging connection, Stage rows, the generated MDL and Run mxcli.
 *
 * Connection credentials are only held in this component's state while the
 * panel is open; nothing here writes them anywhere.
 */
export function InsertPanel({
  entity,
  attributes,
  rows,
  databaseName,
  systemUserId: systemUserIdProp,
}: InsertPanelProps) {
  const headingId = useId()
  const directTabId = useId()
  const mxcliTabId = useId()
  const directPanelId = useId()
  const mxcliPanelId = useId()
  const userIdFieldId = useId()
  const confirmFieldId = useId()
  const mendixEntityFieldId = useId()
  const projectPathFieldId = useId()
  const scriptFieldId = useId()

  const [tab, setTab] = useState<Tab>('direct')

  // Direct insert.
  // Both editable values follow their props (the page may find the admin id or
  // select another entity later) until the user types - then the edit wins.
  const [systemUserIdEdit, setSystemUserIdEdit] = useState<string | null>(null)
  const systemUserId = systemUserIdEdit ?? systemUserIdProp ?? ''
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [confirmName, setConfirmName] = useState('')
  const [executing, setExecuting] = useState(false)
  const [insertResult, setInsertResult] = useState<InsertResult | null>(null)
  const [insertError, setInsertError] = useState('')

  // Staging + mxcli.
  const [staging, setStaging] = useState<ConnectionFormValue>(emptyConnection)
  const [mendixEntityEdit, setMendixEntityEdit] = useState<string | null>(null)
  const mendixEntity = mendixEntityEdit ?? entity
  const [projectPath, setProjectPath] = useState('')
  const [mxcliBusy, setMxcliBusy] = useState<MxcliBusy>('')
  const [staged, setStaged] = useState<StageResult | null>(null)
  const [script, setScript] = useState('')
  const [runResult, setRunResult] = useState<MxcliRunResult | null>(null)
  const [mxcliError, setMxcliError] = useState('')

  // The preview is advisory and read-only: debounce it so typing in a cell does
  // not fire one request per keystroke.
  useEffect(() => {
    if (tab !== 'direct' || entity === '' || rows.length === 0) {
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      previewSql(entity, rowValues(rows), systemUserId.trim())
        .then((result) => {
          if (cancelled) return
          setPreview({ entity, rows, systemUserId, result, error: '' })
        })
        .catch((error: unknown) => {
          if (cancelled) return
          setPreview({ entity, rows, systemUserId, result: null, error: errorMessage(error) })
        })
    }, PREVIEW_DELAY_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [tab, entity, rows, systemUserId])

  const currentPreview =
    preview !== null &&
    preview.entity === entity &&
    preview.rows === rows &&
    preview.systemUserId === systemUserId
      ? preview
      : null

  const canExecute =
    databaseName !== '' &&
    confirmName === databaseName &&
    systemUserId.trim() !== '' &&
    rows.length > 0 &&
    !executing

  async function handleExecute() {
    setExecuting(true)
    setInsertError('')
    setInsertResult(null)
    try {
      setInsertResult(await insertRows(entity, rowValues(rows), systemUserId.trim(), confirmName))
    } catch (error) {
      setInsertError(errorMessage(error))
    } finally {
      setExecuting(false)
    }
  }

  function mxcliRequest(): MxcliRequest {
    return {
      staging: toConnectionRequest(staging),
      entity,
      mendixEntity: mendixEntity.trim(),
      projectPath: projectPath.trim(),
    }
  }

  async function handleStage() {
    setMxcliBusy('stage')
    setMxcliError('')
    setStaged(null)
    setRunResult(null)
    // The staging table is rebuilt, so a script shown for the old one is stale.
    setScript('')
    try {
      setStaged(await stageRows(toConnectionRequest(staging), entity, rowValues(rows)))
    } catch (error) {
      setMxcliError(errorMessage(error))
    } finally {
      setMxcliBusy('')
    }
  }

  async function handleShowScript() {
    setMxcliBusy('script')
    setMxcliError('')
    setRunResult(null)
    try {
      setScript((await mxcliScript(mxcliRequest())).mdl)
    } catch (error) {
      setMxcliError(errorMessage(error))
    } finally {
      setMxcliBusy('')
    }
  }

  async function handleRunMxcli() {
    setMxcliBusy('run')
    setMxcliError('')
    setRunResult(null)
    try {
      setRunResult(await mxcliRun(mxcliRequest()))
    } catch (error) {
      setMxcliError(errorMessage(error))
    } finally {
      setMxcliBusy('')
    }
  }

  const targetReady = mendixEntity.trim() !== '' && projectPath.trim() !== ''

  if (attributes.length === 0) {
    return (
      <section className="panel insert-panel" aria-labelledby={headingId}>
        <h2 id={headingId}>Insert</h2>
        <p className="insert-hint">Select an entity and add rows to insert them.</p>
      </section>
    )
  }

  return (
    <section className="panel insert-panel" aria-labelledby={headingId}>
      <h2 id={headingId}>Insert</h2>

      <div className="tab-list" role="tablist" aria-label="Insert path">
        <button
          type="button"
          role="tab"
          id={directTabId}
          aria-selected={tab === 'direct'}
          aria-controls={directPanelId}
          onClick={() => setTab('direct')}
        >
          Direct
        </button>
        <button
          type="button"
          role="tab"
          id={mxcliTabId}
          aria-selected={tab === 'mxcli'}
          aria-controls={mxcliPanelId}
          onClick={() => setTab('mxcli')}
        >
          mxcli
        </button>
      </div>

      {tab === 'direct' ? (
        <div
          role="tabpanel"
          id={directPanelId}
          aria-labelledby={directTabId}
          className="tab-panel direct-panel"
        >
          <p className="warning-message">
            Stop the Mendix app before inserting: the runtime allocates ids from the same object
            sequence, so inserting while it runs risks id collisions.
          </p>

          <div className="form-field">
            <label htmlFor={userIdFieldId}>System user id</label>
            <input
              id={userIdFieldId}
              value={systemUserId}
              placeholder="The Mendix user id for owner and changed_by columns"
              onChange={(event) => setSystemUserIdEdit(event.target.value)}
            />
          </div>

          <h3>SQL preview</h3>
          {currentPreview === null ? (
            <p className="insert-hint">
              {rows.length === 0 ? 'Add rows to see the SQL.' : 'Loading the preview...'}
            </p>
          ) : currentPreview.error !== '' ? (
            <p className="error-message" role="alert">
              {currentPreview.error}
            </p>
          ) : currentPreview.result !== null ? (
            <>
              <pre className="sql-preview">{currentPreview.result.sql}</pre>
              <p className="insert-hint">
                Advisory: the ids are recomputed from a fresh sequence read when you execute.
              </p>
            </>
          ) : null}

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

          <button type="button" onClick={handleExecute} disabled={!canExecute}>
            {executing ? 'Executing...' : 'Execute'}
          </button>

          {insertError !== '' && (
            <p className="error-message" role="alert">
              {insertError}
            </p>
          )}
          {insertResult !== null && (
            <div className="insert-result">
              <p className="result-message">
                Inserted {insertResult.inserted} {insertResult.inserted === 1 ? 'row' : 'rows'}.
              </p>
              {insertResult.ids.length > 0 && (
                <p className="result-ids">Ids: {insertResult.ids.join(', ')}</p>
              )}
            </div>
          )}
        </div>
      ) : (
        <div
          role="tabpanel"
          id={mxcliPanelId}
          aria-labelledby={mxcliTabId}
          className="tab-panel mxcli-panel"
        >
          <h3>Staging connection</h3>
          <ConnectionFields labelPrefix="Staging " value={staging} onChange={setStaging} />

          <div className="form-field">
            <label htmlFor={mendixEntityFieldId}>Mendix entity</label>
            <input
              id={mendixEntityFieldId}
              value={mendixEntity}
              placeholder="Module.Entity"
              onChange={(event) => setMendixEntityEdit(event.target.value)}
            />
          </div>

          <div className="form-field">
            <label htmlFor={projectPathFieldId}>Project path (.mpr)</label>
            <input
              id={projectPathFieldId}
              value={projectPath}
              placeholder="D:\path\to\app.mpr"
              onChange={(event) => setProjectPath(event.target.value)}
            />
          </div>

          <div className="insert-actions">
            <button
              type="button"
              onClick={handleStage}
              disabled={mxcliBusy !== '' || rows.length === 0}
            >
              Stage rows
            </button>
            <button
              type="button"
              onClick={handleShowScript}
              disabled={mxcliBusy !== '' || !targetReady}
            >
              Show script
            </button>
            <button
              type="button"
              onClick={handleRunMxcli}
              disabled={mxcliBusy !== '' || !targetReady || script === ''}
            >
              Run mxcli
            </button>
          </div>

          {mxcliError !== '' && (
            <p className="error-message" role="alert">
              {mxcliError}
            </p>
          )}
          {staged !== null && (
            <p className="result-message">
              Staged {staged.rows} {staged.rows === 1 ? 'row' : 'rows'} in {staged.table}.
            </p>
          )}
          {script !== '' && (
            <div className="form-field script-field">
              <label htmlFor={scriptFieldId}>Generated MDL</label>
              <textarea
                id={scriptFieldId}
                className="mdl-script"
                readOnly
                rows={12}
                value={script}
              />
            </div>
          )}
          {runResult !== null && (
            <div className="mxcli-result">
              <p className="result-message">Exit code: {runResult.exitCode}</p>
              <pre className="mxcli-output">{runResult.output}</pre>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
