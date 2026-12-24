// Electron main process for the insertmendix desktop app.
//
// Starts the existing Express backend in-process on a free 127.0.0.1 port
// (serving both the API and the built frontend from frontend/dist) and shows
// it in a native window. Saved connections live in the per-user data folder
// (%APPDATA%\insertmendix on Windows), not in the source tree.
const { app, BrowserWindow, dialog, session, shell } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const appRoot = path.join(__dirname, '..')
const staticDir = path.join(appRoot, 'frontend', 'dist')
const { createApp, FileConnectionStore } = require(
  path.join(appRoot, 'electron-dist', 'server.cjs'),
)

let mainWindow = null
let httpServer = null
let baseUrl = ''

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow !== null) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(start).catch((error) => {
    dialog.showErrorBox(
      'insertmendix',
      `Could not start the app:\n${error instanceof Error ? error.message : String(error)}`,
    )
    app.quit()
  })

  app.on('window-all-closed', () => {
    app.quit()
  })

  app.on('before-quit', () => {
    if (httpServer !== null) {
      httpServer.close()
      httpServer = null
    }
  })
}

/**
 * Copies the connections bundled with the app into the per-user data folder
 * on first launch (no connections file yet). Existing user data is never
 * overwritten, so edits, additions and deletions always win.
 */
function seedConnections(seedFile, connectionsFile) {
  if (fs.existsSync(connectionsFile) || !fs.existsSync(seedFile)) return
  try {
    const parsed = JSON.parse(fs.readFileSync(seedFile, 'utf8'))
    if (!Array.isArray(parsed.connections) || parsed.connections.length === 0) return
    fs.mkdirSync(path.dirname(connectionsFile), { recursive: true })
    fs.copyFileSync(seedFile, connectionsFile)
    try {
      fs.chmodSync(connectionsFile, 0o600)
    } catch {
      // Not supported on every filesystem; the per-user folder is private.
    }
  } catch {
    // A corrupt seed must not stop the app from starting.
  }
}

async function start() {
  const dataDir = app.getPath('userData')
  fs.mkdirSync(dataDir, { recursive: true })
  const connectionsFile = path.join(dataDir, 'connections.json')
  seedConnections(path.join(appRoot, 'electron-dist', 'seed-connections.json'), connectionsFile)

  const expressApp = createApp({
    staticDir,
    connectionStore: new FileConnectionStore(connectionsFile),
  })

  httpServer = await new Promise((resolve, reject) => {
    const server = expressApp.listen(0, '127.0.0.1', () => resolve(server))
    server.once('error', reject)
  })
  const address = httpServer.address()
  if (address === null || typeof address === 'string') {
    throw new Error('No loopback port was assigned')
  }
  baseUrl = `http://127.0.0.1:${address.port}`

  // Export CSV/Excel downloads ask where to save, defaulting to Downloads.
  session.defaultSession.on('will-download', (_event, item) => {
    item.setSaveDialogOptions({
      title: 'Save export',
      defaultPath: path.join(app.getPath('downloads'), item.getFilename()),
    })
  })

  createWindow()
}

function createWindow() {
  const iconPath = path.join(appRoot, 'electron-assets', 'icon.png')
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 640,
    title: 'insertmendix',
    backgroundColor: '#0b1220',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
  })
  mainWindow.on('closed', () => {
    mainWindow = null
  })

  // Links that leave the local UI open in the default browser instead.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (baseUrl !== '' && url.startsWith(baseUrl)) return
    event.preventDefault()
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url)
    }
  })

  void mainWindow.loadURL(baseUrl)

  // Build verification hook: load the UI, probe the API and the rendered
  // shell, write the outcome to INSERTMENDIX_SMOKE_FILE and exit.
  const smokeFile = process.env.INSERTMENDIX_SMOKE_FILE
  if (smokeFile) {
    mainWindow.webContents.once('did-finish-load', async () => {
      let result
      try {
        const data = await mainWindow.webContents.executeJavaScript(
          `(async () => {
            const health = await fetch('/api/health').then((response) => response.json())
            return {
              health,
              brand: document.querySelector('.app-brand')?.textContent ?? '',
              hasSidebar: Boolean(document.querySelector('.sidebar')),
              queryLabel: document.querySelector('.console-query-field label')?.textContent ?? '',
            }
          })()`,
        )
        result = {
          ok:
            data.health?.status === 'UP' &&
            data.brand === 'insertmendix' &&
            data.hasSidebar,
          url: baseUrl,
          ...data,
        }
      } catch (error) {
        result = { ok: false, url: baseUrl, error: String(error) }
      }
      fs.writeFileSync(smokeFile, JSON.stringify(result, null, 2))
      app.exit(result.ok ? 0 : 1)
    })
  }
}
