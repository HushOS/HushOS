import { inject } from 'vitest';
import './one-connection';

/*
 * Runs in every test worker before the test file's imports, so the db client sees the test URL.
 * Vitest numbers the workers running at the same time from 1 to `maxWorkers`, and gives a number
 * on only once its file is done: two files never share a database.
 */
const url = new URL(inject('databaseUrl'));
url.pathname += process.env.VITEST_POOL_ID;
process.env.DATABASE_URL = url.toString();
process.env.MIGRATION_DATABASE_URL = '';
