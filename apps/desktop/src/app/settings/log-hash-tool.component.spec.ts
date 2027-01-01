import { render, screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiagnosticsExport } from '../core/diagnostics-export';
import { LogHashToolComponent } from './log-hash-tool.component';

const A_TAG = '0a1b2c3d';
const CANARY = 'zz-canary-lantern-7f3a';
const LARGEST_TEXT_BYTES = 65_536;
const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;

type LogTagOf = DiagnosticsExport['logTagOf'];

const answersWith = (tag: string | null) => vi.fn<LogTagOf>(() => Promise.resolve(tag));

function pendingAnswer() {
  let answer!: (tag: string | null) => void;
  const promise = new Promise<string | null>((resolve) => { answer = resolve; });
  return { logTagOf: vi.fn<LogTagOf>(() => promise), answer };
}

async function renderTool({ logTagOf = answersWith(A_TAG), isAvailable = true }: { logTagOf?: LogTagOf; isAvailable?: boolean } = {}) {
  const user = userEvent.setup();
  const { fixture } = await render(LogHashToolComponent, { providers: [{ provide: DiagnosticsExport, useValue: { isAvailable, logTagOf } }] });
  return { user, fixture, logTagOf };
}

const textField = () => screen.getByRole('textbox', { name: 'Text to find' });
const computeButton = () => screen.getByRole('button', { name: 'Compute tag' });
const shownTag = () => screen.queryByTestId('log-tag');

async function pasteAndCompute(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.click(textField());
  await user.paste(text);
  await user.click(computeButton());
}

const spyOnConsole = () => CONSOLE_METHODS.map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
const textOf = (calls: unknown[][]) => calls.flat().map((argument) => (argument instanceof Error ? `${argument.message} ${argument.stack}` : JSON.stringify(argument))).join('\n');

describe('Settings → Diagnostics → find a text in the logs', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows the tag of the typed text, announced, with what to search for', async () => {
    const { user } = await renderTool();

    await pasteAndCompute(user, 'disk full');

    expect(await screen.findByTestId('log-tag')).toHaveTextContent(A_TAG);
    expect(screen.getByRole('status')).toContainElement(shownTag());
    expect(screen.getByRole('status')).toHaveTextContent(`search the logs for :${A_TAG}]`);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('is titled, and announces nothing at rest from a status region already in place', async () => {
    await renderTool();

    expect(screen.getByRole('heading', { level: 2, name: 'Find a text in the logs' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says what to type, and why an original text may find nothing', async () => {
    await renderTool();

    expect(textField()).toHaveAccessibleDescription(
      'Type the text as the daemon wrote it, without quotes or JSON escapes. '
      + 'For a daemon_text line, type the whole line without its final line break. '
      + 'For msg and err_msg, the log holds the text after paths become ~ or $OPENFLEET_HOME, secrets are masked, '
      + 'line breaks and tabs are removed and long texts are cut (after 5,120 characters at most), so the original text may find nothing. '
      + 'A catalogued message shows as its id, without a tag.',
    );
  });

  it('hands the text over exactly as typed', async () => {
    const { user, logTagOf } = await renderTool();

    await pasteAndCompute(user, '  a  b ');

    expect(logTagOf).toHaveBeenCalledWith('  a  b ');
  });

  it('neither trims nor normalises a decomposed character between edge spaces', async () => {
    const { user, logTagOf } = await renderTool();

    await pasteAndCompute(user, '  e\u0301  ');

    expect(logTagOf).toHaveBeenCalledWith('  e\u0301  ');
  });

  it('holds one line: the line breaks of a pasted text are dropped', async () => {
    const { user, logTagOf } = await renderTool();

    await pasteAndCompute(user, 'a\r\nb');

    expect(logTagOf).toHaveBeenCalledWith('ab');
  });

  it('leaves the text alone: no spellcheck, completion, correction or capitalisation, and no length cap', async () => {
    await renderTool();

    expect(textField()).toHaveAttribute('spellcheck', 'false');
    expect(textField()).toHaveAttribute('autocomplete', 'off');
    expect(textField()).toHaveAttribute('autocorrect', 'off');
    expect(textField()).toHaveAttribute('autocapitalize', 'off');
    expect(textField()).not.toHaveAttribute('maxlength');
  });

  it('drops the tag as soon as the text changes', async () => {
    const { user } = await renderTool();
    await pasteAndCompute(user, 'disk full');
    await screen.findByTestId('log-tag');

    await user.type(textField(), '!');

    expect(shownTag()).toBeNull();
  });

  it.each<[string, LogTagOf, string, () => Promise<HTMLElement>]>([
    ['no tag', answersWith(null), 'disk full', () => screen.findByText('no tag')],
    ['the over-limit error', answersWith(A_TAG), 'a'.repeat(LARGEST_TEXT_BYTES + 1), () => screen.findByRole('alert')],
    ['the failure of the desktop app', vi.fn<LogTagOf>(() => Promise.reject(new Error('refused'))), 'disk full', () => screen.findByRole('alert')],
  ])('drops %s as soon as the text changes', async (_outcome, logTagOf, text, shownOutcome) => {
    const { user } = await renderTool({ logTagOf });
    await pasteAndCompute(user, text);
    await shownOutcome();

    await user.type(textField(), '!');

    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('ignores an answer that arrives after the text changed', async () => {
    const { logTagOf, answer } = pendingAnswer();
    const { user, fixture } = await renderTool({ logTagOf });
    await pasteAndCompute(user, 'disk full');
    await user.type(textField(), '!');

    answer(A_TAG);
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();

    expect(shownTag()).toBeNull();
    expect(computeButton()).not.toHaveAttribute('aria-busy');
  });

  it('keeps the focus on a busy button while computing, and computes once', async () => {
    const { logTagOf } = pendingAnswer();
    const { user } = await renderTool({ logTagOf });
    await pasteAndCompute(user, 'disk full');

    await user.click(computeButton());

    expect(logTagOf).toHaveBeenCalledOnce();
    expect(computeButton()).toBeEnabled();
    expect(computeButton()).toHaveAttribute('aria-disabled', 'true');
    expect(computeButton()).toHaveAttribute('aria-busy', 'true');
    expect(computeButton()).toHaveFocus();
  });

  it('computes nothing for an empty field', async () => {
    const { user, logTagOf } = await renderTool();

    await user.click(computeButton());

    expect(computeButton()).toHaveAttribute('aria-disabled', 'true');
    expect(logTagOf).not.toHaveBeenCalled();
  });

  it.each([
    ['65,536 one-byte characters', 'a'.repeat(LARGEST_TEXT_BYTES)],
    ['32,768 two-byte characters', 'é'.repeat(LARGEST_TEXT_BYTES / 2)],
  ])('hands over %s whole', async (_size, text) => {
    const { user, logTagOf } = await renderTool();

    await pasteAndCompute(user, text);

    expect(logTagOf).toHaveBeenCalledWith(text);
  });

  it.each([
    ['65,537 one-byte characters', 'a'.repeat(LARGEST_TEXT_BYTES + 1)],
    ['32,769 two-byte characters', 'é'.repeat(LARGEST_TEXT_BYTES / 2 + 1)],
  ])('refuses %s, without asking the desktop app', async (_size, text) => {
    const { user, logTagOf } = await renderTool();

    await pasteAndCompute(user, text);

    expect(screen.getByRole('alert')).toHaveTextContent('The tag was not computed — the text is over 65,536 bytes – shorten it.');
    expect(logTagOf).not.toHaveBeenCalled();
    expect(shownTag()).toBeNull();
  });

  it('says no tag when the desktop app has none', async () => {
    const { user } = await renderTool({ logTagOf: answersWith(null) });

    await pasteAndCompute(user, 'disk full');

    expect(await screen.findByText('no tag')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/^no tag$/);
    expect(shownTag()).toBeNull();
  });

  it('says a fixed message when the desktop app fails, and repeats nothing of the error', async () => {
    const consoleSpies = spyOnConsole();
    const { user } = await renderTool({ logTagOf: vi.fn<LogTagOf>(() => Promise.reject(new Error(`cannot hash ${CANARY}`))) });

    await pasteAndCompute(user, CANARY);

    expect(await screen.findByRole('alert')).toHaveTextContent('The tag was not computed — the desktop app could not read the text – try again.');
    expect(document.body.textContent).not.toContain(CANARY);
    for (const spy of consoleSpies) expect(textOf(spy.mock.calls)).not.toContain(CANARY);
  });

  it('keeps a hashed text out of the console, the network and web storage', async () => {
    const consoleSpies = spyOnConsole();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const storageWrites = vi.spyOn(Storage.prototype, 'setItem');
    const { user } = await renderTool();

    await pasteAndCompute(user, CANARY);
    await screen.findByTestId('log-tag');

    for (const spy of consoleSpies) expect(textOf(spy.mock.calls)).not.toContain(CANARY);
    expect(textOf(fetchSpy.mock.calls)).not.toContain(CANARY);
    expect(textOf(storageWrites.mock.calls)).not.toContain(CANARY);
    expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).not.toContain(CANARY);
  });

  it('is disabled outside the desktop app and says why', async () => {
    await renderTool({ isAvailable: false });

    expect(textField()).toBeDisabled();
    expect(computeButton()).toBeDisabled();
    expect(screen.getByText('Available in the OpenFleet desktop app')).toBeVisible();
  });
});
