const CONTROL_OR_SPACE_CHARACTER = /[\u0000- \u007f]/;
const QUERY_OR_FRAGMENT_MARK = /[?#]/;
const SCP_FORM = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:(?<path>.+)$/;
const SSH_OR_HTTPS_FORM = /^(?:ssh|https):\/\/(?:[^/@]+@)?(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(?::[0-9]{1,5})?(?<path>\/.+)$/;
const ABSOLUTE_LOCAL_PATH_FORM = /^(?<path>\/.+)$/;
const FORMS_WITH_A_PATH = [SCP_FORM, SSH_OR_HTTPS_FORM, ABSOLUTE_LOCAL_PATH_FORM];
const INVALID_SEGMENTS = new Set(['', '.', '..']);

/**
 * Returns the `organisation/name.git` an origin URL ends with, or undefined when the URL is not one of: scp (`user@host:org/name.git`),
 * `ssh://`, `https://` or an absolute local path, or when its path holds an empty, `.` or `..` segment (a trailing slash included),
 * a query, a fragment, a space or a control character. The case is kept as is.
 */
export function repositoryOfOrigin(originUrl: string): string | undefined {
  const isUnreadable = CONTROL_OR_SPACE_CHARACTER.test(originUrl) || QUERY_OR_FRAGMENT_MARK.test(originUrl);
  if (isUnreadable) return undefined;
  const path = FORMS_WITH_A_PATH.map((form) => form.exec(originUrl)?.groups?.path).find((candidate) => candidate !== undefined);
  if (path === undefined) return undefined;
  const segments = path.replace(/^\//, '').split('/');
  const hasInvalidSegment = segments.some((segment) => INVALID_SEGMENTS.has(segment));
  const [organisation, name] = segments.slice(-2);
  const hasOrganisationAndName = organisation !== undefined && name !== undefined && segments.length >= 2;
  if (hasInvalidSegment || !hasOrganisationAndName) return undefined;
  return `${organisation}/${name}`;
}

const REPOSITORY_ENTRY = /^[^/:\s\u0000-\u001f\u007f?#]+\/[^/:\s\u0000-\u001f\u007f?#]+\.git$/;

/** Whether a configured entry is exactly `organisation/name.git`: one slash, a `.git` name, no `.` or `..` organisation. */
export function isRepositoryEntry(entry: unknown): entry is string {
  const isShapedLikeAnEntry = typeof entry === 'string' && REPOSITORY_ENTRY.test(entry);
  return isShapedLikeAnEntry && !INVALID_SEGMENTS.has(entry.split('/')[0]!);
}
