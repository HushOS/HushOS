/*
 * What the packages' Vitest configs share.
 *
 * Real crypto and Postgres run several times slower on a busy machine, a CI runner's or your own
 * with every package testing at once: a test that takes one second alone has passed five. The
 * limit is there to end a test that hangs, not to time one that works.
 */
export const patient = { testTimeout: 30_000, hookTimeout: 30_000 };

/*
 * For tests on Postgres. Files run side by side, each worker on a database of its own
 * (packages/db/test/global-setup.ts makes one per worker). Four a package, not one per core: every
 * package's workers share one server and its hundred connections. Vitest runs projects with
 * different worker counts only in separate groups, hence the order (the root config has them all).
 */
export const onPostgres = { ...patient, maxWorkers: 4, sequence: { groupOrder: 1 } };
