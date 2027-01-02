import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

async function injectFresh() {
  vi.resetModules();
  const { TestBed } = await import('@angular/core/testing');
  const { DiagnosticsExport } = await import('./diagnostics-export');
  return TestBed.inject(DiagnosticsExport);
}

const unsetTauriMarker = () => delete (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;

describe('DiagnosticsExport under Tauri', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
  });
  afterEach(unsetTauriMarker);

  it('is available and reads the desktop log through read_desktop_log', async () => {
    invokeMock.mockResolvedValue('log text');
    const exporter = await injectFresh();

    const log = await exporter.readDesktopLog();

    expect(exporter.isAvailable).toBe(true);
    expect(log).toBe('log text');
    expect(invokeMock).toHaveBeenCalledWith('read_desktop_log');
  });

  it('sends the zip as the raw body with the suggested name in a header, and returns the outcome', async () => {
    invokeMock.mockResolvedValue({ status: 'saved', path: '/Users/x/b.zip' });
    const exporter = await injectFresh();
    const bytes = new Uint8Array([0x50, 0x4b]);

    const outcome = await exporter.saveBundle({ fileName: 'openfleet-diagnostics-x.zip', bytes });

    expect(outcome).toEqual({ status: 'saved', path: '/Users/x/b.zip' });
    expect(invokeMock).toHaveBeenCalledWith('save_diagnostics_bundle', bytes, { headers: { 'x-default-name': 'openfleet-diagnostics-x.zip' } });
  });

  it('reveals through the argument-less reveal_diagnostics_bundle command', async () => {
    invokeMock.mockResolvedValue(undefined);
    const exporter = await injectFresh();

    await exporter.revealSavedBundle();

    expect(invokeMock).toHaveBeenCalledWith('reveal_diagnostics_bundle');
  });

  const aDaemonTextRecord = (text: string) => ({ ts: '2027-01-01T00:00:00Z', level: 'info', event: 'daemon_text', fields: { stream: 'out', class: 'other', text } });

  it('asks project_daemon_records for one text and returns only its tag', async () => {
    invokeMock.mockResolvedValue([aDaemonTextRecord('[text:9:0a1b2c3d]')]);
    const exporter = await injectFresh();

    const tag = await exporter.logTagOf('disk full');

    expect(tag).toBe('0a1b2c3d');
    expect(invokeMock).toHaveBeenCalledWith('project_daemon_records', { records: ['disk full'] });
  });

  it.each([
    ['a text without a tag', [aDaemonTextRecord('[text:9]')]],
    ['a record without a text field', [{ ...aDaemonTextRecord(''), fields: {} }]],
    ['no record', []],
  ])('returns no tag for %s', async (_answer, records) => {
    invokeMock.mockResolvedValue(records);
    const exporter = await injectFresh();

    expect(await exporter.logTagOf('disk full')).toBeNull();
  });

  it('sends the text untrimmed and unnormalised to the desktop shell', async () => {
    invokeMock.mockResolvedValue([aDaemonTextRecord('[text:7:0a1b2c3d]')]);
    const exporter = await injectFresh();

    await exporter.logTagOf('  e\u0301  ');

    expect(invokeMock).toHaveBeenCalledWith('project_daemon_records', { records: ['  e\u0301  '] });
  });

  it('keeps a tagged text out of the console and web storage', async () => {
    const canary = 'zz-canary-lantern-7f3a';
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    const storageWrites = vi.spyOn(Storage.prototype, 'setItem');
    invokeMock.mockResolvedValue([aDaemonTextRecord('[text:22:0a1b2c3d]')]);
    const exporter = await injectFresh();

    await exporter.logTagOf(canary);

    const written = JSON.stringify([...consoleSpies.map((spy) => spy.mock.calls), storageWrites.mock.calls, { ...localStorage }, { ...sessionStorage }]);
    expect(written).not.toContain(canary);
    vi.restoreAllMocks();
  });

  it('is unavailable in a plain browser', async () => {
    unsetTauriMarker();

    expect((await injectFresh()).isAvailable).toBe(false);
  });
});
