import { defineConfig } from 'vitest/config';
import { onPostgres } from '@hushos/config/vitest';

export default defineConfig({
    test: {
        ...onPostgres,
        include: ['src/**/*.test.ts'],
        globalSetup: ['./test/global-setup.ts'],
        setupFiles: ['../db/test/setup.ts', './test/setup.ts'],
        passWithNoTests: true,
    },
});
