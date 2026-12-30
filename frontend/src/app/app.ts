import { Component, OnInit, inject, viewChild } from '@angular/core';
import { TopBar } from '../components/top-bar/top-bar';
import { MessageList } from '../components/message-list/message-list';
import { InputPanel } from '../components/input-panel/input-panel';
import { NewChatDialog } from '../components/new-chat-dialog/new-chat-dialog';
import { ChatSwitcherDialog } from '../components/chat-switcher-dialog/chat-switcher-dialog';
import { ChatSettingsDialog } from '../components/chat-settings-dialog/chat-settings-dialog';
import { Settings } from '../components/settings/settings';
import { CharacterDialog } from '../components/character-dialog/character-dialog';
import { UserDialog } from '../components/user-dialog/user-dialog';
import { ModelDialog } from '../components/model-dialog/model-dialog';
import { GeneratorDialog } from '../components/generator-dialog/generator-dialog';
import { PictureDialog } from '../components/picture-dialog/picture-dialog';
import { PictureRequestDialog } from '../components/picture-request-dialog/picture-request-dialog';
import { PictureLibraryComponent } from '../components/picture-library/picture-library';
import { ImageLightbox } from '../components/image-lightbox/image-lightbox';
import { ConfigStore } from '../services/config-store';
import { ChatStore } from '../services/chat-store';
import { ImageStore } from '../services/image-store';
import { PictureLibraryStore } from '../services/picture-library-store';

@Component({
  selector: 'app-root',
  imports: [
    TopBar,
    MessageList,
    InputPanel,
    NewChatDialog,
    ChatSwitcherDialog,
    ChatSettingsDialog,
    Settings,
    CharacterDialog,
    UserDialog,
    ModelDialog,
    GeneratorDialog,
    PictureDialog,
    PictureRequestDialog,
    PictureLibraryComponent,
    ImageLightbox,
  ],
  template: `
    <div class="app" (click)="onSideClick($event)">
      <div class="column">
        <app-top-bar />
        <app-message-list />
        <app-input-panel />
      </div>

      <!-- Every dialog below closes ONLY through its own ✕ and its own
           Cancel/Save buttons: a click on the backdrop does nothing. A dialog
           carries input the user typed (a caption, a prompt, a whole new
           character), and a click that lands a few pixels away from the window
           must not throw it out. -->

      <!-- Settings -->
      @if (configStore.settingsOpen()) {
        <div class="modal-backdrop">
          <div class="modal">
            <div class="modal-head">
              <span>Settings</span>
              <button class="icon-btn" (click)="configStore.closeSettings()">✕</button>
            </div>
            <app-settings></app-settings>
          </div>
        </div>
      }

      @if (chatStore.newChatOpen()) {
        <div class="modal-backdrop">
          <div class="modal modal-sm">
            <div class="modal-head">
              <span>New chat</span>
              <button class="icon-btn" (click)="chatStore.closeNewChat()" title="Close">✕</button>
            </div>
            <app-new-chat-dialog />
          </div>
        </div>
      }

      <!-- The "Switch chat" dialog: every chat with a search filter, the open
           one highlighted. Opened from the chat title's menu. -->
      @if (chatStore.chatSwitcherOpen()) {
        <div class="modal-backdrop">
          <div class="modal modal-chat-switcher">
            <div class="modal-head">
              <span>Switch chat</span>
              <button
                class="icon-btn"
                data-testid="chat-switcher-close"
                (click)="chatStore.closeChatSwitcher()"
                title="Close"
              >
                ✕
              </button>
            </div>
            <app-chat-switcher-dialog />
          </div>
        </div>
      }

      <!-- The "Chat settings" dialog: the chat's name, the system-prompt
           addition and the picture style of the conversation. -->
      @if (chatStore.chatSettingsOpen()) {
        <div class="modal-backdrop">
          <div class="modal modal-chat-settings">
            <div class="modal-head">
              <span>Chat settings</span>
              <button class="icon-btn" (click)="chatStore.closeChatSettings()" title="Close">✕</button>
            </div>
            <app-chat-settings-dialog />
          </div>
        </div>
      }

      <!-- The entity edit dialogs (character / persona / model), opened from
           the top-bar menus; the state — ConfigStore.entityDialog. The
           single-item @for tracks the item id/name: when the item changes
           (e.g. "Clone" switches the dialog to the copy) the tracked view is
           destroyed and recreated, so the dialog re-initializes from the
           store. -->
      @let entityDlg = configStore.entityDialog();
      @switch (entityDlg?.kind) {
        @case ('character') {
          @if (entityDlg !== null && entityDlg.kind === 'character') {
            @for (dlg of [entityDlg]; track dlg.id) {
              <div class="modal-backdrop">
                <div class="modal modal-md">
                  <div class="modal-head">
                    <span>Character</span>
                    <button class="icon-btn" (click)="configStore.closeEntityDialog()" title="Close">✕</button>
                  </div>
                  <app-character-dialog />
                </div>
              </div>
            }
          }
        }
        @case ('user') {
          @if (entityDlg !== null && entityDlg.kind === 'user') {
            @for (dlg of [entityDlg]; track dlg.id) {
              <div class="modal-backdrop">
                <div class="modal modal-md">
                  <div class="modal-head">
                    <span>Persona</span>
                    <button class="icon-btn" (click)="configStore.closeEntityDialog()" title="Close">✕</button>
                  </div>
                  <app-user-dialog />
                </div>
              </div>
            }
          }
        }
        @case ('model') {
          @if (entityDlg !== null && entityDlg.kind === 'model') {
            @for (dlg of [entityDlg]; track dlg.name) {
              <div class="modal-backdrop">
                <div class="modal modal-md">
                  <div class="modal-head">
                    <span>Model</span>
                    <button class="icon-btn" (click)="configStore.closeEntityDialog()" title="Close">✕</button>
                  </div>
                  <app-model-dialog />
                </div>
              </div>
            }
          }
        }
        @case ('generator') {
          @if (entityDlg !== null && entityDlg.kind === 'generator') {
            @for (dlg of [entityDlg]; track dlg.index) {
              <div class="modal-backdrop">
                <div class="modal modal-md">
                  <div class="modal-head">
                    <span>Image generator</span>
                    <button class="icon-btn" (click)="configStore.closeEntityDialog()" title="Close">✕</button>
                  </div>
                  <app-generator-dialog />
                </div>
              </div>
            }
          }
        }
      }

      <!-- The 🎨 dialog: a picture the user asks for in their own words. It
           closes as soon as the pending card is in the chat. -->
      @if (imageStore.pictureRequest()) {
        <div class="modal-backdrop">
          <div class="modal modal-md">
            <div class="modal-head">
              <span>A picture</span>
              <button class="icon-btn" (click)="imageStore.closePictureRequest()" title="Close">✕</button>
            </div>
            <app-picture-request-dialog />
          </div>
        </div>
      }

      <!-- The picture browser: every picture of the data folder in one grid,
           grouped by the folder its id names. Opened from the "⋮" menu. -->
      @if (pictureLibrary.open()) {
        <div class="modal-backdrop">
          <div class="modal modal-library">
            <div class="modal-head">
              <span>Pictures</span>
              <button class="icon-btn" data-testid="picture-library-close" title="Close" (click)="pictureLibrary.close()">✕</button>
            </div>
            <app-picture-library />
          </div>
        </div>
      }

      <!-- The picture editor: ONE dialog for a picture, opened by the ✎ of a
           picture of a line, by a tile of the picture browser, or by its "+ Add
           picture". Declared AFTER the browser on purpose — a tile opens it OVER
           the grid, so the DOM order is what puts it on top. Its own window class
           carries two layouts: a narrow stack, and on a landscape monitor a wide
           window whose body puts the picture on the left and its fields on the
           right (see .modal-picture). The ✕ here is the ONLY way out — the dialog
           carries no Close button of its own. -->
      @if (imageStore.pictureEdit()) {
        <div class="modal-backdrop">
          <div class="modal modal-picture">
            <div class="modal-head">
              <span>Picture</span>
              <button class="icon-btn" data-testid="picture-close" (click)="imageStore.closePictureEdit()" title="Close">✕</button>
            </div>
            <app-picture-dialog />
          </div>
        </div>
      }

      <!-- The image lightbox: opened when the user clicks an image in the chat. -->
      <app-image-lightbox />
    </div>
  `,
  styleUrl: './app.scss',
})
export class App implements OnInit {
  readonly chatStore = inject(ChatStore);
  readonly configStore = inject(ConfigStore);
  // Exposed for the unit tests (the template uses the child components, which
  // inject ImageStore themselves).
  readonly imageStore = inject(ImageStore);
  // The picture browser dialog is opened from the top-bar menu and closed here,
  // so the shell holds the store the backdrop clicks.
  readonly pictureLibrary = inject(PictureLibraryStore);
  private readonly messageList = viewChild(MessageList);

  ngOnInit(): void {
    this.chatStore.bootstrap();
  }

  // A click on the side fields around the central column (target === .app)
  // scrolls the history down; clicks inside the column and in the modals — no.
  onSideClick(ev: MouseEvent): void {
    if (ev.target === ev.currentTarget) this.messageList()?.scrollToBottom();
  }
}
