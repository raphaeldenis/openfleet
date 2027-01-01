/** The path without doubled slashes and without trailing slashes (the root `/` stays), as a terminal tab completion leaves it. Dot segments are kept. */
export function withoutRedundantSlashes(path: string): string {
  const withSingleSlashes = path.replace(/\/{2,}/g, '/');
  const isRootPath = withSingleSlashes === '/';
  return isRootPath ? withSingleSlashes : withSingleSlashes.replace(/\/+$/, '');
}
