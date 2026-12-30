import { render, screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiagnosticsExport } from '../core/diagnostics-export';
import { ERROR_LINE_PAINT, errorLinePaintOf, wordsColourOf } from '../design/painted-colours.spec-support';
import { DiagnosticsSettingsComponent } from './diagnostics-settings.component';

const exporter = {
  isAvailable: true,
  readDesktopLog: () => Promise.resolve(''),
  projectDaemonRecords: () => Promise.resolve([]),
  saveBundle: () => Promise.reject(new Error('disk full')),
  revealSavedBundle: () => Promise.resolve(),
};

describe('Settings → Diagnostics: colours of a failure', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('announces a failed export in an error line', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))));
    await render(DiagnosticsSettingsComponent, { providers: [{ provide: DiagnosticsExport, useValue: exporter }] });

    await userEvent.click(screen.getByTestId('diagnostics-export'));

    expect(errorLinePaintOf(await screen.findByTestId('diagnostics-failed'))).toEqual(ERROR_LINE_PAINT);
  });
});

describe('Settings → Diagnostics: colours of a success', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('paints the check mark of a saved export in the idle state colour', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ log: [] })))));
    const savingExporter = { ...exporter, saveBundle: () => Promise.resolve({ status: 'saved', path: '/tmp/bundle.zip' }) };
    await render(DiagnosticsSettingsComponent, { providers: [{ provide: DiagnosticsExport, useValue: savingExporter }] });

    await userEvent.click(screen.getByTestId('diagnostics-export'));
    const savedLine = await screen.findByTestId('diagnostics-saved');

    expect(wordsColourOf(savedLine.querySelector('.ok')!)).toBe('var(--state-idle)');
  });
});
