import { useId, useState } from 'react'
import {
  getPatchTableJob,
  previewPatch,
  queuePatchTable,
  type PatchPreview,
  type PatchResult,
  type ProgressJobSnapshot,
} from '../api/client'
import { paginate } from '../pagination'
import { rateText } from '../rate'
import { BusyButton } from './BusyButton'
import { Icon } from './Icon'
import { Pager } from './Pager'

/** Invalid ids shown per page; a table can have thousands. */
const INVALID_PAGE_SIZE = 50

export interface PatchPanelProps {
  /** The selected entity's name. */
  entity: string
  /** The connected database's name: a patch requires typing it. */
  databaseName: string
}

/**
 * The scan of one entity and what came of it. It is only shown while its
 * entity is still selected, so a preview can never act on another entity.
 */
interface ScanState {
  entity: string
  preview: PatchPreview | null
  result: PatchResult | null
  error: string
}

/** One error as text, whatever was thrown. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The patch panel: scans the selected entity's table for structurally invalid
 * Mendix ids and repairs them - and every reference to them - after the
 * connected database's name is typed in confirmation.
 *
 * The preview is read-only; the patch itself runs in one transaction on the
 * backend. Nothing here holds connection details.
 */
export function PatchPanel({ entity, databaseName }: PatchPanelProps) {
  const headingId = useId()
  const confirmFieldId = useId()

  const [scan, setScan] = useState<ScanState | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [confirmName, setConfirmName] = useState('')
  const [executing, setExecuting] = useState(false)
  const [patchJob, setPatchJob] = useState<ProgressJobSnapshot<PatchResult> | null>(null)
  const [patchRate, setPatchRate] = useState('')
  const [page, setPage] = useState(1)

  const current = scan !== null && scan.entity === entity ? scan : null
  const invalidPage =
    current !== null && current.preview !== null
      ? paginate(current.preview.invalid, page, INVALID_PAGE_SIZE)
      : null

  async function handlePreview() {
    setPreviewing(true)
    setPage(1)
    // A confirmation belongs to one scan: a fresh scan starts unconfirmed.
    setConfirmName('')
    try {
      const preview = await previewPatch(entity)
      setScan({ entity, preview, result: null, error: '' })
    } catch (previewError) {
      setScan({ entity, preview: null, result: null, error: errorMessage(previewError) })
    } finally {
      setPreviewing(false)
    }
  }

  const canExecute =
    current !== null &&
    current.preview !== null &&
    current.preview.invalid.length > 0 &&
    databaseName !== '' &&
    confirmName === databaseName &&
    !executing

  async function handleExecute() {
    setExecuting(true)
    setPatchJob(null)
    setPatchRate('')
    const startedAt = performance.now()
    try {
      const started = await queuePatchTable(entity, confirmName)
      let result: PatchResult | null = null
      for (;;) {
        const job = await getPatchTableJob(started.jobId)
        setPatchJob(job)
        setPatchRate(
          rateText(job.processed, performance.now() - startedAt, 'id', 'ids'),
        )
        if (job.status === 'done') {
          result = job.result ?? { patched: 0 }
          break
        }
        if (job.status === 'error') {
          throw new Error(job.error ?? 'Could not write to the database')
        }
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      // The preview described the table before the patch: drop it so the panel
      // cannot show "nothing has been written yet" next to the result.
      setScan((previous) =>
        previous === null || previous.entity !== entity
          ? previous
          : { entity: previous.entity, preview: null, result, error: '' },
      )
      setConfirmName('')
    } catch (patchError) {
      setScan((previous) =>
        previous === null || previous.entity !== entity
          ? previous
          : { ...previous, error: errorMessage(patchError) },
      )
    } finally {
      setExecuting(false)
    }
  }

  return (
    <section className="panel patch-panel" aria-labelledby={headingId}>
      <h2 id={headingId}>Patch table</h2>
      <p className="insert-hint">
        Scans {entity === '' ? 'the entity' : entity} for structurally invalid ids and repairs them
        together with every reference.
      </p>

      <BusyButton
        type="button"
        onClick={handlePreview}
        disabled={entity === '' || previewing}
        busy={previewing}
        progressLabel="Patch scan progress"
      >
        <Icon name="wrench" />
        {previewing ? 'Scanning...' : 'Patch table'}
      </BusyButton>

      {current !== null && current.preview !== null && current.preview.invalid.length === 0 && (
        <p className="result-message">No invalid ids in {current.preview.checked} rows.</p>
      )}

      {current !== null && current.preview !== null && current.preview.invalid.length > 0 && (
        <>
          <p className="insert-hint">
            {current.preview.invalid.length} invalid{' '}
            {current.preview.invalid.length === 1 ? 'id' : 'ids'} in {current.preview.checked}{' '}
            rows. Nothing has been written yet.
          </p>
          <div className="table-scroll">
            <table className="patch-preview">
              <thead>
                <tr>
                  <th>Old id</th>
                  <th>Problems</th>
                  <th>New id</th>
                </tr>
              </thead>
              <tbody>
                {(invalidPage?.items ?? []).map((row, index) => (
                  // Two duplicated rows share their old id: only the position is unique.
                  <tr key={`${row.id}-${(invalidPage?.start ?? 0) + index}`}>
                    <td>{row.id}</td>
                    <td>{row.problems.join(', ')}</td>
                    <td>{row.newId ?? 'Cannot be repaired automatically'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {invalidPage !== null && (
            <Pager
              page={invalidPage.page}
              pageSize={INVALID_PAGE_SIZE}
              total={invalidPage.total}
              onPageChange={setPage}
              itemLabel="Ids"
              label="Invalid ids pages"
            />
          )}

          <p className="warning-message">
            Stop the Mendix app before patching: the runtime allocates ids from the same object
            sequence. An id still referenced by a foreign key cannot be patched - the database
            refuses the intermediate state and the patch is rolled back.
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
            progress={{
              value: patchJob?.processed ?? 0,
              max: patchJob?.total && patchJob.total > 0 ? patchJob.total : 1,
            }}
            progressLabel="Patch progress"
          >
            <Icon name="play" />
            {executing ? 'Executing...' : 'Execute'}
          </BusyButton>
          {executing && patchJob !== null && (
            <p className="insert-hint" role="status">
              {patchJob.status === 'queued'
                ? 'Queued'
                : `Patching: ${patchJob.processed} / ${patchJob.total} ids ${patchRate}`}
            </p>
          )}
        </>
      )}

      {current !== null && current.error !== '' && (
        <p className="error-message" role="alert">
          {current.error}
        </p>
      )}
      {current !== null && current.result !== null && (
        <p className="result-message">
          Patched {current.result.patched} {current.result.patched === 1 ? 'row' : 'rows'}.
        </p>
      )}
    </section>
  )
}
