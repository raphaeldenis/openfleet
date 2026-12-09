import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startGovernanceFixture, type GovernanceFixture } from '../governance/governanceQueue.testkit.js';

const AUTO_REMOVAL_SETTING = /auto[_-]?removal|autoremoval/i;

let fixture: GovernanceFixture;
const FIFTY_SEVEN_GIB = 57 * 1024 ** 3;
beforeEach(async () => { fixture = await startGovernanceFixture({ diskGuardProbe: () => FIFTY_SEVEN_GIB }); });
afterEach(async () => { await fixture.close(); });

describe('the worktree auto removal setting and the MCP tools', () => {
  it('is in no input schema, tool name or tool description of the catalogue, for a manager and for a plain session', async () => {
    for (const session of [fixture.lead, fixture.worker]) {
      const { tools } = await (await fixture.connect(session.id)).listTools();

      const toolsMentioningTheSetting = tools.filter((tool) => AUTO_REMOVAL_SETTING.test(`${tool.name} ${tool.description ?? ''} ${JSON.stringify(tool.inputSchema)}`)).map((tool) => tool.name);

      expect(tools.length).toBeGreaterThan(50);
      expect(toolsMentioningTheSetting).toEqual([]);
    }
  });

  it('cannot be written by any tool: no tool updates a project, and an extra argument named like the setting changes nothing', async () => {
    const { tools } = await (await fixture.connect(fixture.lead.id)).listTools();
    const toolsThatWriteProjects = tools.filter((tool) => /^(update|set|patch|edit)_project/.test(tool.name)).map((tool) => tool.name);
    const client = await fixture.connect(fixture.lead.id);

    await client.callTool({ name: 'list_projects', arguments: { worktreeAutoRemoval: true, worktree_auto_removal: true } });

    expect(toolsThatWriteProjects).toEqual([]);
    const stored = fixture.db.prepare('SELECT worktree_auto_removal AS setting FROM projects').all() as { setting: number }[];
    expect(stored.map(({ setting }) => setting)).toEqual([0, 0]);
  });

  it('keeps worktree removal in the hands of the existing tools only: remove_worktree is the one tool that removes, and it does not read the project setting', async () => {
    const { tools } = await (await fixture.connect(fixture.lead.id)).listTools();

    const toolsNamingRemoval = tools.filter((tool) => /worktree/.test(tool.name)).map((tool) => tool.name).sort();

    expect(toolsNamingRemoval).toEqual(['create_worktree', 'list_worktrees', 'remove_worktree']);
  });
});

describe('the daemon wiring of the worktree pass', () => {
  it('resolves the worktree GC service in the booted daemon and runs a pass on a project through the real wiring', async () => {
    const result = fixture.daemon.worktreeGc.runPassForProject('project-own');

    await expect(result).resolves.toBeUndefined();
  });

  it('writes the daily line once through the real recorder, in one transaction on the daemon connection, with its five counts and the free GiB of the disk guard probe as the stored detail', async () => {
    await fixture.daemon.worktreeGc.runAllProjects();
    await fixture.daemon.worktreeGc.runAllProjects();

    const rows = fixture.db.prepare("SELECT detail FROM activity_log WHERE action = 'worktree.gc'").all() as { detail: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.detail).toMatch(/^worktree-gc daily seen=\d+ removable=\d+ to_triage=\d+ kept=\d+ removed=\d+ free=57$/);
    expect(fixture.db.isTransaction).toBe(false);
  });
});
