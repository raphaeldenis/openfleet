import type { PlaybookCell } from '@openfleet/shared';
import { MASK, maskedSecrets } from '../../redact.js';

type HttpCell = Extract<PlaybookCell, { kind: 'http' }>;

/** The headers whose literal value is stored as written: every other header may only hold secret references. */
const HEADERS_SAFE_WITH_A_LITERAL: ReadonlySet<string> = new Set(['accept', 'accept-language', 'cache-control', 'content-type', 'user-agent', 'x-github-api-version']);
/** One segment of a parameter name: `access_token` and `accessToken` both end with the segment `token`. */
const CREDENTIAL_SEGMENT = /^(?:auth|oauth|authentication|authorization|authcode|authkey|sig|sign|key|pass|passcode|passphrase|userpass|cred|credential|session|jwt)s?\d*$|(?:token|secret|password|passwd|pwd|apikey|appkey|accesskey|secretkey|privatekey|masterkey|signature|cookie|ticket|sessid|sessionid)s?\d*$/i;
/** Short names that denote a credential only when they are the whole parameter name, unlike the `code` of `country_code`. */
const CREDENTIAL_WHOLE_NAME = /^(?:pat|code|sas)$/i;
const CAMEL_CASE_BOUNDARY = /([a-z0-9])(?=[A-Z])|([A-Z])(?=[A-Z][a-z])/g;
const SEGMENT_SEPARATOR = /[^A-Za-z0-9]+/;
const SECRET_REFERENCE = /\{\{\s*secret:[A-Za-z_][A-Za-z0-9_]*\s*\}\}/g;
const ONLY_SECRET_REFERENCES = /^(?:(?:Bearer|Basic|Token)\s+)?(?:\{\{\s*secret:[A-Za-z_][A-Za-z0-9_]*\s*\}\}\s*)*$/i;
const TEMPLATE_TOKEN = /\{\{[^}]*\}\}/g;

const holdsMoreThanSecretReferences = (value: string): boolean => !ONLY_SECRET_REFERENCES.test(value);

const isLiteralHeader = ([name, value]: [string, unknown]): boolean =>
  typeof value !== 'string' || (!HEADERS_SAFE_WITH_A_LITERAL.has(name.toLowerCase()) && holdsMoreThanSecretReferences(value));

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

/** Each segment as written and as split at camelCase boundaries: `SiG` is one segment, `accessToken` is two. */
const nameSegments = (name: string): string[] =>
  [name, name.replace(CAMEL_CASE_BOUNDARY, '$1$2 ')].flatMap((spelling) => spelling.split(SEGMENT_SEPARATOR));

const isCredentialName = (name: string): boolean =>
  CREDENTIAL_WHOLE_NAME.test(name) || nameSegments(name).some((segment) => CREDENTIAL_SEGMENT.test(segment));

const hasLiteralCredentialParameter =(url: string): boolean => {
  const withoutTokens = url.replace(TEMPLATE_TOKEN, '').replace(/[\t\r\n]/g, '');
  const queryStart = withoutTokens.indexOf('?');
  if (queryStart < 0) return false;
  const query = withoutTokens.slice(queryStart + 1).split('#')[0]!;
  return query.split('&').some((parameter) => {
    const [name = '', ...value] = parameter.split('=');
    return isCredentialName(decodedName(name)) && value.join('=') !== '';
  });
};

const isUrlHoldingACredential = (url: string): boolean => hasUrlUserinfo(url) || hasLiteralCredentialParameter(url);

const isHttpCellHoldingACredential = (cell: HttpCell): boolean => hasLiteralHeader(cell) || hasLiteralAuth(cell) || isUrlHoldingACredential(cell.url);

/** A `{{secret:NAME}}` token is a reference, not a credential: it is taken out before looking for literal ones. */
const holdsAWellKnownCredential = (document: string): boolean => {
  const withoutSecretReferences = document.replace(SECRET_REFERENCE, '');
  return maskedSecrets(withoutSecretReferences) !== withoutSecretReferences;
};

const WORD = /[^\s'"`<>]+/g;

const isUrlLike = (word: string): boolean => word.includes('?') || word.includes('://');

const maskedCredentialUrl = (word: string): string => (isUrlLike(word) && isUrlHoldingACredential(word) ? MASK : word);

/** The text with each URL that carries a credential, and each well-known credential, masked. */
export const maskedLiteralCredentials = (text: string): string => {
  const withoutCredentialUrls = text.replace(WORD, maskedCredentialUrl);
  return holdsAWellKnownCredential(withoutCredentialUrls) ? maskedSecrets(withoutCredentialUrls) : withoutCredentialUrls;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const isOnlySecretReferences = (value: unknown): boolean => typeof value === 'string' && value !== '' && !holdsMoreThanSecretReferences(value);

/** The shape of a credential subtree with every leaf masked. */
const maskedLeaves = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(maskedLeaves);
  if (!isRecord(value)) return MASK;
  return Object.fromEntries(Object.entries(value).map(([name, child]) => [name, maskedLeaves(child)]));
};

const maskedHeaders = (headers: unknown): unknown => {
  if (!isRecord(headers)) return maskedLeaves(headers);
  return Object.fromEntries(Object.entries(headers).map((header) => [header[0], isLiteralHeader(header) ? maskedLeaves(header[1]) : header[1]]));
};

const maskedAuth = (auth: unknown): unknown => {
  if (!isRecord(auth)) return maskedLeaves(auth);
  const isUsernameReadable = isOnlySecretReferences(auth.password);
  const isReadableField = (field: string) => field === 'type' || (field === 'username' && isUsernameReadable);
  const isReadable = ([field, value]: [string, unknown]) => (typeof value === 'string' && isReadableField(field)) || isOnlySecretReferences(value);
  return Object.fromEntries(Object.entries(auth).map((entry) => [entry[0], isReadable(entry) ? entry[1] : maskedLeaves(entry[1])]));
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
