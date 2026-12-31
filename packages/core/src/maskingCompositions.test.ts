import { applyRanges, type RangeFinder } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { cutHeadsOf, exhaustivePlacements, maskingCorpus } from './__fixtures__/maskingCorpus.js';
import * as frozen from './__fixtures__/redactOnMain.js';
import { humanReadableText } from './escalation/escalationBody.js';
import { redactedText } from './logger.js';
import { MAIN_COMPOSITIONS } from './maskingCompositions.js';
import { lastAssistantMessage } from './mcp/sessionLastMessage.js';
import { withoutInvisibleControls } from './notes/handoffSeed.js';
import { historicalReadingOf } from './redact.js';
import { sanitizedReproClaim } from './review/sanitizedReproClaim.js';
import { syntheticToken, tokenPrefixOf } from './syntheticTokens.js';

type CompositionName = keyof typeof MAIN_COMPOSITIONS;

/** Below every cap of the paths under test. */
const LONGEST_UNCAPPED_TEXT = 2000;
const LOGGER_STRING_CAP = 5 * 1024;

const texts = [...maskingCorpus({ count: 4000, seed: 77 }), ...exhaustivePlacements()].filter((text) => text.length < LONGEST_UNCAPPED_TEXT);
// A scheme word held by a secret key, then the remains of a cut token: the order of the cut and the masking shows.
const schemeThenRemains = `token: Bearer ${tokenPrefixOf('openai')}`;
const heads = [...cutHeadsOf(texts), schemeThenRemains];
const oversizedTexts = [schemeThenRemains, ...texts.slice(0, 200)].map((text) => `${'word '.repeat(LOGGER_STRING_CAP / 5 - 10)}${' '.repeat(50 - text.length % 50)}${text}`.padEnd(LOGGER_STRING_CAP + 1, ' x'));

const UNRENDERABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const exceptNewlineAndTab = (character: string) => (character === '\n' || character === '\t' ? character : '');

// The last message leaves as UTF-8: its texts hold no lone surrogate, which that encoding rewrites.
const wellFormedTexts = texts.map((text) => Buffer.from(text).toString());
const transcriptOf =(text: string) => JSON.stringify({ type: 'assistant', message: { content: text } });

/** What main does on each path, and the texts that reach it. */
const PATHS: Record<CompositionName, { onMain: (text: string) => string; inputs: readonly string[] }> = {
  asWritten: { onMain: frozen.maskedSecrets, inputs: texts },
  loggedText: { onMain: (text) => redactedText(text), inputs: texts },
  loggedTextKeepingNewlines: { onMain: (text) => redactedText(text, { keepNewlines: true }), inputs: texts },
  loggedTextCutByTheCap: { onMain: (text) => redactedText(text.padEnd(LOGGER_STRING_CAP + 1, ' x')), inputs: oversizedTexts },
  escalationText: { onMain: humanReadableText, inputs: texts },
  handoffContext: { onMain: (text) => frozen.maskedSecrets(withoutInvisibleControls(text)), inputs: texts },
  reproClaimLine: { onMain: (text) => sanitizedReproClaim({ claim: text, status: 'not_reproduced' }).claim, inputs: texts },
  reproOutput: { onMain: (text) => sanitizedReproClaim({ claim: 'c', status: 'not_reproduced', output: text }).output ?? '', inputs: texts },
  lastAssistantMessage: { onMain: (text) => lastAssistantMessage(transcriptOf(text)) ?? '', inputs: wellFormedTexts },
  degradedIssueMessage: { onMain: (text) => frozen.maskedSecrets(text).replace(UNRENDERABLE, ''), inputs: texts },
  scriptOutputTail: { onMain: (text) => frozen.maskedSecrets(text.replace(UNRENDERABLE, exceptNewlineAndTab)), inputs: texts },
  cutErrorText: { onMain: (text) => frozen.maskedSecrets(frozen.maskingCutCredential(text)), inputs: heads },
  managerCandidateName: { onMain: (text) => frozen.maskedSecrets(text).replace(UNRENDERABLE, ' '), inputs: texts },
  shipVerdictMessage: { onMain: (text) => frozen.maskedSecrets(text.replace(/\s+/g, ' ').trim()), inputs: texts },
};

/** The text the path masks: the capped one gets the head the logger keeps. */
const inputOfTheReading = (name: CompositionName, text: string) => (name === 'loggedTextCutByTheCap' ? text.padEnd(LOGGER_STRING_CAP + 1, ' x').slice(0, LOGGER_STRING_CAP) : text);

const textsReadDifferently = (name: CompositionName, composition: readonly RangeFinder[]) => {
  const { onMain, inputs } = PATHS[name];
  return inputs.filter((text) => {
    const head = inputOfTheReading(name, text);
    return applyRanges(head, historicalReadingOf(head, composition).ranges) !== onMain(text);
  });
};

const names = Object.keys(PATHS) as CompositionName[];
const orderedNames = names.filter((name) => MAIN_COMPOSITIONS[name].length > 1);

describe('historical reading of each path of main', () => {
  it('declares a composition for every path under test', () => {
    expect(Object.keys(MAIN_COMPOSITIONS).sort()).toEqual([...names].sort());
  });

  it.each(names)('gives the output of main on the %s path', (name) => {
    expect(textsReadDifferently(name, MAIN_COMPOSITIONS[name]).slice(0, 2)).toEqual([]);
  });

  it.each(orderedNames)('differs from main on the %s path when the order is reversed', (name) => {
    expect(textsReadDifferently(name, [...MAIN_COMPOSITIONS[name]].reverse())).not.toEqual([]);
  });

  it('uses inputs that hold secrets the paths mask', () => {
    expect(PATHS.asWritten.onMain(`key ${syntheticToken({ shape: 'openai', bodyLength: 32 })}`)).toBe('key ***');
  });
});
