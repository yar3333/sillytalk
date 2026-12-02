import { Component, OnInit, inject, signal } from '@angular/core';
import {
  ComfyUiFileOption,
  ComfyUiFit,
  ComfyUiPluginModel,
  ComfyUiSettings,
  isComfyUiGenerator,
} from '../../services/api';
import { ConfigStore } from '../../services/config-store';
import { UiStore } from '../../services/ui-store';
import { hostPortOf } from '../../services/helpers';

// The image-generator edit dialog: one entry of the config's imageGenerators
// array, opened from the header's generator chip (the ✎ of a row, or "+ New").
// It edits the entry at ConfigStore.entityDialog's index (null — a new one that
// Save appends); Delete removes it. The enable/disable toggle is NOT here — it
// lives in the chip's menu, the way a character's membership is toggled there.
//
// Everything a generator can be pointed at — its models, the file a model loads,
// the LoRAs it can merge — is a file of that server, so every list below is what
// the backend read from that server. Nothing here is typed by hand: the user
// drops a file into models/diffusion_models/ or models/loras/ and it shows up.
@Component({
  selector: 'app-generator-dialog',
  templateUrl: './generator-dialog.html',
  styleUrl: './generator-dialog.scss',
})
export class GeneratorDialog implements OnInit {
  readonly configStore = inject(ConfigStore);
  private ui = inject(UiStore);

  // The entry being edited (a working copy); null index — a new generator.
  readonly g = signal<ComfyUiSettings | null>(null);
  readonly isNew = signal(true);
  private index: number | null = null;

  ngOnInit(): void {
    const dlg = this.configStore.entityDialog();
    if (dlg?.kind !== 'generator') return;
    this.index = dlg.index;
    this.isNew.set(dlg.index === null);
    const existing =
      dlg.index !== null ? this.configStore.config()?.imageGenerators[dlg.index] : undefined;
    if (existing && isComfyUiGenerator(existing)) {
      this.g.set(JSON.parse(JSON.stringify(existing)) as ComfyUiSettings);
      return;
    }
    // A new generator: the default address, the first model that server offers
    // (the pick lists the rest), enabled so it is used at once.
    const url = 'http://127.0.0.1:8188';
    this.g.set({ kind: 'comfyui', url, model: this.comfyCatalogue(url)[0]?.code ?? '', enabled: true });
  }

  // ---- the fields of the one generator ----
  // An <input> and a <select> both hand over their value the same way.
  private commit(): void {
    if (this.g()) this.g.set({ ...this.g()! });
  }

  setUrl(e: Event): void {
    const gen = this.g();
    if (!gen) return;
    gen.url = (e.target as HTMLInputElement).value;
    this.commit();
  }

  // ---- read off the catalogue of THIS generator's server ----
  /** The models one server address published. */
  private comfyCatalogue(url: string): ComfyUiPluginModel[] {
    const want = (url ?? '').trim().replace(/\/+$/, '');
    return this.configStore.comfyUi().find((c) => (c.url ?? '').replace(/\/+$/, '') === want)?.models ?? [];
  }

  /** The models this generator's server offers. */
  comfyModels(gen: ComfyUiSettings): ComfyUiPluginModel[] {
    const models = this.comfyCatalogue(gen.url);
    // A model the config names that the server does not answer with stays in the
    // list — otherwise opening the dialog would silently rewrite the pick, and
    // saving it would lose the generator.
    if (gen.model && !models.some((m) => m.code === gen.model)) {
      return [{ code: gen.model, max_refs: 0 }, ...models];
    }
    return models;
  }

  private comfyModel(gen: ComfyUiSettings): ComfyUiPluginModel | undefined {
    return this.comfyModels(gen).find((m) => m.code === gen.model);
  }

  /** The files of the server this model could load instead of its own. Its own
      is not repeated here — the first option of the pick is that file. */
  comfyFiles(gen: ComfyUiSettings): ComfyUiFileOption[] {
    const model = this.comfyModel(gen);
    return (model?.model_files?.options ?? []).filter((f) => f.name !== model?.model_file);
  }

  /** The file its workflow loads when the pick is left on "its own". */
  comfyOwnFile(gen: ComfyUiSettings): string {
    return (this.comfyModel(gen)?.model_file ?? '').split('/').pop() ?? '';
  }

  /** The step counts this model's server accepts, or undefined when its graph
      owns the sampler and a client has no such choice. */
  comfySteps(gen: ComfyUiSettings): ComfyUiPluginModel['steps'] {
    return this.comfyModel(gen)?.steps;
  }

  /** What an empty step field means: the number the workflow wires. */
  comfyStepsHint(gen: ComfyUiSettings): string {
    const range = this.comfySteps(gen);
    return range ? `the workflow's own${range.default !== undefined ? ' — ' + range.default : ''}` : '';
  }

  /** The files of the server's models/loras/. */
  comfyLoras(gen: ComfyUiSettings): ComfyUiFileOption[] {
    return this.comfyModel(gen)?.loras?.options ?? [];
  }

  /** How many LoRAs the workflow of this model has room for. */
  comfySlots(gen: ComfyUiSettings): number {
    return this.comfyModel(gen)?.loras?.max ?? 0;
  }

  /** The file a run of this generator loads: the pick, or the one its workflow names. */
  private comfyFileNow(gen: ComfyUiSettings): string {
    return gen.modelFile || this.comfyModel(gen)?.model_file || '';
  }

  /** What the server says about this LoRA and the file that would be loaded now. */
  loraFit(gen: ComfyUiSettings, f: ComfyUiFileOption): ComfyUiFit | undefined {
    return f.fits?.[this.comfyFileNow(gen)];
  }

  /** A LoRA the server proved would merge into nothing is not a choice to make;
      a full set of slots is, for the LoRAs that are not already in it. */
  loraBlocked(gen: ComfyUiSettings, f: ComfyUiFileOption): boolean {
    if (this.loraFit(gen, f)?.fits === 'no') return true;
    return !this.loraOn(gen, f.name) && (gen.loras?.length ?? 0) >= this.comfySlots(gen);
  }

  /** Why a row is grey, why it would land only partly, or — for a LoRA the server
      could not place — why it may do nothing. Empty when there is nothing to say. */
  loraReason(gen: ComfyUiSettings, f: ComfyUiFileOption): string {
    return this.loraFit(gen, f)?.reason ?? '';
  }

  loraOn(gen: ComfyUiSettings, name: string): boolean {
    return (gen.loras ?? []).some((l) => l.name === name);
  }

  loraStrength(gen: ComfyUiSettings, name: string): number {
    return (gen.loras ?? []).find((l) => l.name === name)?.strength ?? 1;
  }

  // Another model is another workflow: the file and the LoRAs picked for the
  // previous one are dropped when it cannot load them.
  setModel(e: Event): void {
    const gen = this.g();
    if (!gen) return;
    gen.model = (e.target as HTMLSelectElement).value;
    const model = this.comfyModel(gen);
    if (!model?.model_files?.options.some((f) => f.name === gen.modelFile)) delete gen.modelFile;
    this.keepFittingLoras(gen);
    this.keepFittingSteps(gen);
    this.commit();
  }

  // A checked LoRA the file about to be loaded cannot take would be answered by a
  // 400 from the server, so changing the file drops it the same way changing the
  // model does. The row stays visible and grey with the reason, ready for the
  // file it does fit.
  private keepFittingLoras(gen: ComfyUiSettings): void {
    const loras = (gen.loras ?? []).filter((l) => {
      const option = this.comfyModel(gen)?.loras?.options.find((f) => f.name === l.name);
      return option !== undefined && this.loraFit(gen, option)?.fits !== 'no';
    });
    if (loras.length) gen.loras = loras.slice(0, this.comfySlots(gen));
    else delete gen.loras;
  }

  // The step count is the one sampler setting a client may move, and the range
  // is the server's: an empty field sends nothing (the graph's own number), and
  // a number is passed as typed so a refusal comes back with the range that is
  // accepted rather than being silently rounded by the app.
  setSteps(e: Event): void {
    const gen = this.g();
    if (!gen) return;
    const raw = (e.target as HTMLInputElement).value.trim();
    const value = Math.round(Number(raw));
    if (raw && Number.isFinite(value) && value > 0) gen.steps = value;
    else delete gen.steps;
    this.commit();
  }

  // A count the newly picked model's server does not accept would be a 400 on
  // the first draw; a model whose graph owns the sampler has no range at all,
  // so the field goes with it.
  private keepFittingSteps(gen: ComfyUiSettings): void {
    const range = this.comfySteps(gen);
    if (!range) {
      delete gen.steps;
      return;
    }
    if (gen.steps === undefined) return;
    gen.steps = Math.min(range.max, Math.max(range.min, gen.steps));
  }

  // "The workflow's own" is a real choice, not an empty field: the file stays
  // out of the request and the plugin answers with the one its graph names.
  setFile(e: Event): void {
    const gen = this.g();
    if (!gen) return;
    const name = (e.target as HTMLSelectElement).value;
    if (name) gen.modelFile = name;
    else delete gen.modelFile;
    this.keepFittingLoras(gen);
    this.commit();
  }

  toggleLora(name: string, e: Event): void {
    const gen = this.g();
    if (!gen) return;
    const loras = [...(gen.loras ?? [])];
    if ((e.target as HTMLInputElement).checked) {
      if (!loras.some((l) => l.name === name)) loras.push({ name, strength: 1 });
    } else {
      const at = loras.findIndex((l) => l.name === name);
      if (at >= 0) loras.splice(at, 1);
    }
    if (loras.length) gen.loras = loras;
    else delete gen.loras;
    this.commit();
  }

  setLoraStrength(name: string, e: Event): void {
    const gen = this.g();
    if (!gen) return;
    const strength = Number((e.target as HTMLInputElement).value);
    gen.loras = (gen.loras ?? []).map((l) => (l.name === name ? { ...l, strength } : l));
    this.commit();
  }

  save(): void {
    const gen = this.g();
    if (!gen) return;
    // A step count left over from a server that has since changed its range (or
    // stopped offering one) would be the first thing the next draw is refused
    // for, so it is brought into line before the config is written.
    this.keepFittingSteps(gen);
    this.configStore.saveGenerator(this.index, gen);
  }

  cancel(): void {
    this.configStore.closeEntityDialog();
  }

  remove(): void {
    if (this.index === null) return;
    const gen = this.g();
    const label = `${hostPortOf(gen?.url ?? '')} — ${gen?.model ?? ''}`;
    if (!confirm(`Delete the generator "${label}"?`)) return;
    this.configStore.deleteGenerator(this.index);
  }
}
