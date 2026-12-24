import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import {
  acceptCompletion,
  autocompletion,
  type CompletionSource,
} from '@codemirror/autocomplete'
import {
  sql as sqlLanguage,
  keywordCompletionSource,
  MSSQL,
  PostgreSQL,
  type SQLDialect,
} from '@codemirror/lang-sql'
import { Compartment, EditorState, Prec, type Extension } from '@codemirror/state'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { EditorView, keymap, placeholder } from '@codemirror/view'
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
  applyAutoAliases,
  computeSqlSuggestions,
  droppedSelectStar,
  parseTableAliases,
  resolveEntityForName,
  resolveQueryEntity,
  runnableSql,
  TABLE_DRAG_TYPE,
  WORD_BEFORE_DOT,
} from '../sqlSuggestions'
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
  /** Called with a successful SELECT result, shown in the Data Browser grid. */
  onResult?: (result: ConsoleQueryResult) => void
  /** App theme, for editor syntax colours. */
  theme?: 'dark' | 'light'
  /** A generated query (References ▸ Open) to place into a fresh tab. */
  externalQuery?: { sql: string; nonce: number } | null
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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

/** Token colours for the light theme (dark enough on white). */
const lightHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: '#0369a1', fontWeight: '600' },
  { tag: tags.string, color: '#15803d' },
  { tag: tags.number, color: '#c2410c' },
  { tag: tags.comment, color: '#71717a', fontStyle: 'italic' },
  { tag: tags.typeName, color: '#4338ca' },
  { tag: tags.variableName, color: '#27272a' },
  { tag: tags.propertyName, color: '#0369a1' },
  { tag: tags.function(tags.variableName), color: '#6d28d9' },
  { tag: tags.literal, color: '#7e22ce' },
  { tag: tags.operator, color: '#71717a' },
  { tag: tags.punctuation, color: '#71717a' },
  { tag: tags.meta, color: '#52525b' },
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
      minHeight: '72px',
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

/** One editor session tab in the SQL Console. */
export interface SqlConsoleTab {
  id: string
  title: string
  sql: string
}

const SQL_TABS_STORAGE_KEY = 'insertmendix.sqlConsole.tabs.v1'
const EDITOR_HEIGHT_KEY = 'insertmendix.sqlEditorHeight.v1'

function newSqlTabId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `tab-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`
}

function createSqlTab(sql: string, number: number): SqlConsoleTab {
  return { id: newSqlTabId(), title: `Query ${number}`, sql }
}

interface SqlTabState {
  tabs: SqlConsoleTab[]
  activeTabId: string
}

/**
 * Restores the autosaved tabs from this browser. A non-empty `initialSql`
 * (tests) always wins as a single fresh tab instead.
 */
function loadSqlTabs(initialSql: string): SqlTabState {
  if (initialSql.trim() !== '') {
    const tab = createSqlTab(initialSql, 1)
    return { tabs: [tab], activeTabId: tab.id }
  }
  try {
    const raw = localStorage.getItem(SQL_TABS_STORAGE_KEY)
    if (raw !== null) {
      const parsed = JSON.parse(raw) as Partial<SqlTabState>
      if (Array.isArray(parsed.tabs) && parsed.tabs.length > 0) {
        const tabs = parsed.tabs.filter(
          (tab): tab is SqlConsoleTab =>
            typeof tab === 'object' &&
            tab !== null &&
            typeof (tab as SqlConsoleTab).id === 'string' &&
            typeof (tab as SqlConsoleTab).title === 'string' &&
            typeof (tab as SqlConsoleTab).sql === 'string',
        )
        if (tabs.length > 0) {
          const active =
            tabs.find((tab) => tab.id === parsed.activeTabId) ?? tabs[0]!
          return { tabs, activeTabId: active.id }
        }
      }
    }
  } catch {
    // Corrupt or unavailable storage: fall through to one fresh tab.
  }
  const tab = createSqlTab('', 1)
  return { tabs: [tab], activeTabId: tab.id }
}

/**
 * The SQL Console menu: a CodeMirror SQL editor at the top (syntax colouring
 * and autocomplete for keywords via @codemirror/lang-sql, plus tables/columns
 * from the connected database). Run SELECT queries (results show in the Data
 * Browser grid below) or write/DDL statements directly.
 */
export function SqlConsole({
  databaseName,
  entities = [],
  dialect,
  initialSql = '',
  onResult,
  theme = 'dark',
  externalQuery = null,
}: SqlConsoleProps) {
  const queryFieldId = useId()

  const [tabState, setTabState] = useState<SqlTabState>(() => loadSqlTabs(initialSql))
  const tabs = tabState.tabs
  const activeTabId = tabState.activeTabId
  const initialTabSql =
    tabState.tabs.find((tab) => tab.id === tabState.activeTabId)?.sql ?? ''
  const [sql, setSql] = useState(initialTabSql)
  const [result, setResult] = useState<ConsoleQueryResult | null>(null)
  const [hasSelection, setHasSelection] = useState(false)
  const [tableDragActive, setTableDragActive] = useState(false)
  // Nested dragenter/dragleave pairs inside the box (content, gutter,
  // scroller) keep the drop highlight on until the drag really leaves.
  const tableDragDepthRef = useRef(0)
  const [error, setError] = useState('')
  const [running, setRunning] = useState(false)
  const [editorHeight, setEditorHeight] = useState<number | null>(() => {
    try {
      const saved = Number(localStorage.getItem(EDITOR_HEIGHT_KEY))
      return Number.isFinite(saved) && saved >= 56 && saved <= 640 ? saved : null
    } catch {
      return null
    }
  })

  const containerRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const handleRunRef = useRef<(() => Promise<void>) | null>(null)
  const sqlRef = useRef(initialTabSql)
  const activeTabIdRef = useRef(activeTabId)
  const languageCompartment = useRef(new Compartment())
  const highlightCompartment = useRef(new Compartment())
  const entitiesRef = useRef(entities)
  const columnsCache = useRef(new Map<string, Promise<ConsoleColumn[]>>())

  useEffect(() => {
    entitiesRef.current = entities
  }, [entities])

  // Remember the resized editor height across reloads.
  useEffect(() => {
    if (editorHeight === null) return
    try {
      localStorage.setItem(EDITOR_HEIGHT_KEY, String(editorHeight))
    } catch {
      // Storage unavailable: resizing still works for this session.
    }
  }, [editorHeight])

  // Tabs autosave on every change (including every keystroke via the editor
  // listener below), so a refresh or workspace switch loses nothing.
  useEffect(() => {
    activeTabIdRef.current = activeTabId
  }, [activeTabId])

  useEffect(() => {
    try {
      localStorage.setItem(
        SQL_TABS_STORAGE_KEY,
        JSON.stringify({ tabs, activeTabId }),
      )
    } catch {
      // Storage can be unavailable (private mode); tabs still work in memory.
    }
  }, [tabs, activeTabId])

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
      // Only reuse these options for the exact fragment they were computed
      // for; any other text re-queries the source so ranking stays current
      // (otherwise CodeMirror filters the cached list fuzzily and e.g.
      // "ca$condo" can outrank "cc$customer" for the fragment "cc").
      const matched = text.slice(suggestion.from, pos)
      return {
        from: suggestion.from,
        options: suggestion.options,
        validFor: new RegExp(`^${matched.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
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
          highlightCompartment.current.of(
            syntaxHighlighting(theme === 'light' ? lightHighlight : midnightHighlight),
          ),
          // Tab accepts the current completion while the popup is open; with
          // no popup open it falls through to the default indent behaviour.
          Prec.high(
            keymap.of([
              {
                key: 'Tab',
                run: acceptCompletion,
                preventDefault: true,
              },
              {
                // Ctrl/Cmd+Enter runs the query (or the highlighted selection).
                key: 'Mod-Enter',
                run: () => {
                  void handleRunRef.current?.()
                  return true
                },
              },
            ]),
          ),
          languageCompartment.current.of(languageExtensions()),
          placeholder('SELECT * FROM ...'),
          EditorView.contentAttributes.of({
            'aria-label': 'SQL query',
            id: queryFieldId,
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged || update.selectionSet) {
              const main = update.state.selection.main
              const selected = update.state.doc.sliceString(main.from, main.to)
              setHasSelection(selected.trim() !== '')
            }
            if (update.docChanged) {
              const next = update.state.doc.toString()
              sqlRef.current = next
              setSql(next)
              const activeId = activeTabIdRef.current
              setTabState((previous) => ({
                ...previous,
                tabs: previous.tabs.map((tab) =>
                  tab.id === activeId ? { ...tab, sql: next } : tab,
                ),
              }))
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

  // A generated query request (References ▸ Open) opens in a fresh tab,
  // leaving the current tab's draft untouched.
  const lastExternalNonceRef = useRef(0)
  useEffect(() => {
    if (externalQuery === null || externalQuery.nonce === lastExternalNonceRef.current) {
      return
    }
    lastExternalNonceRef.current = externalQuery.nonce
    const tab = createSqlTab(externalQuery.sql, tabs.length + 1)
    activeTabIdRef.current = tab.id
    setTabState((previous) => ({
      tabs: [...previous.tabs, tab],
      activeTabId: tab.id,
    }))
    setError('')
    setResult(null)
    setEditorSql(externalQuery.sql)
    // Runs only for a new request nonce; tabs/setEditorSql read latest refs/state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalQuery])

  // Switch editor syntax colours with the app theme.
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: highlightCompartment.current.reconfigure(
        syntaxHighlighting(theme === 'light' ? lightHighlight : midnightHighlight),
      ),
    })
  }, [theme])

  /** Replaces the editor document (tab switch / auto-alias), keeping refs in sync. */
  function setEditorSql(next: string) {
    const view = viewRef.current
    if (view !== null) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: next },
        selection: { anchor: next.length },
      })
    }
    sqlRef.current = next
    setSql(next)
  }

  function switchToTab(id: string) {
    const tab = tabs.find((entry) => entry.id === id)
    if (tab === undefined || id === activeTabId) return
    activeTabIdRef.current = id
    setTabState((previous) => ({ ...previous, activeTabId: id }))
    setError('')
    setResult(null)
    setEditorSql(tab.sql)
  }

  function addTab() {
    const tab = createSqlTab('', tabs.length + 1)
    activeTabIdRef.current = tab.id
    setTabState({ tabs: [...tabs, tab], activeTabId: tab.id })
    setError('')
    setResult(null)
    setEditorSql('')
  }

  function closeTab(event: { stopPropagation: () => void }, id: string) {
    event.stopPropagation()
    if (tabs.length <= 1) {
      setTabState((previous) => ({
        ...previous,
        tabs: previous.tabs.map((tab) => ({ ...tab, sql: '' })),
      }))
      setError('')
      setResult(null)
      setEditorSql('')
      return
    }
    const closingIndex = tabs.findIndex((tab) => tab.id === id)
    const remaining = tabs.filter((tab) => tab.id !== id)
    const wasActive = id === activeTabId
    const nextActive = wasActive
      ? (remaining[Math.min(closingIndex, remaining.length - 1)] ?? remaining[0]!)
      : (remaining.find((tab) => tab.id === activeTabId) ?? remaining[0]!)
    activeTabIdRef.current = nextActive.id
    setTabState({ tabs: remaining, activeTabId: nextActive.id })
    if (wasActive) {
      setError('')
      setResult(null)
      setEditorSql(nextActive.sql)
    }
  }

  /** Drag (or arrow keys) on the handle below the editor resizes its height. */
  function startEditorResize(event: ReactMouseEvent<HTMLDivElement>) {
    event.preventDefault()
    const startY = event.clientY
    const startHeight = containerRef.current?.getBoundingClientRect().height ?? 150
    const onMove = (moveEvent: MouseEvent) => {
      const next = Math.min(
        640,
        Math.max(56, startHeight + moveEvent.clientY - startY),
      )
      setEditorHeight(next)
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  async function handleRun() {
    // Run only the highlighted part when text is selected; otherwise the
    // whole document. Fill in a missing table alias (e.g. `cc.active`
    // against `cc$customer` with no alias) so it cannot error on the name.
    const view = viewRef.current
    const selection = view?.state.selection.main
    const selectedRange =
      selection !== undefined && selection.to > selection.from
        ? { from: selection.from, to: selection.to }
        : null
    const runnable = runnableSql(sqlRef.current, selectedRange)
    const withAliases = applyAutoAliases(runnable, entitiesRef.current)
    if (withAliases !== runnable) {
      if (selectedRange !== null && view !== null) {
        view.dispatch({
          changes: { from: selectedRange.from, to: selectedRange.to, insert: withAliases },
        })
      } else {
        setEditorSql(withAliases)
      }
    }
    const query = withAliases
    if (query.trim() === '') {
      setError('Enter a SQL query')
      return
    }
    setRunning(true)
    setError('')
    setResult(null)
    try {
      const next = await runConsoleQuery(query)
      setResult(next)
      if (next.kind === 'select') {
        // Tag the result with the queried table so the grid below edits that
        // table (its primary key drives Commit), not the previously selected one.
        const queried = resolveQueryEntity(query, entitiesRef.current)
        onResult?.({
          ...next,
          sql: query,
          ...(queried === undefined
            ? {}
            : { entity: queried.entityName, table: queried.tableName }),
        })
      }
    } catch (queryError) {
      setError(errorMessage(queryError))
    } finally {
      setRunning(false)
    }
  }
  // The editor's Mod-Enter keymap (registered once) calls the latest handler.
  useEffect(() => {
    handleRunRef.current = handleRun
  })

  /**
   * The whole code box - not just the text lines - accepts a dragged table:
   * dropping anywhere in it turns the table into a SELECT * FROM statement.
   */
  function hasTableDrag(event: ReactDragEvent<HTMLDivElement>): boolean {
    const types = event.dataTransfer?.types
    return types !== undefined && Array.from(types).includes(TABLE_DRAG_TYPE)
  }

  function handleTableDragEnter(event: ReactDragEvent<HTMLDivElement>) {
    if (!hasTableDrag(event)) return
    tableDragDepthRef.current += 1
    setTableDragActive(true)
  }

  function handleTableDragOver(event: ReactDragEvent<HTMLDivElement>) {
    if (!hasTableDrag(event)) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    setTableDragActive(true)
  }

  function handleTableDragLeave() {
    // No dataTransfer.types check here: dragleave must always balance a
    // dragenter, and a stray leave on an idle box only clears an off state.
    tableDragDepthRef.current = Math.max(0, tableDragDepthRef.current - 1)
    if (tableDragDepthRef.current === 0) setTableDragActive(false)
  }

  function handleTableDrop(event: ReactDragEvent<HTMLDivElement>) {
    const tableName = event.dataTransfer?.getData(TABLE_DRAG_TYPE).trim() ?? ''
    const view = viewRef.current
    if (tableName === '' || view === null) return
    event.preventDefault()
    event.stopPropagation()
    tableDragDepthRef.current = 0
    setTableDragActive(false)
    const main = view.state.selection.main
    // Dropping in the empty area below the text lines (or in jsdom) has no
    // coordinates: replace the selection when there is one, else append.
    let at: number | null = null
    try {
      at = view.posAtCoords({ x: event.clientX, y: event.clientY })
    } catch {
      at = null
    }
    const hasSelection = main.to > main.from
    const from = at ?? (hasSelection ? main.from : view.state.doc.length)
    const to = at ?? (hasSelection ? main.to : view.state.doc.length)
    const { insert, cursor } = droppedSelectStar(
      view.state.doc.toString(),
      from,
      to,
      tableName,
    )
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: cursor },
      scrollIntoView: true,
    })
    view.focus()
  }

  if (databaseName === '') {
    return (
      <section className="panel sql-console">
        <h2>SQL Console</h2>
        <p className="insert-hint">Connect to a database first.</p>
      </section>
    )
  }


  return (
    <section className="panel sql-console">
      <h2>SQL Console</h2>
      <div className="sql-tabs" role="tablist" aria-label="SQL query tabs">
        {tabs.map((tab) => (
          <div
            key={tab.id}
            className={tab.id === activeTabId ? 'sql-tab is-active' : 'sql-tab'}
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab.id === activeTabId}
              className="sql-tab-main"
              onClick={() => switchToTab(tab.id)}
            >
              {tab.title}
            </button>
            <button
              type="button"
              className="sql-tab-close"
              aria-label={`Close ${tab.title}`}
              onClick={(event) => closeTab(event, tab.id)}
            >
              <Icon name="x" />
            </button>
          </div>
        ))}
        <button
          type="button"
          className="sql-tab-add"
          aria-label="New query tab"
          title="New query tab"
          onClick={addTab}
        >
          <Icon name="plus" />
        </button>
        <span className="sql-tabs-autosaved">
          <Icon name="check" />
          Auto-saved
        </span>
      </div>
      <div className="console-query-row">
        <BusyButton
          type="button"
          className="run-query-btn"
          aria-label={running ? 'Running query' : hasSelection ? 'Run selection' : 'Run query'}
          title={hasSelection ? 'Run selection (Ctrl+Enter)' : 'Run query (Ctrl+Enter)'}
          onClick={() => void handleRun()}
          disabled={running || sql.trim() === ''}
          busy={running}
          progress={{ value: running ? 0 : 1, max: 1 }}
          progressLabel="Query progress"
        >
          <Icon name="play" />
        </BusyButton>
        <div className="form-field console-query-field">
          <label htmlFor={queryFieldId}>SQL query</label>
          <div
            ref={containerRef}
            className={tableDragActive ? 'sql-editor-host is-table-drop-target' : 'sql-editor-host'}
            style={editorHeight === null ? undefined : { height: editorHeight }}
            onDragEnter={handleTableDragEnter}
            onDragOver={handleTableDragOver}
            onDragLeave={handleTableDragLeave}
            onDrop={handleTableDrop}
          />
          <div
            className="sql-resize-handle"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize query editor"
            title="Drag to resize the query editor"
            tabIndex={0}
            onMouseDown={startEditorResize}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault()
                const current =
                  editorHeight ??
                  containerRef.current?.getBoundingClientRect().height ??
                  150
                const delta = event.key === 'ArrowDown' ? 16 : -16
                setEditorHeight(Math.min(640, Math.max(56, current + delta)))
              }
            }}
          />
        </div>
      </div>

      {error !== '' && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}

      {result !== null && (result.notices?.length ?? 0) > 0 && (
        <div className="sql-notices" role="status" aria-label="Database messages">
          {result.notices!.map((notice, index) => (
            <pre key={index} className="sql-notice">
              {notice}
            </pre>
          ))}
        </div>
      )}

      {result !== null && result.kind === 'write' && (
        <p className="result-message">
          Executed: {result.affected ?? 0} {(result.affected ?? 0) === 1 ? 'row' : 'rows'} affected
          {' '}({result.durationMs} ms)
        </p>
      )}

      {result !== null && result.kind === 'select' && (
        <p className="result-message">
          {result.rowCount ?? 0} {(result.rowCount ?? 0) === 1 ? 'row' : 'rows'} in{' '}
          {result.durationMs} ms
          {result.truncated === true && ' (more rows load as you scroll)'} — shown in the Data
          Browser grid below.
        </p>
      )}
    </section>
  )
}
