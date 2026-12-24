import { useId, useState } from 'react'
import {
  bulkTemplate,
  getBulkImportJob,
  previewBulkImport,
  queueBulkImport,
  type BulkImportResult,
  type BulkPreview,
  type InsertJobSnapshot,
} from '../api/client'
import { rateText } from '../rate'
import { BusyButton } from './BusyButton'
import { Icon } from './Icon'
import { Pager } from './Pager'
import { ProgressBar } from './ProgressBar'
import { SystemUserPicker } from './SystemUserPicker'

/** Preview-table rows per page; the whole file is re-parsed per page request. */
const PREVIEW_PAGE_SIZE = 25

export interface BulkImportPanelProps {
  /** The entity selected in the dropdown: the table its INSERTs go into. */
  entity: string
  /** The connected database's name: importing requires typing it. */
  databaseName: string
  /**
   * The Mendix system user id for owner/changed_by columns, as the insert
   * panel found it. The field follows this value until the user edits it.
   */
  systemUserId?: string
}

/** One error as text, whatever was thrown. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The preview's sample rows as a small table, empty cells shown blank. */
function SampleRows({ preview }: { preview: BulkPreview }) {
  const columns = preview.mappedColumns
  if (columns.length === 0 || preview.sampleRows.length === 0) return null
  return (
    <div className="table-scroll">
      <table className="patch-preview">
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column}>{column}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {preview.sampleRows.map((row, index) => (
            <tr key={index}>
              {columns.map((column) => (
                <td key={column}>{row[column] ?? ''}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/**
 * The bulk import panel: upload a `.sql` file of INSERT statements, preview
 * the rows it holds for the selected entity (the `id` column - missing or
 * from a previous system - is dropped and regenerated), then import them
 * with fresh Mendix ids after typing the connected database's name.
 *
 * Previewing never writes. The panel is keyed by entity in the page, so a
 * new selection starts it empty. Nothing here holds connection details.
 */
export function BulkImportPanel({ entity, databaseName, systemUserId: systemUserIdProp }: BulkImportPanelProps) {
  const headingId = useId()
  const fileFieldId = useId()
  const userIdFieldId = useId()
  const confirmFieldId = useId()

  const [fileName, setFileName] = useState('')
  const [sourceSql, setSourceSql] = useState('')
  const [preview, setPreview] = useState<BulkPreview | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [previewPage, setPreviewPage] = useState(1)
  const [templateLoading, setTemplateLoading] = useState(false)
  const [error, setError] = useState('')
  const [systemUserIdEdit, setSystemUserIdEdit] = useState<string | null>(null)
  const systemUserId = systemUserIdEdit ?? systemUserIdProp ?? ''
  const [confirmName, setConfirmName] = useState('')
  const [executing, setExecuting] = useState(false)
  const [importJob, setImportJob] = useState<InsertJobSnapshot | null>(null)
  const [importRate, setImportRate] = useState('')
  const [result, setResult] = useState<BulkImportResult | null>(null)

  /** Loads one page of the parsed file into the preview table. */
  async function loadPreview(sql: string, page: number) {
    const offset = (page - 1) * PREVIEW_PAGE_SIZE
    setPreviewing(true)
    try {
      setPreview(await previewBulkImport(entity, sql, offset, PREVIEW_PAGE_SIZE))
    } catch (previewError) {
      setError(errorMessage(previewError))
    } finally {
      setPreviewing(false)
    }
  }

  async function handleTemplate() {
    setTemplateLoading(true)
    setError('')
    try {
      const template = await bulkTemplate(entity)
      const link = document.createElement('a')
      link.href = `data:text/plain;charset=utf-8,${encodeURIComponent(template.sql)}`
      link.download = template.filename
      document.body.appendChild(link)
      link.click()
      link.remove()
    } catch (templateError) {
      setError(errorMessage(templateError))
    } finally {
      setTemplateLoading(false)
    }
  }

  async function handleFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    if (file === undefined) return
    setFileName(file.name)
    setError('')
    setPreview(null)
    setResult(null)
    setPreviewPage(1)
    // A confirmation belongs to one file: a new upload starts unconfirmed.
    setConfirmName('')
    try {
      const sql = await file.text()
      setSourceSql(sql)
      await loadPreview(sql, 1)
    } catch (previewError) {
      setError(errorMessage(previewError))
    }
  }

  function handlePreviewPage(page: number) {
    setPreviewPage(page)
    void loadPreview(sourceSql, page)
  }

  const canExecute =
    preview !== null &&
    databaseName !== '' &&
    confirmName === databaseName &&
    systemUserId.trim() !== '' &&
    result === null &&
    !executing

  async function handleExecute() {
    setExecuting(true)
    setError('')
    setResult(null)
    setImportJob(null)
    setImportRate('')
    const startedAt = performance.now()
    try {
      const started = await queueBulkImport(
        entity,
        sourceSql,
        systemUserId.trim(),
        confirmName,
      )
      for (;;) {
        const job = await getBulkImportJob(started.jobId)
        setImportJob(job)
        setImportRate(rateText(job.processedRows, performance.now() - startedAt))
        if (job.status === 'done') {
          setResult({ inserted: job.inserted ?? 0 })
          break
        }
        if (job.status === 'error') {
          throw new Error(job.error ?? 'Could not write to the database')
        }
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    } catch (executeError) {
      setError(errorMessage(executeError))
    } finally {
      setExecuting(false)
    }
  }

  return (
    <section className="panel bulk-import-panel" aria-labelledby={headingId}>
      <h2 id={headingId}>Bulk import from .sql file</h2>
      <p className="insert-hint">
        Upload a .sql file of INSERT statements for <strong>{entity}</strong>: the rows go into
        that table with fresh Mendix ids - an <code>id</code> column in the file (missing or from
        a previous system) is dropped and regenerated. INSERTs for other tables are skipped.
      </p>

      <div className="bulk-template-row">
        <BusyButton
          type="button"
          onClick={handleTemplate}
          disabled={templateLoading}
          busy={templateLoading}
          progressLabel="Template progress"
        >
          <Icon name="download" />
          {templateLoading ? 'Building template...' : 'Export SQL template'}
        </BusyButton>
        <span className="insert-hint">
          Download a ready-to-fill INSERT template for {entity}.
        </span>
      </div>

      <div className="form-field">
        <label htmlFor={fileFieldId}>SQL file</label>
        <input id={fileFieldId} type="file" accept=".sql,text/plain" onChange={handleFile} />
      </div>

      {previewing && (
        <div className="inline-progress" role="status">
          <p className="insert-hint">Reading {fileName}...</p>
          <ProgressBar label="Bulk import preview progress" />
        </div>
      )}

      {error !== '' && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}

      {preview !== null && (
        <>
          <p className="result-message">
            Found {preview.rowCount} {preview.rowCount === 1 ? 'row' : 'rows'} for{' '}
            {preview.table}: {preview.mappedColumns.join(', ')}
          </p>
          {preview.ignoredColumns.length > 0 && (
            <p className="insert-hint">
              Regenerated on import, values in the file dropped: {preview.ignoredColumns.join(', ')}
            </p>
          )}
          {preview.skippedStatements > 0 && (
            <p className="insert-hint">
              {preview.skippedStatements}{' '}
              {preview.skippedStatements === 1 ? 'statement was' : 'statements were'} skipped
              (other tables or not an INSERT).
            </p>
          )}
          <SampleRows preview={preview} />
          <Pager
            page={previewPage}
            pageSize={PREVIEW_PAGE_SIZE}
            total={preview.rowCount}
            onPageChange={handlePreviewPage}
            itemLabel="Rows"
            label="Preview rows pages"
          />

          <p className="warning-message">
            Stop the Mendix app before importing: the runtime allocates ids from the same object
            sequence, so importing while it runs risks id collisions. The whole file is imported
            in one transaction and rolled back on any failure.
          </p>

          <SystemUserPicker
            id={userIdFieldId}
            value={systemUserId}
            onChange={(id) => setSystemUserIdEdit(id)}
          />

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
              : `Type "${databaseName}" exactly to enable Import.`}
          </p>

          <BusyButton
            type="button"
            onClick={handleExecute}
            disabled={!canExecute}
            busy={executing}
            progress={{
              value: importJob?.processedRows ?? 0,
              max:
                importJob?.totalRows && importJob.totalRows > 0
                  ? importJob.totalRows
                  : 1,
            }}
            progressLabel="Import progress"
          >
            <Icon name="upload" />
            {executing ? 'Importing...' : 'Import'}
          </BusyButton>
          {importJob !== null && importJob.status !== 'done' && (
            <div className="insert-queue-status" role="status">
              <p className="result-message">
                {importJob.status === 'queued'
                  ? 'Queued'
                  : importJob.totalRows > 0
                    ? `Importing: ${importJob.processedRows} / ${importJob.totalRows} rows ${importRate}`
                    : 'Reading rows...'}
              </p>
            </div>
          )}
          {result !== null && (
            <p className="result-message">
              Imported {result.inserted} {result.inserted === 1 ? 'row' : 'rows'} with fresh
              Mendix ids.
            </p>
          )}
        </>
      )}
    </section>
  )
}
