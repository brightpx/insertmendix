import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { autocompletion, type CompletionSource } from '@codemirror/autocomplete'
import {
  sql as sqlLanguage,
  keywordCompletionSource,
  MSSQL,
  PostgreSQL,
  type SQLDialect,
} from '@codemirror/lang-sql'
import { Compartment, EditorState, type Extension } from '@codemirror/state'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { EditorView, placeholder } from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { basicSetup } from 'codemirror'
import {
  getConsoleTable,
  runConsoleQuery,
  type ConsoleColumn,
  type ConsoleQueryResult,
  type Dialect,
  type EntitySummary,
} from '../api/client'
import {
  computeSqlSuggestions,
  parseTableAliases,
  resolveEntityForName,
  WORD_BEFORE_DOT,
} from '../sqlSuggestions'
import { ResultGrid } from './ResultGrid'
import { BusyButton } from './BusyButton'
import { Icon } from './Icon'

export interface SqlConsoleProps {
  /** The connected database's name; empty until connected. */
  databaseName: string
  /** Entities of the connected database, used for table autocomplete. */
  entities?: EntitySummary[]
  /** Connected dialect, for SQL highlighting/completion flavour. */
  dialect?: Dialect
  /** Initial editor content (tests). */
  initialSql?: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function csvCell(value: string | null): string {
  if (value === null) return ''
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

/** Token colours tuned to the midnight palette (sky keywords, soft greens). */
const midnightHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: '#38bdf8', fontWeight: '600' },
  { tag: tags.string, color: '#86efac' },
  { tag: tags.number, color: '#fdba74' },
  { tag: tags.comment, color: '#64748b', fontStyle: 'italic' },
  { tag: tags.typeName, color: '#a5b4fc' },
  { tag: tags.variableName, color: '#dbeafe' },
  { tag: tags.propertyName, color: '#7dd3fc' },
  { tag: tags.function(tags.variableName), color: '#818cf8' },
  { tag: tags.literal, color: '#c4b5fd' },
  { tag: tags.operator, color: '#8ea2c0' },
  { tag: tags.punctuation, color: '#8ea2c0' },
  { tag: tags.meta, color: '#94a3b8' },
])

/** Midnight editor theme inside the app's dark palette. */
const editorTheme = EditorView.theme(
  {
    '&': {
      backgroundColor: 'var(--code-bg)',
      color: 'var(--text-h)',
      border: '1px solid var(--border)',
      borderRadius: '8px',
      overflow: 'hidden',
      fontSize: '13px',
    },
    '.cm-content': {
      fontFamily: 'var(--mono)',
      minHeight: '150px',
      padding: '10px 0',
      caretColor: '#7dd3fc',
    },
    '.cm-line': { padding: '0 10px' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#7dd3fc' },
    '.cm-gutters': {
      backgroundColor: 'rgba(255,255,255,0.02)',
      color: '#5b6b82',
      borderRight: '1px solid var(--border)',
    },
    '.cm-activeLine': { backgroundColor: 'rgba(56, 189, 248, 0.06)' },
    '.cm-activeLineGutter': { backgroundColor: 'rgba(56, 189, 248, 0.10)' },
    '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, .cm-selectionLayer .cm-selectionBackground':
      { backgroundColor: 'rgba(129, 140, 248, 0.35)' },
    '.cm-tooltip': {
      backgroundColor: 'var(--panel-bg)',
      border: '1px solid var(--accent-border)',
      borderRadius: '8px',
      color: 'var(--text-h)',
      boxShadow: 'var(--shadow)',
    },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
      backgroundColor: 'rgba(56, 189, 248, 0.25)',
      color: '#ffffff',
    },
    '.cm-completionLabel': { color: 'var(--text-h)' },
    '.cm-completionDetail': { color: '#8ea2c0', fontStyle: 'normal' },
  },
  { dark: true },
)

/**
 * The SQL Console menu: a CodeMirror SQL editor at the top (syntax colouring
 * and autocomplete for keywords via @codemirror/lang-sql, plus tables/columns
 * from the connected database). Run SELECT queries and view the result grid,
 * export it as CSV, or run write/DDL statements after typing the connected
 * database's name in confirmation.
 */
export function SqlConsole({
  databaseName,
  entities = [],
  dialect,
  initialSql = '',
}: SqlConsoleProps) {
  const queryFieldId = useId()
  const confirmFieldId = useId()

  const [sql, setSql] = useState(initialSql)
  const [confirmName, setConfirmName] = useState('')
  const [result, setResult] = useState<ConsoleQueryResult | null>(null)
  const [error, setError] = useState('')
  const [running, setRunning] = useState(false)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const sqlRef = useRef(initialSql)
  const languageCompartment = useRef(new Compartment())
  const entitiesRef = useRef(entities)
  const columnsCache = useRef(new Map<string, Promise<ConsoleColumn[]>>())

  useEffect(() => {
    entitiesRef.current = entities
  }, [entities])

  const completionSource = useMemo<CompletionSource>(() => {
    return async (context) => {
      const currentEntities = entitiesRef.current
      const text = context.state.doc.toString()
      const pos = context.pos
      const before = text.slice(0, pos)
      const aliases = parseTableAliases(text)
      const needed = new Set<string>()

      const dotMatch = WORD_BEFORE_DOT.exec(before)
      if (dotMatch) {
        const resolved = resolveEntityForName(currentEntities, dotMatch[1]!, aliases)
        if (resolved !== undefined) needed.add(resolved.entityName)
      }
      for (const tableName of aliases.values()) {
        const resolved = resolveEntityForName(currentEntities, tableName, aliases)
        if (resolved !== undefined) needed.add(resolved.entityName)
      }

      const columnsByEntity = new Map<string, readonly ConsoleColumn[]>()
      await Promise.all(
        [...needed].map(async (entityName) => {
          let pending = columnsCache.current.get(entityName)
          if (pending === undefined) {
            pending = getConsoleTable(entityName)
              .then((table) => table.columns)
              .catch(() => [])
            columnsCache.current.set(entityName, pending)
          }
          columnsByEntity.set(entityName, await pending)
        }),
      )

      const suggestion = computeSqlSuggestions({
        text,
        pos,
        entities: currentEntities,
        columnsByEntity,
        explicit: context.explicit,
      })
      if (suggestion === null) return null
      return {
        from: suggestion.from,
        options: suggestion.options,
        validFor: /^[\w$]*$/,
      }
    }
  }, [])

  function languageExtensions(): Extension[] {
    const sqlDialect: SQLDialect = dialect === 'sqlserver' ? MSSQL : PostgreSQL
    return [
      sqlLanguage({ dialect: sqlDialect, upperCaseKeywords: true }),
      autocompletion({
        override: [completionSource, keywordCompletionSource(sqlDialect, true)],
        activateOnTyping: true,
      }),
    ]
  }

  // Create the editor once; the dialect compartment is reconfigured in place.
  useEffect(() => {
    const container = containerRef.current
    if (container === null) return
    const view = new EditorView({
      parent: container,
      state: EditorState.create({
        doc: sqlRef.current,
        extensions: [
          basicSetup,
          syntaxHighlighting(midnightHighlight),
          languageCompartment.current.of(languageExtensions()),
          placeholder('SELECT * FROM ...'),
          EditorView.contentAttributes.of({
            'aria-label': 'SQL query',
            id: queryFieldId,
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const next = update.state.doc.toString()
              sqlRef.current = next
              setSql(next)
            }
          }),
          editorTheme,
        ],
      }),
    })
    viewRef.current = view
    return () => {
      view.destroy()
      viewRef.current = null
    }
    // Created when the connected layout first renders its container (the
    // disconnected state has none); dialect changes use the compartment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [databaseName])

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: languageCompartment.current.reconfigure(languageExtensions()),
    })
    // languageExtensions reads only refs and the dialect prop; wording kept
    // exhaustive for the dialect that actually changes the grammar/autocomplete.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialect])

  async function handleRun() {
    const query = sqlRef.current
    if (query.trim() === '') {
      setError('Enter a SQL query')
      return
    }
    setRunning(true)
    setError('')
    setResult(null)
    try {
      setResult(await runConsoleQuery(query, confirmName.trim()))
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
      <div className="form-field console-query-field">
        <label htmlFor={queryFieldId}>SQL query</label>
        <div ref={containerRef} className="sql-editor-host" />
      </div>

      <div className="console-actions">
        <BusyButton
          type="button"
          onClick={() => void handleRun()}
          disabled={running || sql.trim() === ''}
          busy={running}
          progress={{ value: running ? 0 : 1, max: 1 }}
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
      <p className="insert-hint">
        Run a query against <strong>{databaseName}</strong>. SELECT queries run directly; write
        statements (INSERT, UPDATE, DELETE, DDL) require typing the database name above. Type to
        search keywords, tables and columns.
      </p>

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
            <ResultGrid
              className="console-result"
              columns={result.columns!.map((name) => ({ name }))}
              rows={result.rows ?? []}
            />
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
