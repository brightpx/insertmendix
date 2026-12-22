import { createApp } from './app';

// Loopback only: the API has no authentication and keeps live database
// credentials in memory, so it must never be reachable from the network.
createApp().listen(4000, '127.0.0.1', () => {
  console.log('insertmendix backend listening on http://127.0.0.1:4000');
});
