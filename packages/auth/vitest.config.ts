import { defineConfig } from 'vitest/config';
import { onPostgres } from '@hushos/config/vitest';

export default defineConfig({
    test: {
        ...onPostgres,
        include: ['src/**/*.test.ts'],
        // Most suites here replace the repositories; the rest use the test databases.
        globalSetup: ['./test/global-setup.ts'],
        setupFiles: ['../db/test/setup.ts', '../crypto/test/cheap-stretching.ts'],
        passWithNoTests: true,
    },
});
