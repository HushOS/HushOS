import { defineConfig } from 'vitest/config';
import { onPostgres } from '@hushos/config/vitest';

export default defineConfig({
    test: {
        ...onPostgres,
        include: ['src/**/*.test.ts'],
        globalSetup: ['./test/setup-db.ts'],
        setupFiles: ['./test/setup.ts'],
        passWithNoTests: true,
    },
});
