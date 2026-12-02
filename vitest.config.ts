import path from 'node:path'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  test: {
    // Keep the default suite focused and separate from the node:test suite.
    include: [
      'tests/server-app.smoke.test.ts',
      'tests/app-shell.smoke.test.tsx',
      'tests/server/local-archive.test.ts',
    ],
    environment: 'node',
  },
})
