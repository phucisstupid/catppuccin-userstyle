import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      reporter: ['text', 'text-summary', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/testing.ts',
        'src/adapters/generated/**',
        'src/shared/browser-types.ts',
        'src/shared/types.ts',
        'src/shared/index.ts',
        'src/ui/popup/preview-mock.ts',
      ],
      thresholds: {
        statements: 80,
        branches: 72,
        functions: 84,
        lines: 80,
      },
    },
  },
});
