const TEXT_FIELD_SELECTOR =
  'textarea, [contenteditable]:not([contenteditable="false"]), input:not([type="button"], [type="submit"], [type="reset"], [type="checkbox"], [type="radio"], [type="range"])';
const DIALOG_SELECTOR = '[role="dialog"][aria-modal="true"], [role="alertdialog"], dialog[open]';
const TERMINAL_SELECTOR = '.xterm';

/**
 * Whether a shortcut that leaves the screen would lose what the user is doing: a modal or alert dialog is open, or a text field has the focus.
 * The hidden textarea of the terminal is not a text field.
 */
export function isShortcutHeldBack(event: KeyboardEvent): boolean {
  if (document.querySelector(DIALOG_SELECTOR)) return true;
  const focused = event.target;
  if (!(focused instanceof Element)) return false;
  const isTextField = focused.matches(TEXT_FIELD_SELECTOR);
  return isTextField && !focused.closest(TERMINAL_SELECTOR);
}

/**
 * Whether the press is ⌘ with that letter and no other modifier: Ctrl combinations belong to the terminal.
 * The typed letter is matched, since the physical W key types z on an AZERTY keyboard.
 */
export function isCommandShortcut(event: KeyboardEvent, letter: string): boolean {
  const isCommandAlone = event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
  return isCommandAlone && event.key.toLowerCase() === letter;
}
