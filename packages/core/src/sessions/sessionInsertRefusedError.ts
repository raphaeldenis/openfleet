export class SessionInsertRefusedError extends Error {
  constructor() {
    super('the session is not created: the caller refused it right before the insert');
  }
}
