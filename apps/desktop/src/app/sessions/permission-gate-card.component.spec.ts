import { render, screen, waitFor, fireEvent } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { inputBinding, signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Approval } from '@openfleet/shared';
import { PermissionGateCardComponent } from './permission-gate-card.component';
import { FleetApiService } from '../core/fleet-api.service';

function approval(patch: Partial<Approval> = {}): Approval {
  return { id: 'a1', sessionId: 's1', toolName: 'Bash', toolInput: { command: 'git push -u origin t6' }, status: 'pending', createdAt: 't', ...patch };
}

describe('PermissionGateCardComponent', () => {
  it('does not shrink when the terminal beside it does, so it stays fully visible above the composer', async () => {
    // Structure/CSS-only: the real layout regression (card pushed below the viewport) is only visible in a browser.
    const { fixture } = await render(PermissionGateCardComponent, {
      bindings: [inputBinding('approval', () => approval())],
      providers: [{ provide: FleetApiService, useValue: { decide: vi.fn() } }],
    });
    expect(fixture.nativeElement).toHaveStyle({ flex: 'none' });
  });

  it('renders the tool name and its arguments as formatted JSON', async () => {
    await render(PermissionGateCardComponent, {
      bindings: [inputBinding('approval', () => approval())],
      providers: [{ provide: FleetApiService, useValue: { decide: vi.fn() } }],
    });
    expect(screen.getByTestId('gate-tool-name')).toHaveTextContent('Bash');
    expect(screen.getByTestId('gate-tool-input')).toHaveTextContent('"command": "git push -u origin t6"');
  });

  it('shows the whole pending Bash command, long, quoted and spanning several lines', async () => {
    // Arrange
    const longCommand = `git commit -m "feat: it's \\"quoted\\"" \\\n  && echo '${'x'.repeat(600)}'\nprintf "%s\\n" done`;
    const pendingBash = approval({ toolInput: { command: longCommand } });
    // Act
    await render(PermissionGateCardComponent, {
      bindings: [inputBinding('approval', () => pendingBash)],
      providers: [{ provide: FleetApiService, useValue: { decide: vi.fn() } }],
    });
    // Assert
    const shownInput = screen.getByTestId('gate-tool-input').textContent;
    expect(shownInput).toContain(JSON.stringify(longCommand));
  });

  it('writes the warning in the foreground colour behind an amber glyph', async () => {
    await render(PermissionGateCardComponent, {
      bindings: [inputBinding('approval', () => approval())],
      providers: [{ provide: FleetApiService, useValue: { decide: vi.fn() } }],
    });

    const warning = screen.getByTestId('gate-warning');
    const glyph = warning.querySelector('[aria-hidden="true"]') as Element;

    expect(warning).toHaveTextContent('Permission needed');
    expect(getComputedStyle(warning).color).toBe('var(--fg)');
    expect(getComputedStyle(glyph).color).toBe('var(--state-waiting-permission)');
  });

  it('approves by calling decide(id, "allow")', async () => {
    const api = { decide: vi.fn().mockResolvedValue({}) };
    await render(PermissionGateCardComponent, {
      bindings: [inputBinding('approval', () => approval())],
      providers: [{ provide: FleetApiService, useValue: api }],
    });
    await userEvent.click(screen.getByTestId('gate-approve'));
    expect(api.decide).toHaveBeenCalledWith('a1', 'allow');
  });

  it('denies by calling decide(id, "deny")', async () => {
    const api = { decide: vi.fn().mockResolvedValue({}) };
    await render(PermissionGateCardComponent, {
      bindings: [inputBinding('approval', () => approval())],
      providers: [{ provide: FleetApiService, useValue: api }],
    });
    await userEvent.click(screen.getByTestId('gate-deny'));
    expect(api.decide).toHaveBeenCalledWith('a1', 'deny');
  });

  it('renders deeply nested arguments without crashing', async () => {
    // Arrange
    const nested = approval({ toolInput: { edits: [{ path: 'a.ts', diff: { old: 'x', new: 'y', meta: { lines: [1, 2, 3] } } }] } });
    // Act
    await render(PermissionGateCardComponent, {
      bindings: [inputBinding('approval', () => nested)],
      providers: [{ provide: FleetApiService, useValue: { decide: vi.fn() } }],
    });
    // Assert
    expect(screen.getByTestId('gate-tool-input')).toHaveTextContent('"lines"');
  });

  it('renders a non-object (raw string) tool argument without crashing', async () => {
    // Arrange
    const rawString = approval({ toolInput: 'raw non-JSON command text' as never });
    // Act
    await render(PermissionGateCardComponent, {
      bindings: [inputBinding('approval', () => rawString)],
      providers: [{ provide: FleetApiService, useValue: { decide: vi.fn() } }],
    });
    // Assert
    expect(screen.getByTestId('gate-tool-input')).toHaveTextContent('raw non-JSON command text');
  });

  it('sends only one decide call when Approve is double-clicked before the request resolves', async () => {
    // Arrange
    let resolveDecide: (value: unknown) => void = () => {};
    const api = { decide: vi.fn(() => new Promise((resolve) => { resolveDecide = resolve; })) };
    await render(PermissionGateCardComponent, {
      bindings: [inputBinding('approval', () => approval())],
      providers: [{ provide: FleetApiService, useValue: api }],
    });
    const approveButton = screen.getByTestId('gate-approve') as HTMLButtonElement;

    // Act
    fireEvent.click(approveButton);
    fireEvent.click(approveButton);
    resolveDecide({});
    await waitFor(() => expect(api.decide).toHaveBeenCalled());

    // Assert
    expect(api.decide).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Approve', 'gate-approve'],
    ['Deny', 'gate-deny'],
  ])('keeps %s busy and ignores a second activation while the decision is in flight', async (_label, testId) => {
    // Arrange
    const api = { decide: vi.fn(() => new Promise(() => undefined)) };
    await render(PermissionGateCardComponent, {
      bindings: [inputBinding('approval', () => approval())],
      providers: [{ provide: FleetApiService, useValue: api }],
    });
    const button = screen.getByTestId(testId);

    // Act
    await userEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'));
    await userEvent.click(button);

    // Assert
    expect(api.decide).toHaveBeenCalledTimes(1);
  });

  it('disables "Always allow for this session" with a tooltip explaining it is a later-phase feature', async () => {
    await render(PermissionGateCardComponent, {
      bindings: [inputBinding('approval', () => approval())],
      providers: [{ provide: FleetApiService, useValue: { decide: vi.fn() } }],
    });
    const always = screen.getByTestId('gate-always-allow') as HTMLButtonElement;
    expect(always.disabled).toBe(true);
    expect(always.title).toMatch(/later phase/i);
  });

  it('user sees the working directory and how long the agent has been waiting', async () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T10:00:42Z'), toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      const { fixture } = await render(PermissionGateCardComponent, {
        bindings: [inputBinding('approval', () => approval({ createdAt: '2026-01-01T10:00:00Z' })), inputBinding('directory', () => '/src/openfleet')],
        providers: [{ provide: FleetApiService, useValue: { decide: vi.fn() } }],
      });

      expect(screen.getByText('cwd /src/openfleet')).toBeInTheDocument();
      expect(screen.getByText('waiting 42s')).toBeInTheDocument();

      await vi.advanceTimersByTimeAsync(80_000);
      await fixture.whenStable();

      expect(screen.getByText('waiting 2m 2s')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PermissionGateCardComponent when another request replaces the one shown', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  async function renderSwappableCard() {
    const shown = signal<Approval>(approval({ id: 'a1' }));
    const api = { decide: vi.fn().mockResolvedValue({}) };
    const isDisconnected = signal(false);
    const { fixture } = await render(PermissionGateCardComponent, {
      bindings: [inputBinding('approval', shown), inputBinding('isDisconnected', isDisconnected)],
      providers: [{ provide: FleetApiService, useValue: api }],
    });
    const show = (patch: Partial<Approval>) => {
      shown.set(approval(patch));
      fixture.detectChanges();
    };
    const setConnected = (isConnected: boolean) => {
      isDisconnected.set(!isConnected);
      fixture.detectChanges();
    };
    const wait = (ms: number) => {
      vi.advanceTimersByTime(ms);
      fixture.detectChanges();
    };
    return { api, show, setConnected, wait };
  }
  const approveButton = () => screen.getByRole('button', { name: 'Approve' });
  const denyButton = () => screen.getByRole('button', { name: 'Deny' });

  it.each(['Approve', 'Deny'])('ignores a click on %s that lands just after the request changed', async (name) => {
    const { api, show } = await renderSwappableCard();

    show({ id: 'a2', toolName: 'Read' });
    screen.getByRole('button', { name }).click();

    expect(api.decide).not.toHaveBeenCalled();
  });

  it.each(['Approve', 'Deny'])('moves the focus from %s to the card, where Enter decides nothing, even after the buttons are back', async (name) => {
    const { api, show, wait } = await renderSwappableCard();
    const user = userEvent.setup({ delay: null });
    screen.getByRole('button', { name }).focus();

    show({ id: 'a2' });
    await user.keyboard('{Enter}');
    wait(500);
    await user.keyboard('{Enter}');

    expect(screen.getByRole('group', { name: 'Permission needed' })).toHaveFocus();
    expect(api.decide).not.toHaveBeenCalled();
  });

  it('gives Approve and Deny back on its own after half a second', async () => {
    const { api, show, wait } = await renderSwappableCard();
    show({ id: 'a2' });

    wait(499);
    expect(approveButton()).toBeDisabled();
    expect(denyButton()).toBeDisabled();
    wait(1);
    denyButton().click();

    expect(approveButton()).toBeEnabled();
    expect(api.decide).toHaveBeenCalledWith('a2', 'deny');
  });

  it('counts the half second from the latest request when two follow each other', async () => {
    const { show, wait } = await renderSwappableCard();
    show({ id: 'a2' });
    wait(400);

    show({ id: 'a3' });
    wait(400);
    expect(approveButton()).toBeDisabled();
    wait(100);

    expect(approveButton()).toBeEnabled();
  });

  it('keeps the buttons and the focus when the same request arrives again', async () => {
    const { show } = await renderSwappableCard();
    approveButton().focus();

    show({ id: 'a1' });

    expect(approveButton()).toBeEnabled();
    expect(approveButton()).toHaveFocus();
  });

  it('lets the new request be decided while the previous decision is still in flight, and shows nothing of its outcome', async () => {
    const { api, show, wait } = await renderSwappableCard();
    let failPreviousDecision: (reason: unknown) => void = () => {};
    api.decide.mockImplementationOnce(() => new Promise((_resolve, reject) => { failPreviousDecision = reject; }));
    approveButton().click();
    show({ id: 'a2' });
    wait(500);

    approveButton().click();
    failPreviousDecision(new Error('too late'));
    await vi.advanceTimersByTimeAsync(0);
    wait(0);

    expect(api.decide).toHaveBeenNthCalledWith(2, 'a2', 'allow');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('ignores a click on the new request while the previous decision is still in flight', async () => {
    const { api, show } = await renderSwappableCard();
    api.decide.mockReturnValue(new Promise(() => undefined));
    approveButton().click();

    show({ id: 'a2' });
    approveButton().click();

    expect(api.decide).toHaveBeenCalledTimes(1);
  });

  it('keeps Approve disabled when the request changes during an outage and the connection returns at once', async () => {
    const { show, setConnected } = await renderSwappableCard();
    setConnected(false);

    show({ id: 'a2' });
    expect(approveButton()).toBeDisabled();
    setConnected(true);

    expect(approveButton()).toBeDisabled();
  });

  it('keeps Approve disabled once the half second has passed if the connection dropped meanwhile', async () => {
    const { show, setConnected, wait } = await renderSwappableCard();

    show({ id: 'a2' });
    setConnected(false);
    wait(500);

    expect(approveButton()).toBeDisabled();
  });

  it('keeps the new request busy when the previous decision settles after the new one was sent', async () => {
    const { api, show, wait } = await renderSwappableCard();
    let settlePreviousDecision: (value: unknown) => void = () => {};
    api.decide
      .mockImplementationOnce(() => new Promise((resolve) => { settlePreviousDecision = resolve; }))
      .mockReturnValue(new Promise(() => undefined));
    approveButton().click();
    show({ id: 'a2' });
    wait(500);
    approveButton().click();

    settlePreviousDecision({});
    await vi.advanceTimersByTimeAsync(0);
    wait(0);
    approveButton().click();

    expect(api.decide).toHaveBeenCalledTimes(2);
  });

  it('removes the error of the previous request when another one arrives', async () => {
    const { api, show, wait } = await renderSwappableCard();
    api.decide.mockRejectedValueOnce(new Error('boom'));
    approveButton().click();
    await vi.advanceTimersByTimeAsync(0);
    wait(0);
    expect(screen.getByRole('alert')).toBeInTheDocument();

    show({ id: 'a2' });

    expect(screen.queryByRole('alert')).toBeNull();
  });
});
