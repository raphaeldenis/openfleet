import { runPurgeRawApprovalInputsCli } from './purgeRawApprovalInputsCli.js';

const { exitCode, output } = runPurgeRawApprovalInputsCli(process.argv.slice(2));
process.stdout.write(output);
process.exit(exitCode);
