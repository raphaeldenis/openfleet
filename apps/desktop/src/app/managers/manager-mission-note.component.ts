import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import type { MentionRef } from '@openfleet/shared';
import { showBidiControlsAsEscapes } from '../core/bidi-escapes';
import { copyFor } from '../core/error-copy';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { ErrorLineComponent } from '../design/error-line.component';
import { firstParagraphOf, mentionsIn } from './manager-mentions';

interface MentionedItem {
  kind: MentionRef['kind'];
  name: string;
  detail: string;
}

interface MissionNoteView {
  title: string;
  excerpt: string;
  mentioned: MentionedItem[];
}

const NOT_RESOLVED = 'not resolved';
const MENTIONS_RESOLVED_AT_ONCE = 6;

type ProjectLists = ReturnType<typeof listsOnDemand>;

/** The tables and playbooks of a project, each asked for at most once and only when a mention needs it. */
function listsOnDemand(api: FleetApiService, projectId: string) {
  let stores: ReturnType<FleetApiService['listDataStores']> | undefined;
  let playbooks: ReturnType<FleetApiService['listPlaybooks']> | undefined;
  return { stores: () => (stores ??= api.listDataStores(projectId)), playbooks: () => (playbooks ??= api.listPlaybooks(projectId)) };
}

/** The mission note of a manager: its title, its first paragraph and the items it mentions. */
@Component({
  selector: 'of-manager-mission-note',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, ErrorLineComponent],
  template: `
    <section class="card" aria-label="Mission note">
      <div class="card-head">
        <h2 class="card-title">Mission</h2>
        <a class="link" routerLink="/notes" [queryParams]="noteQuery()">Edit note</a>
      </div>
      <div class="card-body">
        @if (loadError(); as message) {
          <p class="line" role="alert"><of-error-line [glyph]="false">{{ message }}</of-error-line></p>
        } @else if (view(); as view) {
          <span class="note-title">{{ view.title }}</span>
          <p class="line excerpt">{{ view.excerpt }}</p>
          @if (view.mentioned.length > 0) {
            <ul class="mentioned">
              @for (item of view.mentioned; track $index) {
                <li class="item"><span class="muted" aria-hidden="true">▸</span>&ngsp;<span class="chip">&#64;{{ item.kind }} {{ item.name }}</span>&ngsp;<span class="muted">{{ item.detail }}</span></li>
              }
            </ul>
          }
        } @else {
          <p class="line muted">Loading…</p>
        }
      </div>
    </section>
  `,
  styles: `
    .card { border: 1px solid var(--line); border-radius: .625rem; background: var(--panel) }
    .card-head { display: flex; align-items: center; padding: .625rem .875rem; border-bottom: 1px solid var(--line) }
    .card-title { flex: 1; margin: 0; font-size: .8125rem; font-weight: 600 }
    .link { font-size: .75rem; color: var(--accent) }
    .card-body { display: flex; flex-direction: column; gap: .5rem; padding: .75rem .875rem }
    .note-title { font-weight: 600; overflow-wrap: anywhere }
    .line { margin: 0 }
    .excerpt { color: var(--mut); overflow-wrap: anywhere }
    .mentioned { list-style: none; margin: 0; padding: .375rem 0 0; border-top: 1px solid var(--line); display: flex; flex-direction: column; gap: .25rem }
    .item { display: flex; align-items: center; gap: .375rem; font-size: .75rem }
    .chip { padding: 0 .375rem; border-radius: .25rem; background: var(--sunk); color: var(--accent); font-family: var(--mono); font-size: .6875rem; overflow-wrap: anywhere }
    .muted { color: var(--mut); font-size: .6875rem }
  `,
})
export class ManagerMissionNoteComponent {
  readonly projectId = input.required<string>();
  readonly noteId = input.required<string>();

  private readonly api = inject(FleetApiService);
  private readonly events = inject(FleetEventsService);
  protected readonly view = signal<MissionNoteView | undefined>(undefined);
  protected readonly loadError = signal<string | undefined>(undefined);
  protected readonly noteQuery = computed(() => ({ projectId: this.projectId(), noteId: this.noteId() }));
  private loadCount = 0;

  constructor() {
    effect(() => {
      this.noteQuery();
      untracked(() => {
        this.view.set(undefined);
        this.loadError.set(undefined);
      });
    });
    effect(() => {
      const scope = this.noteQuery();
      this.events.reconnectCount();
      untracked(() => void this.load(scope));
    });
    this.events.noteChanges.pipe(takeUntilDestroyed()).subscribe(() => void this.load(this.noteQuery()));
  }

  private async load({ projectId, noteId }: { projectId: string; noteId: string }): Promise<void> {
    const loadNumber = ++this.loadCount;
    const isStale = () => loadNumber !== this.loadCount;
    try {
      const note = await this.api.getNote(projectId, noteId);
      if (isStale()) return;
      const mentioned = await this.resolveInBatches(mentionsIn(note.bodyMd), { projectId, isStale });
      if (isStale()) return;
      this.view.set({ title: showBidiControlsAsEscapes(note.title), excerpt: showBidiControlsAsEscapes(firstParagraphOf(note.bodyMd)), mentioned });
      this.loadError.set(undefined);
    } catch (error) {
      if (isStale()) return;
      this.loadError.set(copyFor(error, { action: 'generic' }).text);
    }
  }

  private async resolveInBatches(mentions: MentionRef[], { projectId, isStale }: { projectId: string; isStale: () => boolean }): Promise<MentionedItem[]> {
    const lists = listsOnDemand(this.api, projectId);
    const items: MentionedItem[] = [];
    for (let start = 0; start < mentions.length && !isStale(); start += MENTIONS_RESOLVED_AT_ONCE) {
      const batch = mentions.slice(start, start + MENTIONS_RESOLVED_AT_ONCE);
      items.push(...(await Promise.all(batch.map((mention) => this.resolve(mention, { projectId, lists })))));
    }
    return items;
  }

  private async resolve({ kind, id }: MentionRef, scope: { projectId: string; lists: ProjectLists }): Promise<MentionedItem> {
    const unresolved = { kind, name: id, detail: NOT_RESOLVED };
    try {
      const found = await this.lookUp({ kind, id }, scope);
      return found ? { kind, name: showBidiControlsAsEscapes(found.name), detail: found.detail } : unresolved;
    } catch {
      return unresolved;
    }
  }

  // No route answers for a repo mention: the daemon leaves it unresolved too.
  private async lookUp({ kind, id }: MentionRef, { projectId, lists }: { projectId: string; lists: ProjectLists }): Promise<{ name: string; detail: string } | undefined> {
    switch (kind) {
      case 'note': {
        const note = await this.api.getNote(projectId, id);
        return { name: note.title, detail: '' };
      }
      case 'table': {
        const store = (await lists.stores()).items.find((candidate) => candidate.id === id);
        if (!store) return undefined;
        const { total } = await this.api.queryDataStore({ projectId, storeId: id, limit: 1 });
        return { name: store.displayName, detail: `${total} rows` };
      }
      case 'playbook': {
        const playbook = (await lists.playbooks()).find((candidate) => candidate.id === id);
        return playbook && { name: playbook.name, detail: `${playbook.flow.cells.length} cells` };
      }
      case 'repo':
        return undefined;
    }
  }
}
