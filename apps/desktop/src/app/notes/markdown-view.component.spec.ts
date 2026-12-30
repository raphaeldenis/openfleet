import { render, screen, within } from '@testing-library/angular/zoneless';
import { inputBinding } from '@angular/core';
import { describe, expect, it } from 'vitest';
import { MarkdownViewComponent } from './markdown-view.component';

describe('MarkdownViewComponent', () => {
  it('offers "Show the rest" on a document longer than one chunk', async () => {
    await render(MarkdownViewComponent, {
      bindings: [inputBinding('markdown', () => '- x\n'.repeat(30)), inputBinding('nodesPerChunk', () => 25)],
    });

    expect(screen.getByRole('button')).toHaveAccessibleName('Show the rest');
  });

  it('says how much of a long document is on screen, in a card that holds the button', async () => {
    await render(MarkdownViewComponent, {
      bindings: [inputBinding('markdown', () => 'line\n\n'.repeat(30)), inputBinding('nodesPerChunk', () => 25)],
    });

    const card = screen.getByRole('group', { name: 'Long note' });
    expect(card).toHaveTextContent('Long note · showing the first 25 elements of 30. Rendering stops here so the app stays responsive.');
    expect(within(card).getByRole('button', { name: 'Show the rest' })).toBeInTheDocument();
  });
});
