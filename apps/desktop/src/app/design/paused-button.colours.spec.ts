import { Component, ViewEncapsulation } from '@angular/core';
import { render, screen } from '@testing-library/angular/zoneless';
import { describe, expect, it } from 'vitest';
import { wordsColourOf } from './painted-colours.spec-support';

@Component({
  selector: 'of-paused-button-host',
  encapsulation: ViewEncapsulation.None,
  styleUrl: '../../styles.scss',
  template: '<button type="button" class="of-btn of-btn--secondary of-btn--paused">Resume pulses</button>',
})
class PausedButtonHostComponent {}

describe('the paused button', () => {
  it('writes its label in the foreground colour and keeps the waiting colour in its tint', async () => {
    await render(PausedButtonHostComponent);

    const button = screen.getByRole('button', { name: 'Resume pulses' });

    expect(wordsColourOf(button)).toBe('var(--fg)');
    expect(getComputedStyle(button).backgroundColor).toBe('color-mix(in oklch, var(--state-waiting-permission) 14%, transparent)');
  });
});
