import { Injectable, inject, signal } from '@angular/core';
import { ApiService, ComfyUiOrientation, Picture } from './api';
import { ChatStore } from './chat-store';
import { UiStore } from './ui-store';

// The picture browser: every picture of the data folder with what the images
// table says about it, wherever it came from — a chat card, a character's photo,
// a file dropped into a folder. It is the one place a picture is edited outside a
// conversation, and the reason the table can be the only source: an edit here is
// the edit a chat card shows.
//
// The store holds the catalog and the calls that change it; the grid and the
// editor of one picture are components (the editor is the SAME dialog a chat row
// opens — see PictureDialog, which is told which picture it means by
// ImageStore.pictureEdit).
@Injectable({ providedIn: 'root' })
export class PictureLibraryStore {
  private readonly api = inject(ApiService);
  private readonly chatStore = inject(ChatStore);
  private readonly ui = inject(UiStore);

  readonly open = signal(false);
  readonly pictures = signal<Picture[]>([]);
  readonly loading = signal(false);

  openLibrary(): void {
    this.open.set(true);
    this.refresh();
  }

  close(): void {
    this.open.set(false);
  }

  // The row of one picture as the catalog currently holds it (the editor reads
  // its fields from here; a picture the catalog has not seen gives null).
  find(id: string): Picture | null {
    return this.pictures().find((p) => p.id === id) ?? null;
  }

  // Re-reads the catalog. The editor of one picture is not tied to a selection,
  // so nothing has to be kept across the read — a rename, a create and a draw all
  // change what the folder holds, and the grid simply shows the new list.
  refresh(): void {
    this.loading.set(true);
    this.api
      .listPictures()
      .then((res) => this.pictures.set(res.pictures))
      .catch((e) => this.ui.error.set(String((e as Error).message)))
      .finally(() => this.loading.set(false));
  }

  // Writes the description / prompt / references / shape of one picture. The row
  // IS the card, so the chat that shows this picture is re-read after the save —
  // the caption changes under the user without a reload. The answer is the row as
  // the server now holds it (null when the save failed and the banner says why),
  // which is what the editor takes as its clean state.
  savePicture(
    id: string,
    patch: {
      description: string;
      prompt: string;
      refs: string[];
      orientation?: ComfyUiOrientation;
      kind?: 'generated' | 'file';
    },
  ): Promise<Picture | null> {
    if (!id) return Promise.resolve(null);
    return this.api
      .editPicture(id, patch)
      .then((res) => {
        this.replace(res.picture);
        this.refreshCurrentChat();
        return res.picture;
      })
      .catch((e) => {
        this.ui.error.set(String((e as Error).message));
        return null;
      });
  }

  // Brings a picture into the data folder. The answer is the new row, and the
  // dialog that created the picture goes on editing it (its Cancel is over — the
  // picture exists now), so the caller gets the row back.
  createPicture(body: {
    id: string;
    data?: string;
    description?: string;
    prompt?: string;
    refs?: string[];
    orientation?: ComfyUiOrientation;
  }): Promise<Picture | null> {
    return this.api
      .createPicture(body)
      .then((res) => {
        this.refresh();
        this.refreshCurrentChat();
        return res.picture;
      })
      .catch((e) => {
        this.ui.error.set(String((e as Error).message));
        return null;
      });
  }

  // Draws one picture again from the prompt the editor is holding. The call waits
  // for the generator, so the dialog can say "Drawing…" and show the reason when
  // the draw did not happen; the catalog is read again either way, because the
  // file under the picture changed (or did not, which is the other answer).
  regeneratePicture(id: string, prompt: string): Promise<Picture | null> {
    if (!id) return Promise.resolve(null);
    return this.api
      .regeneratePicture(id, prompt)
      .then((res) => {
        this.replace(res.picture);
        this.refresh();
        this.refreshCurrentChat();
        return res.picture;
      })
      .catch((e) => {
        this.ui.error.set(String((e as Error).message));
        this.refresh();
        return null;
      });
  }

  // Renames a picture: a file move on the server, with the chat cards and the
  // stored reference lists following the new path — which is why the catalog is
  // re-read rather than patched (every neighbouring id may have changed shape and
  // the renamed picture is a new id). A record whose file is gone renames too: it
  // moves the record, or attaches it to a file that already lives at the new id.
  // The answer is the moved picture (null when nothing was asked or the server
  // refused it — the refusal is the banner).
  renamePicture(id: string, newId: string): Promise<Picture | null> {
    if (!id || !newId.trim() || newId === id) return Promise.resolve(null);
    return this.api
      .renamePicture(id, newId.trim())
      .then((res) => {
        this.refresh();
        this.refreshCurrentChat();
        return res.picture;
      })
      .catch((e) => {
        this.ui.error.set(String((e as Error).message));
        return null;
      });
  }

  // Deletes a picture — its file and its record together, with every chat line
  // that shows it losing that picture. The answer says whether the picture is
  // really gone, which is what tells the dialog holding it that it has nothing
  // left to edit.
  deletePicture(id: string): Promise<boolean> {
    if (!id) return Promise.resolve(false);
    return this.api
      .deletePicture(id)
      .then(() => {
        this.refresh();
        this.refreshCurrentChat();
        return true;
      })
      .catch((e) => {
        this.ui.error.set(String((e as Error).message));
        return false;
      });
  }

  // Puts another file under an existing picture (the "From a file" switch of the
  // editor): the id stays, so the cards and the reference lists that name it need
  // nothing, and the words of the row stay with the picture.
  replacePictureFile(id: string, data: string): Promise<Picture | null> {
    if (!id || !data) return Promise.resolve(null);
    return this.api
      .replacePictureFile(id, data)
      .then((res) => {
        this.replace(res.picture);
        this.refresh();
        this.refreshCurrentChat();
        return res.picture;
      })
      .catch((e) => {
        this.ui.error.set(String((e as Error).message));
        return null;
      });
  }

  private replace(picture: Picture): void {
    this.pictures.update((list) => {
      const index = list.findIndex((p) => p.id === picture.id);
      if (index < 0) return [...list, picture];
      const next = [...list];
      next[index] = picture;
      return next;
    });
  }

  // A card of the current chat may be the picture that was just edited: the
  // table is where it reads its caption from, so a re-read is all it takes.
  private refreshCurrentChat(): void {
    const id = this.chatStore.chat()?.id;
    if (!id) return;
    this.api
      .getChat(id)
      .then((chat) => {
        if (this.chatStore.chat()?.id === id) this.chatStore.applyChat(chat);
      })
      .catch(() => undefined);
  }
}
