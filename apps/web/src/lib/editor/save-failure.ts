import { RUN_FAILED, RunStopped, SaveRefused } from '@hushos/drive/save-runs';
import { driveError } from '@/lib/drive/drive';
import { KEY_CHANGE_WAIT, KEY_CHANGES } from '@/lib/families/key-change-words';

const SAVE_FAILED = 'This couldn’t be saved. Try again.';

/*
 * What went wrong with a save from an editor, in the save path's own words where it has them. A run's
 * "nothing was kept" speaks of the files it made; here the work is still in the editor, so it isn't
 * said. A key change this device hasn't followed yet is said as the wait it is, inside a run's words too.
 */
export function saveFailure(error: unknown) {
    if (!(error instanceof RunStopped || error instanceof SaveRefused)) return driveError(error);
    if (error.message === RUN_FAILED) return SAVE_FAILED;
    return KEY_CHANGES.reduce(
        (words, refusal) => words.replace(refusal, KEY_CHANGE_WAIT),
        error.message,
    );
}
