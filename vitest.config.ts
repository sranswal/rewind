import { defineConfig } from 'vitest/config';

export default defineConfig({
  ssr: {
    external: ['node:sqlite'],
  },
  test: {
    globals: false,
    environment: 'node',
    testTimeout: 20000,
    include: ['packages/**/tests/**/*.test.ts', 'apps/**/tests/**/*.test.ts'],
    server: {
      deps: {
        external: [/^node:/],
      },
    },
  },
});
