import { Component, inject, signal } from '@angular/core';
import { ChatStore } from '../../services/chat-store';
import { ConfigStore } from '../../services/config-store';
import { ChatSummary } from '../../services/api';
import { chatHintOf, chatTitleOf, messageCountLabel } from '../../services/helpers';

// The "Switch chat" dialog: every chat of the list with a search filter over
// the titles and the ids; the currently open chat is highlighted. A row click
// opens that chat and closes the dialog. The filter is local component state
// (the dialog is recreated on every open); the rows come from ChatStore.chats(),
// which is re-read by openChatSwitcher, so nothing here caches.
@Component({
  selector: 'app-chat-switcher-dialog',
  template: `
    <div class="switcher-body" data-testid="chat-switcher-dialog">
      <input
        class="switcher-filter"
        data-testid="chat-switcher-filter"
        type="text"
        placeholder="Search by name or ID…"
        (input)="onFilter($event)"
      />
      <div class="switcher-list">
        @for (cs of visible(); track cs.id) {
          <!-- The row shows the chat's title (its name, or the creation date
               while it has none); who is in it and when it last spoke is the
               hover hint — the same rules the header and the hints follow. -->
          <button
            class="switcher-row"
            data-testid="chat-switcher-row"
            [class.active]="isCurrent(cs.id)"
            [title]="chatHint(cs)"
            (click)="open(cs.id)"
          >
            <span class="switcher-row-name">{{ chatTitle(cs) }}</span>
            <span class="switcher-row-meta">
              @if (isCurrent(cs.id)) {
                <span class="switcher-current">current</span>
              }
              <span>{{ messageCount(cs.messageCount) }}</span>
            </span>
          </button>
        } @empty {
          <div class="switcher-empty" data-testid="chat-switcher-empty">
            No chat matches the filter.
          </div>
        }
      </div>
    </div>
  `,
  styleUrl: './chat-switcher-dialog.scss',
})
export class ChatSwitcherDialog {
  readonly chatStore = inject(ChatStore);
  private readonly configStore = inject(ConfigStore);

  readonly filter = signal('');

  // The AND over the filter's space-separated words, matched in the title and
  // the id (the same shape as the picture browser's filter).
  visible(): ChatSummary[] {
    const words = this.filter().toLowerCase().split(/\s+/).filter(Boolean);
    const all = this.chatStore.chats();
    if (words.length === 0) return all;
    return all.filter((cs) => {
      const haystack = `${this.chatTitle(cs)} ${cs.id}`.toLowerCase();
      return words.every((w) => haystack.includes(w));
    });
  }

  chatTitle(cs: ChatSummary): string {
    return chatTitleOf(cs);
  }

  chatHint(cs: ChatSummary): string {
    return chatHintOf(this.configStore.characters(), this.configStore.users(), cs);
  }

  messageCount(n: number): string {
    return messageCountLabel(n);
  }

  isCurrent(id: string): boolean {
    return this.chatStore.chat()?.id === id;
  }

  onFilter(e: Event): void {
    this.filter.set((e.target as HTMLInputElement).value);
  }

  open(id: string): void {
    if (this.isCurrent(id)) {
      this.chatStore.closeChatSwitcher();
      return;
    }
    this.chatStore.openChat(id);
    this.chatStore.closeChatSwitcher();
  }
}