import { inputBinding } from '@angular/core';
import { render, screen, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ringIn, ringPaintOf } from '../design/painted-colours.spec-support';
import { ToolkitCatalogComponent } from './toolkit-catalog.component';

const TOOLS = [
  { name: 'delete_note', domain: 'notes', category: 'destructive' },
  { name: 'create_session', domain: 'sessions', category: 'execution_external' },
];

describe('Toolkit catalog: colours of the category words', () => {
  it.each([
    ['delete_note', 'Destructive', 'state-error'],
    ['create_session', 'Runs externally', 'state-waiting-permission'],
  ])('writes the category of %s in the foreground colour inside a state ring', async (tool, category, stateToken) => {
    await render(ToolkitCatalogComponent, { bindings: [inputBinding('tools', () => TOOLS)] });

    await userEvent.click(screen.getByRole('button', { name: tool }));

    const details = screen.getByTestId('toolkit-tool-details');
    expect(ringPaintOf(within(details).getByText(category))).toEqual(ringIn(stateToken));
  });
});
