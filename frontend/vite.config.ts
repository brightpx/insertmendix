import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:4000',
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/setupTests.ts'],
    // The Playwright specs in e2e/ are run by `npm run e2e`, not by Vitest.
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
  },
})
