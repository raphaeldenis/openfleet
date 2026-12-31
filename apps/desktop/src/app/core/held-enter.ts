const TAKES_NEWLINES = 'textarea, [contenteditable]:not([contenteditable="false"])';
/** A control that acts on every repeat carries this attribute. */
const REPEATS_WHILE_HELD = '[data-repeats-while-held]';

const takesRepeats = (target: EventTarget) => target instanceof Element && target.closest(`${TAKES_NEWLINES}, ${REPEATS_WHILE_HELD}`) !== null;

/**
 * Builds the listener that drops the auto-repeat of a held Enter before anything hears it: the browser would otherwise click
 * or submit again, or add lines, in whatever the first Enter has just focused. Listen in the capture phase.
 */
export function autoRepeatedEnterDropper(): (event: KeyboardEvent) => void {
  let pressedOn: EventTarget | null = null;

  return (event) => {
    if (event.key !== 'Enter') return;
    if (!event.repeat) {
      pressedOn = event.target;
      return;
    }
    const isPressedElsewhere = pressedOn !== null && pressedOn !== event.target;
    const isRepeatWanted = !isPressedElsewhere && event.target !== null && takesRepeats(event.target);
    if (isRepeatWanted) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
}
