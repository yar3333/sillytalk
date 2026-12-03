import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService, ChatMessage, ComfyUiOrientation, Picture } from '../../services/api';
import { ChatStore } from '../../services/chat-store';
import { ImageStore, PictureEditTarget } from '../../services/image-store';
import { PictureLibraryStore } from '../../services/picture-library-store';
import { UiStore } from '../../services/ui-store';

// The picture editor — one dialog for everything ONE picture says about itself,
// whichever way it was reached: the ✎ of a line of a chat, a tile of the picture
// browser, or the browser's "+ Add picture". ImageStore.pictureEdit says WHICH
// picture it means (see PictureEditTarget), and the dialog is a thin view over the
// stores: a picture of a line is saved through the chat, a picture of the data
// folder through the images table, a new one is created there.
//
// A picture is one of two things:
//   "generated" — a picture drawn by the app: the prompt it is redrawn from
//                 (with two LLM helpers: turn the description into a prompt plus
//                 the reference set, or translate + tune the typed text);
//   "from a file" — a picture of the data folder (picked by its id from the
//                 catalog) or a file from disk; it has no prompt.
// A NEW picture is asked for both at once — the file may come with it, and the
// prompt may arrive before the pixels do (a record with a prompt and no file is a
// picture the user means to draw, and Regenerate is what draws it).
//
// Both kinds carry a description (what is on the picture), written by the user or
// by one of two model calls: from the conversation, or from the picture itself.
// The two fields are the two stages a picture is planned in and they read in that
// order — the description first, because it is the idea the user corrects, and the
// prompt below it, because that is what the generator is handed.
//
// Under the prompt sits the reference set that prompt names, and it is edited
// here like the two fields are: the model picks it, but a pick is not always the
// set the user wants — a face that came out wrong is taken out, another picture
// (one of the data folder, or a file of the disk the app files first) goes in.
// An edit of the set is an edit of what the prompt says, so it saves with it.
//
// The dialog EDITS the picture and, on its own button, DRAWS it again from the
// prompt it holds. Saving never generates: the two are separate clicks, because a
// user fixes a caption far more often than he re-runs a minute of GPU work.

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
        <div class="dialog-hint">
          {{ missing() }}
          <div class="dialog-actions">
            <span class="spacer"></span>
            <button class="btn" data-testid="picture-cancel" (click)="cancel()">Close</button>
          </div>
        </div>
      } @else {
        <!-- Two columns when the window has room for them (a landscape monitor —
             see .modal-picture): the picture here, everything that edits it in
             .fields-col beside it. A narrow window cannot fit both minimums and
             wraps them under each other, which is the stack this dialog has
             always been. The actions bar stays OUT of both, a direct child of the
             body, so Save/Cancel keep spanning the whole dialog. -->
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
          } @else if (isLibrary() && !exists()) {
            <div class="preview preview-gone">This file is no longer in the data folder.</div>
          } @else if (isNew()) {
            <div class="preview preview-gone">
              Nothing here yet — pick a file, or write the prompt and let the generator draw it.
            </div>
          }
          @if (pickedName()) {
            <div class="dialog-hint">From disk: {{ pickedName() }}</div>
          }
        </div>
        <div class="fields-col">
          @if (isMessage()) {
            <div class="kinds">
              <label class="kind" [class.on]="kind() === 'generated'">
                <input
                  type="radio"
                  name="picture-kind"
                  data-testid="picture-kind-generated"
                  [checked]="kind() === 'generated'"
                  (change)="setKind('generated')"
                />
                Generated
              </label>
              <label class="kind" [class.on]="kind() === 'file'">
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
          }

          <!-- The description comes first: it is what the picture says about itself
               (the caption under it, the sentence a model without vision is told
               about it) and the input of the prompt below — the generator never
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
              placeholder="What is on the picture (the caption under it)…"
              [value]="description()"
              (input)="setDescription($event)"
            ></textarea>
          </label>
          <div class="row-actions">
            @if (canUseChat() && !isLibrary()) {
              <button
                class="btn"
                data-testid="picture-description-from-chat"
                [disabled]="busy() !== null"
                (click)="descriptionFromChat()"
                title="Let the model say what the next picture of this conversation should show"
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
              title="The picture is redrawn from this prompt by the &quot;Draw it again&quot; button below (and by the ↻ of its card in a chat). A reference picture is named inside the prompt by a tag — &lt;image1&gt; is the first picture of the reference set below, &lt;image2&gt; the second — so a clause can say what it draws from which."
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
                 together with it.
                 Removing one drops it from THIS picture's set only — the file and
                 every other picture that names it are untouched. A picture of the
                 data folder is picked from the same catalog the "from a file" kind
                 shows; a file from disk is filed into this conversation's folder
                 first (the app reuses a picture it already holds byte for byte)
                 and only then joins the set, because a prompt can only name a
                 picture that really has an id. -->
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
                <select class="ref-add" data-testid="picture-ref-add" (change)="addRef($event)">
                  <option value="" [selected]="true">Add a picture of the data folder…</option>
                  @for (option of refOptions(); track option.id) {
                    <option [value]="option.id">{{ option.id }}</option>
                  }
                </select>
                <label class="btn file-pick" title="A picture from your disk, added to this conversation">
                  {{ refBusy() ? 'Adding…' : 'From disk…' }}
                  <input
                    type="file"
                    hidden
                    accept="image/*"
                    data-testid="picture-ref-file"
                    (change)="addRefFromFile($event)"
                  />
                </label>
              </div>
            </div>
          }

          @if (isMessage() && kind() === 'file') {
            <label
              class="field"
              [title]="
                catalogLoading()
                  ? 'Reading the pictures of the data folder…'
                  : 'The relative path is the id the card will carry. A file picked from disk is saved into the folder of this conversation — a copy of a picture you already have is reused, not duplicated.'
              "
            >
              <span>Picture</span>
              <select class="grow" data-testid="picture-id" (change)="setChosen($event)">
                <option value="" [selected]="chosenId() === ''">— a picture of the data folder —</option>
                @for (id of idOptions(); track id) {
                  <option [value]="id" [selected]="id === chosenId()">{{ id }}</option>
                }
              </select>
            </label>
            <div class="row-actions">
              <label class="btn file-pick" title="Pick a picture from your disk">
                Pick a file…
                <input type="file" hidden accept="image/*" data-testid="picture-file" (change)="onPickFile($event)" />
              </label>
              @if (pickedName()) {
                <button class="btn" (click)="clearPick()">Use the chosen picture</button>
              }
            </div>
          }

          <!-- The ID of a picture is the path of its file, so this field is not a
               label: for a picture that exists it is the Rename action (the file
               moves and every line that shows the picture follows it), for a new one
               it is where the picture is going to live. A rename never overwrites and
               never creates a folder; a new picture goes into a folder that is
               already one of ours. -->
          @if (isLibrary() || isNew()) {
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
                @if (isLibrary()) {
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
            @if (isLibrary() && !exists()) {
              <div class="orphan">
                @if (prompt()) {
                  Nothing is drawn at this path yet — the record of a picture waiting for its
                  generator. "Draw it again" puts the file there.
                } @else {
                  This file is gone: what is left is the record of the picture. Renaming moves
                  the record — point it at a file that is already there and the record attaches
                  to it, which is how a description comes back to a picture renamed outside the
                  app. "Forget record" drops it for good.
                }
              </div>
            }
          }

          @if (isNew()) {
            <div class="row-actions">
              <label class="btn file-pick" title="A file for the new picture (optional — the prompt can draw it instead)">
                {{ pickedName() ? 'Another file…' : 'A file for it…' }}
                <input type="file" hidden accept="image/*" data-testid="picture-file" (change)="onPickFile($event)" />
              </label>
              @if (pickedName()) {
                <button class="btn" (click)="clearPick()">Without a file</button>
              }
            </div>
          }
        </div>
        <div class="dialog-actions">
          @if (canDraw()) {
            <button
              class="btn draw"
              data-testid="picture-regenerate"
              [disabled]="busy() !== null || drawing() || saving()"
              title="Draw this picture again from the prompt above"
              (click)="regenerate()"
            >
              {{ drawing() ? 'Drawing…' : 'Draw it again' }}
            </button>
          }
          @if (isLibrary()) {
            @if (exists()) {
              <!-- The two halves of a removal, each armed by a second click: the
                   file goes and the words stay, or the record of a picture whose
                   file is already gone goes for good. -->
              <button
                class="btn danger"
                data-testid="picture-delete-file"
                [class.armed]="fileArmed()"
                title="Remove this file from disk. What the app knows about the picture — its description, prompt and references — stays (click again to confirm)"
                (click)="deleteFile()"
              >
                {{ fileArmed() ? 'Click again to delete' : 'Delete file' }}
              </button>
            } @else {
              <button
                class="btn danger"
                data-testid="picture-forget"
                [class.armed]="forgetArmed()"
                title="Drop this record for good — the file is already gone (click again to confirm)"
                (click)="forget()"
              >
                {{ forgetArmed() ? 'Click again to forget' : 'Forget record' }}
              </button>
            }
          }
          <span class="spacer"></span>
          <button class="btn" data-testid="picture-cancel" (click)="cancel()">
            {{ isNew() ? 'Cancel' : 'Close' }}
          </button>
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
  // The row of the picture, read from the browser's catalog — so it follows every
  // refresh the store does (a draw, a deleted file, a rename) without this dialog
  // having to remember to update it. The FIELDS are not read from it after the
  // dialog opened: what the user typed is not the row's to throw away.
  readonly row = computed<Picture | null>(() => {
    const id = this.currentId();
    return id ? this.library.find(id) : null;
  });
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
  // What the card said when the dialog opened — Save compares against it, so a
  // dialog nobody touched does not rewrite this field of the card.
  private initialRefs: string[] = [];
  // The pictures of the data folder (the "from a file" pick and the reference
  // pick) and the id chosen there; a file picked from disk is kept as its data
  // URL until the save.
  readonly catalog = signal<Picture[]>([]);
  readonly catalogLoading = signal(true);
  readonly chosenId = signal('');
  readonly pickedData = signal('');
  readonly pickedName = signal('');
  // The path of the picture: the ID field of a picture that exists (its Rename
  // action) or the destination of a new one.
  readonly idField = signal('');
  // A reference file from disk is uploaded before it joins the set (it needs an
  // id of the data folder to be named by a prompt), so the button says so.
  readonly refBusy = signal(false);
  // Which LLM helper is running (the buttons say what they are doing), the save
  // in flight and the draw in flight (the generator call of this dialog waits).
  readonly busy = signal<'describeChat' | 'describeImage' | 'prompt' | 'tune' | null>(null);
  readonly saving = signal(false);
  readonly drawing = signal(false);
  // Bumped when the file under the picture changed (a draw, a repoint), so the
  // preview is read again instead of showing the cached bytes of the same path.
  private readonly revision = signal(0);

  readonly isMessage = computed(() => this.targetKind() === 'message');
  readonly isLibrary = computed(() => this.targetKind() === 'library');
  readonly isNew = computed(() => this.targetKind() === 'new');

  // The options of the id pick: the catalog, with the card's own picture first
  // when it is not in it (a picture the walk did not reach, for instance).
  readonly idOptions = computed<string[]>(() => {
    const current = this.chosenId();
    const ids = this.catalog().map((p) => p.id);
    return current && !ids.includes(current) ? [current, ...ids] : ids;
  });

  // What may still be added to the reference set: the pictures whose file is
  // really there (a job cannot read an orphan row), never the picture's own
  // file, never one the set already names.
  readonly refOptions = computed<Picture[]>(() => {
    const taken = new Set(this.refs());
    const own = this.pictureId();
    return this.catalog().filter((p) => p.exists && p.id !== own && !taken.has(p.id));
  });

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
      const generation = facts?.generation;
      const generated =
        generation?.prompt !== undefined || (generation?.source !== undefined && generation.source !== 'upload');
      this.kind.set(generated ? 'generated' : 'file');
      this.prompt.set(generation?.prompt ?? '');
      this.orientation.set(generation?.orientation ?? 'square');
      this.refs.set(generation?.refs ?? []);
      this.initialRefs = [...this.refs()];
      this.description.set(facts?.description ?? '');
      this.chosenId.set(this.targetImage());
      this.currentId.set(this.targetImage());
      this.idField.set(this.targetImage());
    } else if (this.target.kind === 'library') {
      this.currentId.set(this.target.id);
      const row = this.library.find(this.target.id);
      if (!row) {
        this.missing.set('This picture is no longer in the data folder.');
        return;
      }
      this.kind.set(row.prompt !== undefined || (row.source !== undefined && row.source !== 'upload') ? 'generated' : 'file');
      this.prompt.set(row.prompt ?? '');
      this.orientation.set(row.orientation ?? 'square');
      this.refs.set(row.refs ?? []);
      this.description.set(row.description ?? '');
      this.idField.set(row.id);
    }
    // A new picture starts empty: the user names where it goes and says what it
    // is — a file, a prompt, or both.
    this.readCatalog();
  }

  private targetMessageId(): string {
    return this.target.kind === 'message' ? this.target.messageId : '';
  }
  private targetImage(): string {
    return this.target.kind === 'message' ? this.target.image : '';
  }

  // The catalog of the data folder, for both picks (the picture a "from a file"
  // card points at, the pictures the reference set may name). Re-read after a
  // picture was filed from disk, so a reference the user just added is in the
  // list like any other picture of the folder.
  private readCatalog(): void {
    this.api
      .listPictures()
      .then((res) => this.catalog.set(res.pictures))
      .catch((e) => this.ui.error.set(String((e as Error).message)))
      .finally(() => this.catalogLoading.set(false));
  }

  // The file this dialog's picture is now addressed by ("" for a new one, which
  // has no path until it is created).
  private pictureId(): string {
    return this.currentId();
  }

  // Does this picture have a file under it? A record with a prompt and none is a
  // picture waiting to be drawn, and the dialog says so rather than showing a
  // broken image.
  exists(): boolean {
    if (this.target.kind === 'library') return this.row()?.exists ?? false;
    return this.target.kind === 'message';
  }

  // What the preview shows: the picked file, the id chosen from the catalog, or
  // the picture's own file — whichever the current kind would save.
  previewUrl(): string {
    if (this.kind() === 'file') {
      const picked = this.pickedData();
      if (picked) return picked;
      const chosen = this.chosenId();
      if (chosen) return this.media(chosen);
    }
    if (this.isNew()) return this.pickedData();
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

  // The prompt block is the picture's way to be drawn and redrawn. A picture of
  // a line that says it is "just a file" has none; every other picture shows it,
  // including one the app planned on its own — its prompt is the planner's, but
  // it is still the sentence that would draw this picture, and the user is
  // allowed to disagree with it.
  showsPrompt(): boolean {
    if (this.isMessage()) return this.kind() === 'generated';
    return true;
  }

  // The chat the helpers talk to: the open one. "From the chat" plans the NEXT
  // picture of a conversation, so it belongs to a line of one (or to a picture
  // the user is adding while a chat is open) — never to a picture of the data
  // folder that no conversation owns.
  canUseChat(): boolean {
    return !!this.chatStore.chat();
  }

  canDescribe(): boolean {
    if (!this.canUseChat()) return false;
    // there has to be something to look at: the picked file or a real picture
    return !!this.previewUrl();
  }

  // The picture can be drawn again when it has a prompt and a place to write to.
  canDraw(): boolean {
    return !this.isNew() && this.prompt().trim() !== '';
  }

  setKind(kind: 'generated' | 'file'): void {
    this.kind.set(kind);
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
  setChosen(e: Event): void {
    this.chosenId.set((e.target as HTMLSelectElement).value);
  }
  setIdField(e: Event): void {
    this.idField.set((e.target as HTMLInputElement).value);
  }
  thumb(id: string): string {
    return this.api.mediaUrl(id);
  }

  // A file from disk: kept as a data URL (the preview and the describe button
  // work on it) and saved into the chat's folder on Save (the server reuses a
  // byte-identical picture already in the data folders instead of copying).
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

  addRef(e: Event): void {
    const select = e.target as HTMLSelectElement;
    const id = select.value;
    select.value = '';
    if (!id || this.refs().includes(id)) return;
    this.refs.update((list) => [...list, id]);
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

  // "From the chat" (the description field): the model reads the conversation and
  // says what the next picture should show — the idea, in the language the
  // picture descriptions are written in, not a drawing prompt. The card being
  // edited is left out of what the model reads; what it writes lands here and
  // waits for the user, who may rewrite it before asking for the prompt.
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

  // "Make it English": translate the typed prompt and shape it for the
  // generator.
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

  // "Describe the picture": the chat's model looks at the picture the current
  // kind would save and writes what is on it.
  describe(): void {
    const chat = this.chatStore.chat();
    if (!chat) return;
    const data = this.kind() === 'file' ? this.pickedData() : '';
    const image = data ? '' : this.kind() === 'file' ? this.chosenId() : this.pictureId();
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

  // The row of THIS picture as the server last described it. Read from the
  // catalog this dialog fetched itself rather than from `row()`: the browser's
  // table is empty until the browser was opened, and this dialog is just as often
  // opened by the ✎ of a chat line, where nobody ever opened it. `row()` stays
  // the fallback — it is the fresher of the two when the browser IS open (it
  // follows every refresh that store does), and after a rename it is the only one
  // that knows the new path at all.
  readonly pictureRow = computed<Picture | null>(() => {
    const id = this.currentId();
    if (!id) return null;
    return this.catalog().find((p) => p.id === id) ?? this.row();
  });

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
      ? "The folder must already be one of the app's picture folders — a character's, a persona's, a chat's — and the name must be free. Pick a file for it below, or leave the file away and let the prompt draw it."
      : 'Renaming moves the file — the chat cards and the reference lists that name it follow the new path. It never overwrites a picture and never creates a folder, so the new name must be free and its folder must already exist.';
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
    if (this.isLibrary()) {
      this.saveLibraryPicture();
      return;
    }
    this.saveMessagePicture();
  }

  // The picture of a line: what the dialog changed goes to the chat (a file
  // picked from disk first becomes a picture of the app's folders — see
  // ImageStore.savePictureEdit).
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
        imageId: this.chosenId(),
        data: this.pickedData() || undefined,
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

  // The picture of the data folder: the row is written where it lives, and the
  // dialog stays open — the user may want to draw it next. The answer is the row
  // as the server now holds it, which becomes the clean state of the form.
  private saveLibraryPicture(): void {
    const id = this.pictureId();
    this.saving.set(true);
    void this.library
      .savePicture(id, {
        description: this.description(),
        prompt: this.prompt(),
        refs: this.refs(),
        orientation: this.orientation(),
        kind: this.kind(),
      })
      .then(() => {
        this.saving.set(false);
        // the store replaced the row in its catalog, so `row()` followed it there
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
    this.saving.set(true);
    void this.library
      .createPicture({
        id,
        ...(this.pickedData() ? { data: this.pickedData() } : {}),
        description: this.description(),
        prompt: this.prompt(),
        refs: this.refs(),
        orientation: this.orientation(),
      })
      .then((picture) => {
        this.saving.set(false);
        if (!picture) return;
        this.clearPick();
        // From now on this is an ordinary picture of the folder: the ID field
        // gets its Rename, the actions get their two halves of a removal, and
        // Cancel is a Close.
        this.target = { kind: 'library', id: picture.id };
        this.targetKind.set('library');
        this.imageStore.pictureEdit.set(this.target);
        this.currentId.set(picture.id);
        this.idField.set(picture.id);
        this.revision.update((n) => n + 1);
        this.readCatalog();
      });
  }

  // Renaming moves the file, not the words: the fields keep what is typed (an
  // unsaved caption stays unsaved over the rename) and the dialog follows the new
  // id.
  rename(): void {
    const id = this.pictureId();
    void this.library.renamePicture(id, this.idField().trim()).then((picture) => {
      if (!picture) return;
      this.target = { kind: 'library', id: picture.id };
      this.targetKind.set('library');
      this.imageStore.pictureEdit.set(this.target);
      this.currentId.set(picture.id);
      this.idField.set(picture.id);
      this.revision.update((n) => n + 1);
      this.readCatalog();
    });
  }

  // "Draw it again": the prompt the dialog is holding — not the one the row still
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
        this.revision.update((n) => n + 1);
      });
      return;
    }
    const id = this.pictureId();
    this.drawing.set(true);
    void this.library.regeneratePicture(id, prompt).then((picture) => {
      this.drawing.set(false);
      if (picture) this.revision.update((n) => n + 1);
    });
  }

  // The two-click confirm of the two things here that cannot be undone: dropping
  // a record and removing a file. ONE arm at a time — arming the other button is
  // what a click on it means, and two armed buttons would leave the user
  // guessing which one a stray click fires.
  private readonly armed = signal<'record' | 'file' | null>(null);
  private armTimer: ReturnType<typeof setTimeout> | null = null;
  readonly forgetArmed = computed(() => this.armed() === 'record');
  readonly fileArmed = computed(() => this.armed() === 'file');

  private arm(what: 'record' | 'file'): void {
    this.armed.set(what);
    if (this.armTimer) clearTimeout(this.armTimer);
    this.armTimer = setTimeout(() => {
      this.armed.set(null);
      this.armTimer = null;
    }, 2000);
  }

  private disarm(): void {
    if (this.armTimer) {
      clearTimeout(this.armTimer);
      this.armTimer = null;
    }
    this.armed.set(null);
  }

  forget(): void {
    if (this.armed() !== 'record') {
      this.arm('record');
      return;
    }
    this.disarm();
    const id = this.pictureId();
    void this.library.forgetPicture(id).then((gone) => {
      // The record was the whole picture — with it gone there is nothing left to
      // edit, so the dialog closes instead of showing an empty editor.
      if (gone && this.pictureId() === id) this.imageStore.closePictureEdit();
    });
  }

  // Removes the FILE of this picture and keeps what the app knows about it: the
  // description, the prompt and the references stay in the table, so the words
  // outlive the file — they can be pointed at another picture later (Rename) or
  // dropped with "Forget record". The dialog stays open on the record that is
  // left; its button has become the other half of the removal.
  deleteFile(): void {
    if (this.armed() !== 'file') {
      this.arm('file');
      return;
    }
    this.disarm();
    this.library.deletePictureFile(this.pictureId());
    this.revision.update((n) => n + 1);
  }

  cancel(): void {
    this.disarm();
    this.imageStore.closePictureEdit();
  }

  ngOnDestroy(): void {
    if (this.armTimer) {
      clearTimeout(this.armTimer);
      this.armTimer = null;
    }
  }
}
