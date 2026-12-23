import { existsSync } from 'node:fs';
import path from 'node:path';
import { createApp } from './app';

// The built frontend is served on the same port as the API (one origin, one URL).
// Source run: backend/src -> ../../frontend/dist. Packaged exe: the bundle sits
// in the package root next to the embedded frontend/dist.
const staticDir = [
  path.resolve(__dirname, '../../frontend/dist'),
  path.resolve(__dirname, '../frontend/dist'),
].find((candidate) => existsSync(candidate)) ?? path.resolve(__dirname, '../frontend/dist');

// Loopback only: the API has no authentication and keeps live database
// credentials in memory, so it must never be reachable from the network.
createApp({ staticDir }).listen(4000, '127.0.0.1', () => {
  console.log('insertmendix listening on http://127.0.0.1:4000 (UI + API)');
});
