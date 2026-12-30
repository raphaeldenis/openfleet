import { canonicalJsonOf } from './canonicalDigest.js';
import { valueAtDottedPath } from './dottedPath.js';
import { KernelError } from './kernelError.js';
import { SECRET_NAME } from './secretName.js';

type TemplateToken = { raw: string; start: number } & (
  | { kind: 'inputs'; path: string }
  | { kind: 'steps'; stepId: string; path: string }
  | { kind: 'item' }
  | { kind: 'index' }
  | { kind: 'secret'; name: string }
  | { kind: 'open' }
);

/** Where a template sits in a cell: it decides which tokens are allowed there. */
export type TemplateSlot = 'script_args' | 'script_env' | 'http_url' | 'http_headers' | 'http_auth' | 'http_body' | 'store_identifier' | 'child_input' | 'text';

export type UntrustedSources = {
  /** Steps whose output is data the author did not write: an LLM cell, an http response, integration data. */
  stepIds: ReadonlySet<string>;
  /** True when the loop behind `{{item}}` iterates such data. */
  isItemUntrusted: boolean;
  /** True when whoever launched the run is not trusted with the values of its inputs (an agent): `inputs.*` then counts as untrusted data. */
  areInputsUntrusted?: boolean;
};

export type TemplateViolation = { code: 'secret_not_allowed_here' | 'untrusted_reference' | 'non_canonical_url'; token: string; slot: TemplateSlot };

export type ResolutionScope = {
  inputs: Record<string, unknown>;
  /** The output fields of each step that ran, by step id. */
  steps: Record<string, Record<string, unknown>>;
  item?: unknown;
  index?: number;
  /** The value held for a secret name, undefined when none is stored. */
  secretValueOf: (name: string) => string | undefined;
};

export type Resolution = { text: string; secretNames: string[] };

const SLOTS_ACCEPTING_SECRETS: ReadonlySet<TemplateSlot> = new Set(['script_env', 'http_headers', 'http_auth']);
const SLOTS_REFUSING_UNTRUSTED: ReadonlySet<TemplateSlot> = new Set(['script_args', 'script_env', 'http_url', 'http_headers', 'http_auth', 'store_identifier', 'child_input']);

const TOKEN_PATTERN = /\{\{([^{}]*)\}\}/g;
const PATH = '[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*';
const INPUT_REFERENCE = new RegExp(`^inputs\\.(${PATH})$`);
const STEP_REFERENCE = new RegExp(`^steps\\.([A-Za-z0-9_-]+)\\.(${PATH})$`);
const SECRET_REFERENCE_PREFIX = 'secret:';
const OPENING = '{{';
/** `{{open}}` is the escape: it is written as two literal braces. A closing `}}` needs none. */
const ESCAPE_REFERENCE = 'open';

const strayOpening = (template: string, offset: number): KernelError =>
  new KernelError('unknown_token', `a "{{" at ${placeOf(template, offset)} opens no token: expected inputs.<path>, steps.<id>.<field>, item, index or secret:<NAME>; write {{open}} for two literal braces.`);

/** The line and column of an offset of a template, both counted from 1: a refusal points at the text without copying it. */
const placeOf = (template: string, offset: number): string => {
  const linesUpToTheOffset = template.slice(0, offset).split('\n');
  return `line ${linesUpToTheOffset.length}, column ${linesUpToTheOffset.at(-1)!.length + 1}`;
};

const tokenOf = (template: string, raw: string, start: number): TemplateToken => {
  const reference = raw.slice(2, -2).trim();
  if (reference === ESCAPE_REFERENCE) return { kind: 'open', raw, start };
  if (reference === 'item') return { kind: 'item', raw, start };
  if (reference === 'index') return { kind: 'index', raw, start };
  if (reference.startsWith(SECRET_REFERENCE_PREFIX)) {
    const name = reference.slice(SECRET_REFERENCE_PREFIX.length);
    if (!SECRET_NAME.test(name)) throw new KernelError('invalid_secret_name', `the secret token at ${placeOf(template, start)} holds no secret name (letters, digits and underscores, not starting with a digit).`);
    return { kind: 'secret', name, raw, start };
  }
  const input = INPUT_REFERENCE.exec(reference);
  if (input) return { kind: 'inputs', path: input[1] ?? '', raw, start };
  const step = STEP_REFERENCE.exec(reference);
  if (step) return { kind: 'steps', stepId: step[1] ?? '', path: step[2] ?? '', raw, start };
  throw strayOpening(template, start);
};

const tokensOf = (template: string): TemplateToken[] => Array.from(template.matchAll(TOKEN_PATTERN), (match) => tokenOf(template, match[0], match.index));

/**
 * Throws unknown_token for a "{{" that opens no token: the resolver would leave it as written, and the command would receive the token text.
 * The one validator of the writes and of the runs; its message holds a line and a column, never the text.
 */
export const assertEveryOpeningIsAToken = (template: string): void => {
  const theEnd = { start: template.length, raw: '' };
  let literalStart = 0;
  for (const { start, raw } of [...tokensOf(template), theEnd]) {
    const strayOffset = template.slice(literalStart, start).indexOf(OPENING);
    if (strayOffset >= 0) throw strayOpening(template, literalStart + strayOffset);
    literalStart = start + raw.length;
  }
};

/**
 * The first token reading an input outside `declaredNames`: the name of that input (the first segment of the path) and the place of the token.
 * The place costs a scan of the template, so it is computed for that token alone.
 */
export const firstUndeclaredInputOf = (template: string, declaredNames: ReadonlySet<string>): { name: string; place: string } | undefined => {
  for (const token of tokensOf(template)) {
    if (token.kind !== 'inputs') continue;
    const name = token.path.split('.')[0]!;
    if (!declaredNames.has(name)) return { name, place: placeOf(template, token.start) };
  }
  return undefined;
};

/** The names of the inputs the tokens of a text read. A malformed token beside them hides none, and nothing is thrown. */
export const inputNamesReadByTemplate = (template: string): string[] =>
  Array.from(template.matchAll(TOKEN_PATTERN), (match) => INPUT_REFERENCE.exec(match[1]!.trim())?.[1]?.split('.')[0]).filter((name) => name !== undefined);

/** The ids of the steps whose output the tokens of a text read.Throws unknown_token or invalid_secret_name for a malformed token. */
export const stepIdsReferencedByTemplate = (template: string): string[] =>
  tokensOf(template).flatMap((token) => (token.kind === 'steps' ? [token.stepId] : []));

const URL_SCHEME_PREFIX =/^[a-z][a-z0-9+.-]*:\/\//i;
const END_OF_AUTHORITY = /[/?#]/;

/** The offset where the host part of a URL template ends: the userinfo, host and port, before the first `/`, `?` or `#`. */
const endOfAuthorityOf = (urlTemplate: string): number => {
  const authorityStart = URL_SCHEME_PREFIX.exec(urlTemplate)?.[0].length ?? 0;
  const relativeEnd = urlTemplate.slice(authorityStart).search(END_OF_AUTHORITY);
  return relativeEnd < 0 ? urlTemplate.length : authorityStart + relativeEnd;
};

/** `scheme://` followed by a host character, or a token standing for the whole base URL. */
const CANONICAL_URL_START = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/(?=[^/\\?#])|\{\{)/;
/** Characters the URL parser strips or rewrites (tab, newline, carriage return and other controls, backslash), which move the host out of sight. */
const CHARACTERS_THE_URL_PARSER_REWRITES = /[\u0000-\u001f\u007f\\]/;

const hasCanonicalUrlAuthority = (urlText: string): boolean => CANONICAL_URL_START.test(urlText) && !CHARACTERS_THE_URL_PARSER_REWRITES.test(urlText);

const referencesUntrustedData =(token: TemplateToken, untrusted: UntrustedSources): boolean => {
  if (token.kind === 'steps') return untrusted.stepIds.has(token.stepId);
  if (token.kind === 'inputs') return untrusted.areInputsUntrusted === true;
  return token.kind === 'item' && untrusted.isItemUntrusted;
};

type ViolationCheck = { template: string; slot: TemplateSlot; untrusted?: UntrustedSources };

/**
 * Lists what a template may not hold in its slot: a secret outside the slots that accept one, a reference to untrusted data where it could steer a command or a request,
 * and, in an http_url, an authority that is not exactly `scheme://` + host (a missing or extra slash, a backslash, a tab or newline, a scheme-relative start), which the URL parser would read as another host.
 * A non-canonical URL is reported alone. Throws unknown_token or invalid_secret_name for a malformed token.
 */
export const findTemplateViolations = ({ template, slot, untrusted }: ViolationCheck): TemplateViolation[] => {
  const isUrl = slot === 'http_url';
  if (isUrl && !hasCanonicalUrlAuthority(template)) return [{ code: 'non_canonical_url', token: template, slot }];
  const endOfAuthority = isUrl ? endOfAuthorityOf(template) : template.length;
  const untrustedIsRefused = SLOTS_REFUSING_UNTRUSTED.has(slot);

  return tokensOf(template).flatMap((token): TemplateViolation[] => {
    const isSecretOutOfPlace = token.kind === 'secret' && !SLOTS_ACCEPTING_SECRETS.has(slot);
    if (isSecretOutOfPlace) return [{ code: 'secret_not_allowed_here', token: token.raw, slot }];
    const isInSensitivePart = token.start < endOfAuthority;
    const isUntrustedWhereRefused = untrusted !== undefined && untrustedIsRefused && isInSensitivePart && referencesUntrustedData(token, untrusted);
    return isUntrustedWhereRefused ? [{ code: 'untrusted_reference', token: token.raw, slot }] : [];
  });
};

/** Throws a KernelError carrying the code of the first violation of the template in its slot. */
export const assertTemplateAllowed = (check: ViolationCheck): void => {
  const [firstViolation] = findTemplateViolations(check);
  if (!firstViolation) return;
  throw new KernelError(firstViolation.code, `${firstViolation.token} is not allowed in ${firstViolation.slot}.`);
};

const unresolved = (token: TemplateToken): KernelError => new KernelError('unresolved_reference', `${token.raw} refers to nothing: no such value in this run.`);

const textOf = (value: unknown, token: TemplateToken): string => {
  if (value === undefined || value === null) throw unresolved(token);
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return canonicalJsonOf(value);
};

const valueOfToken = (token: TemplateToken, scope: ResolutionScope, usedSecretNames: Set<string>): string => {
  switch (token.kind) {
    case 'open':
      return OPENING;
    case 'inputs':
      return textOf(valueAtDottedPath(scope.inputs, token.path), token);
    case 'steps':
      return textOf(valueAtDottedPath(scope.steps, `${token.stepId}.${token.path}`), token);
    case 'item':
      return textOf(scope.item, token);
    case 'index':
      return textOf(scope.index, token);
    case 'secret': {
      const value = scope.secretValueOf(token.name);
      if (!value) throw new KernelError('secret_missing', `the secret ${token.name} holds no value.`);
      usedSecretNames.add(token.name);
      return value;
    }
  }
};

/**
 * Replaces every token of `template` by its value, in one pass: a value that itself looks like a token is not expanded.
 * An object value is written as canonical JSON; a null or absent value is unresolved.
 * Returns the text and the names of the secrets it now holds, so the caller can mask them in every output.
 * Throws unknown_token for a "{{" that opens no token, so token text is never executed.
 */
export const resolveTemplate = ({ template, scope }: { template: string; scope: ResolutionScope }): Resolution => {
  assertEveryOpeningIsAToken(template);
  const tokens = tokensOf(template);
  const usedSecretNames = new Set<string>();
  let text = '';
  let copiedUpTo = 0;
  for (const token of tokens) {
    text += template.slice(copiedUpTo, token.start) + valueOfToken(token, scope, usedSecretNames);
    copiedUpTo = token.start + token.raw.length;
  }
  return { text: text + template.slice(copiedUpTo), secretNames: [...usedSecretNames] };
};

const LINE_BREAK_OR_NUL = /[\r\n\u0000]/;

/** Throws header_injection when a resolved header name or value holds a CR, LF or NUL, which would end the header and start another. The message never repeats the value, which may hold a secret. */
export const assertResolvedHeadersAreSafe = (headers: Readonly<Record<string, string>>): void => {
  const isUnsafe = Object.entries(headers).some(([name, value]) => LINE_BREAK_OR_NUL.test(name) || LINE_BREAK_OR_NUL.test(value));
  if (isUnsafe) throw new KernelError('header_injection', 'a resolved header holds a line break or a NUL character.');
};

const AUTHORITY_PARTS_OF_A_URL =['protocol', 'username', 'password', 'hostname', 'port'] as const;

const parsedUrl = (urlText: string): URL => {
  try {
    return new URL(urlText);
  } catch {
    throw new KernelError('non_canonical_url', 'the URL has no valid scheme and host once its tokens are resolved.');
  }
};

type HttpUrlResolution = { template: string; scope: ResolutionScope; untrusted?: UntrustedSources };

/**
 * Resolves an http_url template and returns the URL exactly as the HTTP client will parse it.
 * Refuses the template when assertTemplateAllowed does (untrusted token in the authority, secret, non-canonical authority);
 * refuses the resolved URL when its authority part (the template up to the first `/`, `?` or `#`) is no longer `scheme://` + host,
 * or when parsing the whole URL yields a scheme, userinfo, host or port other than the ones of that authority part.
 */
export const resolveHttpUrl = ({ template, scope, untrusted }: HttpUrlResolution): string => {
  assertTemplateAllowed({ template, slot: 'http_url', untrusted });
  const resolvedAuthority = resolveTemplate({ template: template.slice(0, endOfAuthorityOf(template)), scope }).text;
  if (!hasCanonicalUrlAuthority(resolvedAuthority)) throw new KernelError('non_canonical_url', 'the authority of the URL is not `scheme://host` once its tokens are resolved.');

  const url = parsedUrl(resolveTemplate({ template, scope }).text);
  const expectedAuthority = parsedUrl(resolvedAuthority);
  const changedPart = AUTHORITY_PARTS_OF_A_URL.find((part) => url[part] !== expectedAuthority[part]);
  if (changedPart) throw new KernelError('url_authority_changed', `the resolved URL has another ${changedPart} than the authority written in the template.`);
  return url.href;
};
