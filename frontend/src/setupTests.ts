import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// Testing Library only auto-registers its cleanup when the test framework's
// globals are enabled; this project imports explicitly, so clean up here.
afterEach(() => {
  cleanup();
});
