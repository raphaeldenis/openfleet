/** The fields of the trigger form take the theme of the app; the native parts (checkbox, list popup) follow the dark theme. */
export const FIELD_STYLES = `
  input:not([type='checkbox']), select, textarea { background-color: var(--sunk); color: var(--fg); border: 1px solid var(--line); border-radius: .375rem; font: inherit; padding: .125rem .375rem; }
  :host-context([data-theme='dark']) input, :host-context([data-theme='dark']) select, :host-context([data-theme='dark']) textarea { color-scheme: dark; }
`;
