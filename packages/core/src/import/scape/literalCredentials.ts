import type { PlaybookCell } from '@openfleet/shared';
import { MASK, maskedSecrets } from '../../redact.js';

type HttpCell = Extract<PlaybookCell, { kind: 'http' }>;

/** The headers whose literal value is stored as written: every other header may only hold secret references. */
const HEADERS_SAFE_WITH_A_LITERAL: ReadonlySet<string> = new Set(['accept', 'accept-language', 'cache-control', 'content-type', 'user-agent', 'x-github-api-version']);
const CREDENTIAL_PARAMETER = /token|secret|auth|pass|pwd|cookie|ticket|key|sig|cred|session|jwt|^(?:pat|code|sas)$/i;
const SECRET_REFERENCE = /\{\{\s*secret:[A-Za-z_][A-Za-z0-9_]*\s*\}\}/g;
const ONLY_SECRET_REFERENCES = /^(?:(?:Bearer|Basic|Token)\s+)?(?:\{\{\s*secret:[A-Za-z_][A-Za-z0-9_]*\s*\}\}\s*)*$/i;
const TEMPLATE_TOKEN = /\{\{[^}]*\}\}/g;

const holdsMoreThanSecretReferences = (value: string): boolean => !ONLY_SECRET_REFERENCES.test(value);

const isLiteralHeader = ([name, value]: [string, unknown]): boolean =>
  !HEADERS_SAFE_WITH_A_LITERAL.has(name.toLowerCase()) && (typeof value !== 'string' || holdsMoreThanSecretReferences(value));

const hasLiteralHeader = ({ headers = {} }: HttpCell): boolean => Object.entries(headers).some(isLiteralHeader);

/** A basic username names an account, so it may be literal once the password is a secret reference. */
const hasLiteralAuth = ({ auth }: HttpCell): boolean => {
  if (auth === undefined) return false;
  const credential = auth.type === 'bearer' ? auth.token : auth.password;
  return credential === '' || holdsMoreThanSecretReferences(credential);
};

/** A `1` stands for every template token, so that a templated host or port still parses. */
const hasUrlUserinfo = (url: string): boolean => {
  const parsable = url.replace(TEMPLATE_TOKEN, '1');
  const parsed = URL.parse(parsable) ?? URL.parse(parsable, 'https://placeholder.invalid/');
  return parsed === null || parsed.username !== '' || parsed.password !== '';
};

const decodedName = (name: string): string => new URLSearchParams(`${name}=`).keys().next().value ?? '';

const hasLiteralCredentialParameter = (url: string): boolean => {
  const withoutTokens = url.replace(TEMPLATE_TOKEN, '').replace(/[\t\r\n]/g, '');
  const queryStart = withoutTokens.indexOf('?');
  if (queryStart < 0) return false;
  const query = withoutTokens.slice(queryStart + 1).split('#')[0]!;
  return query.split('&').some((parameter) => {
    const [name = '', ...value] = parameter.split('=');
    return CREDENTIAL_PARAMETER.test(decodedName(name)) && value.join('=') !== '';
  });
};

const isUrlHoldingACredential = (url: string): boolean => hasUrlUserinfo(url) || hasLiteralCredentialParameter(url);

const isHttpCellHoldingACredential = (cell: HttpCell): boolean => hasLiteralHeader(cell) || hasLiteralAuth(cell) || isUrlHoldingACredential(cell.url);

/** A `{{secret:NAME}}` token is a reference, not a credential: it is taken out before looking for literal ones. */
const holdsAWellKnownCredential = (document: string): boolean => {
  const withoutSecretReferences = document.replace(SECRET_REFERENCE, '');
  return maskedSecrets(withoutSecretReferences) !== withoutSecretReferences;
};

const URL_LIKE_WORD = /[^\s'"`<>]*(?:\?|:\/\/)[^\s'"`<>]*/g;

/** The text with each URL that carries a credential, and each well-known credential, masked. */
export const maskedLiteralCredentials = (text: string): string => {
  const withoutCredentialUrls = text.replace(URL_LIKE_WORD, (url) => (isUrlHoldingACredential(url) ? MASK : url));
  return holdsAWellKnownCredential(withoutCredentialUrls) ? maskedSecrets(withoutCredentialUrls) : withoutCredentialUrls;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const isOnlySecretReferences = (value: unknown): boolean => typeof value === 'string' && value !== '' && !holdsMoreThanSecretReferences(value);

const maskedHeaders = (headers: unknown): unknown => {
  if (!isRecord(headers)) return MASK;
  return Object.fromEntries(Object.entries(headers).map((header) => [header[0], isLiteralHeader(header) ? MASK : header[1]]));
};

const maskedAuth = (auth: unknown): unknown => {
  if (!isRecord(auth)) return MASK;
  const isUsernameReadable = isOnlySecretReferences(auth.password);
  const isReadable = ([field, value]: [string, unknown]) => field === 'type' || (field === 'username' && isUsernameReadable) || isOnlySecretReferences(value);
  return Object.fromEntries(Object.entries(auth).map((entry) => [entry[0], isReadable(entry) ? entry[1] : MASK]));
};

const maskedArgument = ([name, value]: [string, unknown]): unknown => {
  const field = name.toLowerCase();
  if (field === 'headers') return maskedHeaders(value);
  if (field === 'auth') return maskedAuth(value);
  const isCredentialUrl = field === 'url' && typeof value === 'string' && isUrlHoldingACredential(value);
  return isCredentialUrl ? MASK : withoutLiteralCredentials(value);
};

/** The arguments of a step of any kind, at any depth, with each value the native conversion refuses as a literal credential masked. */
export const withoutLiteralCredentials = (args: unknown): unknown => {
  if (Array.isArray(args)) return args.map(withoutLiteralCredentials);
  if (!isRecord(args)) return args;
  return Object.fromEntries(Object.entries(args).map((entry) => [entry[0], maskedArgument(entry)]));
};

export const holdsALiteralCredential =(input: { document: string; cells: PlaybookCell[] }): boolean =>
  holdsAWellKnownCredential(input.document) || input.cells.some((cell) => cell.kind === 'http' && isHttpCellHoldingACredential(cell));
