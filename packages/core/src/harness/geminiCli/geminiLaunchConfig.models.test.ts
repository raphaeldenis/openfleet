import { describe, expect, it } from 'vitest';
import { APPROVED_GEMINI_MODELS, buildGeminiLaunchConfig } from './geminiLaunchConfig.js';

const TURN = { conversationId: '11111111-2222-4333-8444-555555555555', isFirstTurn: true, adminPolicyPath: '/policy/openfleet-deny-shell.toml' };

describe('the approved Gemini models', () => {
  it('lists exactly the names the lot 1 report ran or saw resolved', () => {
    expect([...APPROVED_GEMINI_MODELS]).toEqual(['pro', 'gemini-3.1-pro-preview']);
  });

  it.each(['gemini-9-unknown', 'flash', 'auto', '-m', '--yolo', '-pro', 'pro,flash'])('refuses %j', (model) => {
    expect(() => buildGeminiLaunchConfig({ ...TURN, model })).toThrow(/model/);
  });

  it.each(['pro', 'gemini-3.1-pro-preview'])('accepts %j', (model) => {
    expect(buildGeminiLaunchConfig({ ...TURN, model }).args).toContain(model);
  });
});

describe('the directories the CLI may read', () => {
  it('adds each one after --include-directories', () => {
    const { args } = buildGeminiLaunchConfig({ ...TURN, includeDirectories: ['/repo', '/other'] });

    expect(args.slice(args.indexOf('--include-directories'), args.indexOf('--include-directories') + 4)).toEqual(['--include-directories', '/repo', '--include-directories', '/other']);
  });

  it.each(['relative/dir', '/with,comma', '-/dash'])('refuses %j', (directory) => {
    expect(() => buildGeminiLaunchConfig({ ...TURN, includeDirectories: [directory] })).toThrow(/directory/);
  });
});
