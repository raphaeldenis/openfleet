/** A label as a screen draws it: white space folded into one space and trimmed at the edges. */
export const asShownOnScreen = (label: string): string => label.replace(/\s+/g, ' ').trim();

export const carriesAgentMark = (label: string): boolean => new RegExp('^\\p{RGI_Emoji} \\S', 'v').test(asShownOnScreen(label));
