import {
  Component,
  ElementRef,
  HostListener,
  ViewChild,
  effect,
  inject,
  signal,
} from '@angular/core';
import { ChatStore } from '../../services/chat-store';
import { ImageStore } from '../../services/image-store';
import { avatarLetter } from '../../services/helpers';
import { MessageRow } from '../message-row/message-row';

// The history: the empty state, the message feed and the "typing…" indicator.
// The state — in ChatStore. The scroll to the bottom — an effect: we react
// to a real feed growth (a chat or message-count change) and to the indicator
// turning on. Editing a message changes the chat without a message-count
// change — saving it does not scroll the feed.
@Component({
  selector: 'app-message-list',
  imports: [MessageRow],
  template: `
    <div class="history" #history data-testid="history">
      @if (!chatStore.chat()?.messages.length) {
        <div class="empty">
          <div class="empty-name">{{ chatStore.character()?.name }}</div>
          @if (chatStore.character()?.description) {
            <div class="empty-desc">{{ chatStore.character()?.description }}</div>
          }
          <div class="empty-hint">Write a message to start the conversation</div>
        </div>
      }
      @for (m of chatStore.chat()?.messages; track m.id; let last = $last) {
        <app-message-row [message]="m" [isLast]="last" />
      }
      @if (chatStore.compressing()) {
        <!-- The context compression is running: a row of its own with a spinner,
             so the work is visible while the model folds the older lines. It is
             NOT a real message — the fold is a server call, and when it lands the
             server's chat replaces the feed and the marker takes its place. -->
        <div class="msg-row compress-row" data-testid="compressing">
          <div class="avatar" aria-hidden="true">✻</div>
          <div class="compress-bubble">
            <span class="compress-spinner" aria-hidden="true"></span>
            <span class="compress-label">Compressing context…</span>
          </div>
        </div>
      }
      @if ((chatStore.sending() && !chatStore.regenerating()) || imageStore.generating()) {
        <!-- The row is deliberately without the .msg class: the e2e selector for
             the model's reply is .msg:not(.user):not(.error), and "typing…"
             must not fall under it. -->
        <div class="msg-row typing-row" data-testid="typing">
          <div class="avatar" aria-hidden="true">
            @if (chatStore.typingAvatarUrl(); as url) {
              <img [src]="url" alt="" />
            } @else {
              {{ typingLetter() }}
            }
          </div>
          <div class="typing-bubble">
            <span class="typing-label">{{ typingLabel() }}</span>
            <span class="dot"></span><span class="dot"></span><span class="dot"></span>
          </div>
        </div>
      }
    </div>
  `,
  styleUrl: './message-list.scss',
})
export class MessageList {
  @ViewChild('history') private historyEl?: ElementRef<HTMLDivElement>;
  readonly chatStore = inject(ChatStore);
  readonly imageStore = inject(ImageStore);
  private lastScrollKey = '';
  // Whether the history is at the bottom (within 80 px). The auto-scroll only
  // happens when the user is already at the bottom, so reading an earlier
  // part of the history is not yanked to the new message. The user scrolls
  // the history back to the bottom to resume auto-following.
  private atBottom = true;

  constructor() {
    // Auto-scroll to the bottom: only when the feed really grew (a chat or
    // message-count change) or the "typing…" indicator appeared.
    // The signals are read before any condition so the subscription is not lost.
    effect(() => {
      const chat = this.chatStore.chat();
      const sending = this.chatStore.sending();
      const generating = this.imageStore.generating();
      const compressing = this.chatStore.compressing();
      const key = chat ? chat.id + ':' + chat.messages.length : '';
      if (key !== this.lastScrollKey || sending || generating || compressing) {
        this.lastScrollKey = key;
        if (this.atBottom) this.scrollToBottom();
      }
    });
  }

  // The history container's scroll state: the user scrolls the feed up/down —
  // we update atBottom so the auto-scroll knows whether to follow.
  @HostListener('wheel', ['$event'])
  onWheel(e: WheelEvent): void {
    this.updateAtBottom();
    void e;
  }
  @HostListener('touchmove')
  onTouchMove(): void {
    this.updateAtBottom();
  }
  @HostListener('scroll')
  onScroll(): void {
    this.updateAtBottom();
  }

  private updateAtBottom(): void {
    const el = this.historyEl?.nativeElement;
    if (!el) return;
    this.atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }

  scrollToBottom(): void {
    setTimeout(() => {
      const el = this.historyEl?.nativeElement;
      if (el) {
        el.scrollTop = el.scrollHeight;
        this.atBottom = true;
      }
    }, 0);
  }

  // The indicator label: while an image is being drawn — ImageStore's
  // "Generating image…", otherwise the replying character (ChatStore).
  typingLabel(): string {
    return this.imageStore.generating()
      ? 'Generating image…'
      : this.chatStore.typingLabel();
  }

  // The placeholder letter of the replying avatar; no author — a neutral sign.
  typingLetter(): string {
    const name = this.chatStore.typingName();
    return name ? avatarLetter(name) : '✻';
  }
}
