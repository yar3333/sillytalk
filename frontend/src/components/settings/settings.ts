import { Component, OnInit, inject, signal } from '@angular/core';
import { AppConfig, PictureLanguage } from '../../services/api';
import { ConfigStore } from '../../services/config-store';
import { UiStore } from '../../services/ui-store';

// The "Settings" modal: the listen address and the picture settings (the
// description language, the picture-prompt model). The models, characters and
// personas are managed by their own edit dialogs (opened from the top-bar menus),
// and so are the image generators (the header's generator chip) — those sections
// were removed from here.
@Component({
  selector: 'app-settings',
  template: `
    @if (m()) {
      <div class="settings-body">
        <label class="field">
          <span>Address (host:port)</span>
          <input [value]="m()!.listen" (input)="setListen($event)" />
        </label>

        <div class="hint">
          Models, characters and personas are edited in the menus on the header (the name or the
          model chip) — with per-item dialogs. The image generators are edited under the 🎨 chip.
        </div>

        <h3>Picture descriptions</h3>
        <label class="field">
          <span>Language</span>
          <!-- The list comes from the backend (it is the one that tells the
               model to write in that language), and [selected] goes on the
               option — [value] on the <select> would be set before the @for
               options exist and silently fail. -->
          <select data-testid="settings-picture-language" (change)="setPictureLanguage($event)">
            @for (lang of languages(); track lang.code) {
              <option [value]="lang.code" [selected]="lang.code === pictureLanguage()">
                {{ lang.name }}
              </option>
            }
          </select>
        </label>
        <div class="hint">
          The language of a picture's DESCRIPTION: the vision model's "Describe the picture", the
          caption of an attached picture and the caption the 📷 plan gives its own picture. The
          generation PROMPT is always English — that is what the generators read.
        </div>

        <h3>Picture prompt model</h3>
        <label class="field">
          <span>Prompt model</span>
          <!-- [selected] on the option: [value] on the <select> would be set
               before the @for options exist and silently fail. -->
          <select data-testid="settings-prompt-model" (change)="setPromptModel($event)">
            <option value="" [selected]="!m()!.imagePromptModel">Default (the chat model)</option>
            @for (model of configStore.models(); track model.name) {
              <option [value]="model.name" [selected]="model.name === m()!.imagePromptModel">
                {{ model.name }}
              </option>
            }
          </select>
        </label>
        <div class="hint">
          The model that plans the picture prompts — the 📷 "picture of my turn" and the editor's
          "From the chat". Leave it on Default to use the app's chat model (the model chip in the
          header); pick a strong one here to plan with it instead. Replies and picture captions use
          the chat model and the vision chip.
        </div>

        <div class="row actions">
          <button class="btn primary" (click)="save()">Save</button>
          <button class="btn" (click)="onCancel()">Cancel</button>
        </div>
      </div>
    }
  `,
  styleUrl: './settings.scss',
})
export class Settings implements OnInit {
  // The config — from ConfigStore (editingConfig — a copy of the config).
  // The error banner — UiStore.
  readonly configStore = inject(ConfigStore);
  readonly ui = inject(UiStore);

  m = signal<AppConfig | null>(null);

  ngOnInit(): void {
    // editingConfig — a copy of the config made in configStore.openSettings().
    const cfg = this.configStore.editingConfig();
    if (cfg) {
      this.m.set(JSON.parse(JSON.stringify(cfg)) as AppConfig);
    }
  }

  // Handlers: casts and Number cannot be written in the template — done in TS.
  private setListen(e: Event): void {
    const c = this.m()!;
    c.listen = (e.target as HTMLInputElement).value;
    this.m.set({ ...c });
  }

  // The global picture-prompt model. An empty pick is a real choice — the chat's
  // own model plans again — so the field is dropped rather than stored empty.
  private setPromptModel(e: Event): void {
    const c = this.m()!;
    const name = (e.target as HTMLSelectElement).value;
    if (name) c.imagePromptModel = name;
    else delete c.imagePromptModel;
    this.m.set({ ...c });
  }

  // ---- picture descriptions (the language of the captions) ----
  // The languages the backend can ask a model to write in; the pick stores the
  // code, and the name travels with it, so the prompt and the list cannot
  // disagree.
  languages(): PictureLanguage[] {
    return this.configStore.pictureLanguages();
  }
  // English is what a config without the field means.
  pictureLanguage(): string {
    return this.m()?.pictureLanguage || 'en';
  }
  private setPictureLanguage(e: Event): void {
    const c = this.m();
    if (!c) return;
    c.pictureLanguage = (e.target as HTMLSelectElement).value;
    this.m.set({ ...c });
  }

  save(): void {
    if (this.m()) {
      this.configStore.saveSettings(this.m()!);
    }
  }

  onCancel(): void {
    this.configStore.settingsOpen.set(false);
  }
}
