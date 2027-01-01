import { createHash } from 'node:crypto';

export const withUnixLineEndings = (text: string): string => text.replaceAll('\r\n', '\n');

/** The hash a pack manifest records for a file: sha256 of its UTF-8 text with LF line endings. */
export const teamPackSha256 = (text: string): string => createHash('sha256').update(withUnixLineEndings(text), 'utf8').digest('hex');
