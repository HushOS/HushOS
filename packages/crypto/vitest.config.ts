import { defineConfig } from 'vitest/config';
import { patient } from '@hushos/config/vitest';

export default defineConfig({
    test: {
        ...patient,
        include: ['src/**/*.test.ts'],
        passWithNoTests: true,
    },
});
