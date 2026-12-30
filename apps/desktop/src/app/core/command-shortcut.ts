/**
 * Whether the press is ⌘ with that letter and no other modifier: Ctrl combinations belong to the terminal.
 * The typed letter is matched, since the physical W key types z on an AZERTY keyboard.
 */
export function isCommandShortcut(event: KeyboardEvent, letter: string): boolean {
  const isCommandAlone = event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
  return isCommandAlone && event.key.toLowerCase() === letter;
}
