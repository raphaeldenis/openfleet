const TAKES_NEWLINES = 'textarea, [contenteditable]:not([contenteditable="false"])';
/** A control that acts on every repeat carries this attribute. */
const REPEATS_WHILE_HELD = '[data-repeats-while-held]';

/**
 * Drops the auto-repeat of a held Enter before anything hears it: the browser would otherwise click or submit again,
 * including in the field the first Enter has just focused. Listen in the capture phase.
 */
export function dropAutoRepeatedEnter(event: KeyboardEvent): void {
  const isAutoRepeatedEnter = event.repeat && event.key === 'Enter';
  if (!isAutoRepeatedEnter) return;
  const isRepeatWanted = event.target instanceof Element && event.target.closest(`${TAKES_NEWLINES}, ${REPEATS_WHILE_HELD}`) !== null;
  if (isRepeatWanted) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}
