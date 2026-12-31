import { ERROR_CODES, type ErrorCode } from '@openfleet/shared';
import { describeError } from '../../packages/core/src/errors/describeError.js';
import { rememberLoggedRef } from '../../packages/core/src/errors/loggedRef.js';
import { ERROR_SAMPLES, type ErrorSample } from './describedErrorSamples.js';

export interface DescribedDefault {
  code: ErrorCode;
  codeLabel?: string;
  raisedBy: string;
  message: string;
  hint?: string;
}

// An internal error marked as already logged under a ref keeps that ref: describeError writes no log line and the text stays the same on every run.
const SAMPLE_REF = 'sample';
const REFERENCE_SENTENCE = `Report ref ${SAMPLE_REF} if it happens again.`;

const classNameOf = (error: unknown): string => `\`${(error as Error).constructor.name}\``;

function describedDefaultOf({ make, raisedBy, codeLabel }: ErrorSample): DescribedDefault {
  const error = make();
  rememberLoggedRef(error, SAMPLE_REF);
  const envelope = describeError(error);
  const hint = envelope.hint?.replace(REFERENCE_SENTENCE, '').trim();
  return { code: envelope.error, codeLabel, raisedBy: raisedBy ?? classNameOf(error), message: envelope.message, hint };
}

const registryPosition = (code: ErrorCode): number => Object.keys(ERROR_CODES).indexOf(code);

/** One entry per sample error, in the order of the registry; the errors that carry their caller's code come first. */
export function describedDefaults(): DescribedDefault[] {
  const positionOf = ({ code, codeLabel }: DescribedDefault) => (codeLabel ? -1 : registryPosition(code));
  return ERROR_SAMPLES.map(describedDefaultOf).sort((first, second) => positionOf(first) - positionOf(second));
}
