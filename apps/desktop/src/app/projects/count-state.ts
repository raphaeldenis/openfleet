/** One number of the project home while it is read from the daemon. */
export type CountState = { status: 'loading' } | { status: 'ready'; total: number } | { status: 'failed' };
