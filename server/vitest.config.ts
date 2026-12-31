import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    globalSetup: ['./test/setup/disposable-db.global.ts'],
    setupFiles: ['./test/setup/file-database.ts'],
  },
});
