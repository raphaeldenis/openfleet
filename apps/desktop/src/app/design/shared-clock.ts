import { DestroyRef, Injectable, computed, effect, inject, signal, untracked, type Signal } from '@angular/core';

const TICK_MS = 1000;

/** The one interval behind every duration on screen. It runs while at least one reader holds it. */
@Injectable({ providedIn: 'root' })
export class SharedClock {
  private readonly tickedAt = signal(Date.now());
  private readerCount = 0;
  private interval: ReturnType<typeof setInterval> | undefined;

  readonly lastTick = this.tickedAt.asReadonly();

  /** Returns the release of this reader. */
  addReader(): () => void {
    this.readerCount += 1;
    if (this.readerCount === 1) this.start();
    return () => {
      this.readerCount -= 1;
      if (this.readerCount === 0) clearInterval(this.interval);
    };
  }

  private start(): void {
    this.tick();
    this.interval = setInterval(() => this.tick(), TICK_MS);
  }

  private tick(): void {
    untracked(() => this.tickedAt.set(Date.now()));
  }
}

/** The time of the latest tick; until a tick follows the call, the time of the call itself. */
function timeSinceJoining(clock: SharedClock): Signal<number> {
  const joinedAt = Date.now();
  const lastTickAtJoin = untracked(clock.lastTick);
  return computed(() => (clock.lastTick() === lastTickAtJoin ? joinedAt : clock.lastTick()));
}

/** A time that moves every second for as long as the caller lives. Call in an injection context. */
export function tickingNow(): Signal<number> {
  const clock = inject(SharedClock);
  const release = clock.addReader();
  inject(DestroyRef).onDestroy(release);
  return timeSinceJoining(clock);
}

/** A time that moves every second while `isShown` is true. Call in an injection context. */
export function tickingNowWhile(isShown: Signal<boolean>): Signal<number> {
  const clock = inject(SharedClock);
  effect((onCleanup) => {
    if (isShown()) onCleanup(untracked(() => clock.addReader()));
  });
  return timeSinceJoining(clock);
}
