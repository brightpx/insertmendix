/**
 * Entry bundled for the Electron main process: the existing Express app plus
 * the file-backed saved-connection store. No server is started here - the
 * main process listens on a loopback port of its choosing.
 */
export { createApp } from '../backend/src/app';
export { FileConnectionStore } from '../backend/src/connections/connectionStore';
