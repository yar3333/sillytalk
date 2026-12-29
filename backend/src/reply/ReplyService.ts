import fs from "fs";
import { Character } from "../characters/Character";
import { CharactersService } from "../characters/CharactersService";
import { Chat } from "../chats/Chat";
import {
  ChatMessage,
  ImageGenerationData,
  dialogueAfterSummary,
  isImageMessage,
  isSummaryMessage,
  summaryMarkerIndex,
} from "../chats/ChatMessage";
import { ChatsService } from "../chats/ChatsService";
import { ConfigurationService } from "../configuration/ConfigurationService";
import { Model } from "../configuration/Model";
import { pictureLanguageName } from "../configuration/PictureLanguage";
import { PathHelper } from "../shared/PathHelper";
import { PictureRefTag } from "../shared/PictureRefTag";
import { createToken } from "../di";
import { ImageBrief, ImageCastMember, ImagePromptPlan, TextGenerationService } from "../text_generation/TextGenerationService";
import { ImageGenerationService } from "../image_generation/ImageGenerationService";
import { ImageGenerationRecord, PictureOrientation } from "../shared/ImageMeta";
import { ImageMetaService } from "../images/ImageMetaService";
import { ImageJob } from "../image_generation/ImageJob";
import { PersonsService } from "../persons/PersonsService";

// The DI token of the reply service (registered in index.ts).
export const DI_REPLY_SERVICE = createToken<ReplyService>("ReplyService");

// Where the file of a picture of this conversation lives — and therefore whose
// it is: an image id IS its path relative to the data folder, so the folder the
// file lands in is the whole answer to "who does this picture belong to", and no
// message or row needs an owner field beside it.
type PictureTarget =
  | { folder: "chat"; chatId: string }
  | { folder: "person"; personId: string }
  | { folder: "character"; characterId: string };

// What a planning call is given about the conversation: the numbered catalogue
// of pictures to draw from, the cast expressed IN that numbering, and how many
// pictures the budget left out of the list (so the model is not silently shown a
// part of the library and told it is all of it).
type PictureMaterial = { images: ImageBrief[]; cast: ImageCastMember[]; omitted: number };

// The top-level reply service: the orchestration of an AI reply (the system
// prompt, the history, the model call, the [SILENT] parsing, saving the
// message) and of the pictures of a conversation — attaching them to a line,
// drawing one on request, planning one for the user's turn, regenerating and
// cancelling. It also keeps the in-flight reply registry (the frontend asks for
// the replies one at a time; the /cancel route aborts the model call).
//
// It sits ABOVE the domain services (characters, persons, chats, text
// generation, image generation, configuration) and is HTTP-agnostic: it
// returns the results the routes layer applies (a saved chat, a message, or a
// typed failure).
//
// Two kinds of picture exist, and the difference is whose line carries them. A
// person's pictures ride INSIDE their line: the user's 📎 attachments and 🎨
// requests, and a character's picture markers ([IMAGE_BY_ID] / [IMAGE_BY_PROMPT],
// executed here so a character can show a picture without ever holding a file or
// writing a drawing prompt). The NEUTRAL card — a message that is one picture and
// belongs to the conversation alone — is what the two controls that hand a
// picture to the chat make: the 🖼 disk pick and the 📷 picture of the turn. What
// a picture shows is never on the message: it is the picture's row of the images
// table, and the folder of its id says whose it is.
export class ReplyService {
  constructor(
    private readonly characters: CharactersService,
    private readonly persons: PersonsService,
    private readonly chats: ChatsService,
    private readonly textGeneration: TextGenerationService,
    private readonly imageGeneration: ImageGenerationService,
    private readonly configuration: ConfigurationService,
    // The images table, read for one thing: what the pictures a character owns
    // show. A model cannot pick a reference it cannot read about, and the
    // caption of a picture lives only there.
    private readonly imageMeta: ImageMetaService,
  ) {}

  // The model the replies run on: the config's global chatModel, else the first
  // model of the config. Null when the config has no models at all. (The chat
  // does not carry a model any more — the header's chip writes the setting for
  // the whole app.)
  resolveChatModel(): Model | null {
    return this.textGeneration.resolveModel(this.configuration.loadConfig());
  }

  // The model that describes pictures: the config's visionModel, else the chat
  // model when it can see, else the first model of the config that can. Null
  // when nothing in the config has vision.
  resolveVisionModel(): Model | null {
    return this.textGeneration.resolveVisionModel(this.configuration.loadConfig());
  }

  // The model that writes the picture prompts (the 📷 planner and "From the
  // chat"): the config's imagePromptModel when it names a model, else the chat
  // model. The rule lives in TextGenerationService.
  resolveImagePromptModel(): Model | null {
    return this.textGeneration.resolveImagePromptModel(this.configuration.loadConfig());
  }

  // The language of a picture's DESCRIPTION — the config's pictureLanguage,
  // English when it is absent or names a language the app does not know. It
  // covers every caption the app writes: the vision helpers, the caption of an
  // attached picture and the description of the 📷 plan. The generation prompt
  // is English regardless — the generators expect English.
  resolvePictureLanguage(): string {
    return pictureLanguageName(this.configuration.loadConfig().pictureLanguage);
  }

  // The name recorded with a picture ("which model wrote this prompt"): the
  // global chat model's key, or "" when the config has none (an empty value is
  // dropped from the row, so it never becomes a field that says nothing).
  private chatModelName(): string {
    return this.resolveChatModel()?.name ?? "";
  }

  // The in-flight reply per chat: the controller is registered here so the
  // cancel route can abort the model call, while the /reply handler keeps it
  // to detect the cancellation.
  private readonly inFlightReplies = new Map<string, AbortController>();

  // Registers the in-flight reply of the chat and returns its controller.
  beginReply(chatId: string): AbortController {
    const ctrl = new AbortController();
    this.inFlightReplies.set(chatId, ctrl);
    return ctrl;
  }

  // Removes the in-flight reply of the chat (the /reply handler finished).
  endReply(chatId: string, ctrl: AbortController): void {
    if (this.inFlightReplies.get(chatId) === ctrl) this.inFlightReplies.delete(chatId);
  }

  // Cancels the in-flight reply of the chat: the model call is aborted and no
  // message is saved for it. A no-op when nothing is generating.
  cancelReply(chatId: string): void {
    this.inFlightReplies.get(chatId)?.abort();
  }

  // ---- context compression ----

  // Whether the dialogue would fill the context: the lines the model reads line
  // by line (everything after the summary marker) are at least `compressAtFraction`
  // of the model's context AND there is something older to fold away. A chat that
  // fits inside the verbatim tail is never compressed.
  private static needsCompression(chat: Chat, model: Model): boolean {
    const dialogue = dialogueAfterSummary(chat.messages);
    if (dialogue.length <= ReplyService.compressKeepMessages) return false;
    return TextGenerationService.historyTokens(dialogue) >= ReplyService.compressAtFraction * model.contextSize;
  }

  // Folds the older part of the chat into a summary — the manual "Compress
  // context" action and the auto-compression of a reply share this. The summary
  // becomes a "summary" message placed right before the most recent lines:
  // everything before it is covered by its text (and the model reads that text
  // instead of those lines), everything after it stays verbatim. Throws when the
  // model call fails — the caller decides what that means (the route answers an
  // error; the auto-compression of a reply lets the reply go through
  // uncompressed). `compressed` says whether there was anything to fold.
  async compressContext(
    chatId: string,
    model: Model,
    signal?: AbortSignal,
  ): Promise<{ chat: Chat; compressed: boolean }> {
    const chat = this.chats.get(chatId);
    if (!chat) throw new Error("Chat not found");
    const compressed = await this.compressInChat(chat, model, signal);
    return { chat: this.chats.get(chatId) ?? chat, compressed };
  }

  // The compression itself, on an in-memory chat: fold everything older than the
  // last `compressKeepMessages` lines — plus any summary that is already there,
  // so a re-compression rolls the old summary forward instead of re-summarizing
  // the whole chat — into one new summary message, and save. Returns false when
  // there is nothing older to fold or the model said nothing: the chat is left
  // exactly as it was.
  private async compressInChat(chat: Chat, model: Model, signal?: AbortSignal): Promise<boolean> {
    const markerIndex = summaryMarkerIndex(chat.messages);
    const existing = markerIndex >= 0 ? chat.messages[markerIndex] : undefined;
    const regular = chat.messages.filter((m) => !isSummaryMessage(m));
    const keep = Math.min(ReplyService.compressKeepMessages, regular.length);
    const tail = regular.slice(regular.length - keep);
    const older = regular.slice(0, regular.length - keep);
    if (older.length === 0) return false;
    const summary = (await this.textGeneration.summarizeHistory(model, existing?.text, older, signal)).trim();
    if (!summary) return false;
    const marker: ChatMessage = {
      id: PathHelper.newId(),
      role: "assistant",
      kind: "summary",
      text: summary,
      images: [],
      timestamp: older[older.length - 1]?.timestamp ?? Date.now(),
    };
    chat.messages = [...older, marker, ...tail];
    this.chats.save(chat);
    return true;
  }

  // ---- the character's reply ----

  // How many pictures one line of the dialogue may ask for. A picture is the
  // expensive thing in this app — one model call to plan it and a minute on a
  // GPU to draw it — and a character that discovers it can attach things will
  // happily attach five, so the limit is not a style preference.
  private static readonly maxPicturesPerLine = 2;

  // Context compression. When the dialogue the model would read line by line
  // (everything after the summary marker) reaches this fraction of the model's
  // context, the older lines are folded into a summary — a "summary" message the
  // model reads INSTEAD of them — so a long chat keeps the story without carrying
  // its whole history. The most recent `compressKeepMessages` lines always stay
  // verbatim: a summary of what just happened is worse than the lines themselves.
  private static readonly compressAtFraction = 0.7;
  private static readonly compressKeepMessages = 8;

  // Generates and appends a reply of the given character to the chat.
  // Returns null when the character stays silent (the reply is exactly
  // [SILENT]). The common part of a normal send, "another message from the AI"
  // (empty send) and regeneration: system prompt, history, the model call,
  // saving. The author (characterId) is stored on the message.
  //
  // The reply is text — a character has no picture to send or draw. The
  // pictures the user shared still reach the model: as image files for a model
  // with vision, as their descriptions for one without.
  //
  // `replaceLast` (regeneration): the last assistant message is being
  // replaced — it is excluded from the history (the model writes a fresh line)
  // and removed from the chat ONLY after the new reply is saved, so a cancel
  // or a model error keeps the original reply.
  async appendAssistantReply(
    chat: Chat,
    model: Model,
    characterId: string,
    signal?: AbortSignal,
    replaceLast = false,
  ): Promise<ChatMessage | null> {
    const character = this.characters.get(characterId);
    if (!character) return null;
    // The other character participants: in a group chat the prompt explains
    // the reply order and allows staying silent.
    const fellows = chat.characterIds
      .filter((id) => id !== characterId)
      .map((id) => this.characters.get(id))
      .filter((c): c is Character => c !== null);
    const person = chat.userId ? this.persons.get(chat.userId) : (this.persons.list()[0] ?? null);
    // What the character may show: its own pictures, numbered exactly the way
    // the prompt numbers them, because that list is what [IMAGE_BY_ID] counts.
    const own = this.characterPictureCatalog(characterId);
    // The context is filling up: fold the older lines into a summary first, so
    // this reply — and every later one — reads the summary instead of the whole
    // history. A failed compression must not cost the reply: it goes through with
    // the history as it is (trimHistory still guards the overflow).
    if (ReplyService.needsCompression(chat, model)) {
      try {
        await this.compressInChat(chat, model, signal);
      } catch {
        /* the reply proceeds uncompressed */
      }
    }
    // The summary the model reads in place of the folded lines (empty when the
    // chat was never compressed).
    const summaryIndex = summaryMarkerIndex(chat.messages);
    const summary = summaryIndex >= 0 ? chat.messages[summaryIndex].text.trim() : "";
    const system =
      this.textGeneration.systemPromptFor(character, person, fellows, own) +
      (summary ? `\n\nSummary of the conversation so far: ${summary}` : "") +
      (chat.systemSuffix ? `\n${chat.systemSuffix}` : "");

    // In a group chat we label lines with authors — the model must understand
    // who said what. With a single character and a single persona the history
    // is left as-is. The chat's personas are derived from message authors;
    // there is no Chat.userIds.
    // The character authors are the ids the messages actually carry, resolved
    // through the whole catalog — a character that was toggled out of the chat
    // keeps its name on the lines it already said (and the count of voices
    // takes it into account, so those lines stay labeled).
    const authorIds = [
      ...new Set(chat.messages.map((m) => m.characterId).filter((id): id is string => !!id)),
    ];
    const multi =
      new Set([...chat.characterIds, ...authorIds]).size > 1 ||
      new Set(chat.messages.map((m) => m.userId)).size > 1;
    // The message being regenerated stays in the chat (visible to the user)
    // but is not part of the history the model sees — it is being replaced.
    const replacedIndex = replaceLast && chat.messages.length > 0 ? chat.messages.length - 1 : -1;
    const replacedMessage =
      replacedIndex !== -1 && chat.messages[replacedIndex]?.role === "assistant" ? chat.messages[replacedIndex] : null;
    // The dialogue the model reads: the lines AFTER the summary marker (the
    // marker's own text went into the system prompt above). Without a marker,
    // the whole chat.
    const history = this.textGeneration.trimHistory(
      this.textGeneration.labelHistory(
        dialogueAfterSummary(chat.messages).filter((m) => m !== replacedMessage && !m.error),
        Object.fromEntries(
          authorIds.map((id) => [id, this.characters.get(id)?.name ?? id] as const),
        ),
        Object.fromEntries(
          [...new Set(chat.messages.map((m) => m.userId).filter((id): id is string => !!id))].map(
            (id) => [id, this.persons.get(id)?.name ?? id] as const,
          ),
        ),
        multi,
      ),
      model.contextSize,
    );

    // A reminder at the end of the context: weak models forget whose turn it
    // is near the end of the history and keep speaking for the previous
    // speaker.
    const replyText = await this.textGeneration.chatCompletion(
      model,
      system,
      history,
      `The next reply is the line of the character ${character.name}. ` +
        'Write strictly in the first person of this character ("I"), ' +
        "do not write for the other characters or for the user. " +
        "If you have absolutely nothing to add to the conversation, output exactly [SILENT] instead of a reply. " +
        "Keep the reply short: 2–5 sentences, one paragraph.",
      signal,
    );

    // The character may have stayed silent (exactly [SILENT]) — no chat message.
    const spoken0 = this.textGeneration.parseSilence(replyText);
    if (spoken0 === null) return null;
    // Strip "Bob: …" / "Carol: Carol: …" — copies of author labels from the
    // history.
    const said = this.textGeneration.stripNamePrefixes(spoken0, [
      character.name,
      ...fellows.map((c) => c.name),
    ]);
    // The picture markers are an instruction to the APP, not part of what the
    // character said: they are read here and stripped, so neither the reader nor
    // the next model call ever has to look at a file name.
    const markers = this.textGeneration.parsePictureMarkers(said, own.map((p) => p.id));
    const spoken = markers.text;
    // The pictures the line shows. A character shares a picture the way she
    // says anything else, so it rides INSIDE her line — under her words, with
    // her name and avatar over it — instead of becoming a card of its own beside
    // it. The new ones her markers asked for are reserved here and named in the
    // message right away, so the line the reader sees already carries the picture
    // that is still being drawn.
    const slots = ReplyService.maxPicturesPerLine;
    const attach = markers.attachIds.slice(0, slots);
    const draw = markers.requests.slice(0, slots - attach.length);
    const drawn = draw.map(() => this.characters.reservedPictureId(characterId, "a picture"));

    const assistantMsg: ChatMessage = {
      id: PathHelper.newId(),
      role: "assistant" as const,
      kind: "text",
      characterId,
      text: spoken,
      images: [...attach, ...drawn],
      timestamp: Date.now(),
    };
    // The chat the reply is saved into is RE-READ from disk: the model call took
    // seconds, and a concurrent change in the meantime (a message deleted or
    // added, a picture the user attached) must not be clobbered by the
    // request-time snapshot. The regeneration removal rides on the same
    // re-read: the replaced message is dropped only when it is still the last
    // line (a cancel or an error never reaches here — the original stays; a
    // manual delete in the meantime leaves nothing to remove).
    const fresh = this.chats.get(chat.id);
    if (!fresh) return null; // the chat was deleted while the model ran
    if (replacedMessage) {
      const idx = fresh.messages.findIndex((m) => m.id === replacedMessage.id);
      if (idx === fresh.messages.length - 1) fresh.messages.splice(idx, 1);
    }
    // A line that is nothing but a marker says it with its picture alone — and
    // the picture IS the line now, so the message exists (an empty bubble with
    // nothing in it would be the only thing on screen).
    const saysSomething = spoken.length > 0 || assistantMsg.images.length > 0;
    if (saysSomething) fresh.messages.push(assistantMsg);
    this.chats.save(fresh);

    // The draws start after the line is saved: each one writes its row, marks
    // its picture "pending" in the line that already names it, and runs the plan
    // and the generator in the background.
    for (let i = 0; i < draw.length; i++) {
      this.startRequestedPicture(fresh, assistantMsg, drawn[i], draw[i], {
        folder: "character",
        characterId,
      });
    }
    return saysSomething ? assistantMsg : null;
  }

  // What a character can show in a reply: its avatar first (the one picture the
  // user picked to BE its face), then the rest of its folder — the same list the
  // picture planner offers as its look references, and in the same order, so the
  // character and the generator never disagree about which picture is its face.
  // Capped: a folder of fifty photos would crowd the rest of the prompt out, and
  // a model given thirty options picks none of them.
  private characterPictureCatalog(characterId: string): Array<{ id: string; description?: string }> {
    const avatar = this.characters.getAvatarId(characterId);
    const ids = [...new Set([avatar, this.characters.pictureIdsOf(characterId)].flat().filter((id): id is string => !!id))];
    const rows = this.imageMeta.getMany(ids);
    return ids.slice(0, 12).map((id) => {
      const shows = typeof rows.get(id)?.description === "string" ? (rows.get(id)?.description as string).trim() : "";
      return shows ? { id, description: shows } : { id };
    });
  }

  // ---- the user's pictures ----

  // The user sends a line: their text and the pictures they show go into ONE
  // message, so a photo reads under their name and their own words, not as a
  // card of nobody beside it. Every attached picture is filed first (see
  // storeAttachment for the folder its bytes land in) and the line then carries
  // the ids it came back with.
  attachUserImages(chatId: string, text: string, images: unknown[]): { chat: Chat; message: ChatMessage } | null {
    const fresh = this.chats.get(chatId);
    if (!fresh) return null;
    const ids: string[] = [];
    for (const item of images) {
      const id = this.storeAttachment(fresh, item);
      if (id && !ids.includes(id)) ids.push(id);
    }
    const caption = text.trim();
    if (!caption && ids.length === 0) return null;
    return { chat: fresh, message: this.chats.addUserMessage(fresh, caption, ids) };
  }

  // Where the bytes of one 📎 attachment go.
  //
  // A picture the user shows belongs to the PERSON who shows it, so a new file
  // lands in that persona's folder (users/<id>/), not in one chat's: the same
  // photo shown tomorrow in another chat is the same picture with the same
  // description, and the persona's folder is where the user finds it again. The
  // id says whose it is — which is why the message needs no owner field.
  // The check comes before the write: a picture whose bytes already live
  // anywhere in the data folders is used by its EXISTING id rather than copied
  // (ImageMetaService.findPictureByContent, the same rule the avatars follow),
  // and an id that arrives instead of a file is kept as it stands — the user
  // pointed at a picture the app already has.
  //
  // Without a persona there is nobody's folder to write into, so the chat's own
  // folder takes the file. A garbage item gives null and is dropped.
  private storeAttachment(chat: Chat, item: unknown): string | null {
    if (typeof item !== "string" || !item) return null;
    if (item.startsWith("data:")) {
      try {
        return chat.userId
          ? this.persons.storePicture(chat.userId, item)
          : this.chats.saveImage(chat.id, item);
      } catch {
        return null; // not a readable picture — nothing was written
      }
    }
    return this.chats.existingImageIds([item])[0] ?? null;
  }

  // ---- a picture somebody asked for in their own words ----

  // The user pressed 🎨, wrote what they want to see (any language, a character's
  // name in it is allowed and welcome — see composeImagePromptFromDescription) and
  // pressed OK. The request becomes a line of THEIR OWN carrying a pending
  // picture, and the answer comes back at once: the plan and the drawing run in
  // the background and the client's polling shows the placeholder becoming the
  // picture, so typing and sending are never blocked.
  //
  // Returns the saved chat and the message, or null when there is no such chat
  // or nothing was asked for.
  requestPicture(chatId: string, request: string): { chat: Chat; message: ChatMessage } | null {
    const fresh = this.chats.get(chatId);
    if (!fresh) return null;
    const asked = request.trim();
    if (!asked) return null;
    const target = this.userPictureTarget(fresh);
    const placeholder = this.reservePictureId(target, "a picture");
    const message = this.chats.addUserMessage(fresh, "", [placeholder]);
    this.startRequestedPicture(fresh, message, placeholder, asked, target);
    return { chat: fresh, message };
  }

  // A ready picture the user picked from disk, as a NEUTRAL card of the
  // conversation (the 🖼 button beside the 🎨 one). This is the other kind of
  // picture message: one that belongs to nobody but the chat, which is why its
  // file goes to the CHAT's folder — the id says so — and why it carries no
  // author. Nothing is generated, so the card arrives ready, and a byte-identical
  // picture the app already owns is used by its existing id, not copied.
  //
  // Returns the saved chat and the card, or null when there is no such chat or
  // the payload is not a picture.
  addPictureFile(chatId: string, dataUrl: string): { chat: Chat; message: ChatMessage } | null {
    const fresh = this.chats.get(chatId);
    if (!fresh) return null;
    let id: string;
    try {
      id = this.chats.saveImage(chatId, dataUrl);
    } catch {
      return null;
    }
    return {
      chat: fresh,
      message: this.chats.addImageMessage(fresh, id, { generation: { source: "upload" } }),
    };
  }

  // Where a picture of a conversation lives, and therefore whose it is: the id
  // of a picture is its path, so the folder it names is the whole answer to
  // "who does this belong to" — a character's, a persona's, or the chat's.
  private userPictureTarget(chat: Chat): PictureTarget {
    return chat.userId ? { folder: "person", personId: chat.userId } : { folder: "chat", chatId: chat.id };
  }

  // The id a new picture of a target will be written under. The folder is the
  // target's own and the file does not exist yet — a picture that still has to
  // be drawn reserves its name first, so the message can already point at it.
  private reservePictureId(target: PictureTarget, nameHint: string): string {
    if (target.folder === "person") return this.persons.reservedPictureId(target.personId, nameHint);
    if (target.folder === "character") {
      return this.characters.reservedPictureId(target.characterId, nameHint);
    }
    return this.chats.reservedImageId(target.chatId, nameHint);
  }

  // The picture a request starts with: the placeholder is already named in the
  // message that shows it, so this writes what the picture says about itself —
  // the request as its caption (the words it was asked for are what the card
  // reads as its caption, in the user's language or the character's) — marks it
  // "pending" and starts the background plan-and-draw.
  //
  // A picture a character's marker asked for was written by the model, and the
  // picture browser shows such a picture's fields differently from one the user
  // typed; the file also lands in the CHARACTER's folder and joins its starter
  // set, so the face it establishes is hers in the next scene.
  private startRequestedPicture(
    chat: Chat,
    message: ChatMessage,
    image: string,
    request: string,
    target: PictureTarget,
  ): void {
    const source: ImageGenerationData["source"] = target.folder === "character" ? "auto" : "manual";
    this.chats.setMessageImageStatus(chat.id, message.id, image, "pending");
    // The line the caller keeps in its own copy of the chat says "pending" too:
    // this is the answer the client gets, so it is what draws the spinner and
    // starts the polling, and it is what the Cancel button of this very picture
    // is enabled by (cancelImage only cancels a picture that says pending).
    message.imageStatus = { ...(message.imageStatus ?? {}), [image]: "pending" };
    this.chats.writeImageMeta(image, request, {
      source,
      model: this.chatModelName(),
      createdAt: new Date().toISOString(),
    });
    void this.runPictureRequest(chat.id, message.id, image, request, target);
  }

  // The background half of a requested picture: ask the model for the drawing
  // prompt and the references the words imply, repoint the placeholder at the
  // readable name the plan chose, and run the generator on it.
  //
  // The reference set is the point of the model call rather than a detail of it:
  // a request may name the people of the story, and a generator that has never
  // heard those names needs the picture of the face instead of the name (see
  // finishPlan, which assembles the references and the sentence that binds them).
  //
  // Each step re-reads the card — the user may have cancelled or deleted it while
  // the model was thinking, and a cancelled card stays cancelled.
  private async runPictureRequest(
    chatId: string,
    messageId: string,
    placeholder: string,
    request: string,
    target: PictureTarget,
  ): Promise<void> {
    const giveUp = (error: string): void => {
      this.chats.setMessageImageStatus(chatId, messageId, placeholder, "failed", error);
    };
    try {
      const chat = this.chats.get(chatId);
      if (!chat) return;
      const model = this.resolveImagePromptModel();
      if (!model) {
        giveUp("No model configured for the chat");
        return;
      }
      const maxRefs = this.imageGeneration.maxReferenceCount();
      const material = this.pictureMaterial(chat, messageId, maxRefs);
      const plan = await this.textGeneration.composeImagePromptFromDescription(model, {
        description: request,
        context: this.conversationBrief(chat, messageId),
        images: material.images,
        cast: material.cast,
        maxRefs,
        omittedPictures: material.omitted,
        ...(chat.stylePrompt ? { style: chat.stylePrompt } : {}),
      });
      if (!plan) {
        giveUp("The model did not describe a picture to draw");
        return;
      }
      // Cancelled or deleted while the model was thinking — leave it as the user
      // left it.
      if (!this.pictureIsPending(chatId, messageId, placeholder)) return;
      const done = await this.finishPlan(chat, plan, material);
      // The English pass of the plan is another model call — the card can be
      // cancelled while it runs.
      if (!this.pictureIsPending(chatId, messageId, placeholder)) return;
      const source: ImageGenerationData["source"] = target.folder === "character" ? "auto" : "manual";
      const id = this.reservePictureId(target, done.name);
      // The rename carries the row along — the request that is its caption
      // travels with it, so the caption of the finished picture is still the
      // words it was asked for.
      if (!this.chats.replaceMessageImageId(chatId, messageId, placeholder, id)) return;
      this.chats.setMessageImageStatus(chatId, messageId, id, "pending");
      const generation: ImageGenerationData = {
        prompt: done.prompt,
        refs: done.refs.length > 0 ? done.refs : undefined,
        source,
        model: model.name,
        orientation: done.orientation,
        createdAt: new Date().toISOString(),
      };
      this.writePlanMeta(id, request, generation);
      this.startChatImageJob(
        id,
        done.prompt,
        done.refs,
        chatId,
        {
          prompt: done.prompt,
          refs: done.refs,
          source,
          model: model.name,
        },
        done.orientation,
      );
    } catch (err) {
      giveUp((err as Error).message);
    }
  }

  // ---- the picture of the user's turn ----

  // Draws the picture the app picks for the user's own turn, planned by the model
  // from the whole dialogue — nothing of it was asked for, which is what makes it
  // different from the 🎨 dialog. The call returns as soon as the placeholder
  // card is in the chat: the planning and the generation run in the background,
  // so the user can keep writing and send their own message meanwhile, and the
  // client's polling shows the placeholder becoming the picture.
  //
  // Returns the saved chat with the placeholder, or null when the chat is gone.
  // The card's Cancel button works the usual way — the background run notices
  // it before it reaches the generator.
  requestUserTurnImage(chatId: string): Chat | null {
    const fresh = this.chats.get(chatId);
    if (!fresh) return null;
    // A provisional id: the model has not named the picture yet. The card is
    // repointed at the readable name once the plan is in.
    const placeholder = this.chats.reservedImageId(fresh.id, "a picture for the conversation");
    const message = this.chats.addImageMessage(fresh, placeholder, {
      generation: { source: "auto", model: this.chatModelName(), createdAt: new Date().toISOString() },
      status: "pending",
    });
    void this.runUserTurnImage(fresh.id, message.id, placeholder);
    return fresh;
  }

  // The background half of requestUserTurnImage, in the two stages every picture
  // of this app is planned in: first the model says in one sentence what the
  // next picture shows, then that sentence becomes the generator's prompt and its
  // reference set. The split is what the user sees — the card stops being an
  // anonymous spinner the moment the first call answers and reads as the idea it
  // is going to draw, and the same sentence is what he can correct afterwards in
  // the picture editor.
  //
  // Each step re-reads the card — the user may have cancelled or deleted it while
  // the model was thinking, and a cancelled card stays cancelled.
  private async runUserTurnImage(chatId: string, messageId: string, placeholder: string): Promise<void> {
    const giveUp = (error: string): void => {
      this.chats.setMessageImageStatus(chatId, messageId, placeholder, "failed", error);
    };
    try {
      const chat = this.chats.get(chatId);
      if (!chat) return;
      const model = this.resolveImagePromptModel();
      if (!model) {
        giveUp("No model configured for the chat");
        return;
      }
      const maxRefs = this.imageGeneration.maxReferenceCount();
      const material = this.pictureMaterial(chat, messageId, maxRefs);
      const description = await this.textGeneration.composePictureDescription(model, {
        scene: this.dialogueForImage(chat, messageId),
        cast: material.cast,
        images: material.images,
        omittedPictures: material.omitted,
        language: this.resolvePictureLanguage(),
        ...(chat.stylePrompt ? { style: chat.stylePrompt } : {}),
      });
      if (!description) {
        giveUp("The model did not describe a picture to draw");
        return;
      }
      // Cancelled or deleted while the model was thinking — leave it as the
      // user left it.
      if (!this.pictureIsPending(chatId, messageId, placeholder)) return;
      // The idea goes onto the card before the drawing exists: the caption is the
      // picture's row, so the user reads what the picture is going to be while it
      // is still only a placeholder.
      this.writePlanMeta(placeholder, description);
      // The words of a neutral card ARE its caption, so the line mirrors the row
      // as it stands now — which is the user's sentence if he fixed it meanwhile.
      this.chats.setMessageText(chatId, messageId, this.captionOf(placeholder) ?? description);
      const plan = await this.textGeneration.composeImagePromptFromDescription(model, {
        description,
        context: this.conversationBrief(chat, messageId),
        images: material.images,
        cast: material.cast,
        maxRefs,
        omittedPictures: material.omitted,
        ...(chat.stylePrompt ? { style: chat.stylePrompt } : {}),
      });
      if (!plan) {
        giveUp("The model did not describe a picture to draw");
        return;
      }
      // Cancelled or deleted while the model was thinking — leave it as the
      // user left it.
      if (!this.pictureIsPending(chatId, messageId, placeholder)) return;
      const done = await this.finishPlan(chat, plan, material);
      // The English pass of the plan is another model call — the card can be
      // cancelled while it runs.
      if (!this.pictureIsPending(chatId, messageId, placeholder)) return;
      const id = this.chats.reservedImageId(chatId, done.name);
      if (!this.chats.replaceMessageImageId(chatId, messageId, placeholder, id)) return;
      this.chats.setMessageImageStatus(chatId, messageId, id, "pending");
      const generation: ImageGenerationData = {
        prompt: done.prompt,
        refs: done.refs.length > 0 ? done.refs : undefined,
        source: "auto",
        // the PLANNER wrote this prompt — that is what the row remembers
        model: model.name,
        orientation: done.orientation,
        createdAt: new Date().toISOString(),
      };
      // The caption of the finished picture is the stage-one sentence (the plan
      // of a description answers no description of its own — the sentence it was
      // handed is the caption).
      this.writePlanMeta(id, description, generation);
      this.chats.setMessageText(chatId, messageId, this.captionOf(id) ?? description);
      this.startChatImageJob(
        id,
        done.prompt,
        done.refs,
        chatId,
        {
          prompt: done.prompt,
          refs: done.refs,
          source: "auto",
          model: model.name,
        },
        done.orientation,
      );
    } catch (err) {
      giveUp((err as Error).message);
    }
  }

  // Whether a picture of a message still waits for its file (the message is
  // there, shows that picture and marks it "pending").
  private pictureIsPending(chatId: string, messageId: string, imageId: string): boolean {
    const msg = this.chats.get(chatId)?.messages.find((m) => m.id === messageId);
    return msg?.imageStatus?.[imageId] === "pending";
  }

  // Everything the picture-planning calls need to know about the conversation:
  // who is in it and what happened, as plain text. A plan is a text call — the
  // pictures are described, not shown — so any model can make one.
  // The card being filled right now is left out: it is the app's own
  // placeholder, not something that happened in the dialogue.
  //
  // Only the TAIL of the dialogue is shown: a plan is about the picture of the
  // next moment, and the call has to stay inside the model's context — an
  // overflow is a provider error, which reaches the user as a broken card in
  // place of his picture. The picture catalogue has the same shape of limit
  // (chatPictureBriefs).
  private static readonly BRIEF_MESSAGES = 24;
  private static readonly BRIEF_CHARS = 8000;
  private static readonly BRIEF_LINE_CHARS = 1200;

  private conversationBrief(chat: Chat, exceptMessageId?: string): string {
    const persona = this.persons.get(chat.userId);
    const personaLook = this.visualLine(persona?.description ?? "");
    const said = chat.messages.filter((m) => !m.error && m.id !== exceptMessageId);
    const lines = said.slice(-ReplyService.BRIEF_MESSAGES).map((m) => {
      const words = m.text.trim();
      const shown = m.images
        .map((id) => m.pictures?.[id]?.description?.trim() || "a picture with no description")
        .map((shows) => `[a picture shows: ${shows}]`);
      const line = isImageMessage(m)
        ? shown.join(" ") || "[a picture with no description]"
        : [`${this.authorName(m)}: ${words || "(shows a picture)"}`, ...shown].join(" ");
      // One pasted novel must not crowd out the rest of the dialogue.
      return line.length > ReplyService.BRIEF_LINE_CHARS
        ? `${line.slice(0, ReplyService.BRIEF_LINE_CHARS)}…`
        : line;
    });
    // Then the oldest lines go, until the brief fits its character budget. The
    // newest line is always kept: a plan with no dialogue at all is worse than
    // a long one.
    let size = lines.reduce((total, line) => total + line.length + 1, 0);
    let start = 0;
    while (start < lines.length - 1 && size > ReplyService.BRIEF_CHARS) {
      size -= lines[start].length + 1;
      start++;
    }
    const tail = lines.slice(start);
    const omitted = said.length - tail.length;
    return [
      `Characters: ${chat.characterIds.map((id) => this.characters.get(id)?.name ?? id).join(", ") || "nobody"}.`,
      `The user: ${persona?.name ?? "the user"}${personaLook ? ` — ${personaLook}` : ""}.`,
      "The conversation so far:",
      omitted > 0 ? `(${omitted} earlier messages are not shown)` : "",
      tail.length > 0 ? tail.join("\n") : "(it has just started)",
    ]
      .filter(Boolean)
      .join("\n");
  }

  // The same brief with the question of the picture of the user's turn under it:
  // what to show next, on the user's behalf. A requested picture does not ask
  // that question — its subject came from the person who asked.
  private dialogueForImage(chat: Chat, exceptMessageId?: string): string {
    return `${this.conversationBrief(chat, exceptMessageId)}\nThe user is about to send their next message with a picture.`;
  }

  // ---- the material a picture is planned from ----

  // The numbered pictures to draw from plus the cast they belong to. Both are
  // built here, in one pass, because the cast is expressed IN the numbering:
  // a person's entry says "shown on picture 3", and picture 3 is one of the
  // briefs below.
  //
  // The catalogue is EVERY picture the conversation can draw from — what already
  // appeared in it, plus every picture of every person in it (their avatar,
  // their photo set, the earlier pictures of this chat that show them). Without
  // the second half the generator gets a name it has never heard and invents a
  // new face on every roll; with it, a request naming a person can be answered
  // with that person's own photo.
  //
  // "Every" still has a budget: a picture is one line of text the model has to
  // read before it picks two, and a library of a year does not fit a planning
  // prompt. What the cut keeps is the conversation first and then the pictures
  // of the people round-robin — the first of every person before anybody gets a
  // second — so a long folder of one character cannot push another character's
  // face out of the list before the model ever sees it. What the cut drops is
  // counted and said (`omitted`), so the model knows the list is not everything.
  private static readonly CATALOGUE_LIMIT = 60;
  // How many pictures of ONE person the catalogue can hold. The reference budget
  // is smaller than that (finishPlan cuts to it), so the extra ones only say
  // what this person can look like.
  private static readonly PERSON_PICTURE_LIMIT = 6;

  private pictureMaterial(
    chat: Chat,
    exceptMessageId?: string,
    maxRefs = 0,
  ): PictureMaterial {
    const { briefs: images, dropped } = this.chatPictureBriefs(chat, exceptMessageId);
    const anchorsOf = Math.max(0, Math.min(2, maxRefs));
    // The pictures each person brings: their own photo set, the avatar first.
    // A picture of THIS chat is not offered as anybody's face here — nothing
    // says who stands in it; the model reads its description in the catalogue
    // below and picks it as a reference when that description names the person
    // the new scene needs.
    const ofPerson = this.pictureCast(chat).map((person) => ({
      person,
      ids: this.lookPhotoIds(person),
    }));
    const seen = new Set(images.map((b) => b.id));
    const extras: ImageBrief[] = [];
    const deepest = ofPerson.reduce((max, p) => Math.max(max, p.ids.length), 0);
    for (let round = 0; round < deepest; round++) {
      for (const { person, ids } of ofPerson) {
        const id = ids[round];
        if (!id || seen.has(id)) continue;
        seen.add(id);
        extras.push({ id, role: "look", ofWho: person.ref, shows: person.name });
      }
    }
    const room = Math.max(0, ReplyService.CATALOGUE_LIMIT - images.length);
    images.push(...extras.slice(0, room));
    const cast: ImageCastMember[] = ofPerson.map(({ person, ids }) => {
      const member: ImageCastMember = {
        ref: person.ref,
        name: person.name,
        ...(person.look ? { look: person.look } : {}),
        anchors: [],
      };
      // The anchors are the person's preferred pictures that DID make the list;
      // one the budget cut is not an anchor, and the plan cannot pick a picture
      // it was never shown.
      for (const id of ids) {
        if (member.anchors.length >= anchorsOf) break;
        const number = images.findIndex((b) => b.id === id) + 1;
        if (number > 0 && !member.anchors.includes(number)) member.anchors.push(number);
      }
      return member;
    });
    return { images, cast, omitted: dropped + (extras.length - Math.min(room, extras.length)) };
  }

  // ---- the picture cast ----

  // The people a picture of this chat can show: the characters in it, the
  // active persona, and every persona that ever spoke here (a former one still
  // turns up in the story). Each carries the cast ref the plan answers with and
  // the visual description the generator has to work from — the card text,
  // which the planner reads for the appearance in it.
  private pictureCast(chat: Chat): Array<{ ref: string; name: string; look?: string; id: string; kind: "char" | "user" }> {
    const ids = [...chat.characterIds];
    const personas = [...new Set([chat.userId, ...chat.messages.map((m) => m.userId)].filter((id): id is string => !!id))];
    const out: Array<{ ref: string; name: string; look?: string; id: string; kind: "char" | "user" }> = [];
    for (const id of ids) {
      const c = this.characters.get(id);
      if (!c) continue;
      const look = this.visualLine(c.description);
      out.push({ ref: `char:${id}`, name: c.name, id, kind: "char", ...(look ? { look } : {}) });
    }
    for (const id of personas) {
      const p = this.persons.get(id);
      if (!p) continue;
      const look = this.visualLine(p.description);
      out.push({ ref: `user:${id}`, name: p.name, id, kind: "user", ...(look ? { look } : {}) });
    }
    return out;
  }

  // The visual line of a cast entry: the card text, capped so one long card
  // cannot eat the whole planning prompt. A roleplay card mixes a personality
  // with an appearance and the generator can only use the second half, so this
  // line is a hint beside the reference pictures, not a description of a face.
  private visualLine(description: string): string | undefined {
    const text = description.trim();
    if (!text) return undefined;
    return text.length > 400 ? `${text.slice(0, 400)}…` : text;
  }

  // The person's own pictures — the faces the generator should copy instead of
  // inventing. Their avatar first (the one picture the user picked to BE their
  // face), then the rest of their folder. A persona's folder counts too: the
  // photos in users/<id>/ are the ones this person showed here, and without them
  // a persona whose avatar is unset has no face at all, so every picture of her
  // gets a new one. The ids are data-root-relative picture ids, so they reach
  // the generator the same way as any reference.
  private lookPhotoIds(person: { id: string; kind: "char" | "user" }): string[] {
    const ids: string[] = [];
    const avatar =
      person.kind === "char" ? this.characters.getAvatarId(person.id) : this.persons.getAvatarId(person.id);
    if (avatar) ids.push(avatar);
    ids.push(
      ...(person.kind === "char"
        ? this.characters.pictureIdsOf(person.id)
        : this.persons.pictureIdsOf(person.id)),
    );
    const seen = new Set<string>();
    return ids
      .filter((id) => (seen.has(id) ? false : (seen.add(id), true)))
      .filter((id) => {
        const file = PathHelper.resolvePictureId(id);
        return file !== null && fs.existsSync(file);
      })
      .slice(0, ReplyService.PERSON_PICTURE_LIMIT);
  }

  // The pictures this conversation has, in the order of the dialogue: what each
  // shows and how it got there. Whose picture it is needs no extra word: the id
  // the model is given is the path, so "characters/alice/…", "users/carol/…" and
  // "chats/<id>/…" already say it — and who stands in it is what the picture's
  // own description says, which is the line the model reads here.
  // A picture whose file is gone is left out, so the model is never offered a
  // reference it cannot draw from; only the most recent pictures are offered at
  // all — an old one is unlikely to be what the next scene needs — and the ones
  // the limit dropped are counted in `dropped`, because a model that is shown
  // half a conversation should not claim to have seen the rest of it.
  private static readonly CHAT_PICTURE_LIMIT = 12;

  private chatPictureBriefs(
    chat: Chat,
    exceptMessageId?: string,
    limit = ReplyService.CHAT_PICTURE_LIMIT,
  ): { briefs: ImageBrief[]; dropped: number } {
    const total = chat.messages.length;
    const briefs: ImageBrief[] = [];
    chat.messages.forEach((m, index) => {
      if (m.id === exceptMessageId) return;
      const fromEnd = total - 1 - index;
      for (const id of m.images) {
        const file = PathHelper.resolveImageId(id);
        if (!file || !fs.existsSync(file)) return;
        const facts = m.pictures?.[id];
        briefs.push({
          id,
          role: "chat",
          description: facts?.description?.trim() || undefined,
          prompt: facts?.generation?.prompt,
          age: fromEnd === 0 ? "the last message" : `${fromEnd} messages ago`,
          origin: facts?.generation?.prompt ? "generated" : "uploaded",
        });
      }
    });
    const kept = briefs.slice(Math.max(0, briefs.length - limit));
    return { briefs: kept, dropped: briefs.length - kept.length };
  }

  // ---- what the plan becomes: the prompt and the references of one picture ----

  // Turns the model's plan into what the generator is given. The model decides
  // the scene; the app decides the references and says what each of them is
  // for, because that is the half a text model gets wrong: it names people the
  // generator has never heard of and picks no face to copy.
  //
  // Four deterministic steps:
  //   1. every person the plan shows gets a picture of their own as a reference
  //      — a familiar face before anything else — and every person gets their
  //      FIRST one before anybody gets a second: the reference budget is
  //      usually smaller than the cast of a group chat, and a second view of
  //      one person would cost another person their face;
  //   2. then whatever else the plan asked to keep (a place, a style);
  //   3. clamped to what the generator can actually take — a face before a
  //      place, so a cut drops scenery;
  //   4. forced into English: the plan is asked for an English prompt, but a
  //      request written in the user's language (the 🎨 dialog takes any) pulls
  //      a model into that language, and the generators read English only.
  // The prompt then gets every name replaced by the plan's own visual phrase
  // (a disobedient model still cannot send a name to the generator), every
  // reference tag renumbered from the catalogue the model saw to the slot the
  // picture really lands in, and the binding sentence that ties each reference
  // to its role by its tag — the tag being how a model like Qwen-Image reads a
  // reference at all, and the order the driver uploads and loads them in.
  private async finishPlan(
    chat: Chat,
    plan: ImagePromptPlan,
    material: PictureMaterial,
  ): Promise<{ name: string; description: string; prompt: string; refs: string[]; orientation: PictureOrientation }> {
    const maxRefs = this.imageGeneration.maxReferenceCount();
    const refs: string[] = [];
    const addRef = (number: number | undefined): void => {
      const id = number !== undefined ? material.images[number - 1]?.id : undefined;
      if (id && !refs.includes(id)) refs.push(id);
    };
    // The people in the order the plan named them; a person the plan invented
    // has no entry and contributes nothing.
    const shown = plan.cast
      .map((ref) => material.cast.find((c) => c.ref === ref))
      .filter((member): member is ImageCastMember => member !== undefined);
    const anchorsDeepest = shown.reduce((max, member) => Math.max(max, member.anchors.length), 0);
    for (let index = 0; index < anchorsDeepest; index++) {
      for (const member of shown) addRef(member.anchors[index]);
    }
    for (const n of plan.refs) addRef(n);
    const chosen = refs.slice(0, Math.max(0, maxRefs));
    // The model numbered its tags by the catalogue it was shown; the generator
    // gets the pictures in the order assembled above, so every tag is rewritten
    // to the slot its picture really lands in. A picture that did not survive
    // the cut has no slot: the sentence gets what that picture SHOWS instead of
    // a tag naming another picture, and with nothing to say about it the tag
    // simply goes.
    const body = PictureRefTag.renumber(this.describePeople(plan, material), (n) => {
      const brief = material.images[n - 1];
      const slot = brief ? chosen.indexOf(brief.id) : -1;
      if (slot >= 0) return PictureRefTag.of(slot + 1);
      return ReplyService.tagFallback(brief, plan, material);
    });
    const prompt = await this.imageGeneration.ensureEnglishPrompt(
      this.resolveChatModel(),
      this.withChatStyle(
        chat,
        [body, this.refBinding(chosen, this.ownerOfAnchors(material), plan)].filter(Boolean).join(" ").trim(),
      ),
    );
    return { name: plan.name, description: plan.description, prompt, refs: chosen, orientation: plan.orientation };
  }

  // What stands in the prompt for a tagged picture that did not reach the
  // generator: the sentence its own row carries (what it shows), or the plan's
  // phrase for the person it was the face OF. Never another tag — a number
  // naming a slot that holds another picture would draw the wrong face.
  private static tagFallback(
    brief: ImageBrief | undefined,
    plan: ImagePromptPlan,
    material: PictureMaterial,
  ): string {
    if (!brief) return "";
    const description = brief.description?.trim();
    if (description) return description;
    const owner = brief.ofWho ? material.cast.find((c) => c.ref === brief.ofWho) : undefined;
    if (!owner) return "";
    return plan.subjects.find((s) => s.ref === owner.ref)?.noun ?? owner.look?.trim() ?? "";
  }

  // Which person each offered picture was chosen as the face OF. The cast's
  // anchors are the authority, not a picture's own role: a card from the chat
  // is a piece of the story AND, when it shows somebody, their face — and the
  // binding sentence has to say the second part, or the generator keeps its
  // style and quietly repaints the person.
  private ownerOfAnchors(material: {
    images: ImageBrief[];
    cast: ImageCastMember[];
  }): Map<string, string> {
    const owners = new Map<string, string>();
    for (const member of material.cast) {
      for (const anchor of member.anchors) {
        const id = material.images[anchor - 1]?.id;
        if (id && !owners.has(id)) owners.set(id, member.ref);
      }
    }
    return owners;
  }

  // The safety net under the no-names rule: a prompt that still says "Alice" is
  // rewritten to the phrase the plan itself used for her ("the red-haired
  // woman"). Only for the people the plan actually shows, and only when it
  // found a phrase — an invented substitution would change the scene.
  private describePeople(plan: ImagePromptPlan, material: PictureMaterial): string {
    let text = plan.prompt;
    for (const subject of plan.subjects) {
      const name = material.cast.find((c) => c.ref === subject.ref)?.name?.trim();
      if (!name) continue;
      text = text.replace(new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gi"), subject.noun);
    }
    return text;
  }

  // Says what each reference image is for, by the tag that names its slot — the
  // only way a model like Qwen-Image ties a clause of the prompt to a picture it
  // was handed. A face to keep identical, or a picture of this conversation whose
  // style to keep. Names are never used here either — the generator reads
  // "<image1>", not "Alice".
  private refBinding(refs: string[], owners: Map<string, string>, plan: ImagePromptPlan): string {
    if (refs.length === 0) return "";
    const clauses = refs.map((id, i) => {
      const owner = owners.get(id);
      const noun = owner ? plan.subjects.find((s) => s.ref === owner)?.noun : undefined;
      const at = PictureRefTag.of(i + 1);
      if (noun) return `${at} shows ${noun} — draw them with exactly the same face, hair and outfit`;
      if (owner) return `${at} shows a person of this story — keep their face and clothing identical`;
      return `${at} is a picture from this conversation — keep its art style`;
    });
    return `Reference images: ${clauses.join("; ")}.`;
  }

  // The one look of this chat, appended last so every picture of one
  // conversation is drawn in the same technique. A prompt that already carries
  // it — a regeneration of a stored prompt — is left alone, or the style would
  // stack once per redraw.
  private withChatStyle(chat: Chat, prompt: string): string {
    const style = chat.stylePrompt?.trim();
    if (!style || prompt.includes(style)) return prompt;
    return `${prompt.trim()} Style: ${style}`;
  }

  // Who showed the model this line: a character by name, a persona by name.
  private authorName(message: ChatMessage): string {
    if (message.role === "assistant") return this.characters.get(message.characterId ?? "")?.name ?? "A character";
    return this.persons.get(message.userId ?? "")?.name ?? "The user";
  }

  // ---- one picture: regenerate / cancel / replace / edit ----

  // Regenerates one picture of a message in the BACKGROUND: the picture's prompt
  // (or its caption, when nobody wrote a prompt) is run through the generator
  // again, writing to the SAME id — nothing that points at the picture needs
  // repointing. A regeneration already in flight for it is cancelled first (one
  // job per picture). The status is marked "pending" in a single re-read+save and
  // the (possibly re-translated) prompt goes into the picture's row. If an older
  // file exists at the id and the run fails or is cancelled, the old one is kept
  // (the line still shows a ready picture).
  //
  // `promptOverride` — a new prompt typed by the user (the "edit prompt then
  // regenerate" flow): when given, it replaces the stored one (after the usual
  // English translation).
  //
  // Returns null when the chat or the message disappeared in the meantime.
  async regenerateImage(chat: Chat, message: ChatMessage, image: string, promptOverride?: string): Promise<Chat | null> {
    const stored = message.pictures?.[image];
    // A line's own words are a fine thing to redraw from when the picture itself
    // has no caption — what the author said IS what they were showing.
    const caption = stored?.description ?? (isImageMessage(message) ? message.text : "");
    const rawPrompt =
      (promptOverride && promptOverride.trim()) || stored?.generation?.prompt || caption.trim() || "image";
    const spoken = await this.imageGeneration.ensureEnglishPrompt(this.resolveChatModel(), rawPrompt);
    // The chat's look rides along with the redraw (withChatStyle leaves a
    // prompt that already carries it alone, so a redraw does not stack it).
    const prompt = this.withChatStyle(chat, spoken);
    const refs = stored?.generation?.refs ?? [];
    const source = stored?.generation?.source ?? "manual";
    // The redraw keeps the picture's own shape (the one it was drawn in), so a
    // portrait does not come back square because a generator setting says so.
    const orientation = stored?.generation?.orientation;
    // A regeneration in flight for this picture is cancelled — one job per image.
    this.imageGeneration.cancelJob(image);
    const fresh = this.chats.get(chat.id);
    const fmsg = fresh?.messages.find((m) => m.id === message.id);
    if (!fresh || !fmsg) return null;
    fmsg.imageStatus = { ...(fmsg.imageStatus ?? {}), [image]: "pending" };
    if (fmsg.imageErrors && image in fmsg.imageErrors) {
      delete fmsg.imageErrors[image];
      if (Object.keys(fmsg.imageErrors).length === 0) delete fmsg.imageErrors;
    }
    this.chats.save(fresh);
    this.chats.writeImageMeta(image, undefined, { prompt, refs: refs.length > 0 ? refs : undefined, source });
    this.startChatImageJob(
      image,
      prompt,
      refs,
      chat.id,
      {
        prompt,
        refs,
        source,
        model: this.chatModelName(),
      },
      orientation,
    );
    // Re-read: what the client gets back must already say what the picture is
    // now drawn from (the facts of a picture are derived from its row on every
    // read, and the row changed a moment ago).
    return this.chats.get(chat.id) ?? fresh;
  }

  // Cancels the in-flight generation of one picture. The line says so right away
  // (the placeholder with the Regenerate button); the job itself settles shortly
  // after (its hadOld check keeps an older file, if any, so a cancelled
  // regeneration does not break a ready picture).
  // Cancelling a picture that is not "pending" is a no-op. Returns the current
  // chat (null when it was deleted in the meantime).
  cancelImage(chat: Chat, message: ChatMessage, image: string): Chat | null {
    if (message.imageStatus?.[image] === "pending") {
      this.imageGeneration.cancelJob(image);
      this.chats.setMessageImageStatus(chat.id, message.id, image, "cancelled", "Generation cancelled");
    }
    return this.chats.get(chat.id);
  }

  // Replaces one picture of a line with a file the user picked: the new file is
  // filed where the LINE's pictures live (storePictureFor), takes the old one's
  // place in the line, and what is there now has no prompt behind it. The old
  // file is not deleted (another picture may still use it as a reference).
  // Returns the saved chat, or null when the chat or the message disappeared in
  // the meantime.
  replaceImage(chat: Chat, message: ChatMessage, image: string, dataUrl: string): Chat | null {
    const id = this.storePictureFor(chat, message, dataUrl);
    const fresh = this.chats.get(chat.id);
    const fmsg = fresh?.messages.find((m) => m.id === message.id);
    if (!fresh || !fmsg) return null;
    this.chats.replaceMessageImage(fresh, fmsg, image, id);
    return fresh;
  }

  // The bytes of a picture the user brings into a line go where that line's
  // pictures already live: the persona's folder for a line of theirs, the
  // character's for a line of hers, the chat's own folder for a neutral card.
  // The id of a picture is the app's ONLY statement of whose it is, so a file
  // written into the wrong folder would contradict the line that shows it.
  // A pick that cannot be filed there (a persona that is gone, a payload that is
  // not a picture) falls back to the chat's folder — the picture still has to go
  // somewhere the media route can serve.
  private storePictureFor(chat: Chat, message: ChatMessage, dataUrl: string): string {
    const target = this.linePictureTarget(chat, message);
    try {
      if (target.folder === "person") return this.persons.storePicture(target.personId, dataUrl);
      if (target.folder === "character") return this.characters.storePicture(target.characterId, dataUrl);
    } catch {
      /* the author's folder is not there to take it — the chat's own one does */
    }
    return this.chats.saveImage(chat.id, dataUrl);
  }

  // Whose folder the pictures of a line belong to: its author's, and the
  // conversation's own for a card that has no author.
  private linePictureTarget(chat: Chat, message: ChatMessage): PictureTarget {
    if (isImageMessage(message)) return { folder: "chat", chatId: chat.id };
    if (message.role === "assistant" && message.characterId) {
      return { folder: "character", characterId: message.characterId };
    }
    return this.userPictureTarget(chat);
  }

  // Edits what one picture says about itself — the picture-editor dialog:
  //   description — what is on it;
  //   prompt      — the prompt it should be redrawn with (a drawn picture);
  //   repointTo   — point the line at another picture of the data folder instead
  //                 (the swap drops the old generation data);
  //   kind        — what the picture IS now: "generated" keeps/creates the
  //                 generation block (source "manual" when it had none), "file"
  //                 drops it (a plain file has nothing to be redrawn from). An
  //                 omitted kind leaves the block alone.
  // `image` names WHICH picture of the line is edited — a line may show several.
  // Everything is a field of the picture's row; the message keeps only the id.
  // Returns the saved chat (null — the line is gone or shows no such picture).
  editPicture(
    chat: Chat,
    message: ChatMessage,
    image: string,
    patch: {
      description?: string;
      prompt?: string;
      repointTo?: string;
      kind?: "generated" | "file";
      // The pictures this one should be redrawn from, in the order the
      // generator gets them — the "From the chat" button saves them together
      // with the prompt that refers to them.
      refs?: string[];
      // The shape to redraw this picture in — the editor's own pick, which the
      // stage-two plan filled and the user may have corrected.
      orientation?: PictureOrientation;
    },
  ): Chat | null {
    const fresh = this.chats.get(chat.id);
    const fmsg = fresh?.messages.find((m) => m.id === message.id);
    if (!fresh || !fmsg) return null;
    // Re-pointing the line at another picture comes first: the swap drops the
    // generation block, then the fields below describe the new picture.
    const repointed = patch.repointTo !== undefined && patch.repointTo !== image;
    if (repointed) this.chats.replaceMessageImage(fresh, fmsg, image, patch.repointTo as string);
    const target = repointed ? (patch.repointTo as string) : image;
    if (!fmsg.images.includes(target)) return null;
    const prompt = patch.prompt?.trim();
    const refs = patch.refs?.filter((id) => typeof id === "string" && id);
    const orientation = patch.orientation;
    const stored = fmsg.pictures?.[target];
    // A `<imageN>` tag counts the reference set, so editing that set moves the
    // tags with it: a picture that left the list must not leave its number
    // behind describing the one that took its slot. Only a picture whose set was
    // already numbered — a hand-written prompt of a picture that gets its first
    // references now was written against the list the user is saving.
    const previous = stored?.generation?.refs ?? [];
    let body = prompt ?? stored?.generation?.prompt;
    if (refs && body !== undefined && previous.length > 0 && !ReplyService.sameRefs(previous, refs)) {
      const next = refs;
      body = PictureRefTag.renumber(body, (n) => {
        const moved = previous[n - 1];
        const slot = moved ? next.indexOf(moved) : -1;
        return slot >= 0 ? PictureRefTag.of(slot + 1) : "";
      });
    }
    let generation: ImageGenerationData | null | undefined;
    if (patch.kind === "file") {
      // The picture keeps its place in the line but stops claiming a generation.
      // The row's generation keys go too, or the prompt would come back on the
      // next read. A re-pointed picture needs nothing: the swap already dropped
      // the block, and the new file's row — which another line may share — is not
      // ours to rewrite.
      generation = repointed ? undefined : null;
    } else if (patch.kind === "generated" || body !== undefined || refs !== undefined || orientation !== undefined) {
      generation = {
        ...(stored?.generation ?? {}),
        // an empty prompt is a real edit — the picture then has nothing to redraw
        // from until the user writes one
        ...(body !== undefined ? { prompt: body } : {}),
        ...(refs !== undefined ? { refs: refs.length > 0 ? refs : undefined } : {}),
        ...(orientation !== undefined ? { orientation } : {}),
        source: stored?.generation?.source ?? ("manual" as const),
      };
    }
    this.chats.editPictureOf(fresh, fmsg, target, {
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(generation !== undefined ? { generation } : {}),
    });
    return fresh;
  }

  // The same reference set in the same order — the order is what the tags of the
  // prompt count, so a reordered set is a changed one.
  private static sameRefs(a: string[], b: string[]): boolean {
    return a.length === b.length && a.every((id, i) => b[i] === id);
  }

  // What the row of a picture currently says it shows — "" when it says nothing.
  private captionOf(id: string): string {
    const row = this.imageMeta.get(id);
    return typeof row?.description === "string" ? row.description : "";
  }

  // What a background plan decided about a picture, filed into its row.
  //
  // A card can be edited while its picture is still being planned or drawn — the
  // ✎ of the row is open the whole time — and the picture dialog is where the
  // user writes the final words of his own picture. So when the row already
  // says something else about its caption, its prompt or its references, that
  // newer sentence of his is what stays: the row is what the next redraw and
  // every reader of the line read. What the plan owns anyway is the shape and
  // the rest of the generation block.
  private writePlanMeta(
    id: string,
    description: string | undefined,
    generation?: ImageGenerationData,
  ): void {
    const row = this.imageMeta.get(id);
    if (row) {
      const written = typeof row.description === "string" ? row.description.trim() : "";
      if (written && written !== (description ?? "").trim()) description = written;
      if (generation) {
        const kept: ImageGenerationData = { ...generation };
        const rowPrompt = typeof row.prompt === "string" ? row.prompt : undefined;
        if (rowPrompt !== undefined && rowPrompt !== kept.prompt) kept.prompt = rowPrompt;
        const rowRefs = ImageMetaService.listField(row, "refs");
        if (rowRefs.length > 0 && !ReplyService.sameRefs(rowRefs, kept.refs ?? [])) kept.refs = rowRefs;
        generation = kept;
      }
    }
    this.chats.writeImageMeta(id, description, generation);
  }

  // ---- the LLM helpers of the picture editor ----

  // The two stages of a picture, exposed to the editor as two buttons, because
  // they answer two different questions and the user usually only dislikes one
  // of them: "what should this picture show" (the description — the sentence he
  // reads under the picture and what a blind model is told about it) and "how do
  // I tell a generator to draw it" (the English prompt plus the pictures it has
  // to copy faces and places from). Running the second is what needs the whole
  // catalogue of available pictures; the first only needs the dialogue.

  // Stage one for the editor: what the next picture of this chat could show,
  // written by the model from the dialogue — the "From the chat" button of the
  // description field. The card being edited is left out of what the model reads
  // (it is the picture being planned). Returns the sentence, empty when the model
  // said nothing readable.
  async describePictureFromChat(chatId: string, messageId?: string): Promise<string> {
    const chat = this.chats.get(chatId);
    if (!chat) throw new Error("Chat not found");
    const model = this.resolveImagePromptModel();
    if (!model) throw new Error("No model configured for the chat");
    const material = this.pictureMaterial(chat, messageId, this.imageGeneration.maxReferenceCount());
    return this.textGeneration.composePictureDescription(model, {
      scene: this.dialogueForImage(chat, messageId),
      cast: material.cast,
      images: material.images,
      omittedPictures: material.omitted,
      language: this.resolvePictureLanguage(),
      ...(chat.stylePrompt ? { style: chat.stylePrompt } : {}),
    });
  }

  // Stage two for the editor: the description field becomes the generator's
  // prompt AND the reference pictures it was built around — the "Prompt and
  // references" button. The two come back together because they are one thing: a
  // prompt that says "the first reference image shows the woman in the green
  // coat" is only true together with that picture, and saving one without the
  // other would redraw something else.
  //
  // The description may be in any language and may name the people of the story;
  // the answer never does (see finishPlan). Returns null when the model gave
  // nothing readable.
  async planPictureFromDescription(
    chatId: string,
    description: string,
    messageId?: string,
  ): Promise<{ prompt: string; refs: string[]; name: string; orientation: PictureOrientation } | null> {
    const chat = this.chats.get(chatId);
    if (!chat) throw new Error("Chat not found");
    const model = this.resolveImagePromptModel();
    if (!model) throw new Error("No model configured for the chat");
    const maxRefs = this.imageGeneration.maxReferenceCount();
    const material = this.pictureMaterial(chat, messageId, maxRefs);
    const plan = await this.textGeneration.composeImagePromptFromDescription(model, {
      description,
      context: this.conversationBrief(chat, messageId),
      images: material.images,
      cast: material.cast,
      maxRefs,
      omittedPictures: material.omitted,
      ...(chat.stylePrompt ? { style: chat.stylePrompt } : {}),
    });
    if (!plan) return null;
    const done = await this.finishPlan(chat, plan, material);
    return { prompt: done.prompt, refs: done.refs, name: done.name, orientation: done.orientation };
  }

  // Rewrites a typed prompt for the generator — English + tuned (the "Make it
  // English" button). The chat model does the work with the sampling of its own
  // model entry; null when the chat is gone (a model error propagates to the
  // route).
  async tunePicturePrompt(chatId: string, prompt: string): Promise<string | null> {
    const chat = this.chats.get(chatId);
    if (!chat) return null;
    const model = this.resolveChatModel();
    if (!model) throw new Error("No model configured for the chat");
    return (await this.textGeneration.tunePrompt(model, prompt)).trim();
  }

  // Describes a picture with the chat's vision model — the "Describe the
  // picture" button: an existing picture of the data folder or a data URL of a
  // file the user just picked. Null when the chat is gone (a model error — no
  // vision, no model — propagates to the route). The sentence is written in the
  // language of the config's pictureLanguage.
  async describePicture(
    chatId: string,
    input: { imageId?: string; dataUrl?: string },
  ): Promise<string | null> {
    const chat = this.chats.get(chatId);
    if (!chat) return null;
    const model = this.resolveVisionModel();
    if (!model || !model.supportsImages) throw new Error(ReplyService.noVisionMessage(model));
    return (
      await this.textGeneration.describePicture(
        model,
        { ...input, language: this.resolvePictureLanguage() },
      )
    ).trim();
  }

  // The wording of "this chat has nothing to look at pictures with" — shared by
  // the service's own check and the guard of the /describe route so the banner
  // and the 400 cannot drift apart.
  static noVisionMessage(model: Model | null): string {
    return model
      ? `"${model.name}" cannot see pictures — pick a model that can in the header's vision menu`
      : "No model that can see pictures is configured — pick one in the header's vision menu";
  }

  // Writes the caption of a picture nobody described yet (the 📎 flow): the
  // chat's vision model looks at the file and its sentence becomes the picture's
  // caption. That caption is not decoration — it is what a chat model without
  // vision is told about the picture in the history, and what the picture
  // planner reads in its catalogue — so an unlabelled photo is a lost one for
  // the rest of the conversation.
  //
  // Only an empty caption is filled: what the user wrote in the editor (or in
  // the picture browser) is theirs. Nothing is invented when the chat has no
  // vision model or the model fails — a picture with no caption is a normal
  // state, not an error, and the picture keeps its Describe button for a manual
  // try. Returns the fresh chat, or null when it disappeared.
  async captionPicture(chatId: string, messageId: string, image: string): Promise<Chat | null> {
    const chat = this.chats.get(chatId);
    if (!chat) return null;
    const line = chat.messages.find((m) => m.id === messageId);
    if (!line || !line.images.includes(image) || line.pictures?.[image]?.description?.trim()) {
      return this.chats.get(chatId);
    }
    const model = this.resolveVisionModel();
    if (!model || !model.supportsImages) return this.chats.get(chatId);
    let description = "";
    try {
      description = (
        await this.textGeneration.describePicture(
          model,
          { imageId: image, language: this.resolvePictureLanguage() },
        )
      ).trim();
    } catch {
      return this.chats.get(chatId);
    }
    if (!description) return this.chats.get(chatId);
    // The caption is written into the row as it is NOW: the user may have typed
    // one, or deleted the line, while the model was looking.
    const fresh = this.chats.get(chatId);
    const live = fresh?.messages.find((m) => m.id === messageId);
    if (!fresh || !live || !live.images.includes(image)) return null;
    if (live.pictures?.[image]?.description?.trim()) return fresh;
    this.chats.writeImageMeta(image, description);
    return this.chats.get(chatId) ?? fresh;
  }

  // The visible error line of a failed model call: appended as an assistant
  // message with the error flag (a cancelled run saves nothing — the route
  // never calls this for one). Returns the saved chat, or null when the chat
  // disappeared in the meantime.
  saveErrorMessage(chatId: string, characterId: string, error: string): Chat | null {
    const chat = this.chats.get(chatId);
    if (!chat) return null;
    chat.messages.push({
      id: PathHelper.newId(),
      role: "assistant" as const,
      kind: "text",
      characterId: characterId || undefined,
      text: `⚠️ Error: ${error}`,
      images: [],
      timestamp: Date.now(),
      error: true,
    });
    this.chats.save(chat);
    return chat;
  }

  // ---- the background job ----

  // Starts a background generation for the reserved image `id` (already saved
  // in a chat card with the "pending" status) and updates that card when the
  // job settles:
  //   ok                       -> status cleared (the picture is ready)
  //   failed / cancelled       -> "failed" + error, UNLESS an older file
  //                               existed at the id (hadOld) — then the old one
  //                               is kept and the card stays ready.
  // A job replaced by a newer one (a regeneration) does not touch the card.
  private startChatImageJob(
    id: string,
    prompt: string,
    refs: string[],
    chatId: string,
    meta: ImageGenerationRecord,
    orientation?: PictureOrientation,
  ): void {
    const job: ImageJob = this.imageGeneration.startImageJob({
      id,
      prompt,
      refs,
      orientation,
      // The chat may be deleted while the job waits in the queue. The check is
      // the chat store's — the folder on disk is not the evidence anymore (the
      // chat lives in the database, its folder exists only once it owns a file).
      gone: () => !this.chats.exists(chatId),
      meta,
    });
    void job.result.then((res) => {
      // A regeneration started a newer job for the same picture — it owns the
      // status now, so this (replaced) job stays silent.
      const current = this.imageGeneration.getCurrentJob(id);
      if (current !== undefined && current !== job) return;
      // The card is found by the id it carries, not remembered from the start:
      // a placeholder is renamed while the plan is being made, and the card may
      // have been deleted while the job ran.
      const messageId = this.cardOfImage(chatId, id);
      if (!messageId) return;
      if (res.status === "ok" || res.hadOld) {
        this.chats.setMessageImageStatus(chatId, messageId, id, undefined);
        return;
      }
      this.chats.setMessageImageStatus(
        chatId,
        messageId,
        id,
        res.status === "cancelled" ? "cancelled" : "failed",
        res.status === "failed" ? res.error : undefined,
      );
    });
  }

  // The id of the card that carries an image, or null when nothing does.
  private cardOfImage(chatId: string, id: string): string | null {
    const msg = this.chats.get(chatId)?.messages.find((m) => m.images.includes(id));
    return msg?.id ?? null;
  }
}
