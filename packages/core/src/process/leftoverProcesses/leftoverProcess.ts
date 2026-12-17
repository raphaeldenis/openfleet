export interface LeftoverProcess {
  pid: number;
  /** The short command name (lsof field `c`), never the command line. */
  name: string;
}

export interface ProcessWorkingDirectory extends LeftoverProcess {
  directory: string;
}

/** Reads the working directory of every process the daemon can see; `undefined` when the machine gives no answer. */
export type ProcessWorkingDirectoriesSnapshot = () => Promise<ProcessWorkingDirectory[] | undefined>;
