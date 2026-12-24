import { useEffect, useId, useState } from 'react'
import {
  getInsertJob,
  getStageJob,
  mxcliRun,
  mxcliScript,
  previewSql,
  queueInsertRows,
  queueStageRows,
  type InsertJobSnapshot,
  type InsertResult,
  type MxcliRequest,
  type MxcliRunResult,
  type ProgressJobSnapshot,
  type SqlPreview,
  type StageResult,
} from '../api/client'
import { emptyConnection, toConnectionRequest, type ConnectionFormValue } from '../connectionForm'
import { rateText } from '../rate'
import type { AttributeMeta, RowDraft } from '../types'
import { BusyButton } from './BusyButton'
import { ConnectionFields } from './ConnectionFields'
import { Icon } from './Icon'
import { SystemUserPicker } from './SystemUserPicker'

/** How long the rows must be quiet before the advisory preview is requested. */
const PREVIEW_DELAY_MS = 150

/** The advisory preview only builds this many rows, so 1000+ rows stay fast. */
export const PREVIEW_ROW_LIMIT = 50

/** How often the UI polls a queued Execute job for progress. */
const QUEUE_POLL_MS = 250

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

/**
 * What the mxcli actions produced, tagged with the inputs it was produced for.
 * It is only shown - and Run only offered - while those still match, so the
 * user can never review one script and execute another.
 */
interface MxcliResults {
  /** The request, as {@link mxcliRequestKey} serializes it. */
  requestKey: string
  /** The rows reference the results belong to (rows decide what was staged). */
  rows: RowDraft[]
  staged: StageResult | null
  mdl: string
  run: MxcliRunResult | null
}

/** One error as text, whatever was thrown. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Rows as the staging path takes them: attribute values only. */
function rowValues(rows: RowDraft[]): Record<string, string>[] {
  return rows.map((row) => row.values)
}

/**
 * Rows as the direct insert path takes them: attribute and association values
 * together, keyed by name. Only the direct path can write associations; the
 * mxcli import maps attributes.
 */
function directRowValues(rows: RowDraft[]): Record<string, string>[] {
  return rows.map((row) => ({ ...row.values, ...row.associations }))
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
  const [insertJob, setInsertJob] = useState<InsertJobSnapshot | null>(null)
  // Rows/s measured when each poll arrived, not while rendering.
  const [insertRate, setInsertRate] = useState('')
  const [insertResult, setInsertResult] = useState<InsertResult | null>(null)
  const [insertError, setInsertError] = useState('')

  // Staging + mxcli.
  const [staging, setStaging] = useState<ConnectionFormValue>(emptyConnection)
  const [mendixEntityEdit, setMendixEntityEdit] = useState<string | null>(null)
  const mendixEntity = mendixEntityEdit ?? entity
  const [projectPath, setProjectPath] = useState('')
  const [mxcliBusy, setMxcliBusy] = useState<MxcliBusy>('')
  const [stageJob, setStageJob] = useState<ProgressJobSnapshot<StageResult> | null>(null)
  const [mxcliResults, setMxcliResults] = useState<MxcliResults | null>(null)
  const [mxcliError, setMxcliError] = useState('')

  // The preview is advisory and read-only: debounce it so typing in a cell does
  // not fire one request per keystroke.
  useEffect(() => {
    if (tab !== 'direct' || entity === '' || rows.length === 0) {
      return
    }
    let cancelled = false
    const previewRows = directRowValues(rows.slice(0, PREVIEW_ROW_LIMIT))
    const timer = setTimeout(() => {
      previewSql(entity, previewRows, systemUserId.trim())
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
    setInsertJob(null)
    setInsertRate('')
    const startedAt = performance.now()
    try {
      const started = await queueInsertRows(
        entity,
        directRowValues(rows),
        systemUserId.trim(),
        confirmName,
      )
      for (;;) {
        const job = await getInsertJob(started.jobId)
        setInsertJob(job)
        setInsertRate(rateText(job.processedRows, performance.now() - startedAt))
        if (job.status === 'done') {
          setInsertResult({ inserted: job.inserted ?? 0, ids: job.ids ?? [] })
          break
        }
        if (job.status === 'error') {
          throw new Error(job.error ?? 'Could not write to the database')
        }
        await new Promise((resolve) => setTimeout(resolve, QUEUE_POLL_MS))
      }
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

  // One key for everything the mxcli actions send. mxcliRequest builds its
  // object in a fixed order, so the serialization is stable.
  const mxcliRequestKey = JSON.stringify(mxcliRequest())
  const currentMxcli =
    mxcliResults !== null &&
    mxcliResults.requestKey === mxcliRequestKey &&
    mxcliResults.rows === rows
      ? mxcliResults
      : null

  /** Records an action's output, keeping only the results that are still current. */
  function recordMxcli(patch: Partial<Pick<MxcliResults, 'staged' | 'mdl' | 'run'>>) {
    setMxcliResults({
      requestKey: mxcliRequestKey,
      rows,
      staged: currentMxcli?.staged ?? null,
      mdl: currentMxcli?.mdl ?? '',
      run: currentMxcli?.run ?? null,
      ...patch,
    })
  }

  async function handleStage() {
    setMxcliBusy('stage')
    setMxcliError('')
    setStageJob(null)
    try {
      const started = await queueStageRows(
        toConnectionRequest(staging),
        entity,
        rowValues(rows),
      )
      for (;;) {
        const job = await getStageJob(started.jobId)
        setStageJob(job)
        if (job.status === 'done') {
          if (job.result !== undefined) {
            // The staging table was rebuilt: the old script and run output are gone.
            recordMxcli({ staged: job.result, mdl: '', run: null })
          }
          break
        }
        if (job.status === 'error') {
          throw new Error(job.error ?? 'Could not write to the staging database')
        }
        await new Promise((resolve) => setTimeout(resolve, QUEUE_POLL_MS))
      }
    } catch (error) {
      setMxcliError(errorMessage(error))
    } finally {
      setMxcliBusy('')
    }
  }

  async function handleShowScript() {
    setMxcliBusy('script')
    setMxcliError('')
    try {
      const mdl = (await mxcliScript(mxcliRequest())).mdl
      recordMxcli({ mdl, run: null })
    } catch (error) {
      setMxcliError(errorMessage(error))
    } finally {
      setMxcliBusy('')
    }
  }

  async function handleRunMxcli() {
    setMxcliBusy('run')
    setMxcliError('')
    try {
      const run = await mxcliRun(mxcliRequest())
      recordMxcli({ run })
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
          <Icon name="zap" />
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
          <Icon name="terminal" />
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

          <SystemUserPicker
            id={userIdFieldId}
            value={systemUserId}
            onChange={(id) => setSystemUserIdEdit(id)}
          />

          <h3>SQL preview</h3>
          {rows.length > PREVIEW_ROW_LIMIT && (
            <p className="insert-hint">
              Preview shows the first {PREVIEW_ROW_LIMIT} of {rows.length} rows; Execute inserts
              all {rows.length} rows.
            </p>
          )}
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

          <BusyButton
            type="button"
            onClick={handleExecute}
            disabled={!canExecute}
            busy={executing}
            progress={{
              value: insertJob?.processedRows ?? 0,
              max: insertJob?.totalRows && insertJob.totalRows > 0 ? insertJob.totalRows : rows.length,
            }}
            progressLabel="Insert progress"
          >
            <Icon name="play" />
            {executing ? 'Executing...' : 'Execute'}
          </BusyButton>

          {insertJob !== null && insertJob.status !== 'done' && (
            <div className="insert-queue-status" role="status">
              <p className="result-message">
                {insertJob.status === 'queued'
                  ? 'Queued'
                  : `Inserting: ${insertJob.processedRows} / ${insertJob.totalRows} rows`}{' '}
                {insertJob.status !== 'queued' && insertRate}
              </p>
            </div>
          )}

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
            <BusyButton
              type="button"
              onClick={handleStage}
              disabled={mxcliBusy !== '' || rows.length === 0}
              busy={mxcliBusy === 'stage'}
              progress={{
                value: stageJob?.processed ?? 0,
                max: stageJob?.total && stageJob.total > 0 ? stageJob.total : rows.length,
              }}
              progressLabel="Stage rows progress"
            >
              <Icon name="layers" />
              Stage rows
            </BusyButton>
            <BusyButton
              type="button"
              onClick={handleShowScript}
              disabled={mxcliBusy !== '' || !targetReady}
              busy={mxcliBusy === 'script'}
              progressLabel="Show script progress"
            >
              <Icon name="file-text" />
              Show script
            </BusyButton>
            <BusyButton
              type="button"
              onClick={handleRunMxcli}
              disabled={
                mxcliBusy !== '' || !targetReady || currentMxcli === null || currentMxcli.mdl === ''
              }
              busy={mxcliBusy === 'run'}
              progressLabel="Run mxcli progress"
            >
              <Icon name="play" />
              Run mxcli
            </BusyButton>
          </div>

          {mxcliError !== '' && (
            <p className="error-message" role="alert">
              {mxcliError}
            </p>
          )}
          {mxcliBusy === 'stage' && stageJob !== null && stageJob.status !== 'done' && (
            <p className="insert-hint" role="status">
              {stageJob.status === 'queued' ? 'Queued' : 'Staging'}: {stageJob.processed} /{' '}
              {stageJob.total} rows
            </p>
          )}
          {currentMxcli !== null && currentMxcli.staged !== null && (
            <p className="result-message">
              Staged {currentMxcli.staged.rows} {currentMxcli.staged.rows === 1 ? 'row' : 'rows'} in{' '}
              {currentMxcli.staged.table}.
            </p>
          )}
          {currentMxcli !== null && currentMxcli.mdl !== '' && (
            <div className="form-field script-field">
              <label htmlFor={scriptFieldId}>Generated MDL</label>
              <textarea
                id={scriptFieldId}
                className="mdl-script"
                readOnly
                rows={12}
                value={currentMxcli.mdl}
              />
            </div>
          )}
          {currentMxcli !== null && currentMxcli.run !== null && (
            <div className="mxcli-result">
              <p className="result-message">Exit code: {currentMxcli.run.exitCode}</p>
              <pre className="mxcli-output">{currentMxcli.run.output}</pre>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
