import { onTestFinished } from 'vitest';
import { assertPlaybookIsSound } from './playbookRules.js';
import type * as runnerModule from './playbookRunner.js';

let isStartCheckOff = false;

/** Lets the current test start a stored playbook the start check refuses, to reach the check of each step behind it. */
export const turnOffTheStartCheck = (): void => {
  isStartCheckOff = true;
  onTestFinished(() => { isStartCheckOff = false; });
};

/** The runner module with a runner whose start check follows `turnOffTheStartCheck`; a test file hands it to `vi.mock`. */
export function runnerWithSwitchableStartCheck(actual: typeof runnerModule): typeof runnerModule {
  class SwitchablePlaybookRunner extends actual.PlaybookRunner {
    constructor(deps: runnerModule.PlaybookRunnerDeps) {
      super(deps, (playbook) => { if (!isStartCheckOff) assertPlaybookIsSound(playbook); });
    }
  }
  return { ...actual, PlaybookRunner: SwitchablePlaybookRunner };
}
