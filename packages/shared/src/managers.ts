import * as z from 'zod';
import { ModelIdSchema } from './models.js';
import { ARBITER_ROLE } from './escalation.js';
import type { Session } from './session.js';

/** A child counts against the children cap of its manager while it is live or waiting for the daemon to restart it; the arbiter the daemon spawns never counts. */
export const countsAgainstChildrenCap = (child: Pick<Session, 'role' | 'state' | 'restartPending'>): boolean => {
  const isArbiter = child.role === ARBITER_ROLE;
  const isActive = child.state !== 'closed' || child.restartPending === true;
  return isActive && !isArbiter;
};

export const MANAGER_ROLE = 'manager';

/** watching: pulses and messages. sleeping: messages only, no timed pulse. disabled: nothing automated reaches the manager; it is held and replayed on reactivation. */
export const MANAGER_MODES = ['watching', 'sleeping', 'disabled'] as const;
export type ManagerMode = (typeof MANAGER_MODES)[number];
export const isManagerMode = (value: unknown): value is ManagerMode => MANAGER_MODES.some((mode) => mode === value);

const ONE_DAY_SECONDS = 86400;
export const MAX_CHILDREN_CAP = 64;
export const MAX_MISSION_BYTES = 64 * 1024;
/** The size a mission written today may have, in UTF-8 bytes: the project delta on top of the manager base. */
export const MAX_MISSION_DELTA_BYTES = 8192;

const missionBytesOf = (mission: string): number => new TextEncoder().encode(mission).length;

/** Whether a mission of this size is a legacy one: bigger than a delta, stored before the limit existed. */
export const isLegacyMission = (mission: string): boolean => missionBytesOf(mission) > MAX_MISSION_DELTA_BYTES;

/** Whether a mission may be written: it fits the delta, or it is no bigger than the mission it replaces (a legacy mission shrinks, never grows). */
export const isMissionWritable = ({ mission, storedMission }: { mission: string; storedMission?: string }): boolean => {
  const missionBytes = missionBytesOf(mission);
  const fitsTheDelta = missionBytes <= MAX_MISSION_DELTA_BYTES;
  const isNoBiggerThanStored = storedMission !== undefined && missionBytes <= missionBytesOf(storedMission);
  return fitsTheDelta || isNoBiggerThanStored;
};

const managerFieldsWithMissionUpTo = (maxMissionBytes: number) => ({
  pulseSeconds: z.number().int().min(1).max(ONE_DAY_SECONDS).optional(),
  childrenCap: z.number().int().min(1).max(MAX_CHILDREN_CAP),
  mission: z.string().min(1).refine((mission) => missionBytesOf(mission) <= maxMissionBytes, { message: `mission must be at most ${maxMissionBytes} bytes` }),
});

/** What a stored manager row must satisfy to be listed and pulsed: a legacy mission up to 64 KiB stays within the bounds. */
export const ManagerRecordBoundsSchema = z.object(managerFieldsWithMissionUpTo(MAX_MISSION_BYTES));

/** What a manager write carries: the 64 KiB is the transport envelope; the delta limit and the shrink rule are applied by the manager service against the stored mission. */
export const ManagerSpecSchema = z.object(managerFieldsWithMissionUpTo(MAX_MISSION_BYTES));
export type ManagerSpec = z.infer<typeof ManagerSpecSchema>;

/** The closed list of values a manager log row accepts in its `kind` column. */
export const MANAGER_LOG_KINDS = [
  'pulse', 'sleep', 'spawn', 'respawn', 'close', 'relay', 'pending_relay', 'fix', 'proposal', 'governance',
  'event', 'verify', 'incident', 'decision', 'handover', 'openfleet', 'debloat', 'question', 'finding', 'blocked',
] as const;
export type ManagerLogKind = (typeof MANAGER_LOG_KINDS)[number];

export const MAX_EXPERTISE_LENGTH = 500;
export const MAX_PULSE_ACTIONS = 12;
export const MAX_PULSE_ACTION_LENGTH = 280;

export const ManagerExpertiseSchema = z.string().trim().max(MAX_EXPERTISE_LENGTH);
export const ManagerPulseActionsSchema = z.array(z.string().trim().min(1).max(MAX_PULSE_ACTION_LENGTH)).max(MAX_PULSE_ACTIONS).refine(
  (actions) => new Set(actions).size === actions.length,
  { message: 'pulse actions must be unique' },
);

/** The fields of a manager that can be edited after it is created: at least one is given. The model belongs to its session; a null missionNoteId unlinks the mission note. */
export const UpdateManagerSchema = ManagerSpecSchema.partial().extend({
  model: ModelIdSchema.optional(),
  missionNoteId: z.string().min(1).nullable().optional(),
  pinMissionNote: z.boolean().optional(),
  pulseEnabled: z.boolean().optional(),
  mode: z.enum(MANAGER_MODES).optional(),
  childAutoRestart: z.boolean().optional(),
  expertise: ManagerExpertiseSchema.optional(),
  pulseActions: ManagerPulseActionsSchema.optional(),
  expectedProfileRev: z.number().int().positive().optional(),
}).refine(
  ({ expectedProfileRev: _revision, ...fields }) => Object.values(fields).some((value) => value !== undefined),
  { message: 'at least one manager profile field is required' },
);
export type UpdateManager = z.infer<typeof UpdateManagerSchema>;

/** Why a pulse reaches a manager, strongest first: a resume outranks a manual pulse, which outranks the interval. */
export const PULSE_WAKE_REASONS = ['resume', 'manual', 'interval'] as const;
export type PulseWakeReason = (typeof PULSE_WAKE_REASONS)[number];

export const REOPEN_MODES = ['resume', 'fresh'] as const;
export type ReopenMode = (typeof REOPEN_MODES)[number];
/** `resume` goes back into the stored conversation; `fresh` (managers only) starts a new one seeded with the mission. */
export const ReopenRequestSchema = z.object({ mode: z.enum(REOPEN_MODES).default('resume') });

/** Whether a manager came from a Scape import, and if so whether OpenFleet changed it since (a re-import then leaves it alone). */
export type ScapeImportStatus = 'not_imported' | 'as_imported' | 'edited_in_openfleet';

export interface ManagerProfile {
  manager: ManagerView;
  scapeImport: ScapeImportStatus;
}

/** One whole read of the manager base: which version and sha the manager read, and when. */
export interface ManagerBaseRead {
  version: number;
  sha: string;
  readAt: string;
}

export interface ManagerView {
  expertise?: string;
  pulseActions?: string[];
  profileRev?: number;
  sessionId: string;
  pulseSeconds: number;
  /** False while the manager is paused: it receives no pulse until it is resumed. */
  pulseEnabled: boolean;
  /** Absent from an older daemon: read as watching. */
  mode?: ManagerMode;
  modeChangedAt?: string;
  /** True from the switch to sleeping until the [sleep] message is delivered. */
  sleepHandoffPending?: boolean;
  sleepHandoffDeliveredAt?: string;
  /** Messages delivered to the manager since its [sleep] message, pulses excluded. Display only. */
  inboundSinceSleepHandoff?: number;
  /** True when the daemon restarts a child of this manager that crashed on its own. Absent from an older daemon. */
  childAutoRestart?: boolean;
  childrenCap: number;
  missionText: string;
  /** True while the mission is above the delta limit: it may shrink, never grow. Absent from an older daemon. */
  legacyMission?: boolean;
  lastPulseAt?: string;
  nextPulseAt: string;
  childrenCount: number;
  /** The places left under the cap: the cap minus the live children, never negative. */
  childrenHeadroom?: number;
  /** The note holding the manager's mission, when one is linked. */
  missionNoteId?: string;
  pinMissionNote?: boolean;
  /** The version of the manager base this daemon ships. */
  baseVersion?: number;
  /** The whole manager base the manager last read; absent while it never read it. */
  baseRead?: ManagerBaseRead;
  /** The table the manager logs its actions in, when one is bound. */
  logStoreId?: string;
  /** Refusals of commands in the manager's lineage that it has not looked at since its last read of `list_denied_commands`. */
  deniedCommandCount?: number;
  /** All the refusals recorded in the manager's lineage. */
  deniedCommandTotal?: number;
  /** The note_not_read warnings the manager received over the last 48 hours: spawns made without its whole mission note read. */
  noteNotReadWarningCount?: number;
}
