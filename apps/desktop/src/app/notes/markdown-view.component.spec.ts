import { render, screen } from '@testing-library/angular/zoneless';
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
});
