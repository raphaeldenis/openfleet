import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, ElementRef, computed, input, output, signal, viewChild } from '@angular/core';
import { ageLabel } from '../design/age-label';
import { countRenderCost, parseMarkdownBlocks, takeWithinRenderBudget } from './markdown-blocks';
import { MarkdownTableComponent } from './markdown-table.component';
import { displayTitleOf } from './note-title';
import { RenderBudgetCardComponent } from './render-budget-card.component';
import type { NoteView } from '@openfleet/shared';

const NODES_PER_CHUNK = 2000;

@Component({
  selector: 'of-note-editor',
  imports: [NgTemplateOutlet, MarkdownTableComponent, RenderBudgetCardComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <header class="header">
      <h2 #title class="title" tabindex="-1" data-testid="note-editor-title">{{ displayTitle() }}</h2>
      @if (note().docsRelativePath; as path) {
        @if (canRevealFile()) {
          <button type="button" class="path path--reveal" data-testid="note-editor-path" title="Open folder in Finder" (click)="revealFile.emit()"><span aria-hidden="true">▤</span> file · {{ path }}</button>
        } @else {
          <span class="path" data-testid="note-editor-path"><span aria-hidden="true">▤</span> file · {{ path }}</span>
        }
      }
      <span class="spacer"></span>
      <span class="last-change" data-testid="note-editor-last-change">Last change @if (lastChangeAuthor()) {· {{ lastChangeAuthor() }} }· rev {{ note().rev }} · {{ lastChangeAge() }}</span>
      <button
        #historyButton
        type="button"
        class="history-toggle"
        data-testid="note-editor-history-toggle"
        [attr.aria-pressed]="historyOpen()"
        (click)="historyToggle.emit()"
      >History</button>
    </header>
    <ng-content />
    <div class="below-header">
      <div class="scroller">
        <article class="doc" data-testid="note-editor-body">
          @if (blocks().length === 0) {
            <p class="empty-body" data-testid="note-editor-empty-body">This note is empty.</p>
          }
          <ng-container [ngTemplateOutlet]="blockList" [ngTemplateOutletContext]="{ $implicit: blocks() }" />
          @if (hasHiddenContent()) {
            <of-render-budget-card [shownElements]="shownElements()" [totalElements]="totalElements()" buttonTestId="note-editor-show-rest" (showRest)="showNextChunk()" />
          }
        </article>
      </div>
      <ng-content select="of-note-history" />
    </div>

    <ng-template #blockList let-blocks>
      @for (block of blocks; track $index) {
        @switch (block.type) {
          @case ('heading') {
            @switch (block.level) {
              @case (1) { <h1 data-testid="note-editor-heading-1"><ng-container [ngTemplateOutlet]="inline" [ngTemplateOutletContext]="{ $implicit: block.segments }" /></h1> }
              @case (2) { <h2 data-testid="note-editor-heading-2"><ng-container [ngTemplateOutlet]="inline" [ngTemplateOutletContext]="{ $implicit: block.segments }" /></h2> }
              @default { <h3 data-testid="note-editor-heading-3"><ng-container [ngTemplateOutlet]="inline" [ngTemplateOutletContext]="{ $implicit: block.segments }" /></h3> }
            }
          }
          @case ('paragraph') {
            <p data-testid="note-editor-paragraph"><ng-container [ngTemplateOutlet]="inline" [ngTemplateOutletContext]="{ $implicit: block.segments }" /></p>
          }
          @case ('list') {
            <ul>
              @for (item of block.items; track $index) {
                <li data-testid="note-editor-list-item"><ng-container [ngTemplateOutlet]="inline" [ngTemplateOutletContext]="{ $implicit: item }" /></li>
              }
            </ul>
          }
          @case ('ordered-list') {
            <ol data-testid="note-editor-ordered-list" [attr.start]="block.start">
              @for (item of block.items; track $index) {
                <li data-testid="note-editor-list-item"><ng-container [ngTemplateOutlet]="inline" [ngTemplateOutletContext]="{ $implicit: item }" /></li>
              }
            </ol>
          }
          @case ('quote') {
            <blockquote data-testid="note-editor-quote">
              <ng-container [ngTemplateOutlet]="blockList" [ngTemplateOutletContext]="{ $implicit: block.blocks }" />
            </blockquote>
          }
          @case ('code') {
            <pre data-testid="note-editor-code-block">{{ block.text }}</pre>
          }
          @case ('table') {
            <of-markdown-table [header]="block.header" [rows]="block.rows" [alignments]="block.alignments" />
          }
        }
      }
    </ng-template>
    <ng-template #inline let-segments>
      @for (segment of segments; track $index) {
        @if (segment.isCode) {
          <code data-testid="note-editor-inline-code">{{ segment.text }}</code>
        } @else if (segment.isBold) {
          <strong data-testid="note-editor-bold">{{ segment.text }}</strong>
        } @else { {{ segment.text }} }
      }
    </ng-template>
  `,
  styles: `
    :host { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0 }
    .header { flex: none; display: flex; align-items: center; gap: .75rem; padding: .625rem 1.25rem; border-bottom: 1px solid var(--line); background: var(--panel) }
    .title { min-width: 0; margin: 0; font-size: inherit; font-weight: 600; outline: 0; overflow-wrap: anywhere }
    .empty-body { color: var(--mut); font-style: italic }
    .path { padding: 0 .375rem; border: 1px solid var(--line); border-radius: .25rem; font-family: var(--mono); font-size: .6875rem; color: var(--mut) }
    .path--reveal { background: transparent; cursor: pointer }
    .path--reveal:focus-visible { outline: .125rem solid var(--accent); outline-offset: -.125rem }
    .spacer { flex: 1 }
    .last-change { font-size: .75rem; color: var(--mut); white-space: nowrap }
    .history-toggle {
      height: 1.625rem; padding: 0 .625rem; border: 1px solid var(--line); border-radius: .375rem; background: var(--panel);
      color: var(--fg); font: inherit; font-size: .75rem; cursor: pointer;
    }
    .history-toggle[aria-pressed='true'] { background: var(--active) }
    .history-toggle:focus-visible { outline: .125rem solid var(--accent); outline-offset: -.125rem }
    .below-header { flex: 1; min-height: 0; display: flex }
    .scroller { flex: 1; min-width: 0; min-height: 0; overflow: auto; padding: 2rem 3rem; display: flex; justify-content: center; align-items: flex-start }
    .doc { width: 100%; max-width: 42rem; display: flex; flex-direction: column; gap: .875rem; font-size: .9375rem; line-height: 1.65; text-wrap: pretty; overflow-wrap: anywhere }
    .doc h1, .doc h2, .doc h3, .doc p, .doc ul, .doc ol, .doc blockquote, .doc pre { margin: 0 }
    .doc h1 { font-size: 1.5rem; font-weight: 600; letter-spacing: -.01em }
    .doc h2 { margin-top: .5rem; font-size: 1.0625rem; font-weight: 600 }
    .doc h3 { margin-top: .25rem; font-size: .9375rem; font-weight: 600 }
    .doc :is(h1, h2, h3) strong { font-weight: inherit }
    .doc ul, .doc ol { padding-left: 1.25rem }
    .doc blockquote { display: flex; flex-direction: column; gap: .5rem; padding-left: .875rem; border-left: 2px solid var(--line-2); color: var(--mut) }
    .doc code { font-family: var(--mono); font-size: .8125rem; padding: 0 .25rem; border-radius: .25rem; background: var(--sunk) }
    .doc pre { padding: .625rem .75rem; border-radius: .375rem; background: var(--sunk); font-family: var(--mono); font-size: .8125rem; line-height: 1.5; overflow: auto }
  `,
})
export class NoteEditorComponent {
  readonly note = input.required<NoteView>();
  readonly historyOpen = input(false);
  readonly historyToggle = output<void>();
  /** Who wrote the revision on screen; empty while unknown. */
  readonly lastChangeAuthor = input('');
  readonly canRevealFile = input(false);
  readonly revealFile = output<void>();

  private readonly title = viewChild.required<ElementRef<HTMLElement>>('title');
  private readonly historyButton = viewChild.required<ElementRef<HTMLElement>>('historyButton');
  readonly nodesPerChunk = input(NODES_PER_CHUNK);

  private readonly chunksShown = signal(1);
  private readonly renderBudget = computed(() => this.chunksShown() * this.nodesPerChunk());
  private readonly allBlocks = computed(() => parseMarkdownBlocks(this.note().bodyMd));
  protected readonly blocks = computed(() => takeWithinRenderBudget(this.allBlocks(), this.renderBudget()));
  protected readonly shownElements = computed(() => countRenderCost(this.blocks()));
  protected readonly totalElements = computed(() => countRenderCost(this.allBlocks()));
  protected readonly hasHiddenContent = computed(() => this.shownElements() < this.totalElements());
  protected readonly displayTitle = computed(() => displayTitleOf(this.note().title));
  protected readonly lastChangeAge = computed(() => ageLabel(this.note().updatedAt));

  protected showNextChunk(): void {
    this.chunksShown.update((chunks) => chunks + 1);
  }

  focus(): void {
    this.title().nativeElement.focus();
  }

  focusHistoryToggle(): void {
    this.historyButton().nativeElement.focus();
  }
}
