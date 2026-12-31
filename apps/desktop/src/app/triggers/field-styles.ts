/**
 * The fields of the trigger form take the theme of the app; the native parts (checkbox, list popup) follow the dark theme.
 * A select is as wide as its longest option: it, its label and its fieldset all shrink to the pane.
 */
export const FIELD_STYLES = `
  label, fieldset { min-width: 0; max-width: 100%; }
  select { min-width: 0; max-width: 100%; }
  input:not([type='checkbox']), select, textarea { background-color: var(--sunk); color: var(--fg); border: 1px solid var(--line); border-radius: .375rem; font: inherit; padding: .125rem .375rem; }
  :host-context([data-theme='dark']) input, :host-context([data-theme='dark']) select, :host-context([data-theme='dark']) textarea { color-scheme: dark; }
`;
