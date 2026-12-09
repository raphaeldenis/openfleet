import { basename } from 'node:path';
import { OpenFleetError } from '@openfleet/shared';
import { log } from '../logger.js';
import type { ProjectRepository } from '../projects/projectRepository.js';
import type { WorktreeGcStateRepository } from './worktreeGcStateRepository.js';

/** What a creation reports at the limit: counts and the repository name, never a path or a branch. */
export interface WorktreeGrowthWarning {
  removableCount: number;
  limit: number;
  repo: string;
}

export interface WorktreeGrowthGuardDeps {
  state: Pick<WorktreeGcStateRepository, 'listOfRepository'>;
  projects: Pick<ProjectRepository, 'get'>;
  /** Runs the removal pass of one repository for one project, now. */
  heal: (target: { projectId: string; repoPath: string }) => Promise<void>;
  /** The main worktree of the repository holding `directory`: the key the pass states are recorded under. */
  repositoryRootOf: (directory: string) => Promise<string>;
  limit: number;
  /** Called once per crossing of the limit by a project whose removal is off. */
  announce: (warning: WorktreeGrowthWarning) => void;
}

/** The system activity line of a crossing: the two counts only, the activity log keeps no repository name. */
export const worktreeGrowthActivityLineOf = ({ removableCount, limit }: WorktreeGrowthWarning): string =>
  `worktree-gc growth removable=${removableCount} limit=${limit}`;

/** The log line of a crossing: the activity line and the repository name. */
export const worktreeGrowthLogLineOf = (warning: WorktreeGrowthWarning): string => `${worktreeGrowthActivityLineOf(warning)} repo=${warning.repo}`;

/**
 * Judged before a worktree is created, on the setting of the project of the call. Removal on: the repository is cleaned first, then the creation
 * is refused while the limit is still reached. Removal off: the creation goes on with a warning, announced once per crossing of the limit.
 */
export class WorktreeGrowthGuard {
  private readonly announcedRepositories = new Set<string>();

  constructor(private readonly deps: WorktreeGrowthGuardDeps) {}

  /** Returns the warning when the limit is reached and the creation may go on; throws `worktree_growth_limit` when it may not. */
  async check({ projectId, directory }: { projectId?: string; directory: string }): Promise<WorktreeGrowthWarning | undefined> {
    const repoPath = await this.deps.repositoryRootOf(directory);
    const isRemovalOn = projectId !== undefined && this.deps.projects.get(projectId)?.worktreeAutoRemoval === true;
    if (isRemovalOn) await this.healOrKeepLastKnownStates({ projectId, repoPath });

    const removableCount = this.removableCountOf(repoPath);
    const isUnderLimit = removableCount < this.deps.limit;
    if (isUnderLimit) {
      this.announcedRepositories.delete(repoPath);
      return undefined;
    }
    const warning = { removableCount, limit: this.deps.limit, repo: basename(repoPath) };
    if (isRemovalOn) throw this.refusalOf(warning);
    this.announceOncePerCrossing({ repoPath, warning });
    return warning;
  }

  private async healOrKeepLastKnownStates(target: { projectId: string; repoPath: string }): Promise<void> {
    try {
      await this.deps.heal(target);
    } catch (error) {
      log('warn', 'worktree growth guard: the removal pass failed, the last known states are counted', error);
    }
  }

  private removableCountOf(repoPath: string): number {
    return this.deps.state.listOfRepository(repoPath).filter(({ decision }) => decision === 'removable').length;
  }

  private announceOncePerCrossing({ repoPath, warning }: { repoPath: string; warning: WorktreeGrowthWarning }): void {
    if (this.announcedRepositories.has(repoPath)) return;
    this.announcedRepositories.add(repoPath);
    this.deps.announce(warning);
  }

  private refusalOf(warning: WorktreeGrowthWarning): OpenFleetError {
    const message = `Too many merged worktrees wait for removal in ${warning.repo}: ${warning.removableCount} removable, the limit is ${warning.limit}.`;
    return new OpenFleetError('worktree_growth_limit', message, { hint: 'remove the merged worktrees, then retry', detail: warning });
  }
}
