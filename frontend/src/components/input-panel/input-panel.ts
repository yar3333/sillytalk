import { Component, ElementRef, OnDestroy, OnInit, ViewChild, effect, inject, signal } from '@angular/core';
import { ApiService } from '../../services/api';
import { ChatStore } from '../../services/chat-store';
import { ConfigStore } from '../../services/config-store';
import { ImageStore } from '../../services/image-store';
import { UiStore } from '../../services/ui-store';

// The input panel: the error banner, the editing bar, the picture menu (the
// four picture controls behind the one button), the attached images and the
// "📎 menu / textarea / send" row.
// The chat state — ChatStore, the picture domain — ImageStore, the
// error banner — UiStore. This component orchestrates the "what to send"
// decision: edit -> ChatStore.saveEdit, otherwise -> ChatStore.send (which is
// why the stores don't depend on each other). The input field text stays here:
// an effect substitutes it on editTargetId (editing from the history) and
// clears it on a successful send.
@Component({
  selector: 'app-input-panel',
  template: `
    <div class="input-panel">
      @if (ui.error()) {
        <div class="error-banner" data-testid="error-banner" role="alert">
          <span class="error-text">{{ ui.error() }}</span>
          <button class="icon-btn" (click)="ui.dismissError()" title="Hide">✕</button>
        </div>
      }
      @if (chatStore.editTargetId()) {
        <div class="edit-bar" data-testid="edit-bar">
          <span>Editing the message</span>
          <button
            class="icon-btn"
            (click)="chatStore.cancelEdit()"
            title="Cancel editing"
          >
            ✕
          </button>
        </div>
      }
      @if (chatStore.pendingImages().length) {
        <div class="pending">
          @for (p of chatStore.pendingImages(); track $index) {
            <span class="pending-thumb">
              <img [src]="pendingSrc(p)" alt="" />
              <button
                class="thumb-x"
                (click)="chatStore.removePending($index)"
                title="Remove the image"
              >
                ✕
              </button>
            </span>
          }
        </div>
      }
      <div class="input-row">
        <!-- The picture controls live behind this ONE button: its menu holds
             the two pairs. The first pair puts a picture INSIDE the user's own
             line (📎 a file they show, 🎨 a picture they ask for in words) and
             files its bytes in the persona's folder, because the id of a
             picture is what says whose it is. The second pair hands a picture
             to the CONVERSATION instead: a message of its own that belongs to
             nobody (🖼 a file from disk, 📷 the picture of the turn), filed in
             the chat's folder. The two hidden file inputs stay OUTSIDE the
             menu on purpose: the menu closes when an item is clicked (the
             file dialog opens after it), and an input unmounted before the
             user picks a file would lose the choice. -->
        <span class="attach-wrap">
          <button
            class="icon-btn"
            data-testid="add-menu"
            title="Add a picture"
            (click)="$event.stopPropagation(); openPictureMenu()"
          >
            📎
          </button>
          @if (attachMenuOpen()) {
            <div class="dropdown attach-menu" data-testid="attach-menu">
              <div class="dropdown-title">Add a picture</div>
              <button
                class="opt"
                data-testid="attach"
                title="Attach a picture to YOUR message: it shows right under your words and is saved as a picture of your persona."
                (click)="pickAttachFiles()"
              >
                📎 Attach to your message…
              </button>
              @if (imageStore.canGen()) {
                <!-- A picture the user asks for: they describe it in their own
                     words and language, the model turns those words into a
                     drawing prompt plus the reference pictures and the
                     generator draws it — all in the background. The sentence
                     they wrote stays the picture's caption and the picture
                     rides in THEIR message. -->
                <button
                  class="opt"
                  data-testid="ask-picture"
                  title="Ask for a picture in your own words: it is drawn in the background and added to YOUR message, saved as a picture of your persona."
                  (click)="imageStore.openPictureRequest()"
                >
                  🎨 Ask for a picture…
                </button>
              }
              <!-- The other kind of picture message: the file already exists
                   and the conversation owns it. Nothing is generated, so no
                   generator needed, and the field keeps whatever the user was
                   typing. -->
              <button
                class="opt"
                data-testid="chat-picture"
                title="Add a picture from your disk as a message of its own: the conversation owns it, so it is saved in the chat's folder."
                (click)="pickPictureFile()"
              >
                🖼 Add a picture from disk…
              </button>
              @if (imageStore.canGen()) {
                <!-- The model looks over the dialogue, decides what picture
                     fits it, and the generator draws it — all in the
                     background, so typing and sending are not blocked. Its
                     availability does NOT depend on whose message is last. -->
                <button
                  class="opt"
                  data-testid="auto-image"
                  [disabled]="imageStore.requestingTurnImage()"
                  title="Let the model plan a picture from the dialogue and add it to the conversation as a message of its own, saved in the chat's folder."
                  (click)="imageStore.requestTurnImage()"
                >
                  📷 A picture of the conversation…
                </button>
              }
            </div>
          }
          <input
            #attachInput
            data-testid="attach-input"
            type="file"
            hidden
            multiple
            accept="image/*"
            (change)="onFiles($event)"
          />
          <input
            #picInput
            data-testid="chat-picture-input"
            type="file"
            hidden
            accept="image/*"
            (change)="onPictureFile($event)"
          />
        </span>
        <textarea
          #ta
          data-testid="input"
          rows="1"
          [placeholder]="imageStore.placeholder()"
          (input)="onInput($event)"
          (keydown.enter)="onEnter($event, ta)"
        ></textarea>
        <button
          class="send"
          data-testid="send"
          [class.cancel]="chatStore.sending() && !chatStore.editTargetId()"
          [disabled]="chatStore.compressing()"
          [title]="chatStore.compressing() ? 'Wait for the context compression to finish' : ''"
          (click)="onSend(ta)"
        >
          {{ chatStore.editTargetId() ? '✓' : chatStore.sending() ? '✕' : '➤' }}
        </button>
      </div>
    </div>
  `,
  styleUrl: './input-panel.scss',
})
export class InputPanel implements OnInit, OnDestroy {
  @ViewChild('ta') private taEl?: ElementRef<HTMLTextAreaElement>;
  @ViewChild('attachInput') private attachInput?: ElementRef<HTMLInputElement>;
  @ViewChild('picInput') private picInput?: ElementRef<HTMLInputElement>;
  private api = inject(ApiService);
  readonly chatStore = inject(ChatStore);
  readonly configStore = inject(ConfigStore);
  readonly imageStore = inject(ImageStore);
  readonly ui = inject(UiStore);

  // The picture menu — local state of this component, the way the header's
  // dropdowns are: a click away (document) closes it; an item click bubbles
  // to document, so the menu closes by itself after a selection.
  readonly attachMenuOpen = signal(false);
  private onDocClick = () => this.attachMenuOpen.set(false);

  // The trigger: opens the menu AND re-probes the generators — the
  // availability flag is a probe that can be stale (a server still booting
  // when the app started), so the 🎨 / 📷 items must reflect reality, not the
  // moment the app booted. Fire-and-forget: the menu opens now and the items
  // appear or stay hidden when the answer lands.
  openPictureMenu(): void {
    const opening = !this.attachMenuOpen();
    this.attachMenuOpen.set(opening);
    if (opening) this.configStore.refreshImageGenStatus();
  }

  ngOnInit(): void {
    document.addEventListener('click', this.onDocClick);
  }

  ngOnDestroy(): void {
    document.removeEventListener('click', this.onDocClick);
  }

  // The 📎 / 🖼 menu items: they only open the file dialog — the hidden input
  // stays mounted for the whole life of the component, because the menu
  // closes while the (native, asynchronous) file dialog is open.
  pickAttachFiles(): void {
    this.attachInput?.nativeElement.click();
  }

  pickPictureFile(): void {
    this.picInput?.nativeElement.click();
  }

  constructor() {
    // Editing from the history: chatStore sets editTargetId — we substitute
    // the message text into the field and focus it; the reset (null) — clear the field.
    // The text comes from editText (a dedicated signal), NOT from a live chat
    // lookup: a reply or an image-generation poll re-applies the chat, and that
    // must not re-run this effect and reset the field while the user types.
    effect(() => {
      // Read the signal BEFORE the ViewChild check: otherwise on the first effect
      // run (ViewChild not ready yet) we would return without reading any signal —
      // and the effect would subscribe to nothing and never run again.
      const id = this.chatStore.editTargetId();
      const text = this.chatStore.editText();
      const ta = this.taEl?.nativeElement;
      if (!ta) return;
      if (!id) {
        if (ta.value !== '') {
          ta.value = '';
          this.autosize(ta);
        }
        return;
      }
      if (ta.value !== text) {
        ta.value = text;
        this.autosize(ta);
        ta.focus();
      }
    });
  }

  // The preview source: a data URL (just attached) — as-is, an image id of an
  // existing picture — through the media API (otherwise the URL is broken and
  // the thumbnail is black).
  pendingSrc(p: string): string {
    if (p.startsWith('data:')) return p;
    return this.api.mediaUrl(p);
  }

  onInput(e: Event): void {
    this.autosize(e.target as HTMLTextAreaElement);
  }

  private autosize(ta: HTMLTextAreaElement): void {
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight}px`;
  }

  onEnter(e: Event, ta: HTMLTextAreaElement): void {
    if ((e as KeyboardEvent).shiftKey) return;
    e.preventDefault();
    this.onSend(ta);
  }

  // The "what to send" decision: the editing mode (✓) saves the edit, otherwise
  // it is a normal message (a picture is never sent from this field — it is
  // asked for by its own button, which is what keeps the store graph acyclic).
  onSend(ta: HTMLTextAreaElement): void {
    // The context compression rewrites the chat's messages; sending (or saving
    // an edit) while it runs would be overwritten by the fold's save, so the
    // field stays inert until the fold lands.
    if (this.chatStore.compressing()) return;
    // Editing a message always wins: the button is the save (✓) and saves the
    // edit, even while a reply is generating in the background (the backend
    // re-reads the chat before appending a reply, so both the edit and the
    // in-flight reply persist). Only outside the editing mode the button is
    // the generation cancel (✕).
    const text = ta.value;
    let ok: boolean;
    if (this.chatStore.editTargetId()) {
      ok = this.chatStore.saveEdit(text);
      if (ok) {
        ta.value = '';
        this.autosize(ta);
      }
      return;
    }
    // While a reply is generating the button is the cancel (✕) — clicking
    // it (or pressing Enter) aborts the generation instead of sending.
    if (this.chatStore.sending()) {
      // A typed message + Enter would silently cancel the generation; confirm
      // first so the user doesn't lose the in-flight reply by accident.
      if (text.trim() && !confirm('Cancel the generation in progress?')) return;
      this.chatStore.cancelGeneration();
      return;
    }
    ok = this.chatStore.send(text);
    if (ok) {
      ta.value = '';
      this.autosize(ta);
    }
  }

  async onFiles(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const files = input.files;
    if (!files || files.length === 0) return;
    const urls: string[] = [];
    for (const file of Array.from(files)) {
      urls.push(await this.readFile(file));
    }
    input.value = '';
    this.chatStore.onImagesAdded(urls);
  }

  // The 🖼 menu item: one file becomes a picture of this conversation right
  // away — it is a message of its own, not part of the text being typed, so
  // there is nothing to wait for and the field keeps whatever the user wrote.
  async onPictureFile(e: Event): Promise<void> {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    const url = await this.readFile(file);
    input.value = '';
    this.imageStore.addPictureFile(url);
  }

  private readFile(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }
}
