import { describe, expect, it } from 'vitest';
import { PERMISSION_MODES, SessionSpecSchema } from './session.js';

describe('SessionSpecSchema', () => {
  it('defaults harness to claude-cli and emoji to a robot', () => {
    const spec = SessionSpecSchema.parse({ directory: '/tmp/x', name: 'Gimli' });
    expect(spec.harness).toBe('claude-cli');
    expect(spec.emoji).toBe('🤖');
  });

  it('rejects an empty name', () => {
    expect(() => SessionSpecSchema.parse({ directory: '/tmp/x', name: '' })).toThrow();
  });

  it('leaves permissionMode and manager unset by default', () => {
    const spec = SessionSpecSchema.parse({ directory: '/tmp/x', name: 'Gimli' });
    expect(spec.permissionMode).toBeUndefined();
    expect(spec.manager).toBeUndefined();
  });

  it('accepts a manager block with pulseSeconds, childrenCap and mission', () => {
    const spec = SessionSpecSchema.parse({ directory: '/tmp/x', name: 'Lead', manager: { pulseSeconds: 1800, childrenCap: 2, mission: 'Ship it' } });
    expect(spec.manager).toEqual({ pulseSeconds: 1800, childrenCap: 2, mission: 'Ship it' });
  });

  it('rejects an unknown permission mode', () => {
    expect(() => SessionSpecSchema.parse({ directory: '/tmp/x', name: 'G', permissionMode: 'yolo' })).toThrow();
  });

  it('rejects the undocumented "default" alias', () => {
    expect(() => SessionSpecSchema.parse({ directory: '/tmp/x', name: 'G', permissionMode: 'default' })).toThrow();
  });

  it.each(PERMISSION_MODES)('accepts the documented permission mode "%s" and preserves it', (mode) => {
    const spec = SessionSpecSchema.parse({ directory: '/tmp/x', name: 'Gimli', permissionMode: mode });
    expect(spec.permissionMode).toBe(mode);
  });

  it('exposes the six permission modes the CLI documents, manual first as the ask-before-acting default', () => {
    expect(PERMISSION_MODES).toEqual(['manual', 'acceptEdits', 'plan', 'auto', 'bypassPermissions', 'dontAsk']);
  });

  it('leaves projectId unset by default and keeps a uuid project id', () => {
    const projectId = '3f2b8c1e-5d4a-4b6e-9a7c-1d2e3f4a5b6c';

    expect(SessionSpecSchema.parse({ directory: '/tmp/x', name: 'Gimli' }).projectId).toBeUndefined();
    expect(SessionSpecSchema.parse({ directory: '/tmp/x', name: 'Gimli', projectId }).projectId).toBe(projectId);
  });

  it.each(['', 'not-a-uuid', 42])('rejects the malformed project id %j', (projectId) => {
    expect(() => SessionSpecSchema.parse({ directory: '/tmp/x', name: 'Gimli', projectId })).toThrow();
  });

  it('rejects a manager block missing childrenCap', () => {
    expect(() =>
      SessionSpecSchema.parse({ directory: '/tmp/x', name: 'Lead', manager: { pulseSeconds: 1800, mission: 'Ship it' } }),
    ).toThrow();
  });
});

describe('SessionSpecSchema with the gemini-cli harness', () => {
  const baseSpec = { directory: '/tmp/x', name: 'Gimli' };

  it('accepts gemini-cli as harness', () => {
    const spec = SessionSpecSchema.parse({ ...baseSpec, harness: 'gemini-cli' });
    expect(spec.harness).toBe('gemini-cli');
  });

  it('rejects an effort for gemini-cli, which has no effort to set', () => {
    expect(() => SessionSpecSchema.parse({ ...baseSpec, harness: 'gemini-cli', effort: 'high' })).toThrow();
  });
});
