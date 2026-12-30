import { screen } from '@testing-library/angular/zoneless';
import { describe, expect, it } from 'vitest';
import { FIRST, armed, choose, managerOf, renderTriggers, trigger } from './triggers-spec-support';

const detail = () => screen.getByTestId('trigger-detail');
const ownedBy = () => screen.getByText('Owned by', { selector: 'dt' }).nextElementSibling;
const banner = () => screen.queryByRole('note', { name: 'Needs arming' });

describe('Trigger ownership', () => {
  it('names the manager who owns the trigger', async () => {
    await renderTriggers({ sessions: [managerOf('m1', 'Capitaine')] });

    await choose(FIRST);

    expect(await screen.findByText('Capitaine (manager)')).toBe(ownedBy());
  });

  it('says You own a trigger that has no manager, with no banner', async () => {
    await renderTriggers({ triggers: [trigger({ ownerManagerId: null })] });

    await choose(FIRST);

    expect(ownedBy()).toHaveTextContent('You');
    expect(banner()).toBeNull();
  });

  it('shows the id of an owner the daemon does not list', async () => {
    await renderTriggers({ triggers: [trigger({ ownerManagerId: 'gone-7' })], sessions: [] });

    await choose(FIRST);

    expect(ownedBy()).toHaveTextContent('gone-7 (manager)');
  });

  it('does not call a manager an owner that is no longer one', async () => {
    const formerManager = { ...managerOf('m1', 'Capitaine'), role: undefined };
    await renderTriggers({ sessions: [formerManager] });

    await choose(FIRST);

    expect(await screen.findByText('Capitaine (no longer a manager)')).toBe(ownedBy());
  });

  it('says in the banner too that the owner is no longer a manager', async () => {
    const formerManager = { ...managerOf('m1', 'Capitaine'), role: undefined };
    await renderTriggers({ sessions: [formerManager] });

    await choose(FIRST);

    expect(await screen.findByText(/Capitaine \(no longer a manager\) owns this trigger\./)).toBeInTheDocument();
  });

  it('warns that an owned, disarmed trigger needs arming', async () => {
    await renderTriggers();

    await choose(FIRST);

    expect(await screen.findByText(/Capitaine owns this trigger\./)).toBeInTheDocument();
    expect(banner()).toHaveTextContent('Capitaine owns this trigger. Triggers stay disarmed until you review what they’ll run.');
    expect(detail()).not.toHaveTextContent('created this trigger');
  });

  it('shows no banner once the trigger is armed', async () => {
    await renderTriggers({ triggers: [armed()] });

    await choose(FIRST);

    expect(banner()).toBeNull();
  });
});
