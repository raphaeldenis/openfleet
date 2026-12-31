import { OpenFleetError } from '@openfleet/shared';
import { InvalidJsonBodyError, PayloadTooLargeError } from '../../packages/core/src/errors/requestBodyErrors.js';
import { StuckConnectionError } from '../../packages/core/src/db/transaction.js';
import { GitReadFailure, KnownRepositoryReadFailure, WorktreeError } from '../../packages/core/src/git/worktrees.js';
import { ApprovalError } from '../../packages/core/src/governance/approvalService.js';
import { GovernanceQueueFullError, LawNotFoundError, LawRevisionConflictError, LawWithdrawnError, ProposalNotFoundError } from '../../packages/core/src/governance/governanceErrors.js';
import { ModelConfigReadOnlyError, ModelConfigUnreadableError } from '../../packages/core/src/models.js';
import {
  DocsFolderNotWritableError, InvalidDocsFolderError, NoteFileUnreadableError, NoteIsNotFileBackedError, PathEscapesDocsFolderError, ProjectHasNoDocsFolderError, ProjectNotFoundError,
} from '../../packages/core/src/notes/docsFolderService.js';
import { HandoffNotFoundError, SessionHasNoProjectError, SessionNotFoundForHandoffError } from '../../packages/core/src/notes/handoffService.js';
import { SectionError } from '../../packages/core/src/notes/noteSections.js';
import { FileBackedNoteError, NoteNotFoundError, NoteTooLargeError, StaleRevisionError, VersionNotFoundError } from '../../packages/core/src/notes/noteService.js';
import { CommandPolicyFileReadOnlyError, CommandPolicyFileUnreadableError } from '../../packages/core/src/policy/commandPolicyErrors.js';
import {
  DaemonShuttingDownError, MessageIdAlreadyUsedError, SessionClosedError, SessionReopenError, TooManyPendingMessagesError, UnknownHarnessError,
} from '../../packages/core/src/sessions/sessionService.js';
import { AmbiguousColumnReferenceError, DuplicateNameError, RowNotFoundError, StoreNotFoundError, UnknownColumnError, UnknownColumnReferenceError } from '../../packages/core/src/stores/dataStoreRepository.js';
import {
  AmbiguousNaturalKeyError, BacklogWriteRefusedError, CellValueRejectedError, ColumnIsDisplayColumnError, ColumnIsNaturalKeyError, ColumnOrderMismatchError, ColumnUsedByViewError, ConstraintError, DaemonSetColumnError,
  DoneWithoutPrUrlError, DuplicateIdError, InvalidActorError, InvalidCellValueError, InvalidColumnDefinitionError, InvalidNameError, InvalidQueryError, InvalidViewConfigError, JournalShortenedError, LogKindNotAllowedError,
  NaturalKeyConflictError, NaturalKeyMissingError, NaturalKeyNotFoundError, NaturalKeyNotUniqueError, NaturalKeyOnSeveralRowsError, NoNaturalKeyError, OptionsHeldByRowsError, ReferencedRecordMissingError, RowGuardViolationError,
  StoreHasRowsError, StoreRowCapError, ViewNotFoundError,
} from '../../packages/core/src/stores/dataStoreService.js';
import { WorkingStateTooLargeError } from '../../packages/core/src/workingState/workingStateService.js';

export interface ErrorSample {
  make: () => unknown;
  /** Stands in for the class name when a rule matches something other than a class. */
  raisedBy?: string;
  /** Stands in for the code when the error carries whichever code its caller chose. */
  codeLabel?: string;
}

const GIVEN_MESSAGE = 'message given where it is raised';
const GIVEN_HINT = 'hint given where it is raised, if any';

/** A constructor that only interpolates a number takes its placeholder instead. */
const numberPlaceholder = (name: string) => `<${name}>` as unknown as number;

const REOPEN_CODES: Record<SessionReopenError['code'], true> = {
  not_closed: true, directory_missing: true, directory_changed: true, directory_unreadable: true, launch_failed: true, mission_missing: true, mission_too_large: true,
};

const WORKTREE_CODES: Record<WorktreeError['code'], true> = {
  invalid_branch: true, invalid_base_ref: true, exists: true, git_failed: true, directory_missing: true, git_unavailable: true,
};

const sample = (make: () => unknown): ErrorSample => ({ make });

export const ERROR_SAMPLES: ErrorSample[] = [
  { make: () => new OpenFleetError('not_found', GIVEN_MESSAGE, { hint: GIVEN_HINT }), codeLabel: 'the code of the error' },
  sample(() => new PayloadTooLargeError(GIVEN_MESSAGE)),
  sample(() => new InvalidJsonBodyError()),
  { make: () => Object.assign(new Error(), { name: 'ZodError' }), raisedBy: 'an error named `ZodError`' },
  { make: () => Object.assign(new Error('FOREIGN KEY constraint failed'), { code: 'ERR_SQLITE_ERROR' }), raisedBy: 'a SQLite foreign key failure' },
  { make: () => Object.assign(new Error(), { errcode: 8 }), raisedBy: 'a SQLite error saying the database cannot take work' },
  sample(() => new StuckConnectionError(new Error())),

  sample(() => new SessionClosedError('<session>')),
  sample(() => new DaemonShuttingDownError()),
  sample(() => new UnknownHarnessError('<harness>')),
  sample(() => new MessageIdAlreadyUsedError('<message id>')),
  sample(() => new TooManyPendingMessagesError('<session>')),
  ...(Object.keys(REOPEN_CODES) as SessionReopenError['code'][]).map((code) => sample(() => new SessionReopenError(code, GIVEN_MESSAGE))),
  sample(() => new ApprovalError('not_found', GIVEN_MESSAGE)),
  sample(() => new ApprovalError('already_resolved', GIVEN_MESSAGE)),
  sample(() => new GovernanceQueueFullError()),
  sample(() => new ProposalNotFoundError()),
  sample(() => new LawNotFoundError()),
  sample(() => new LawRevisionConflictError(1)),
  sample(() => new LawWithdrawnError()),
  sample(() => new ModelConfigUnreadableError()),
  sample(() => new ModelConfigReadOnlyError()),
  sample(() => new CommandPolicyFileUnreadableError()),
  sample(() => new CommandPolicyFileReadOnlyError()),

  sample(() => new NoteNotFoundError('<note>')),
  sample(() => new VersionNotFoundError(numberPlaceholder('rev'))),
  sample(() => new StaleRevisionError(numberPlaceholder('rev'))),
  sample(() => new FileBackedNoteError('<note>')),
  sample(() => new NoteFileUnreadableError('<path>', new Error())),
  sample(() => new PathEscapesDocsFolderError('<path>')),
  sample(() => new NoteTooLargeError(numberPlaceholder('bytes'))),
  sample(() => new ProjectNotFoundError('<project>')),

  sample(() => new StoreNotFoundError('<store>')),
  sample(() => new RowNotFoundError('<row>')),
  sample(() => new ViewNotFoundError('<view>')),
  sample(() => new DuplicateNameError('<name>')),
  sample(() => new ColumnOrderMismatchError({ missingIds: [], unknownIds: [], repeatedIds: [] })),
  sample(() => new ColumnIsNaturalKeyError('<column>')),
  sample(() => new ColumnUsedByViewError('<column>', '<view>')),
  sample(() => new ColumnIsDisplayColumnError('<column>', '<other column>')),
  sample(() => new OptionsHeldByRowsError(['<option>'])),
  sample(() => new ConstraintError()),
  sample(() => new ReferencedRecordMissingError()),
  sample(() => new NaturalKeyConflictError('<key>')),
  sample(() => new NaturalKeyNotUniqueError()),
  sample(() => new StoreRowCapError('<store>', numberPlaceholder('cap'))),
  sample(() => new RowGuardViolationError(GIVEN_MESSAGE)),
  sample(() => new JournalShortenedError()),
  sample(() => new DoneWithoutPrUrlError()),
  sample(() => new LogKindNotAllowedError('<kind>')),
  sample(() => new BacklogWriteRefusedError()),
  sample(() => new DaemonSetColumnError()),
  sample(() => new InvalidCellValueError('<column>')),
  sample(() => new CellValueRejectedError('<column>', '<reason>')),
  sample(() => new InvalidNameError()),
  sample(() => new InvalidQueryError()),
  sample(() => new NoNaturalKeyError()),
  sample(() => new AmbiguousNaturalKeyError()),
  sample(() => new NaturalKeyMissingError()),
  sample(() => new NaturalKeyNotFoundError('<key>')),
  sample(() => new NaturalKeyOnSeveralRowsError(numberPlaceholder('count'))),
  sample(() => new UnknownColumnError(['<column>'])),
  sample(() => new UnknownColumnReferenceError(['<column>'])),
  sample(() => new AmbiguousColumnReferenceError('<column>', ['<id>'])),
  sample(() => new StoreHasRowsError('<store>', numberPlaceholder('count'))),
  sample(() => new DuplicateIdError(GIVEN_MESSAGE)),
  sample(() => new InvalidViewConfigError(GIVEN_MESSAGE)),
  sample(() => new InvalidColumnDefinitionError(GIVEN_MESSAGE)),
  sample(() => new InvalidActorError(GIVEN_MESSAGE)),
  sample(() => new SectionError(GIVEN_MESSAGE)),

  sample(() => new WorkingStateTooLargeError(numberPlaceholder('bytes'), numberPlaceholder('cap'))),
  sample(() => new SessionNotFoundForHandoffError('<session>')),
  sample(() => new SessionHasNoProjectError('<session>')),
  sample(() => new ProjectHasNoDocsFolderError('<project>')),
  sample(() => new DocsFolderNotWritableError('<path>', new Error())),
  sample(() => new InvalidDocsFolderError()),
  sample(() => new HandoffNotFoundError('<file>')),
  sample(() => new NoteIsNotFileBackedError('<note>')),
  ...(Object.keys(WORKTREE_CODES) as WorktreeError['code'][]).map((code) => sample(() => new WorktreeError(code, GIVEN_MESSAGE))),
  sample(() => new GitReadFailure()),
  sample(() => new KnownRepositoryReadFailure()),

  { make: () => new Error(), raisedBy: 'any other thrown value' },
];
