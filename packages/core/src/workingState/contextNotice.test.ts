import type { Session } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import type { ManagerRepository } from '../managers/managerRepository.js';
import type { SessionService } from '../sessions/sessionService.js';
import { ContextNotice } from './contextNotice.js';
import type { ContextNoticeSettings } from './workingStateSettings.js';

const DEFAULT_FIRST_AT = 300_000;
const CONTEXT_TOKENS = 250_000;

type ModelOverrides = ContextNoticeSettings['models'];
type SessionModels = Pick<Session, 'model' | 'resolvedModel'>;

/** The notice raised at a prompt on a watched session, or undefined when the context stays under the first threshold. */
function noticeRaisedAtPrompt(sessionModels: SessionModels, models: ModelOverrides, contextTokens = CONTEXT_TOKENS): number | undefined {
  let raisedNotice: number | undefined;
  const session = { id: 'session-walnut', ...sessionModels } as Session;
  const sessions = {
    get: () => session,
    asJudgedByPolicy: () => session,
    contextTokensOfLatestTurn: () => contextTokens,
    setContextNoticeTokens: (_sessionId: string, tokens: number) => { raisedNotice = tokens; },
  } as unknown as SessionService;
  const managers = { get: () => undefined } as unknown as ManagerRepository;
  const settings: ContextNoticeSettings = { firstAt: DEFAULT_FIRST_AT, every: 100_000, roles: { plain: true }, models };
  const contextNotice = new ContextNotice({ sessions, managers, settings, schedule: () => () => {} });

  contextNotice.measureAtPrompt(session.id);

  return raisedNotice;
}

describe('contextNotice model overrides', () => {
  it('applies a full id key to an alias session resolved to that id', () => {
    const notice = noticeRaisedAtPrompt({ model: 'haiku', resolvedModel: 'claude-haiku-5-5' }, { 'claude-haiku-5-5': { firstAt: 110_000 } });

    expect(notice).toBe(210_000);
  });

  it('applies an alias key to a session on the full model id', () => {
    const notice = noticeRaisedAtPrompt({ model: 'claude-haiku-5-5' }, { haiku: { firstAt: 120_000 } });

    expect(notice).toBe(220_000);
  });

  it('applies an alias key to a session known only by its resolved model', () => {
    const notice = noticeRaisedAtPrompt({ resolvedModel: 'claude-haiku-5-5' }, { haiku: { firstAt: 120_000 } });

    expect(notice).toBe(220_000);
  });

  it('prefers the session model key over the resolved model key', () => {
    const models = { haiku: { firstAt: 130_000 }, 'claude-haiku-5-5': { firstAt: 110_000 } };

    const notice = noticeRaisedAtPrompt({ model: 'haiku', resolvedModel: 'claude-haiku-5-5' }, models);

    expect(notice).toBe(230_000);
  });

  it('prefers the resolved model key over the family alias key', () => {
    const models = { haiku: { firstAt: 130_000 }, 'claude-haiku-5-5': { firstAt: 110_000 } };

    const notice = noticeRaisedAtPrompt({ model: 'claude-haiku-4-4', resolvedModel: 'claude-haiku-5-5' }, models);

    expect(notice).toBe(210_000);
  });

  it('keeps the [1m] suffix in the family alias', () => {
    const models = { opus: { firstAt: 110_000 }, 'opus[1m]': { firstAt: 140_000 } };

    const notice = noticeRaisedAtPrompt({ model: 'claude-opus-5-5[1m]' }, models);

    expect(notice).toBe(240_000);
  });

  it('keeps the [1m] suffix of the session model when the resolved model drops it', () => {
    const notice = noticeRaisedAtPrompt({ model: 'claude-opus-5-5[1m]', resolvedModel: 'claude-opus-5-6' }, { opus: { firstAt: 110_000 } });

    expect(notice).toBeUndefined();
  });

  it('keeps the [1m] suffix of a session alias in the family alias of the resolved model', () => {
    const models = { opus: { firstAt: 110_000 } };

    const notice = noticeRaisedAtPrompt({ model: 'opus[1m]', resolvedModel: 'claude-opus-5-5' }, models);

    expect(notice).toBeUndefined();
  });

  it('keeps a small window override of the resolved model away from a [1m] session', () => {
    const models = { 'claude-opus-5-5': { firstAt: 150_000 }, 'claude-opus-5-5[1m]': { firstAt: 700_000 } };

    const notice = noticeRaisedAtPrompt({ model: 'opus[1m]', resolvedModel: 'claude-opus-5-5' }, models, 200_000);

    expect(notice).toBeUndefined();
  });

  it('applies a [1m] full id key to a [1m] alias session resolved without the suffix', () => {
    const models = { 'claude-opus-5-5[1m]': { firstAt: 150_000 } };

    const notice = noticeRaisedAtPrompt({ model: 'opus[1m]', resolvedModel: 'claude-opus-5-5' }, models, 200_000);

    expect(notice).toBe(150_000);
  });

  it('prefers the [1m] family alias over the small window key for a [1m] full id session', () => {
    const models = { 'claude-opus-5-5': { firstAt: 200_000 }, 'opus[1m]': { firstAt: 700_000 } };

    const notice = noticeRaisedAtPrompt({ model: 'claude-opus-5-5[1m]', resolvedModel: 'claude-opus-5-5' }, models, 200_000);

    expect(notice).toBeUndefined();
  });

  it('leaves an unrelated model on the default thresholds', () => {
    const models = { haiku: { firstAt: 110_000 }, 'claude-haiku-5-5': { firstAt: 110_000 } };
    const sessionModels = { model: 'claude-sonnet-5-5', resolvedModel: 'claude-sonnet-5-5' };

    expect(noticeRaisedAtPrompt(sessionModels, models)).toBeUndefined();
    expect(noticeRaisedAtPrompt(sessionModels, models, DEFAULT_FIRST_AT)).toBe(DEFAULT_FIRST_AT);
  });
});
