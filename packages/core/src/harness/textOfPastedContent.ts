// Claude Code reports a long bracketed paste (4 lines or more, or over 800 characters) as a `pasted_content` block.
const WHOLE_PASTED_CONTENT_BLOCK = /^<pasted_content id="([^"\n]*)">\n([\s\S]*)\n<\/pasted_content id="\1">$/;

/** Returns the inner text of a prompt that is exactly one `pasted_content` block, and any other prompt as it is. */
export function textOfPastedContent(prompt: string): string {
  const block = WHOLE_PASTED_CONTENT_BLOCK.exec(prompt.trim());
  if (!block) return prompt;
  const [, id, innerText] = block;
  const holdsSeveralBlocks = innerText!.includes(`</pasted_content id="${id}">`);
  return holdsSeveralBlocks ? prompt : innerText!;
}
