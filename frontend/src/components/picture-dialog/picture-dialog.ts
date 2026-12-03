import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService, ChatMessage, ComfyUiOrientation, Picture } from '../../services/api';
import { ChatStore } from '../../services/chat-store';
import { ImageStore, PictureEditTarget } from '../../services/image-store';
import { PictureLibraryStore } from '../../services/picture-library-store';
import { UiStore } from '../../services/ui-store';

// The picture editor — ONE dialog, one picture, whichever way it was reached: the
// ✎ of a line of a chat, a tile of the picture browser, or the browser's "+ Add
// picture". ImageStore.pictureEdit says WHICH picture it means (see
// PictureEditTarget) and decides only where the write goes — through the chat for
// a picture a line shows, through the images table for one that belongs to the
// data folder, through a create for one that does not exist yet.
//
// The fields themselves are the SAME for all three. A picture of the data folder
// is switched between "generated" and "from a file" exactly like a picture of a
// line, it carries its ID and its Rename like any picture that has a path, and it
// is deleted by the one button that takes the file and the record together. Two
// shapes of this dialog would be two places to keep true and two things for the
// user to learn, and nothing about a picture changes because of which screen he
// clicked it on.
//
// A picture is one of two things, and the kind pick at the top says which:
//   "generated" — a picture drawn by a generator: the prompt it is redrawn from
//                 (with two LLM helpers: turn the description into a prompt plus
//                 the reference set, or translate + tune the typed text), the shape
//                 it is drawn in and the pictures it draws from;
//   "from a file" — the bytes the user hands it, from his disk. It has no prompt:
//                 declaring a picture "just a file" drops the generation block of
//                 its row, because a stored prompt would otherwise come back on the
//                 next read and the picture would claim to be drawable.
// A NEW picture is asked for both at once — the file may come with it, and the
// prompt may arrive before the pixels do (a record with a prompt and no file is a
// picture the user means to draw, and Regenerate is what draws it).
//
// Both kinds carry a description (what is on the picture), written by the user or
// by the model looking at the picture itself; the second helper, "From the chat",
// is of the generated kind only, because it invents what a NEXT picture should
// show and a picture that is "just a file" is never drawn.
// The two fields are the two stages a picture is planned in and they read in that
// order — the description first, because it is the idea the user corrects, and the
// prompt below it, because that is what the generator is handed.
//
// Under the prompt sits the reference set that prompt names. The model picks it,
// but a pick is not always the set the user wants — a face that came out wrong is
// taken out, another picture of his disk goes in (the app files it first, because a
// prompt can only name a picture that really has an id). An edit of the set is an
// edit of what the prompt says, so it saves with it. There is no pick of pictures
// the folder already holds: a reference is a file the user chooses, and the disk is
// where his files are.
//
// The dialog EDITS the picture and, on the button right under the picture, DRAWS
// it again from the prompt it holds. Saving never generates: the two are separate
// clicks, because a user fixes a caption far more often than he re-runs a minute of
// GPU work.

// The same pictures in the same order — the order matters: the prompt names them
// by their slot, <image1> for the first of them, <image2> for the second.
function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

// The shapes a picture can be drawn in, in the order the pick lists them. The
// server turns the chosen one into the pixels its model was trained at.
const ORIENTATIONS: ComfyUiOrientation[] = ['square', 'portrait', 'landscape'];

@Component({
  selector: 'app-picture-dialog',
  imports: [FormsModule],
  template: `
    <div class="dialog-body" data-testid="picture-dialog">
      @if (missing()) {
        <div class="dialog-hint">{{ missing() }}</div>
      } @else {
        <!-- Two columns when the window has room for them (a landscape monitor —
             see .modal-picture): the picture here, everything that edits it in
             .fields-col beside it. A narrow window cannot fit both minimums and
             wraps them under each other, which is the stack this dialog has
             always been. The actions bar stays OUT of both, a direct child of the
             body, so Save keeps spanning the whole dialog. -->
        <div class="preview-col">
          @if (previewUrl()) {
            <div class="preview">
              <img [src]="previewUrl()" alt="" />
              <!-- How much this picture is really used, on the corner of the
                   picture itself — the same corner the tile of the browser
                   carries, for the same reason: a number beside the picture is
                   read after the picture has been judged, and here it would have
                   to be read before the fields that are the point of the dialog.
                   Two counts because they are two questions — is this picture
                   SHOWN to anybody, and does the generator look at it as somebody
                   else's reference. A picture can score zero on one and be the
                   most-used thing in the folder on the other. -->
              @if (shownIn() || usedBy()) {
                <span class="preview-use">
                  @if (shownIn()) {
                    <span
                      class="use-shown"
                      data-testid="picture-use-shown"
                      [title]="'Shown in ' + shownIn() + ' chat line(s)'"
                      >{{ countLabel(shownIn(), 'chat', 'chats') }}</span
                    >
                  }
                  @if (usedBy()) {
                    <span
                      class="use-refs"
                      data-testid="picture-used-by"
                      [title]="'Used as a reference by ' + usedBy() + ' other picture(s)'"
                      >{{ countLabel(usedBy(), 'ref', 'refs') }}</span
                    >
                  }
                </span>
              }
            </div>
          } @else if (!exists()) {
            <div class="preview preview-gone">This file is no longer in the data folder.</div>
          } @else if (isNew()) {
            <div class="preview preview-gone">
              Nothing here yet — pick a file, or write the prompt and let the generator draw it.
            </div>
          }
          @if (pickedName()) {
            <div class="dialog-hint">From disk: {{ pickedName() }}</div>
          }
          <!-- Regenerating belongs to the picture, not to the bottom of the
               dialog: it is what the picture above this button would turn into,
               and on a tall window the actions bar is off the screen while the
               picture is not. -->
          @if (canDraw()) {
            <button
              class="btn draw regenerate"
              data-testid="picture-regenerate"
              [disabled]="busy() !== null || drawing() || saving()"
              title="Draw this picture again from the prompt below"
              (click)="regenerate()"
            >
              {{ drawing() ? 'Drawing…' : 'Regenerate' }}
            </button>
          }
        </div>
        <div class="fields-col">
          <!-- The kind of the picture, and it is switchable for EVERY picture:
               declaring one "from a file" drops its generation block, switching
               back to "generated" gives it a prompt to be drawn from again. -->
          <div class="kinds">
            <label
              class="kind"
              [class.on]="kind() === 'generated'"
              title="A picture a generator draws from the prompt below. Switching to this keeps the prompt and the reference pictures."
            >
              <input
                type="radio"
                name="picture-kind"
                data-testid="picture-kind-generated"
                [checked]="kind() === 'generated'"
                (change)="setKind('generated')"
              />
              Generated
            </label>
            <label
              class="kind"
              [class.on]="kind() === 'file'"
              title="A picture that is just a file — nothing to be drawn from. The prompt and the reference set of this picture are dropped, and you give it a file of your disk below."
            >
              <input
                type="radio"
                name="picture-kind"
                data-testid="picture-kind-file"
                [checked]="kind() === 'file'"
                (change)="setKind('file')"
              />
              From a file
            </label>
          </div>

          <!-- The description comes first: it is what the picture says about itself
               (the sentence a model without vision is told about it, the alt text of
               the picture) and the input of the prompt below — the generator never
               reads this text, it reads what this text is turned into.
               The explanation of a field is its TOOLTIP, not a paragraph under it:
               a dialog of two columns is read by its fields, and three paragraphs
               of instruction pushed the fields themselves off the window. What
               stays printed is what is TRUE of this picture now (a file gone, a
               count) — never a rule about how the app works. -->
          <label
            class="field col"
            title="&quot;From the chat&quot; writes the idea of the picture from the conversation; &quot;Describe the picture&quot; looks at the picture itself. Both only fill this field — Save is still the write."
          >
            <span>Description</span>
            <textarea
              rows="3"
              data-testid="picture-description"
              placeholder="What is on the picture…"
              [value]="description()"
              (input)="setDescription($event)"
            ></textarea>
          </label>
          <div class="row-actions">
            <!-- "From the chat" belongs to the generated kind only: it answers
                 "what should the NEXT picture of this conversation show", which is
                 an idea for a prompt. A picture the user declared "from a file" has
                 no prompt and draws nothing, so the sentence would fill the field
                 with words that lead nowhere. "Describe the picture" stays for both
                 kinds — it reads the bytes that are really there, and a caption of a
                 file is as useful as one of a drawing. -->
            @if (kind() === 'generated') {
              <button
                class="btn"
                data-testid="picture-description-from-chat"
                [disabled]="busy() !== null || !canUseChat()"
                [title]="
                  canUseChat()
                    ? 'Let the model say what the next picture of this conversation should show'
                    : 'Open a chat first — its model reads the conversation'
                "
                (click)="descriptionFromChat()"
              >
                {{ busy() === 'describeChat' ? 'Thinking…' : 'From the chat' }}
              </button>
            }
            <button
              class="btn"
              data-testid="picture-describe"
              [disabled]="busy() !== null || !canDescribe()"
              [title]="
                canDescribe()
                  ? 'Let the model look at this picture and say what is on it'
                  : 'Open a chat first — its vision model describes the picture'
              "
              (click)="describe()"
            >
              {{ busy() === 'describeImage' ? 'Looking…' : 'Describe the picture' }}
            </button>
          </div>

          @if (showsPrompt()) {
            <label
              class="field col"
              title="The picture is redrawn from this prompt by the button under it. A reference picture is named inside the prompt by a tag — &lt;image1&gt; is the first picture of the reference set below, &lt;image2&gt; the second — so a clause can say what it draws from which."
            >
              <span>Prompt</span>
              <textarea
                rows="3"
                data-testid="picture-prompt"
                placeholder="What is drawn: the subject, the action, the setting, the style…"
                [value]="prompt()"
                (input)="setPrompt($event)"
              ></textarea>
            </label>
            <div class="row-actions">
              <button
                class="btn"
                data-testid="picture-prompt-from-description"
                [disabled]="busy() !== null || !description().trim()"
                (click)="promptFromDescription()"
                title="Turn the description into the generator's prompt and the pictures it draws the faces and places from"
              >
                {{ busy() === 'prompt' ? 'Thinking…' : 'Prompt and references' }}
              </button>
              <button
                class="btn"
                data-testid="picture-prompt-english"
                [disabled]="busy() !== null || !prompt().trim()"
                (click)="makeEnglish()"
                title="Translate to English and shape it for the image generator"
              >
                {{ busy() === 'tune' ? 'Rewriting…' : 'Make it English' }}
              </button>
            </div>
            <!-- The shape is the picture's own, not the generator's: "Prompt and
                 references" picks it from what the description shows and the user
                 corrects it here. The server turns the shape into the pixels its
                 model was trained at. -->
            <label class="field">
              <span>Orientation</span>
              <select data-testid="picture-orientation" (change)="setOrientation($event)">
                @for (o of orientations; track o) {
                  <option [value]="o" [selected]="o === orientation()">{{ o }}</option>
                }
              </select>
            </label>
            <!-- The reference set is the prompt's own: the prompt names these
                 pictures by their slot (<image1> is the first chip below), so
                 editing them is an edit of what the prompt means and it saves
                 together with it. Removing one drops it from THIS picture's set
                 only — the file and every other picture that names it are
                 untouched. A file from disk is filed into this conversation's
                 folder first (the app reuses a picture it already holds byte for
                 byte) and only then joins the set, because a prompt can only name
                 a picture that really has an id. -->
            <div
              class="field col"
              title="The prompt names these pictures in this order (&lt;image1&gt; is the first of them, &lt;image2&gt; the second), so they are saved with it — a redraw keeps the same faces. Taking one out changes only this picture; a picture added from disk is saved into this chat's folder and reused when you already have exactly that one."
            >
              <span>Drawn from</span>
              <div class="refs">
                @for (id of refs(); track $index) {
                  <span class="ref" [title]="id">
                    <img class="ref-thumb" [src]="thumb(id)" [alt]="id" loading="lazy" />
                    <span class="ref-name">{{ baseName(id) }}</span>
                    <button
                      class="ref-x"
                      data-testid="picture-ref-remove"
                      title="Take this picture out of the reference set (the file itself stays)"
                      (click)="removeRef($index)"
                    >
                      ✕
                    </button>
                  </span>
                } @empty {
                  <span class="refs-none">Nothing — this prompt draws from no picture.</span>
                }
              </div>
              <div class="ref-tools">
                <label
                  class="btn file-pick"
                  [title]="
                    canUseChat()
                      ? 'A picture from your disk, added to this conversation and named by the prompt'
                      : 'Open a chat first — a reference is filed into the folder of the conversation it is drawn for'
                  "
                >
                  {{ refBusy() ? 'Adding…' : 'From disk…' }}
                  <input
                    type="file"
                    hidden
                    accept="image/*"
                    data-testid="picture-ref-file"
                    [disabled]="!canUseChat()"
                    (change)="addRefFromFile($event)"
                  />
                </label>
              </div>
            </div>
          }

          @if (kind() === 'file') {
            <div class="row-actions">
              <label class="btn file-pick" title="Pick a picture from your disk">
                Pick a file…
                <input type="file" hidden accept="image/*" data-testid="picture-file" (change)="onPickFile($event)" />
              </label>
              @if (pickedName()) {
                <button class="btn" (click)="clearPick()">Without a new file</button>
              }
            </div>
          }

          <!-- The ID of a picture IS the path of its file, for a picture of a chat
               line exactly as for a picture of the browser: the file lives in a
               folder of the data root and every line that shows it names that path.
               So this field is not a label — for a picture that exists it is the
               Rename action (the file moves and every line that shows the picture
               follows it), for a new one it is where the picture is going to live.
               A rename never overwrites and never creates a folder. -->
          <div class="field col" [title]="idHint()">
            <span>{{ isNew() ? 'Where to put it (the path of the file)' : 'ID (the path of the file)' }}</span>
            <div class="id-row">
              <input
                class="grow"
                type="text"
                spellcheck="false"
                data-testid="picture-id-input"
                [placeholder]="isNew() ? 'characters/alice/my-picture.png' : ''"
                [value]="idField()"
                (input)="setIdField($event)"
              />
              @if (!isNew()) {
                <button
                  class="btn"
                  data-testid="picture-rename"
                  [disabled]="!idChanged()"
                  (click)="rename()">Rename</button>
              }
            </div>
          </div>
          <!-- What is left printed under the ID is what is TRUE of this picture
               right now — a file that is gone, and what is waiting for it. How a
               rename works is a rule about the app, and it lives in the field's
               tooltip; how many pictures name this one is a count, and it lives
               on the corner of the preview with the other counts. -->
          @if (!isNew() && !exists()) {
            <div class="orphan">
              @if (prompt()) {
                Nothing is drawn at this path yet — the record of a picture waiting for
                its generator. "Regenerate" puts the file there.
              } @else {
                This file is gone: what is left is the record of the picture. Renaming
                moves the record — point it at a file that is already there and the
                record attaches to it, which is how a description comes back to a
                picture renamed outside the app.
              }
            </div>
          }
        </div>
        <div class="dialog-actions">
          @if (!isNew()) {
            <!-- ONE removal, armed by a second click: the file and the record of
                 this picture go together, and every line that shows it loses that
                 picture. There is no half of it left to press afterwards. -->
            <button
              class="btn danger"
              data-testid="picture-delete"
              [class.armed]="armed()"
              title="Delete this picture: its file and what the app knows about it, and it disappears from the chat lines that show it (click again to confirm)"
              (click)="removePicture()"
            >
              {{ armed() ? 'Click again to delete' : 'Delete' }}
            </button>
          }
          <span class="spacer"></span>
          <button
            class="btn primary"
            data-testid="picture-save"
            [disabled]="saving() || drawing()"
            (click)="save()"
          >
            {{ saving() ? 'Saving…' : isNew() ? 'Create' : 'Save' }}
          </button>
        </div>
      }
    </div>
  `,
  styleUrl: './picture-dialog.scss',
})
export class PictureDialog implements OnInit {
  private api = inject(ApiService);
  private chatStore = inject(ChatStore);
  private imageStore = inject(ImageStore);
  private library = inject(PictureLibraryStore);
  private ui = inject(UiStore);

  // What this dialog was opened for, fixed when it is created: the component is
  // built per opening (the shell wraps it in an @if), so the target never changes
  // under it — except when a NEW picture is created and the dialog goes on
  // editing the picture it just made.
  private target!: PictureEditTarget;
  // The id of the picture being edited ('' for a new one, which has no path
  // until it is created). A signal, because creating and renaming both move it.
  readonly currentId = signal('');
  // The card being edited (a message target; null — it disappeared).
  readonly message = signal<ChatMessage | null>(null);
  // Why the dialog has nothing to edit (the line is gone, the picture vanished).
  readonly missing = signal('');
  // The kind of the target, read out of `target` when the dialog was created and
  // moved only by Create (a new picture becomes a picture of the folder). A
  // signal rather than a computed of `target`, because `target` is a plain field
  // the dialog itself re-points there.
  private readonly targetKind = signal<'message' | 'library' | 'new'>('new');

  readonly kind = signal<'generated' | 'file'>('generated');
  readonly prompt = signal('');
  readonly description = signal('');
  // The shape this picture is drawn in — its own, picked by "Prompt and
  // references" and correctable here; a redraw reuses it.
  readonly orientation = signal<ComfyUiOrientation>('square');
  readonly orientations = ORIENTATIONS;
  // The pictures the prompt names in order ("the first one is <image1>
  // …"). They belong to the prompt: saving one without the rest would redraw
  // something else, so "Prompt and references" fills them, the user edits them
  // here, and Save writes them back with the prompt.
  readonly refs = signal<string[]>([]);
  // What the picture said when the dialog opened — Save compares against it, so a
  // dialog nobody touched does not rewrite this field.
  private initialRefs: string[] = [];
  // The catalog of the data folder, read by this dialog for the usage counts of
  // the picture it holds (the browser's own table is empty until the browser was
  // opened, and this dialog is just as often opened from a chat line).
  readonly catalog = signal<Picture[]>([]);
  // A file picked from disk is kept as its data URL until the save.
  readonly pickedData = signal('');
  readonly pickedName = signal('');
  // The path of the picture: the ID field of a picture that exists (its Rename
  // action) or the destination of a new one.
  readonly idField = signal('');
  // A reference file from disk is uploaded before it joins the set (it needs an
  // id of the data folder to be named by a prompt), so the button says so.
  readonly refBusy = signal(false);
  // Which LLM helper is running (the buttons say what they are) and the draw in
  // flight (the generator call of this dialog waits).
  readonly busy = signal<'describeChat' | 'describeImage' | 'prompt' | 'tune' | null>(null);
  readonly saving = signal(false);
  readonly drawing = signal(false);
  // Bumped when the file under the picture changed (a draw, a new file), so the
  // preview is read again instead of showing the cached bytes of the same path.
  private readonly revision = signal(0);

  readonly isMessage = computed(() => this.targetKind() === 'message');
  readonly isLibrary = computed(() => this.targetKind() === 'library');
  readonly isNew = computed(() => this.targetKind() === 'new');

  ngOnInit(): void {
    const target = this.imageStore.pictureEdit();
    this.target = target ?? { kind: 'new' };
    this.targetKind.set(this.target.kind);
    if (this.target.kind === 'message') {
      const msg = this.chatStore.chat()?.messages.find((m) => m.id === this.targetMessageId()) ?? null;
      this.message.set(msg);
      if (!msg) {
        this.missing.set('The message is gone.');
        return;
      }
      // The dialog edits ONE picture of a line, and what it can say about it is
      // that picture's row of the images table — the line may show several, so
      // `pictures` keyed by id is the only place their facts are kept apart.
      const facts = msg.pictures?.[this.targetImage()];
      this.kind.set(PictureDialog.kindOf(facts?.generation));
      this.prompt.set(facts?.generation?.prompt ?? '');
      this.orientation.set(facts?.generation?.orientation ?? 'square');
      this.refs.set(facts?.generation?.refs ?? []);
      this.initialRefs = [...this.refs()];
      this.description.set(facts?.description ?? '');
      this.currentId.set(this.targetImage());
      this.idField.set(this.targetImage());
    } else if (this.target.kind === 'library') {
      this.currentId.set(this.target.id);
      const row = this.library.find(this.target.id);
      if (!row) {
        this.missing.set('This picture is no longer in the data folder.');
        return;
      }
      this.kind.set(PictureDialog.kindOf(row));
      this.prompt.set(row.prompt ?? '');
      this.orientation.set(row.orientation ?? 'square');
      this.refs.set(row.refs ?? []);
      this.initialRefs = [...this.refs()];
      this.description.set(row.description ?? '');
      this.idField.set(row.id);
    }
    // A new picture starts empty: the user names where it goes and says what it
    // is — a file, a prompt, or both.
    this.readCatalog();
  }

  // What makes a picture "generated" is its row claiming a generation at all: a
  // prompt, or a source that is not a plain upload. The same rule for a line's
  // picture and for a picture of the folder — the kind is a fact of the row, not
  // of the screen it was opened from.
  private static kindOf(generation?: { prompt?: string; source?: string } | null): 'generated' | 'file' {
    const drawn =
      !!generation &&
      (generation.prompt !== undefined ||
        (generation.source !== undefined && generation.source !== 'upload'));
    return drawn ? 'generated' : 'file';
  }

  private targetMessageId(): string {
    return this.target.kind === 'message' ? this.target.messageId : '';
  }
  private targetImage(): string {
    return this.target.kind === 'message' ? this.target.image : '';
  }

  // The catalog of the data folder, for the usage counts of this picture. Re-read
  // after a picture was filed from disk or created, so the new one is in it like
  // any other.
  private readCatalog(): void {
    this.api
      .listPictures()
      .then((res) => this.catalog.set(res.pictures))
      .catch((e) => this.ui.error.set(String((e as Error).message)));
  }

  // The row of THIS picture as the server last described it. Read from the
  // catalog this dialog fetched itself rather than from the browser's store: that
  // table is empty until the browser was opened, and this dialog is just as often
  // opened by the ✎ of a chat line, where nobody ever opened it. The browser's
  // row is the fallback — it is the fresher of the two when the browser IS open
  // (it follows every refresh that store does).
  readonly pictureRow = computed<Picture | null>(() => {
    const id = this.currentId();
    if (!id) return null;
    return this.catalog().find((p) => p.id === id) ?? this.library.find(id);
  });

  // The file this dialog's picture is now addressed by ("" for a new one, which
  // has no path until it is created).
  private pictureId(): string {
    return this.currentId();
  }

  // Does this picture have a file under it? A record with a prompt and none is a
  // picture waiting to be drawn, and the dialog says so rather than showing a
  // broken image. While the catalog has not read the picture yet the answer stays
  // "yes" — a dialog must not flash "the file is gone" over a picture that is.
  exists(): boolean {
    const row = this.pictureRow();
    return row ? row.exists : true;
  }

  // What the preview shows: the file picked from disk, or the picture's own file.
  previewUrl(): string {
    const picked = this.pickedData();
    if (picked) return picked;
    if (this.isNew()) return '';
    const id = this.pictureId();
    return id && this.exists() ? this.media(id) : '';
  }

  // The media URL of a picture, with the dialog's own revision in it: a draw
  // writes NEW bytes at the SAME path, and without the extra parameter the
  // browser would happily show the picture it already has.
  private media(id: string): string {
    const base = this.api.mediaUrl(id);
    return `${base}${base.includes('?') ? '&' : '?'}rev=${this.revision()}`;
  }

  // The prompt block is the picture's way to be drawn and redrawn, and only a
  // picture that says it IS drawn has one. A picture declared "just a file" has
  // nothing to be redrawn from — its row loses the whole generation block, because
  // a prompt left behind would come back on the next read.
  showsPrompt(): boolean {
    return this.kind() === 'generated';
  }

  // The chat the helpers talk to: the open one. "From the chat" plans the NEXT
  // picture of a conversation and "Describe the picture" runs on that chat's
  // vision model, so both need a chat — whichever picture this dialog holds.
  canUseChat(): boolean {
    return !!this.chatStore.chat();
  }

  canDescribe(): boolean {
    return this.canUseChat() && !!this.previewUrl();
  }

  // The picture can be drawn again when it is a drawn kind, has a prompt and has
  // a place to write to (a new one has no path until it is created).
  canDraw(): boolean {
    return !this.isNew() && this.kind() === 'generated' && this.prompt().trim() !== '';
  }

  setKind(kind: 'generated' | 'file'): void {
    this.kind.set(kind);
    // A file picked for "from a file" is not what a generated picture is about;
    // keeping it would leave the preview showing bytes the save will not write.
    if (kind === 'generated') this.clearPick();
  }
  setPrompt(e: Event): void {
    this.prompt.set((e.target as HTMLTextAreaElement).value);
  }
  setOrientation(e: Event): void {
    const v = (e.target as HTMLSelectElement).value;
    if (v === 'square' || v === 'portrait' || v === 'landscape') this.orientation.set(v);
  }
  setDescription(e: Event): void {
    this.description.set((e.target as HTMLTextAreaElement).value);
  }
  setIdField(e: Event): void {
    this.idField.set((e.target as HTMLInputElement).value);
  }
  thumb(id: string): string {
    return this.api.mediaUrl(id);
  }

  // A file from disk: kept as a data URL (the preview and the describe button
  // work on it) and written on Save — into the folder of the line for a picture a
  // chat shows, at the picture's own path for a picture of the data folder.
  onPickFile(e: Event): void {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      this.pickedData.set(String(reader.result));
      this.pickedName.set(file.name);
    };
    reader.onerror = () => this.ui.error.set('Could not read the file');
    reader.readAsDataURL(file);
  }
  clearPick(): void {
    this.pickedData.set('');
    this.pickedName.set('');
  }

  baseName(id: string): string {
    return id.slice(id.lastIndexOf('/') + 1);
  }

  // The reference set, edited by hand. Taking a picture out of it says only that
  // THIS prompt no longer draws from it — the file stays, and so does every
  // other picture that names it.
  removeRef(index: number): void {
    this.refs.update((list) => list.filter((_, i) => i !== index));
  }

  // A reference from disk. A prompt can only name a picture that has an id, so
  // the bytes are filed into this conversation's folder first (the server hands
  // back the id of an identical picture the app already owns rather than writing
  // a copy) and the id the answer carries joins the set. The picture is not
  // shown in any line — it is an ingredient, which is why it lives with the
  // conversation rather than with a person.
  addRefFromFile(e: Event): void {
    const chat = this.chatStore.chat();
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!chat || !file || this.refBusy()) return;
    this.refBusy.set(true);
    const reader = new FileReader();
    reader.onload = () => {
      this.api
        .importPicture(chat.id, String(reader.result), file.name)
        .then((res) => {
          if (!this.refs().includes(res.id)) this.refs.update((list) => [...list, res.id]);
          this.readCatalog();
        })
        .catch((err) => this.ui.error.set(String((err as Error).message)))
        .finally(() => this.refBusy.set(false));
    };
    reader.onerror = () => {
      this.refBusy.set(false);
      this.ui.error.set('Could not read the file');
    };
    reader.readAsDataURL(file);
  }

  // "From the chat": the model reads the conversation and says what the next
  // picture should show — the idea, in the language the picture descriptions are
  // written in, not a drawing prompt. The card being edited is left out of what
  // the model reads; what it writes lands in the Description field and waits for
  // the user, who may rewrite it before asking for the prompt.
  descriptionFromChat(): void {
    const chat = this.chatStore.chat();
    if (!chat) return;
    this.busy.set('describeChat');
    this.api
      .describePictureFromChat(chat.id, this.isMessage() ? this.targetMessageId() : undefined)
      .then((res) => this.description.set(res.description))
      .catch((e) => this.ui.error.set(String((e as Error).message)))
      .finally(() => this.busy.set(null));
  }

  // "Prompt and references": the description becomes the generator's prompt AND
  // the pictures it is drawn from — the two are one thing, because the prompt
  // says what each of those images is for, so saving one without the other would
  // redraw something else. The description may name the people of the story; the
  // answer never does, it binds them to their own pictures instead.
  promptFromDescription(): void {
    const chat = this.chatStore.chat();
    const text = this.description().trim();
    if (!chat || !text) return;
    this.busy.set('prompt');
    this.api
      .composePromptFromDescription(chat.id, text, this.isMessage() ? this.targetMessageId() : undefined)
      .then((res) => {
        this.prompt.set(res.prompt);
        this.refs.set(res.refs ?? []);
        if (res.orientation) this.orientation.set(res.orientation);
      })
      .catch((e) => this.ui.error.set(String((e as Error).message)))
      .finally(() => this.busy.set(null));
  }

  // "Make it English": translate the typed prompt and shape it for the generator.
  makeEnglish(): void {
    const chat = this.chatStore.chat();
    const text = this.prompt().trim();
    if (!chat || !text) return;
    this.busy.set('tune');
    this.api
      .tunePicturePrompt(chat.id, text)
      .then((res) => this.prompt.set(res.prompt))
      .catch((e) => this.ui.error.set(String((e as Error).message)))
      .finally(() => this.busy.set(null));
  }

  // "Describe the picture": the chat's vision model looks at what the preview is
  // showing — the file picked from disk if there is one, the picture's own file
  // otherwise — and writes what is on it into the Description field.
  describe(): void {
    const chat = this.chatStore.chat();
    if (!chat) return;
    const data = this.pickedData();
    const image = data || !this.exists() ? '' : this.pictureId();
    if (!data && !image) {
      this.ui.error.set('Choose a picture first');
      return;
    }
    this.busy.set('describeImage');
    this.api
      .describePicture(chat.id, data ? { data } : { image })
      .then((res) => this.description.set(res.description))
      .catch((e) => this.ui.error.set(String((e as Error).message)))
      .finally(() => this.busy.set(null));
  }

  // How many pictures name this one in their reference set — the server counts
  // them on every read; the dialog only says the number, on the corner of the
  // preview, and it is what tells the user whether a rename has followers.
  usedBy(): number {
    return this.pictureRow()?.referencedBy ?? 0;
  }

  // How many chat LINES show this picture — the other half of "is it used at
  // all": a picture the generator was never told to look at can still be the one
  // the conversation keeps showing.
  shownIn(): number {
    return this.pictureRow()?.shownIn ?? 0;
  }

  // A count as a number and a short word: the corner of a picture is not a place
  // for a sentence, and the hover hint says what the number counts.
  countLabel(count: number, one: string, many: string): string {
    return `${count} ${count === 1 ? one : many}`;
  }

  // What the ID field means here — a tooltip, not a paragraph under the field:
  // it is a rule about how the app moves a file, and the dialog's room belongs to
  // the picture and its words.
  idHint(): string {
    return this.isNew()
      ? "The folder must already be one of the app's picture folders — a character's, a persona's, a chat's — and the name must be free. Pick a file for it, or leave the file away and let the prompt draw it."
      : 'Renaming moves the file — the chat lines and the reference lists that name it follow the new path. It never overwrites a picture and never creates a folder, so the new name must be free and its folder must already exist.';
  }

  idChanged(): boolean {
    const current = this.pictureId();
    return !!current && this.idField().trim() !== '' && this.idField().trim() !== current;
  }

  save(): void {
    if (this.isNew()) {
      this.create();
      return;
    }
    if (this.isLibrary()) this.saveLibraryPicture();
    else this.saveMessagePicture();
  }

  // The picture of a line: what the dialog changed goes to the chat (a file
  // picked from disk first becomes a picture of the app's folders and takes this
  // picture's place in the line — see ImageStore.savePictureEdit).
  private saveMessagePicture(): void {
    const target = this.imageStore.pictureEdit();
    if (target?.kind !== 'message') return;
    this.saving.set(true);
    void this.imageStore
      .savePictureEdit(target.messageId, target.image, {
        kind: this.kind(),
        description: this.description(),
        prompt: this.prompt(),
        orientation: this.orientation(),
        data: this.kind() === 'file' ? this.pickedData() || undefined : undefined,
        // The references travel only when the dialog actually changed them — a
        // patch that repeats what the picture says would rewrite the row for
        // nothing (and an empty list IS an edit: it clears them).
        refs: sameList(this.refs(), this.initialRefs) ? undefined : this.refs(),
      })
      .then((ok) => {
        this.saving.set(false);
        if (ok) this.imageStore.closePictureEdit();
      });
  }

  // The picture of the data folder: a file the user picked is written AT the
  // picture's own id first (the id does not move, so nothing that points at the
  // picture has to follow), then the row is written where it lives. The dialog
  // stays open — the user may want to draw it next.
  private saveLibraryPicture(): void {
    const id = this.pictureId();
    const data = this.kind() === 'file' ? this.pickedData() : '';
    this.saving.set(true);
    void (data ? this.library.replacePictureFile(id, data) : Promise.resolve(null))
      .then((file) => {
        // the file is what the user came here for; without it the save wrote half
        // of what the dialog showed, and the banner already says why
        if (data && !file) return null;
        return this.library.savePicture(id, {
          description: this.description(),
          prompt: this.prompt(),
          refs: this.refs(),
          orientation: this.orientation(),
          kind: this.kind(),
        });
      })
      .then((picture) => {
        this.saving.set(false);
        if (!picture) return;
        this.clearPick();
        // Both the browser's store and this dialog's own copy of the catalog have
        // to be told: the preview asks `exists()` of the row it holds, and a file
        // the save just wrote (a record that had none) would otherwise stay
        // "no longer in the data folder" until the dialog was reopened.
        this.readCatalog();
        this.revision.update((n) => n + 1);
      });
  }

  // A new picture: created at the path the user wrote, with the file he picked
  // (if any) and the words he gave it. The dialog does not close — it goes on
  // editing the picture it just made, which is what makes "Create, then draw it"
  // one continuous action instead of two dialogs.
  private create(): void {
    const id = this.idField().trim();
    if (!id) {
      this.ui.error.set('Say where the picture should live — a path inside one of the data folders');
      return;
    }
    const generated = this.kind() === 'generated';
    this.saving.set(true);
    void this.library
      .createPicture({
        id,
        ...(this.pickedData() ? { data: this.pickedData() } : {}),
        description: this.description(),
        ...(generated ? { prompt: this.prompt(), refs: this.refs(), orientation: this.orientation() } : {}),
      })
      .then((picture) => {
        this.saving.set(false);
        if (!picture) return;
        this.clearPick();
        // From now on this is an ordinary picture of the folder: the ID field
        // has its Rename, the actions have their Delete, and the kind pick can
        // switch it between drawn and a file.
        this.moveTo(picture.id);
        this.readCatalog();
      });
  }

  // Renaming moves the file, not the words: the fields keep what is typed (an
  // unsaved caption stays unsaved over the rename) and the dialog follows the new
  // id — including the target, which for a picture of a line names the id the
  // server has just repointed every line to.
  rename(): void {
    const id = this.pictureId();
    void this.library.renamePicture(id, this.idField().trim()).then((picture) => {
      if (!picture) return;
      this.moveTo(picture.id);
      this.readCatalog();
    });
  }

  // Points the dialog and the store's target at another id of the same picture.
  private moveTo(newId: string): void {
    if (this.target.kind === 'message') {
      this.target = { kind: 'message', messageId: this.target.messageId, image: newId };
    } else {
      this.target = { kind: 'library', id: newId };
    }
    this.targetKind.set(this.target.kind);
    this.imageStore.pictureEdit.set(this.target);
    this.currentId.set(newId);
    this.idField.set(newId);
    this.revision.update((n) => n + 1);
  }

  // "Regenerate": the prompt the dialog is holding — not the one the row still
  // holds, because the user may have just rewritten it. A picture of a line goes
  // through the chat (the card gets its pending placeholder and the polling turns
  // it into the new picture); a picture of the folder is drawn by the library,
  // which waits for the generator and says why a draw did not happen.
  regenerate(): void {
    const prompt = this.prompt().trim();
    if (!prompt) return;
    if (this.isMessage()) {
      const target = this.imageStore.pictureEdit();
      if (target?.kind !== 'message') return;
      void this.imageStore.regenerateImage(target.messageId, target.image, prompt).then(() => {
        // The file at this id was rewritten, and this dialog's own copy of the
        // catalog is what answers whether the picture HAS one — so it is re-read
        // with the cache-busting revision, or the preview keeps showing the state
        // the picture was in before the run.
        this.readCatalog();
        this.revision.update((n) => n + 1);
      });
      return;
    }
    const id = this.pictureId();
    this.drawing.set(true);
    void this.library.regeneratePicture(id, prompt).then((picture) => {
      this.drawing.set(false);
      if (!picture) return;
      // The record of a picture that arrived before its pixels said "no file"; the
      // run wrote one, so the preview has to be told — the browser's store knows,
      // this dialog's snapshot does not.
      this.readCatalog();
      this.revision.update((n) => n + 1);
    });
  }

  // The two-click confirm of the one thing here that cannot be undone.
  private readonly armed = signal(false);
  private armTimer: ReturnType<typeof setTimeout> | null = null;

  private disarm(): void {
    if (this.armTimer) {
      clearTimeout(this.armTimer);
      this.armTimer = null;
    }
    this.armed.set(false);
  }

  // Deletes the picture: its file and its record go together, and every line of
  // every chat that shows it loses that picture. With both gone there is nothing
  // left to edit, so the dialog closes.
  removePicture(): void {
    if (!this.armed()) {
      this.armed.set(true);
      if (this.armTimer) clearTimeout(this.armTimer);
      this.armTimer = setTimeout(() => {
        this.armTimer = null;
        this.armed.set(false);
      }, 2000);
      return;
    }
    this.disarm();
    const id = this.pictureId();
    void this.library.deletePicture(id).then((gone) => {
      if (gone && this.pictureId() === id) this.imageStore.closePictureEdit();
    });
  }

  ngOnDestroy(): void {
    if (this.armTimer) {
      clearTimeout(this.armTimer);
      this.armTimer = null;
    }
  }
}
