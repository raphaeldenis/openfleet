import { describe, expect, it } from 'vitest';
import { KernelError } from './kernelError.js';
import { resolveTemplate, type ResolutionScope } from './tokenResolver.js';

const scope: ResolutionScope = { inputs: { branch: 'main' }, steps: {}, secretValueOf: () => undefined };

const refusalOf = (template: string): KernelError => {
  try {
    resolveTemplate({ template, scope });
  } catch (error) {
    if (error instanceof KernelError) return error;
  }
  throw new Error('the template was accepted');
};

describe('a "{{" that opens no token', () => {
  it.each([
    ['an unclosed token', 'echo {{inputs.branch}'],
    ['a case pattern', 'case x in {{*) echo;; esac'],
    ['a comment before a real token', '# {{ see\n{{inputs.branch}}'],
    ['a run of four braces', '{{{{inputs.branch}}'],
    ['a template left open after a token', '{{inputs.branch}} {{'],
  ])('refuses %s at resolution', (_label, template) => {
    expect(refusalOf(template).code).toBe('unknown_token');
  });

  it.each([
    ['an opening left alone', 'first\nab {{ private-words', 'line 2, column 4'],
    ['a closed token that is not one', ' {{private-words}}', 'line 1, column 2'],
  ])('gives the place of %s, names the escape and copies nothing of the text', (_label, template, place) => {
    const { message } = refusalOf(template);

    expect(message).toContain(place);
    expect(message).toContain('{{open}}');
    expect(message).not.toContain('private');
  });

  it('copies no text of a malformed secret name', () => {
    const refusal = refusalOf('{{secret:private-words}}');

    expect(refusal.code).toBe('invalid_secret_name');
    expect(refusal.message).not.toContain('private');
  });

  it('writes the escape {{open}} as two literal braces and substitutes the token that follows', () => {
    expect(resolveTemplate({ template: '{{open}}.Name}} {{open}}{{inputs.branch}}}}', scope }).text).toBe('{{.Name}} {{main}}');
  });

  it('does not expand what the escape writes', () => {
    expect(resolveTemplate({ template: '{{open}}inputs.branch}}', scope }).text).toBe('{{inputs.branch}}');
  });

  it('keeps a single brace beside a token', () => {
    expect(resolveTemplate({ template: '{{{inputs.branch}}} { x }', scope }).text).toBe('{main} { x }');
  });
});
