import type { PlaybookCell } from '@openfleet/shared';
import { maskedSecrets } from '../../redact.js';

type HttpCell = Extract<PlaybookCell, { kind: 'http' }>;

/** The headers whose literal value is stored as written: every other header may only hold secret references. */
const HEADERS_SAFE_WITH_A_LITERAL: ReadonlySet<string> = new Set(['accept', 'accept-language', 'cache-control', 'content-type', 'user-agent', 'x-github-api-version']);
const CREDENTIAL_PARAMETER = /token|secret|auth|pass|pwd|cookie|ticket|key|sig|cred|session|jwt|^(?:pat|code|sas)$/i;
const SECRET_REFERENCE = /\{\{\s*secret:[A-Za-z_][A-Za-z0-9_]*\s*\}\}/g;
const ONLY_SECRET_REFERENCES = /^(?:(?:Bearer|Basic|Token)\s+)?(?:\{\{\s*secret:[A-Za-z_][A-Za-z0-9_]*\s*\}\}\s*)*$/i;
const TEMPLATE_TOKEN = /\{\{[^}]*\}\}/g;

const holdsMoreThanSecretReferences = (value: string): boolean => !ONLY_SECRET_REFERENCES.test(value);

const hasLiteralHeader = ({ headers = {} }: HttpCell): boolean =>
  Object.entries(headers).some(([name, value]) => !HEADERS_SAFE_WITH_A_LITERAL.has(name.toLowerCase()) && holdsMoreThanSecretReferences(value));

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

const isHttpCellHoldingACredential = (cell: HttpCell): boolean =>
  hasLiteralHeader(cell) || hasLiteralAuth(cell) || hasUrlUserinfo(cell.url) || hasLiteralCredentialParameter(cell.url);

/** A `{{secret:NAME}}` token is a reference, not a credential: it is taken out before looking for literal ones. */
const holdsAWellKnownCredential = (document: string): boolean => {
  const withoutSecretReferences = document.replace(SECRET_REFERENCE, '');
  return maskedSecrets(withoutSecretReferences) !== withoutSecretReferences;
};

export const holdsALiteralCredential = (input: { document: string; cells: PlaybookCell[] }): boolean =>
  holdsAWellKnownCredential(input.document) || input.cells.some((cell) => cell.kind === 'http' && isHttpCellHoldingACredential(cell));
