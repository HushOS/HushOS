import react from '@vitejs/plugin-react';
import { configDefaults, defineConfig } from 'vitest/config';
import { onPostgres, patient } from '@hushos/config/vitest';

export default defineConfig({
    resolve: { tsconfigPaths: true },
    plugins: [react()],
    test: {
        passWithNoTests: true,
        projects: [
            {
                extends: true,
                test: {
                    ...patient,
                    name: 'unit',
                    environment: 'jsdom',
                    setupFiles: ['./src/test/setup.ts'],
                    include: [
                        'src/**/*.test.{ts,tsx}',
                        'src/**/*.spec.{ts,tsx}',
                        'server/**/*.test.ts',
                        'scripts/**/*.test.ts',
                    ],
                    exclude: [...configDefaults.exclude, 'src/**/*.db.test.ts'],
                    restoreMocks: true,
                },
            },
            {
                // Routes run against migrated databases of their own (`<base>_test_web`, copied), for
                // what only real rows show: the types raw SQL hands back to a response schema.
                extends: true,
                test: {
                    ...onPostgres,
                    name: 'db',
                    environment: 'node',
                    include: ['src/**/*.db.test.ts'],
                    globalSetup: ['./src/test/db-setup.ts'],
                    setupFiles: [
                        '../../packages/db/test/setup.ts',
                        '../../packages/crypto/test/cheap-stretching.ts',
                    ],
                    restoreMocks: true,
                },
            },
        ],
    },
});
