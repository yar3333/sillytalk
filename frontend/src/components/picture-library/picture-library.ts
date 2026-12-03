import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService, Picture } from '../../services/api';
import { ChatStore } from '../../services/chat-store';
import { ConfigStore } from '../../services/config-store';
import { ImageStore } from '../../services/image-store';
import { PictureLibraryStore } from '../../services/picture-library-store';
import { chatTitleOf } from '../../services/helpers';

// The picture browser: every picture of the data folder in one grid, each tile
// showing the file and what the images table says about it. The grid is the whole
// dialog — there is no editor pane here any more, because a picture is edited in
// the SAME dialog a chat row opens (the ✎ of a line and a click on a tile lead to
// one place; ImageStore.pictureEdit says which picture it means).
//
// The tiles are grouped by the folder their id names, with a rule between the
// groups: a picture of a character, of a persona, of a conversation or of
// nowhere-in-particular is a different thing, and the folder is the app's only
// statement of whose a picture is — so the grouping says what no field would.
//
// "+ Add picture" opens the same dialog for a picture that does not exist yet:
// the user names the path it should live at and gives it the words it can be
// drawn from.
@Component({
  selector: 'app-picture-library',
  imports: [FormsModule],
  template: `
    <div class="library" data-testid="picture-library">
      <div class="lib-tools">
        <input
          class="lib-filter"
          type="search"
          placeholder="Filter by id or description (words match all)"
          data-testid="picture-filter"
          [value]="filter()"
          (input)="setFilter($event)"
        />
        <select
          class="lib-sort"
          data-testid="picture-sort"
          [value]="sortBy()"
          (change)="setSortBy($event)"
        >
          <option value="newest">Newest first</option>
          <option value="id">By ID</option>
        </select>
        <button
          class="btn primary"
          data-testid="picture-add"
          title="Add a picture to the data folder"
          (click)="addPicture()"
        >
          + Add picture
        </button>
        <span class="lib-count">{{ store.pictures().length }} picture(s)</span>
      </div>

      <div class="lib-grid">
        @for (group of groups(); track group.key) {
          <section class="lib-group" data-testid="picture-group">
            <h3 class="group-head" [title]="group.key">
              <span class="group-title">{{ group.title }}</span>
              <!-- The folder itself, right of the name it belongs to. Every id
                 under this head starts with exactly this string, so the head says
                 what that prefix means AND where on disk the group is — the name
                 alone never tells you whether you are looking at a character's
                 pictures or a chat that happens to be named like one. -->
              <span class="group-key">{{ group.key }}</span>
              <span class="group-rule"></span>
              <span class="group-count">{{ group.pictures.length }}</span>
            </h3>
            <div class="lib-tiles">
              @for (p of group.pictures; track p.id) {
                <button
                  class="tile"
                  [class.gone]="!p.exists"
                  data-testid="picture-row"
                  [title]="p.id"
                  (click)="openPicture(p)"
                >
                  <span class="tile-shot">
                    @if (p.exists) {
                      <img class="tile-img" [src]="media(p.id)" [alt]="p.description || p.id" loading="lazy" />
                    } @else {
                      <span class="tile-img tile-gone">
                        {{ p.prompt ? 'nothing drawn yet' : '✕ the file is gone' }}
                      </span>
                    }
                    <!-- How much this picture is really used, written on its own
                         corner: the picture is what the eye goes to, and a count
                         under it is read only after the picture has already been
                         judged. Three numbers, because they are three different
                         questions — seen in a conversation, looked at by the
                         generator as somebody else's reference, and whether the
                         same bytes live at another path too. Only the ones that
                         are non-zero are printed: a fresh picture has nothing to
                         say here. The copies are here rather than under the tile
                         because the tile's text is the id and nothing else. -->
                    @if (p.shownIn || p.referencedBy || copiesFor(p)) {
                      <span class="tile-use" [title]="useTitle(p)">
                        @if (p.shownIn) {
                          <span class="use-shown">{{ countLabel(p.shownIn, 'chat', 'chats') }}</span>
                        }
                        @if (p.referencedBy) {
                          <span class="use-refs">{{ countLabel(p.referencedBy, 'ref', 'refs') }}</span>
                        }
                        @if (copiesFor(p)) {
                          <span class="use-copies" [title]="copiesTitle(p)">{{ copyLabel(copiesFor(p)) }}</span>
                        }
                      </span>
                    }
                  </span>
                  <!-- The name of the picture inside its folder — without the
                       folder and without the extension: the head above the group
                       already says which folder this is, and every id under it
                       starts with exactly that string, while the extension of a
                       picture says nothing the thumbnail does not. The description
                       and the prompt are what the dialog a click opens says, and
                       the WHOLE id — the path the editor's ID field writes and the
                       filter matches — stays in the tile's hover hint. -->
                  <span class="lib-id">{{ shortName(p.id, group.key) }}</span>
                </button>
              }
            </div>
          </section>
        } @empty {
          <div class="lib-empty" data-testid="picture-empty">
            @if (store.loading()) {
              Loading the pictures…
            } @else {
              No pictures match — a drawn or attached picture appears here, and "+ Add picture"
              brings one in yourself.
            }
          </div>
        }
      </div>
    </div>
  `,
  styleUrl: './picture-library.scss',
})
export class PictureLibraryComponent {
  readonly store = inject(PictureLibraryStore);
  private readonly api = inject(ApiService);
  private readonly chatStore = inject(ChatStore);
  private readonly configStore = inject(ConfigStore);
  private readonly imageStore = inject(ImageStore);

  readonly filter = signal('');
  // The order inside the groups: the server sends the pictures newest file first;
  // "By ID" sorts them by the path, which is what the id line and the filter
  // speak. The groups themselves follow the same rule — by their newest picture,
  // or by their name.
  readonly sortBy = signal<'newest' | 'id'>('newest');

  // Every space-separated word must be found — in the id or in the description —
  // for the picture to stay: "alice sunset" keeps the pictures of alice that say
  // sunset, not the ones matching either word. The id is matched too, so a word of
  // the path ("chats", a chat id, a file-name part) filters the grid.
  private filtered(): Picture[] {
    const words = this.filter().trim().toLowerCase().split(/\s+/).filter((w) => w.length > 0);
    let all = this.store.pictures();
    if (words.length > 0) {
      all = all.filter((p) => {
        const id = p.id.toLowerCase();
        const description = (p.description ?? '').toLowerCase();
        return words.every((word) => id.includes(word) || description.includes(word));
      });
    }
    if (this.sortBy() === 'id') {
      return [...all].sort((a, b) => a.id.localeCompare(b.id, 'en'));
    }
    return all;
  }

  // The pictures of one owner: the first two path segments say it (an id is a
  // path, and a path is the app's only statement of whose a picture is), so a
  // character's photos, a persona's own attachments and each conversation's
  // pictures fall into their own group without anything storing a group.
  readonly groups = computed(() => {
    const byOwner = new Map<string, Picture[]>();
    for (const p of this.filtered()) {
      const key = PictureLibraryComponent.ownerOf(p.id);
      const list = byOwner.get(key);
      if (list) list.push(p);
      else byOwner.set(key, [p]);
    }
    const groups = [...byOwner.entries()].map(([key, pictures]) => ({
      key,
      title: this.titleOf(key),
      pictures,
    }));
    if (this.sortBy() === 'id') {
      // By ID: the folders in alphabetical order and the pictures inside one
      // folder by their path. The grouping decides the order of the GROUPS —
      // that is what a group is — so a global alphabetical read is not what this
      // mode promises; reading your way down the folders is.
      return groups.sort((a, b) => a.key.localeCompare(b.key, 'en'));
    }
    // Newest first: a group is as new as its newest picture (the server's order
    // is already newest-first, so the first entry of a list is its newest).
    return groups.sort((a, b) => (b.pictures[0]?.modifiedAt ?? 0) - (a.pictures[0]?.modifiedAt ?? 0));
  });

  private static ownerOf(id: string): string {
    const parts = id.split('/');
    return parts.length > 2 ? `${parts[0]}/${parts[1]}` : '(the data folder)';
  }

  // The name of the owner, read off the catalogs the app already holds: the id of
  // a picture folder is the id of the character or persona that owns it, so the
  // group says "Alice" rather than "characters/a7x2". A folder nothing names any
  // more (its card was deleted, or the user made it himself) keeps its path — the
  // grid never invents a name for a picture that has none.
  private titleOf(key: string): string {
    const [domain, ownerId] = key.split('/');
    if (domain === 'characters') {
      const card = this.configStore.characters().find((c) => c.id === ownerId);
      return `Character — ${card?.name ?? ownerId}`;
    }
    if (domain === 'users') {
      const card = this.configStore.users().find((u) => u.id === ownerId);
      return `Persona — ${card?.name ?? ownerId}`;
    }
    if (domain === 'chats') {
      const chat = this.chatStore.chats().find((c) => c.id === ownerId);
      return `Chat — ${chat ? chatTitleOf(chat) : ownerId}`;
    }
    return key;
  }

  openPicture(p: Picture): void {
    this.imageStore.openLibraryPictureEdit(p.id);
  }

  addPicture(): void {
    this.imageStore.openNewPictureEdit();
  }

  media(id: string): string {
    return this.api.mediaUrl(id);
  }

  // The name of a picture inside its own folder: the id with the group's folder
  // cut off the front and the extension off the end. The folder is not the tile's
  // to say — the head above the group says it once for all of them, and printing
  // it again on every card is what pushed the name itself off the tile; the
  // extension of a picture carries no information a thumbnail does not. The whole
  // id is not lost: it is the tile's hover hint, what the filter matches and what
  // the editor's ID field writes.
  shortName(id: string, groupKey: string): string {
    const rest = id.startsWith(`${groupKey}/`) ? id.slice(groupKey.length + 1) : id;
    const dot = rest.lastIndexOf('.');
    // dot > 0: a name that STARTS with a dot (".hidden.png") keeps it, or the
    // label would be empty for exactly the files whose name is unusual
    return dot > 0 ? rest.slice(0, dot) : rest;
  }

  copiesFor(p: Picture): number {
    return p.sameAs?.length ?? 0;
  }

  copiesTitle(p: Picture): string {
    return 'The same file also lives at: ' + (p.sameAs ?? []).join(', ');
  }

  copyLabel(count: number): string {
    return count === 1 ? '1 copy' : count + ' copies';
  }

  // The two counts of the corner, as a number and a word. The words are short on
  // purpose — they sit over the picture itself — and the hover hint below says
  // what each of them really counts.
  countLabel(count: number, one: string, many: string): string {
    return `${count} ${count === 1 ? one : many}`;
  }

  useTitle(p: Picture): string {
    const parts: string[] = [];
    if (p.shownIn) parts.push(`shown in ${p.shownIn} chat line(s)`);
    if (p.referencedBy) parts.push(`used as a reference by ${p.referencedBy} other picture(s)`);
    return parts.join(', ');
  }

  setFilter(e: Event): void {
    this.filter.set((e.target as HTMLInputElement).value);
  }

  setSortBy(e: Event): void {
    this.sortBy.set((e.target as HTMLSelectElement).value === 'id' ? 'id' : 'newest');
  }
}
