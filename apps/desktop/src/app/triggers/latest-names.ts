import { signal } from '@angular/core';

type NameEntries = Iterable<readonly [string, string]>;

/**
 * The names by id that the latest answered read of one list holds, so an entry the list drops reads as its id again.
 * `startRead` answers the publisher of that read, which ignores an answer older than the one shown or of a project left since.
 */
export function latestNamesOf(currentProjectId: () => string) {
  const nameById = signal<ReadonlyMap<string, string>>(new Map());
  let startedReads = 0;
  let publishedRead = 0;

  return {
    nameById: nameById.asReadonly(),
    startRead(): (entries: NameEntries) => void {
      const read = ++startedReads;
      const projectId = currentProjectId();
      return (entries) => {
        const isOutOfDate = read < publishedRead || projectId !== currentProjectId();
        if (isOutOfDate) return;
        publishedRead = read;
        nameById.set(new Map(entries));
      };
    },
    clear: (): void => nameById.set(new Map()),
  };
}
