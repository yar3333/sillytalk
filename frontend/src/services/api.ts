import { Injectable } from '@angular/core';

// How one model is to pick its next token. Every field is optional and an empty
// field of the model dialog is NOT SENT at all, so the provider keeps its own
// default — which is the honest answer more often than a number copied from
// somebody else's setup. The block belongs to the model, not to a chat: a
// checkpoint is served with parameters its own weights were tuned for.
export interface ModelSampling {
  // How flat the distribution is made before a word is drawn: 1 leaves the
  // model's own confidence alone, below it the likely word wins (safe, flat),
  // above it rare words get their chance (varied, incoherent sooner).
  temperature?: number;
  // Nucleus: keep the most likely words until their probability sums to this.
  topP?: number;
  // Keep this many best candidates at each step, cut by count, not probability.
  topK?: number;
  // Drop a word below this FRACTION of the best candidate's probability — it
  // scales with the top word, so a hot temperature cannot reach into the tail.
  minP?: number;
  // Raises the cost of a word already used, against echoing. 1 — no penalty.
  repetitionPenalty?: number;
}

// The value of an llmModels entry: the provider connection.
export interface LlmModel {
  id: string; // the ID sent to the provider
  baseUrl: string;
  apiKey?: string; // the API key directly
  envKey?: string; // the name of an env var holding the key (takes priority over apiKey)
  contextSize: number;
  supportsImages: boolean;
  // Reasoning level: a string — the level (one of reasoningLevels), sent as
  // reasoning_effort / reasoning.effort; false/absent — off, sent as
  // chat_template_kwargs.enable_thinking=false (the cross-backend off-switch).
  reasoning?: string | false;
  // The possible reasoning levels; absent — the default set.
  reasoningLevels?: string[];
  // How this model picks its next token (see ModelSampling). Empty fields are
  // not sent, so the provider default applies.
  sampling?: ModelSampling;
}

// The flat model for templates: the llmModels key becomes name
// (internal ID + display name).
export interface Model extends LlmModel {
  name: string;
}

export interface Character {
  id: string;
  name: string;
  description: string;
  // The character's pictures are ordinary files of its folder, addressed by
  // their image id (a path relative to the data root). The "starter" set is
  // offered to the 🎨 reference picker; the avatar is one of them.
  photos?: string[];
  // The avatar is an image id (a picture of the folder) the row keeps, or null.
  // Its preview is loaded with mediaUrl(avatar).
  avatar?: string | null;
}

// A user (persona card) is a row of the persons table in the backend's catalogs
// database (served by the backend via /api/persons). Its avatar is an image id
// too (a picture of its folder), previewed through mediaUrl.
export interface User {
  id: string;
  name: string;
  description: string;
  avatar?: string | null;
}

// What a picture can be shaped like. The pixel numbers behind an orientation
// belong to the ComfyUI server — each of its models was trained at its own, and
// the plugin answers with them in its catalogue — so the app asks for a shape
// and never for a size. It is a property of ONE picture, chosen when its
// description becomes a prompt, never a setting of the generator.
export type ComfyUiOrientation = 'square' | 'portrait' | 'landscape';

// A LoRA to merge into the model of a run, with an optional strength (the server
// defaults it to 1.0). The names come from the server's models/loras/ folder.
export interface ComfyUiLora {
  name: string;
  strength?: number;
}

// What the server says about one LoRA and one of its model files. It reads the
// two safetensors headers: "no" is proof the LoRA would merge into nothing, and
// "unknown" means the names did not line up with anything — allowed, but worth
// saying. Absent for a pair the server could not read at all.
export interface ComfyUiFit {
  fits: 'yes' | 'no' | 'unknown';
  reason?: string;
}

// One file of one of the server's model folders, as its catalogue lists it.
export interface ComfyUiFileOption {
  name: string;
  mb?: number;
  // A LoRA only: keyed by the model file it would be merged into.
  fits?: Record<string, ComfyUiFit>;
}

// One model of a server's catalogue: what it is called, how many references it
// takes, the sizes it draws per orientation, the file it loads by default with
// the folder it could load instead, and the LoRA slots its workflow wired.
export interface ComfyUiPluginModel {
  code: string;
  label?: string;
  max_refs: number;
  orientation?: ComfyUiOrientation;
  sizes?: Partial<Record<ComfyUiOrientation, [number, number]>>;
  model_file?: string | null;
  model_files?: { folder?: string; options: ComfyUiFileOption[] };
  loras?: { max?: number; options: ComfyUiFileOption[] };
  // Present only when the model lets a request choose the step count. `default`
  // is the number its graph wires; `min`/`max` are what the server accepts.
  steps?: { min: number; max: number; default?: number };
}

// A ComfyUI server running the comfyui-sillytalk plugin, as the backend read it.
export interface ComfyUiServerCatalogue {
  url: string;
  models: ComfyUiPluginModel[];
}

// A ComfyUI server running the comfyui-sillytalk plugin. One entry runs ONE
// model, and the model codes are the ones that server publishes — so a server
// serving two models is configured as two generators, and a server without the
// plugin is not a generator this app can use at all.
export interface ComfyUiSettings {
  kind: 'comfyui';
  url: string;
  // The model this generator asks the server for: a code of the catalogue the
  // backend answers in imageStatus() (the codes the servers offer).
  model: string;
  // The shape to draw is NOT a generator setting: it is a property of each
  // picture, chosen when its description becomes a prompt (see the picture
  // editor). Which pixels a shape is, and which GPU draws it, is the plugin's
  // decision, made when the job arrives — the app names neither.
  // A file of the server's models/diffusion_models/ to draw with instead of the
  // one the workflow names — how a LoRA-style derivative of e.g. qwen-image-2.1
  // that the user dropped there gets used. Absent: the workflow's own file.
  modelFile?: string;
  // LoRAs to merge, applied in this order, from the server's models/loras/.
  loras?: ComfyUiLora[];
  // How many steps to draw with. Absent: the number the workflow's sampler
  // wires. The server rejects anything outside the range it published.
  steps?: number;
  enabled?: boolean; // generator toggle (default true) — a disabled one is never used
}

// An imageGenerators entry. The app draws through one backend only — a ComfyUI
// server running the comfyui-sillytalk plugin — so every entry names its kind
// ("comfyui"); an entry without a known kind is dropped by the backend.
export type ImageGenerator = ComfyUiSettings;

export function isComfyUiGenerator(g: ImageGenerator): g is ComfyUiSettings {
  return (g as { kind?: string }).kind === 'comfyui';
}

// Characters and users are not in the config — each one is a row of the
// characters / persons table of the backend's catalogs database (catalogs.db);
// the characters/<id>/ and users/<id>/ folders hold only their pictures
// (the backend serves them via /api/characters and /api/persons).
// There is no "current" user in the config: each chat picks its own persona (Chat.userId).
export interface AppConfig {
  listen: string; // "0.0.0.0:3210"
  llmModels: Record<string, LlmModel>;
  // The llmModels key of the model the app TALKS with (replies, and the default
  // of every other role); empty/absent — the first model of llmModels. A global
  // pick: the header's model chip writes it.
  chatModel?: string;
  // The llmModels key of the model that LOOKS at pictures (card captions, the
  // describe helpers); empty/absent — the chat model when it can see, else the
  // first model that can.
  visionModel?: string;
  // The llmModels key of the model that WRITES the picture prompts (the 📷
  // planner and "From the chat"); empty/absent — the chat model is used.
  imagePromptModel?: string;
  // The language of a picture's DESCRIPTION — a code of the list the backend
  // reports in imageStatus().pictureLanguages ("en", "ru"…); empty/absent —
  // English. It is what the vision captions and the 📷 plan's caption say; the
  // generation PROMPT stays English.
  pictureLanguage?: string;
  imageGenerators: ImageGenerator[];
}

// A language a picture's description can be written in: the code the config
// stores, and the name the Settings pick shows (the backend owns the list).
export interface PictureLanguage {
  code: string;
  name: string;
}

// The answer of GET /image/status and POST /image/status/refresh: whether any
// enabled generator answers, what each ComfyUI server offers and the languages
// a picture's description can be written in.
export interface ImageGenStatus {
  available: boolean;
  comfyUi?: ComfyUiServerCatalogue[];
  pictureLanguages?: PictureLanguage[];
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  // 'text' (default) — a line of the dialogue: the author's words AND, when they
  // show pictures, those pictures too (rendered right under the words).
  // 'image' — the NEUTRAL picture card: nothing but one picture, belonging to
  // the conversation and nobody else. Only the two controls that hand a picture
  // to the chat make one (the 🖼 disk pick and the 📷 picture of the turn) and
  // their files live in the chat's own folder — which is what their id says.
  // 'summary' — the context-compression marker: nothing but the summary of
  // everything BEFORE it. The model reads its text instead of those lines; on
  // screen it is one thin line, not a bubble. Only the compression makes one.
  kind?: 'text' | 'image' | 'summary';
  // A text line: the words. A neutral card: that picture's caption — the card
  // has no words of its own, so the caption of its row stands as its text.
  text: string;
  // Image identifiers — paths relative to the data folder
  // ("chats/<chatId>/a-sunset-3f2a1c.png"). Whose picture it is, is written in
  // the id itself: "characters/<id>/…" is a character's, "users/<id>/…" a
  // persona's, "chats/<id>/…" one the conversation owns. A line carries the
  // pictures its author shows (any number); a neutral card carries exactly one.
  images: string[];
  timestamp: number;
  error?: boolean;
  // The message author: for user — a persona (users/<id>), for assistant —
  // a character (characters/<id>); stored at send time. A neutral card has no
  // author, and that is the point of it.
  characterId?: string;
  userId?: string;
  // What is known about each picture of `images` (id -> its facts): the caption,
  // the generation block, the cast on it. Filled from the one images table on
  // every read, so a picture inside a line and a picture of a card are described
  // by exactly one source — and there is no per-message copy of it.
  pictures?: Record<string, PictureFacts>;
  // Generation status of the message's images (id -> status): only the images
  // still being generated ("pending") or whose generation failed ("failed") or
  // was cancelled ("cancelled") are listed — an id absent from the map is a
  // ready image.
  imageStatus?: Record<string, 'pending' | 'failed' | 'cancelled'>;
  // The reason a generated image is "failed" (id -> error text).
  imageErrors?: Record<string, string>;
}

// What the app knows about ONE picture of a message. Both fields are the
// picture's row of the global images table; the message only names the picture
// by its id.
export interface PictureFacts {
  // What is visible on it — the caption under the picture, and the sentence a
  // model without vision is told in place of it. Who is on the picture is part
  // of this sentence, together with the folder its id names.
  description?: string;
  // How it was made (absent for a file somebody brought).
  generation?: ImageGenerationData;
}

// How a picture was made: the prompt it was drawn from, the pictures it was
// drawn from, and who asked for it. This is a slice of the picture's row in the
// one global images table — the same row an image card is filled from, so a card
// and the picture browser can never show two different versions of it.
export interface ImageGenerationData {
  prompt?: string;
  refs?: string[];
  negativePrompt?: string;
  // upload — somebody brought the file; manual — a picture that was ASKED FOR in
  // words (the 🎨 dialog, a character's [IMAGE_BY_PROMPT]); auto — a picture the
  // app drew on its own (the 📷 picture of the turn).
  source?: 'upload' | 'manual' | 'auto';
  generator?: string;
  model?: string;
  // The shape this picture is drawn in — its own, chosen when its description
  // became a prompt, so a regeneration keeps the same shape.
  orientation?: ComfyUiOrientation;
  width?: number;
  height?: number;
  steps?: number;
  createdAt?: string;
}

// One row of the picture browser: a picture of the data folder plus whatever the
// images table says about it. The `id` is the image identifier — the path
// relative to the data root — which is also what a rename changes.
// `exists: false` is a row whose file is gone: not a picture, but the record of
// one the user should still be able to see and clear.
export interface Picture extends ImageGenerationData {
  id: string;
  description?: string;
  exists: boolean;
  // When the file was last written (ms) — the browser's order.
  modifiedAt?: number;
  // How many OTHER pictures name this one in the reference set of their prompt
  // (their rows' refs) — the browser shows it, so the user sees what depends
  // on the picture before renaming it. Computed on every read.
  referencedBy?: number;
  // How many LINES of any chat show this picture — where it is really seen, as
  // opposed to being somebody's reference. The two numbers answer two questions,
  // so the tile shows both. Computed on every read.
  shownIn?: number;
  // The other pictures whose bytes are this picture's (the same extension, size
  // and sha256 at another path) — a cloned chat owns a copy of each picture it
  // had, and a name is a path, so the table keeps both; the browser says so
  // instead of hiding it. Computed on every read.
  sameAs?: string[];
  // The facts of the file the images table keeps (see shared/ImageMeta.ts): its
  // size and sha256 identify the picture's BYTES wherever the file sits, which
  // is how a disk pick is recognised as a picture the user already owns before
  // it is uploaded.
  fileSize?: number;
  fileHash?: string;
}

export interface Chat {
  id: string;
  // The chat's own name — the title in the header. Absent: the header shows the
  // creation date instead, so a chat always has a title.
  name?: string;
  // When the chat was created (ms) — the title of a nameless chat.
  createdAt: number;
  // The character participants in priority order: they reply in turn,
  // a silent one ([SILENT]) writes no message.
  characterIds: string[];
  // The active persona — messages are sent under its name. The personas
  // that participated in the chat are derived from message authors (msg.userId).
  userId: string;
  // The models are GLOBAL settings, not fields of a chat: AppConfig.chatModel
  // is the model the app talks with, AppConfig.visionModel the one that looks at
  // pictures (AppConfig.imagePromptModel writes the picture prompts). The header
  // chips write them. A chat carries no sampling either — how the next token is
  // picked belongs to the model entry (LlmModel.sampling).
  // A free-text addition appended to the system prompt of every reply in
  // this chat (empty/absent — nothing is added).
  systemSuffix?: string;
  // One look for every picture of this chat, appended to each generation prompt
  // ("photorealistic, 35mm, warm light"). Without it every plan picks its own
  // style and the pictures of one conversation drift apart.
  stylePrompt?: string;
  messages: ChatMessage[];
}

export interface ChatSummary extends Omit<Chat, 'messages'> {
  messageCount: number;
  // The last message date, computed by the server on the fly (0 for an empty chat).
  // The name and createdAt come from the chat row itself — they title it.
  lastMessageAt: number;
}

const API = '/api';

@Injectable({ providedIn: 'root' })
export class ApiService {
  private async req<T>(path: string, opts?: RequestInit): Promise<T> {
    const res = await fetch(API + path, {
      headers: { 'Content-Type': 'application/json' },
      ...opts,
    });
    if (!res.ok) {
      let msg = String(res.status);
      try {
        const j = (await res.json()) as { error?: string };
        msg = j.error || msg;
      } catch {
        /* ignore */
      }
      throw new Error(msg);
    }
    return (await res.json()) as T;
  }

  getConfig(): Promise<AppConfig> {
    return this.req<AppConfig>('/config');
  }

  putConfig(cfg: AppConfig): Promise<AppConfig> {
    return this.req<AppConfig>('/config', { method: 'PUT', body: JSON.stringify(cfg) });
  }

  getCharacters(): Promise<Character[]> {
    return this.req<Character[]>('/characters');
  }

  // Creates or updates ONE character; the id is the path segment (it is also the
  // folder of its pictures, so a rename is renameCharacter, not this). The
  // answer is the whole catalog, the shape GET returns.
  putCharacter(character: Character): Promise<Character[]> {
    return this.req<Character[]>('/characters/' + character.id, {
      method: 'PUT',
      body: JSON.stringify({ name: character.name, description: character.description }),
    });
  }

  // Deletes one character and its folder; answers with the updated catalog.
  deleteCharacter(id: string): Promise<{ deleted: boolean; characters: Character[] }> {
    return this.req<{ deleted: boolean; characters: Character[] }>('/characters/' + id, {
      method: 'DELETE',
    });
  }

  getUsers(): Promise<User[]> {
    return this.req<User[]>('/persons');
  }

  // Creates or updates ONE persona — the mirror of putCharacter (the domain name
  // is person, the body/response keys stay "users").
  putUser(user: User): Promise<User[]> {
    return this.req<User[]>('/persons/' + user.id, {
      method: 'PUT',
      body: JSON.stringify({ name: user.name, description: user.description }),
    });
  }

  // Deletes one persona and its folder; answers with the updated catalog.
  deleteUser(id: string): Promise<{ deleted: boolean; users: User[] }> {
    return this.req<{ deleted: boolean; users: User[] }>('/persons/' + id, { method: 'DELETE' });
  }

  // Picks the avatar of a user/character from a picture the user chose: either a
  // disk file (`data` — a data URL) or an existing picture id (`image`). The
  // server de-duplicates (a byte-identical picture already in the data folders
  // is reused) and returns the avatar's image id, which the row now keeps.
  setAvatar(
    kind: 'user' | 'character',
    id: string,
    source: { data?: string; image?: string },
  ): Promise<{ id: string }> {
    const base = kind === 'user' ? '/persons' : '/characters';
    return this.req<{ id: string }>(base + '/' + id + '/avatar', {
      method: 'POST',
      body: JSON.stringify(source),
    });
  }

  // Drops the avatar designation (the picture file itself stays).
  clearAvatar(kind: 'user' | 'character', id: string): Promise<{ deleted: boolean }> {
    const base = kind === 'user' ? '/persons' : '/characters';
    return this.req(base + '/' + id + '/avatar', { method: 'DELETE' });
  }

  // Clones the character folder (the photos and the avatar go along); the copy
  // is named "<name> (copy)". Returns the new id + the updated character list.
  cloneCharacter(id: string): Promise<{ id: string; characters: Character[] }> {
    return this.req<{ id: string; characters: Character[] }>(`/characters/${id}/clone`, {
      method: 'POST',
    });
  }

  // Clones the user folder (the avatar goes along); returns the new id +
  // the updated user list.
  cloneUser(id: string): Promise<{ id: string; users: User[] }> {
    return this.req<{ id: string; users: User[] }>(`/persons/${id}/clone`, { method: 'POST' });
  }

  // Gives the character a new ID — which is the name of its folder, so the
  // server moves it and takes the chats, the photos and the picture rows with
  // it. Returns the new id + the updated list; a 400 says why the name is not
  // usable (taken, not a folder name).
  renameCharacter(id: string, newId: string): Promise<{ id: string; characters: Character[] }> {
    return this.req<{ id: string; characters: Character[] }>(`/characters/${id}/rename`, {
      method: 'POST',
      body: JSON.stringify({ newId }),
    });
  }

  // Gives the persona a new ID (the same move on users/<id>/).
  renameUser(id: string, newId: string): Promise<{ id: string; users: User[] }> {
    return this.req<{ id: string; users: User[] }>(`/persons/${id}/rename`, {
      method: 'POST',
      body: JSON.stringify({ newId }),
    });
  }

  getChats(): Promise<ChatSummary[]> {
    return this.req<ChatSummary[]>('/chats');
  }

  // A new chat: the participants (reply priority order) and the persona. The
  // model is a global setting now, so it is not part of a chat.
  createChat(characterIds: string[], userId: string): Promise<Chat> {
    return this.req<Chat>('/chats', {
      method: 'POST',
      body: JSON.stringify({ characterIds, userId }),
    });
  }

  getChat(id: string): Promise<Chat> {
    return this.req<Chat>('/chats/' + id);
  }

  patchChat(id: string, patch: Partial<Chat>): Promise<Chat> {
    return this.req<Chat>('/chats/' + id, { method: 'PATCH', body: JSON.stringify(patch) });
  }

  deleteChat(id: string): Promise<{ deleted: boolean }> {
    return this.req<{ deleted: boolean }>('/chats/' + id, { method: 'DELETE' });
  }

  // Duplicates the chat — its messages, its pictures (copied into the copy's own
  // folder) and its settings. The answer is the copy, which the store opens.
  cloneChat(id: string): Promise<Chat> {
    return this.req<{ chat: Chat }>(`/chats/${id}/clone`, { method: 'POST' }).then((r) => r.chat);
  }

  // Gives the chat a new ID — a folder move like a character rename: chats/<id>/
  // and every picture id of the chat follow it. Returns the new id and the
  // renamed chat; a 400 says why the name was refused (taken, not a folder
  // name, a picture still drawing).
  renameChat(id: string, newId: string): Promise<{ id: string; chat: Chat }> {
    return this.req<{ id: string; chat: Chat }>(`/chats/${id}/rename`, {
      method: 'POST',
      body: JSON.stringify({ newId }),
    });
  }

  // Folds the older messages of the chat into a summary (the "Compress context"
  // action). The summary is stored as a marker message the model reads instead of
  // the lines it covers; the most recent lines stay verbatim. `compressed` says
  // whether there was anything to fold — a chat that already fits inside the
  // verbatim tail is answered as it is.
  compressContext(id: string): Promise<{ chat: Chat; compressed: boolean }> {
    return this.req<{ chat: Chat; compressed: boolean }>(`/chats/${id}/compress`, { method: 'POST' });
  }

  // Saves what the user sends: ONE message of theirs — their text and, when they
  // showed pictures, those pictures inside the same line. The characters' replies
  // are separate nextReply calls.
  postMessage(id: string, text: string, images: string[]): Promise<{ chat: Chat; message: ChatMessage }> {
    return this.req<{ chat: Chat; message: ChatMessage }>('/chats/' + id + '/messages', {
      method: 'POST',
      body: JSON.stringify({ text, images }),
    });
  }

  // The line of one chat character; reply === null — the character stayed
  // silent ([SILENT]). The frontend calls it in turn for each participant.
  // The signal lets the caller abort the request (canceling the generation).
  // `replaceLast` (regeneration): the backend replaces the last assistant
  // message with the new reply, removing it only after the new one is saved
  // — so a cancel keeps the original reply.
  nextReply(
    id: string,
    characterId: string,
    signal?: AbortSignal,
    replaceLast = false,
  ): Promise<{ chat: Chat; reply: ChatMessage | null }> {
    return this.req<{ chat: Chat; reply: ChatMessage | null }>('/chats/' + id + '/reply', {
      method: 'POST',
      body: JSON.stringify({ characterId, replaceLast }),
      signal,
    });
  }

  // Cancels the in-flight reply of the chat: the model call is aborted on the
  // server and no message is saved for it. Returns the current chat (re-sync).
  cancelReply(id: string): Promise<{ chat: Chat }> {
    return this.req(`/chats/${id}/cancel`, { method: 'POST' });
  }

  // Message edit: the text of a line, or the description (caption) of a card.
  patchMessage(chatId: string, messageId: string, patch: { text: string }): Promise<{ chat: Chat }> {
    return this.req('/chats/' + chatId + '/messages/' + messageId, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  // Edits what ONE picture of a message says about itself — the picture-editor
  // dialog: the description (what is on it), the prompt it is redrawn with, and
  // what the picture IS now (`kind`). `image` names WHICH picture of the line is
  // meant — a line may show several — and is the same field every other
  // per-picture route uses. Everything edited here is a field of the picture's
  // row of the images table, so the picture and every line that shows it are
  // never two versions of the same thing.
  patchPicture(
    chatId: string,
    messageId: string,
    image: string,
    patch: {
      description?: string;
      prompt?: string;
      kind?: 'generated' | 'file';
      refs?: string[];
      orientation?: ComfyUiOrientation;
    },
  ): Promise<{ chat: Chat }> {
    return this.req('/chats/' + chatId + '/messages/' + messageId + '/picture', {
      method: 'PATCH',
      body: JSON.stringify({ image, ...patch }),
    });
  }

  // The picture browser: every picture of the data folder with the row of the
  // images table that describes it, newest first. The picture editor reads the
  // same list for the usage counts of the picture it holds, so the two never
  // disagree about what the data folder holds.
  listPictures(): Promise<{ pictures: Picture[] }> {
    return this.req<{ pictures: Picture[] }>('/pictures');
  }

  // Edits what the images table says about a picture, wherever it came from:
  // the description, the prompt, its references and its shape; `kind` says what
  // the picture IS — "generated" keeps the generation block, "file" drops it (a
  // plain file has nothing to be redrawn from). A card of any chat that shows
  // this picture reads the change on its next poll, because the card is the row.
  editPicture(
    id: string,
    patch: {
      description?: string;
      prompt?: string;
      refs?: string[];
      orientation?: ComfyUiOrientation;
      kind?: 'generated' | 'file';
    },
  ): Promise<{ picture: Picture }> {
    return this.req<{ picture: Picture }>('/pictures', {
      method: 'PATCH',
      body: JSON.stringify({ id, ...patch }),
    });
  }

  // Brings a picture into the data folder from the browser: the path it should
  // live at, the file of it (optional — a picture can be created as the record of
  // a draw that has not happened yet) and the words it carries. The answer is the
  // new row, so the dialog can go on editing the picture it just made.
  createPicture(body: {
    id: string;
    data?: string;
    description?: string;
    prompt?: string;
    refs?: string[];
    orientation?: ComfyUiOrientation;
  }): Promise<{ picture: Picture }> {
    return this.req<{ picture: Picture }>('/pictures', { method: 'POST', body: JSON.stringify(body) });
  }

  // Draws one picture again from its own prompt, with no chat behind it. This
  // request waits for the generator (a picture of a chat is drawn in the
  // background because the dialogue must not stop; here the user is looking at
  // this one picture, and the answer can then carry the reason a draw failed).
  regeneratePicture(id: string, prompt?: string): Promise<{ picture: Picture }> {
    return this.req<{ picture: Picture }>('/pictures/regenerate', {
      method: 'POST',
      body: JSON.stringify({ id, ...(prompt !== undefined ? { prompt } : {}) }),
    });
  }

  // Renames a picture. An id is a path, so this is a real file move: the chat
  // cards and the stored reference lists that named the old path follow it.
  // A name that is taken or points outside the picture folders comes back as a
  // 400 with the reason in the banner.
  renamePicture(id: string, newId: string): Promise<{ picture: Picture }> {
    return this.req<{ picture: Picture }>('/pictures/rename', {
      method: 'POST',
      body: JSON.stringify({ id, newId }),
    });
  }

  // Deletes a picture: its file and its record go together, and every chat line
  // that shows it loses that picture. Whichever of the two is really there goes,
  // so this is also how the record of a picture whose file was removed outside the
  // app is cleared.
  deletePicture(id: string): Promise<{ deleted: string }> {
    return this.req<{ deleted: string }>('/pictures', {
      method: 'DELETE',
      body: JSON.stringify({ id }),
    });
  }

  // Puts another file under an existing picture — the "From a file" switch of the
  // editor for a picture of the data folder. The id does not move, so the cards
  // and the reference lists that name it need nothing, and the words of its row
  // stay with the picture.
  replacePictureFile(id: string, data: string): Promise<{ picture: Picture }> {
    return this.req<{ picture: Picture }>('/pictures/replace-file', {
      method: 'POST',
      body: JSON.stringify({ id, data }),
    });
  }

  // What the next picture of this chat should show, in one sentence — stage one
  // of the "From the chat" button of the DESCRIPTION field. A caption, not a
  // prompt: the user reads it, may rewrite it, and only then asks for the prompt.
  describePictureFromChat(chatId: string, messageId?: string): Promise<{ description: string }> {
    return this.req<{ description: string }>('/image/describe-from-chat', {
      method: 'POST',
      body: JSON.stringify({ chatId, messageId }),
    });
  }

  // The prompt and the reference pictures of one picture, planned from its
  // description — stage two. The references come back with the prompt: it says
  // what each of them is for, so saving one without the others would redraw
  // something else.
  composePromptFromDescription(
    chatId: string,
    description: string,
    messageId?: string,
  ): Promise<{ prompt: string; refs: string[]; name: string; orientation: ComfyUiOrientation }> {
    return this.req<{ prompt: string; refs: string[]; name: string; orientation: ComfyUiOrientation }>(
      '/image/prompt-from-description',
      { method: 'POST', body: JSON.stringify({ chatId, description, messageId }) },
    );
  }

  // Rewrites a prompt into English and shapes it for the generator
  // ("Make it English").
  tunePicturePrompt(chatId: string, prompt: string): Promise<{ prompt: string }> {
    return this.req<{ prompt: string }>('/image/tune-prompt', {
      method: 'POST',
      body: JSON.stringify({ chatId, prompt }),
    });
  }

  // One sentence about a picture ("Describe the picture"): an existing picture
  // of the data folder or a data URL of a file just picked from disk. Needs a
  // model with vision — the backend answers a clear 400 without one.
  describePicture(chatId: string, body: { image?: string; data?: string }): Promise<{ description: string }> {
    return this.req<{ description: string }>('/image/describe', {
      method: 'POST',
      body: JSON.stringify({ chatId, ...body }),
    });
  }

  // Writes the caption of ONE picture of a message that has none: the chat's
  // vision model looks at the file and its sentence becomes the picture's
  // description (the row of the images table). A picture that already has a
  // caption and a chat with nothing that can see both come back unchanged — so
  // this is safe to fire after every attachment.
  captionPicture(chatId: string, messageId: string, image: string): Promise<{ chat: Chat }> {
    return this.req<{ chat: Chat }>('/image/caption', {
      method: 'POST',
      body: JSON.stringify({ chatId, messageId, image }),
    });
  }

  // Deletes the message and all subsequent ones in the chat.
  deleteMessageFrom(chatId: string, messageId: string): Promise<{ chat: Chat }> {
    return this.req('/chats/' + chatId + '/messages/' + messageId, { method: 'DELETE' });
  }

  // Deletes a single message (the rest of the chat is kept as is).
  deleteMessage(chatId: string, messageId: string): Promise<{ chat: Chat }> {
    return this.req('/chats/' + chatId + '/messages/' + messageId + '?single=1', {
      method: 'DELETE',
    });
  }

  // Regenerates a card's picture from its stored prompt. The server marks it
  // "pending" right away (the generation runs in the background) and returns
  // the updated chat; the result arrives with the next poll. An optional
  // `prompt` (the "edit prompt then regenerate" flow) overrides the stored one.
  regenerateImage(
    chatId: string,
    messageId: string,
    image: string,
    prompt?: string,
  ): Promise<{ chat: Chat }> {
    return this.req(`/chats/${chatId}/messages/${messageId}/regenerate-image`, {
      method: 'POST',
      body: JSON.stringify({ image, prompt }),
    });
  }

  // Replaces a ready message image with a file the user picked (a data URL):
  // the server saves it into the chat's folder (reusing an identical picture it
  // already has rather than copying) and swaps it for the old one.
  replaceImage(chatId: string, messageId: string, image: string, data: string): Promise<{ chat: Chat }> {
    return this.req(`/chats/${chatId}/messages/${messageId}/replace-image`, {
      method: 'POST',
      body: JSON.stringify({ image, data }),
    });
  }

  // Cancels the in-flight generation of one message image. The image becomes
  // the "failed" (broken) one with the Regenerate button.
  cancelImage(chatId: string, messageId: string, image: string): Promise<{ chat: Chat }> {
    return this.req(`/chats/${chatId}/messages/${messageId}/cancel-image`, {
      method: 'POST',
      body: JSON.stringify({ image }),
    });
  }

  // A picture the user asked for in their own words: it belongs to THEIR line,
  // so the sentence becomes the caption of a new picture of that message, shown
  // "pending" at once, and the model turns the words into a drawing prompt plus
  // a reference set before the generator draws it — all in the background, so
  // the answer already carries the placeholder.
  requestPicture(chatId: string, text: string): Promise<{ chat: Chat; message: ChatMessage }> {
    return this.req<{ chat: Chat; message: ChatMessage }>(`/chats/${chatId}/picture-request`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
  }

  // The 🖼 button: a file from the disk as a NEUTRAL picture of this
  // conversation — a card of its own, owned by nobody but the chat, so its file
  // goes to the chat's folder (unless the app already holds exactly these bytes).
  addPictureFile(chatId: string, data: string): Promise<{ chat: Chat; message: ChatMessage }> {
    return this.req<{ chat: Chat; message: ChatMessage }>(`/chats/${chatId}/picture-file`, {
      method: 'POST',
      body: JSON.stringify({ data }),
    });
  }

  // A file from disk that becomes a REFERENCE picture of the conversation: the
  // bytes are filed in the chat's own folder (an identical picture the app
  // already holds gives its id back rather than a copy) and only the id comes
  // back — no line shows this picture, it is an ingredient a prompt names.
  importPicture(chatId: string, data: string, name?: string): Promise<{ id: string }> {
    return this.req<{ id: string }>(`/chats/${chatId}/picture-import`, {
      method: 'POST',
      body: JSON.stringify({ data, ...(name ? { name } : {}) }),
    });
  }

  // The picture of the user's turn: the model plans it from the dialogue and
  // the generator draws it, both in the background. The answer comes back with
  // the placeholder card already in the chat, so the user can go on writing.
  autoImage(chatId: string): Promise<{ chat: Chat }> {
    return this.req(`/chats/${chatId}/auto-image`, { method: 'POST' });
  }

  // Whether an image generator is available (any enabled one that answers), what
  // each ComfyUI server offers (its address, and per model its sizes, its model
  // file and its LoRA folder — so nothing here has to be typed by hand) and the
  // languages a picture's description can be written in.
  imageStatus(): Promise<ImageGenStatus> {
    return this.req<ImageGenStatus>('/image/status');
  }

  // The same answer as imageStatus(), but the server re-probes the generators
  // first. The picture menu calls it when it opens: a probe that ran while a
  // server was still booting must not keep the 🎨 / 📷 buttons hidden for the
  // whole session.
  refreshImageStatus(): Promise<ImageGenStatus> {
    return this.req<ImageGenStatus>('/image/status/refresh', { method: 'POST' });
  }

  // The URL of an image by its id (a path relative to the data folder).
  mediaUrl(id: string): string {
    return API + '/media?path=' + encodeURIComponent(id);
  }
}
