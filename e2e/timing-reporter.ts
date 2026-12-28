import { mkdirSync, writeFileSync } from 'node:fs';
import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter';

/*
 * Prints each test's wall time on CI, for scripts/e2e-durations.ts to weigh the shards by. The
 * list reporter's time leaves out the hooks: a test after a 1.6-second beforeAll prints (1ms),
 * so long-list.spec.ts's 300-file upload and the families blocks' accounts would weigh nothing.
 * A result's startTime is taken before its hooks run, so the span from it to the end of the test
 * counts the beforeAll, beforeEach, fixtures and afterEach along with the body.
 *
 *   e2e-time<TAB>e2e/drive.spec.ts<TAB>a block › a test<TAB>3.41
 *
 * Only the first attempt is printed, and a skipped test prints 0.
 *
 * It also writes what this job ran and what it skipped, for scripts/e2e-ran.ts to find what every
 * job skipped.
 */
export const RECORD = 'scratchpad/e2e-ran.json';
export type Recorded = {
    file: string;
    title: string;
    ran: boolean;
    reason?: string;
};

export default class TimingReporter implements Reporter {
    private tests = new Map<string, Recorded>();

    printsToStdio() {
        return false;
    }

    onTestEnd(test: TestCase, result: TestResult) {
        const [, , file, ...titles] = test.titlePath();
        const title = titles.join(' › ');
        const ran = result.status !== 'skipped';
        this.tests.set(test.id, {
            file: file!,
            title,
            ran: ran || this.tests.get(test.id)?.ran === true,
            reason: test.annotations.find(({ type }) => type === 'skip' || type === 'fixme')
                ?.description,
        });
        if (result.retry > 0) return;
        const seconds = ran ? (Date.now() - result.startTime.getTime()) / 1000 : 0;
        console.log(`e2e-time\te2e/${file}\t${title}\t${seconds.toFixed(2)}`);
    }

    onEnd() {
        mkdirSync('scratchpad', { recursive: true });
        writeFileSync(RECORD, JSON.stringify([...this.tests.values()]));
    }
}
