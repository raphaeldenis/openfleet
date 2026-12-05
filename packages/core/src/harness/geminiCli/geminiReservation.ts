import { repositoryOfOrigin } from './originRepository.js';

export function isReservedOrigin({ originUrl, reservedRepositories }: { originUrl: string; reservedRepositories: readonly string[] }): boolean {
  const repository = repositoryOfOrigin(originUrl);
  return repository !== undefined && reservedRepositories.includes(repository);
}
