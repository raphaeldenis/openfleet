import type { OpenFleetError } from '@openfleet/shared';

export const refusalOf = (run: () => unknown): OpenFleetError => {
  try {
    run();
  } catch (error) {
    return error as OpenFleetError;
  }
  throw new Error('expected a refusal');
};
