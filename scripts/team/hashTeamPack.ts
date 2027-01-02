// Rewrites the sha256 of every file listed in the manifest of the shipped team pack. Run: pnpm team:hash
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TeamPackManifestSchema } from '../../packages/shared/src/index.js';
import { shippedTeamPackDirectory } from '../../packages/core/src/teamPack/loadTeamPack.js';
import { teamPackSha256 } from '../../packages/core/src/teamPack/teamPackSha256.js';

const directory = shippedTeamPackDirectory();
const manifestPath = join(directory, 'pack.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
TeamPackManifestSchema.parse(manifest);

for (const item of manifest.items) item.sha256 = teamPackSha256(readFileSync(join(directory, item.file), 'utf8'));

writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
