import fs from "fs";
import path from "path";
import { ChatMessage, isImageMessage } from "../chats/ChatMessage";
import { Config } from "../configuration/Config";
import { Model } from "../configuration/Model";
import { PathHelper } from "../shared/PathHelper";
import { PictureOrientation } from "../shared/ImageMeta";
import { ConfigurationService } from "../configuration/ConfigurationService";
import { createToken } from "../di";

// The DI token of the LLM service (registered in index.ts).
export const DI_TEXT_GENERATION_SERVICE = createToken<TextGenerationService>("TextGenerationService");

// One picture the image-prompt request may use as material: its id (a path
// relative to the data folder), what is on it and how it got there. The model
// picks the references by the 1-based number it sees in the list.
export type ImageBrief = {
  id: string;
  description?: string;
  prompt?: string;
  // When the picture appeared ("3 messages ago"), so the model can tell the
  // recent from the old. Who a picture belongs to is never said: the id carries
  // it (a chat's, a persona's or a character's folder) and the planner has no
  // use for it — what matters to a drawing is what is ON the picture.
  age?: string;
  // upload — the user attached it, manual/auto — it was generated.
  origin?: string;
  // What the picture is worth AS A REFERENCE. "chat" (the default) — something
  // that happened in the conversation, worth keeping for a place or a style;
  // "look" — a picture whose only job is to say what one person looks like (a
  // character photo, an avatar, an earlier picture of the same person).
  role?: "chat" | "look";
  // The cast ref (`char:alice`) of the person a look reference belongs to.
  ofWho?: string;
  // Pre-rendered for the list, and only a look reference carries it: the name of
  // the person this picture is the face OF ("Alice"). What a conversation
  // picture shows is its own description, printed in the same line. Names belong
  // to this text only — the generator never sees them, see the no-names rule of
  // composeImagePromptFromDescription.
  shows?: string;
};

// One participant a picture can show. The generator has never heard of these
// people, so the planner works with the name and the look description and
// answers by the cast `ref`; the app turns that into reference images.
export type ImageCastMember = {
  // Stable id the plan echoes back in `cast`: "char:<id>" / "user:<id>".
  ref: string;
  name: string;
  // What this person looks like, in English — the visual half of their card.
  look?: string;
  // Numbers (1-based, in the picture list below) of the pictures that show
  // them — the anchors the app can draw the face from.
  anchors: number[];
};

// What the image-prompt request answers: a short English name for the file,
// the caption of the result, the generation prompt, the reference numbers and
// the people in the scene.
export type ImagePromptPlan = {
  name: string;
  description: string;
  prompt: string;
  refs: number[];
  // The shape the picture should be drawn in, chosen from what the description
  // shows (a standing person → portrait, a wide scene → landscape). The server
  // turns the shape into the pixels its model was trained at.
  orientation: PictureOrientation;
  // Cast refs of the people the picture shows.
  cast: string[];
  // The visual phrase the prompt uses for a person ("the red-haired woman"),
  // so the app can bind them to a reference image without ever naming them.
  subjects: Array<{ ref: string; noun: string }>;
};

// One part of an OpenAI-compatible message content: text or an inline image.
type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

type MessageParam = { role: string; content: string | ContentPart[] };

// The top-level LLM service: the OpenAI-compatible provider client
// (chatCompletion — text + images with the no-mmproj retry, translatePrompt,
// the two picture stages) and the prompt/history helpers the reply pipeline is
// built from (the system prompt, the [SILENT] handling, author labels, history
// trimming). The service is stateless — every call works on its arguments; the
// provider key and the model list are resolved through the lower-level
// configuration service, the image files through the shared data layout (an
// image is named by its path relative to the data folder).
//
// A picture enters the conversation in two directions. The user attaches one,
// asks for one in their own words, or lets the app pick one for their turn — the
// last two go through the same two stages: composePictureDescription says what
// the picture should show (a sentence a person reads and may correct) and
// composeImagePromptFromDescription turns such a sentence into the generator's
// prompt and its reference set. A character can do one
// thing only: end its line with a picture marker — [IMAGE_BY_ID] to attach a
// picture of its own, [IMAGE_BY_PROMPT] to have a new one drawn — which the app
// (ReplyService) carries out and strips, so the character never sends a file and
// never writes a drawing prompt.
export class TextGenerationService {
  constructor(private readonly configuration: ConfigurationService) {}

  // Image MIME types by file extension (image_url parts are sent as data URIs).
  private static readonly MIME_BY_EXT: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
  };

  // Signs of the provider refusing specifically because of an image (for
  // example, llama-server without an mmproj answers 500 "image input is not supported").
  private static readonly IMAGE_REJECT_RE = /image input|images? (?:are |is )?not supported|mmproj|multimodal/i;

  // ---- model resolution ----
  //
  // The models are GLOBAL settings (config.json, written by the header chips):
  // a chat does not carry its own pick any more, so every resolver takes the
  // config and nothing else.

  // The model the app talks with: the config's chatModel when it names an
  // existing model, else the first one (a config with a single model needs no
  // pick at all, and a pick whose entry was renamed away cannot strand the app).
  resolveModel(config: Config): Model | null {
    const models = this.configuration.listModels(config);
    if (config.chatModel) {
      const picked = models.find((m) => m.name === config.chatModel);
      if (picked) return picked;
    }
    return models[0] ?? null;
  }

  // The model that looks at pictures (the one that writes card captions and
  // answers the describe helpers). Three cases, in order:
  //  - the config picked one (the header's vision menu) — that pick is honoured
  //    even when the model cannot see, so the caller's guard can say plainly
  //    "this model cannot see pictures" instead of quietly using another;
  //  - the chat model can see — nothing to add, it does both jobs;
  //  - otherwise the first vision-capable model of the config, which is the
  //    user's own ranking: a roleplay model with no vision still gets the
  //    user's pictures described, and the caption is what such a model reads
  //    about them in the history.
  // Null when no model of the config can see at all.
  resolveVisionModel(config: Config): Model | null {
    const models = this.configuration.listModels(config);
    if (config.visionModel) {
      const picked = models.find((m) => m.name === config.visionModel);
      if (picked) return picked;
    }
    const own = this.resolveModel(config);
    if (own?.supportsImages) return own;
    return models.find((m) => m.supportsImages) ?? null;
  }

  // The model that writes the picture prompts (the 📷 planner and the picture
  // editor's "From the chat"): the config's dedicated imagePromptModel when it
  // names a model that exists, else the chat model. This is the one global
  // Settings pick — the user may want a strong prompt-writer that is not the
  // model running the roleplay — and when it is unset nothing changes.
  resolveImagePromptModel(config: Config): Model | null {
    const models = this.configuration.listModels(config);
    if (config.imagePromptModel) {
      const picked = models.find((m) => m.name === config.imagePromptModel);
      if (picked) return picked;
    }
    return this.resolveModel(config);
  }

  // ---- prompts and history ----

  // person — the active persona (the persons table of catalogs.db); if it has a
  // persona description, the model knows who it is talking to. fellowCharacters
  // — the other characters in the chat: in a group chat the prompt explains the
  // reply order and allows staying silent with the [SILENT] tag.
  //
  // ownPictures — the pictures the character owns (its folder, plus the avatar)
  // as the numbered list the [IMAGE_BY_ID] marker refers to, each with what is
  // on it. Without a single one the prompt offers only the draw-a-new-picture
  // marker, because an attach marker with nothing to point at is an invitation
  // to invent a file name.
  systemPromptFor(
    character: { name: string; description: string },
    person?: { name: string; description: string } | null,
    fellowCharacters: Array<{ name: string; description: string }> = [],
    ownPictures: Array<{ id: string; description?: string }> = [],
  ): string {
    let prompt = `You are ${character.name}. ${character.description}\nStay in character; never break role.`;
    prompt += "\nKeep replies short: 2–5 sentences, one short paragraph. No long monologues.";
    prompt +=
      "\nWrite character dialogue as plain text. Anything that is not dialogue — descriptions of the " +
      "setting, actions and atmosphere — goes in /* ... */ (for example: /*Yaroslav sits at the bar and takes a sip.*/).";
    if (fellowCharacters.length > 0) {
      const list = fellowCharacters.map((c) => `${c.name} — ${c.description || "a character"}`).join("; ");
      prompt +=
        `\nThis is a group chat: other characters are also present — ${list}. ` +
        "Each character takes turns to reply. Reply only as yourself (" +
        `${character.name}); do not write dialogue for the others. ` +
        "Do not copy or paraphrase other characters' replies — write only your own line. " +
        "If someone addresses you by name or asks you a question — reply yourself, do not stay silent.";
    }
    if (person && person.description.trim()) {
      const name = person.name.trim();
      prompt += `\nYou are talking to ${name || "the user"}. ${person.description.trim()}`;
    }
    if (fellowCharacters.length > 0) {
      prompt +=
        "\nIf it is not your turn, no one addressed you and you have nothing to add to the conversation — " +
        "output exactly [SILENT] instead of a reply and nothing else. In all other cases reply as usual.";
    }
    prompt += TextGenerationService.pictureProtocol(ownPictures);
    return prompt;
  }

  // The picture markers a character may end its line with, and the rules that
  // keep them honest.
  //
  // A marker is a machine-readable tail, not part of the speech: the app reads
  // it, carries out what it asks (attach an existing picture of the character's
  // own set, or draw a new one) and strips it, so the reader never sees it.
  // Both markers are listed as the LAST thing in the prompt, next to the list of
  // the pictures they refer to, because that is the part a model still obeys
  // after a long history — and the one part where obeying literally matters: a
  // half-written tag or an invented file name becomes a picture that cannot be
  // shown.
  private static pictureProtocol(ownPictures: Array<{ id: string; description?: string }>): string {
    const lines = [
      "\nYou can share a picture with your line. To do it, write ONE marker as the LAST line, after your words:",
    ];
    if (ownPictures.length > 0) {
      lines.push(
        "[IMAGE_BY_ID <number>] — attach one of your OWN pictures from the list at the end of this prompt, by its number.",
      );
    }
    lines.push(
      "[IMAGE_BY_PROMPT <what the picture shows>] — have the app draw a new picture. " +
        "Write the request in the language you speak in and describe the picture as a still image: " +
        "where you are, what you are doing, what is around you. The app turns it into a drawing prompt " +
        "and picks the reference pictures of your own face itself — do not write a drawing prompt yourself.",
    );
    lines.push(
      "Rules: at most one picture per line; use a picture only when showing it is what you would really do " +
      "right now (what you are looking at, the thing in your hand, the room you are in); attach only your own " +
      "pictures, never one the user shared; your words must say what the picture shows, so the two agree; " +
      "the marker is invisible to the reader, so never mention it and never write it in the middle of a " +
      "sentence. When you have nothing to show, write no marker.",
    );
    if (ownPictures.length > 0) {
      lines.push("\nYour own pictures (write the number in [IMAGE_BY_ID ...]):");
      ownPictures.forEach((p, i) => {
        const shows = p.description?.trim();
        lines.push(`${i + 1}. ${p.id}${shows ? ` — ${shows}` : ""}`);
      });
    }
    return lines.join("\n");
  }

  // The picture markers of a character's line, read out of it (the counterpart
  // of pictureProtocol, which is where the model is told about them).
  //
  // A token of [IMAGE_BY_ID] is resolved against the list the prompt showed the
  // model: a number picks the entry the way the model saw it, and a full id or a
  // bare file name is accepted too, because that is what a model writes when it
  // copies instead of counting. A token that names no picture of that character
  // is dropped — an invented file name must not become a card that can never
  // load — and the marker is stripped either way, so the reader never sees a
  // half-executed instruction.
  //
  // The request of [IMAGE_BY_PROMPT] is passed through as it was written, in
  // whatever language: it is the description of the picture and the raw material
  // of the drawing prompt, and the app translates it, not the model.
  parsePictureMarkers(
    text: string,
    ownPictureIds: string[],
  ): { text: string; attachIds: string[]; requests: string[] } {
    const requests: string[] = [];
    let spoken = text.replace(/\[\s*IMAGE_BY_PROMPT\b([^\]]*)\]\s*/gi, (_tag, body: string) => {
      const request = body.trim();
      if (request) requests.push(request);
      return "";
    });
    const attachIds: string[] = [];
    spoken = spoken.replace(/\[\s*IMAGE_BY_ID\b([^\]]*)\]\s*/gi, (_tag, body: string) => {
      const id = TextGenerationService.resolvePictureToken(body.trim(), ownPictureIds);
      if (id && !attachIds.includes(id)) attachIds.push(id);
      return "";
    });
    // A marker was a line of its own: what is left must not keep the blank one.
    return { text: spoken.replace(/\n{3,}/g, "\n\n").trim(), attachIds, requests };
  }

  // One [IMAGE_BY_ID] token as a picture id of the character, or null: a
  // 1-based number of the list, the exact id, or the file name of one of them
  // (case-insensitive, because a model capitalises what it copies).
  private static resolvePictureToken(token: string, ownPictureIds: string[]): string | null {
    if (!token) return null;
    if (/^\d+$/.test(token)) {
      const n = parseInt(token, 10);
      return n >= 1 && n <= ownPictureIds.length ? ownPictureIds[n - 1] : null;
    }
    const exact = ownPictureIds.find((id) => id === token);
    if (exact) return exact;
    const wanted = token.replace(/^.*\//, "").toLowerCase();
    if (!wanted) return null;
    return (
      ownPictureIds.find((id) => id.replace(/^.*\//, "").toLowerCase() === wanted) ?? null
    );
  }

  // The character decided to stay silent: the reply is only the [SILENT] tag
  // (case-insensitive, surrounding whitespace allowed). Stray [SILENT]
  // occurrences inside text are removed but do not count as silence.
  parseSilence(reply: string): string | null {
    if (/^\s*\[SILENT\]\s*$/i.test(reply)) return null;
    return reply.replace(/\[SILENT\]\s*/gi, "").trim();
  }

  // Strips artifact "Name: " prefixes at the start of a reply: the model copies
  // author labels from the labeled history ("Bob: Bob: …") or adds its
  // own prefix. Only repetitions of known participant names are removed, from
  // the start of the text; the rest of the text is left as-is.
  stripNamePrefixes(text: string, names: string[]): string {
    const known = [...new Set(names.map((n) => n.trim()).filter(Boolean))].map((n) =>
      n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
    if (known.length === 0) return text;
    const re = new RegExp(`^\\s*(?:${known.join("|")})\\s*:\\s*`, "i");
    let out = text;
    while (re.test(out)) out = out.replace(re, "");
    return out.trim();
  }

  // Labels lines with their authors when the chat has several characters or
  // several personas — otherwise the model cannot tell who said what. The caller
  // decides `multi` (chat.characterIds.length > 1 || distinct user authors > 1).
  labelHistory(
    history: ChatMessage[],
    characterNames: Record<string, string>, // characterId -> name
    userNames: Record<string, string>, // userId -> name
    multi: boolean,
  ): ChatMessage[] {
    if (!multi) return history;
    return history.map((m) => {
      if (m.role === "assistant" && m.characterId && characterNames[m.characterId]) {
        return { ...m, text: `${characterNames[m.characterId]}: ${m.text}` };
      }
      if (m.role === "user" && m.userId && userNames[m.userId]) {
        return { ...m, text: `${userNames[m.userId]}: ${m.text}` };
      }
      return m;
    });
  }

  // The rough token estimate of ONE message (1 token ≈ 4 chars, a picture ≈ 1000
  // tokens). trimHistory budgets with it and the context-compression trigger
  // reads it, so the two never disagree about how full the context is.
  static estimateTokens(message: ChatMessage): number {
    return Math.ceil(message.text.length / 4) + (message.images?.length ?? 0) * 1000;
  }

  // The rough token estimate of a whole history — what the compression trigger
  // compares against the model's context.
  static historyTokens(messages: ChatMessage[]): number {
    return messages.reduce((sum, m) => sum + TextGenerationService.estimateTokens(m), 0);
  }

  // Trims the history to fit the context (rough estimate: 1 token ≈ 4 chars, image ≈ 1000 tokens).
  // The first message (the system prompt) is always kept.
  trimHistory(history: ChatMessage[], contextSize: number): ChatMessage[] {
    const [first, ...rest] = history;
    const kept: ChatMessage[] = [];
    let total = TextGenerationService.estimateTokens(first);
    for (let i = rest.length - 1; i >= 0; i--) {
      total += TextGenerationService.estimateTokens(rest[i]);
      if (total > contextSize * 3 && kept.length >= 2) break;
      kept.unshift(rest[i]);
    }
    return [first, ...kept];
  }

  // Folds the older part of a dialogue into ONE English summary — the context
  // compression (ReplyService.compressContext). `priorSummary` is the summary of
  // everything BEFORE `messages` (when the chat was compressed before, so the
  // fold is rolling and never re-summarizes the whole chat); `messages` are the
  // lines to fold now. The result REPLACES what it summarizes: the caller feeds
  // it to the model in place of those lines, so it must carry everything a reply
  // still needs — who the people are, where the story stands, what was agreed —
  // and drop the rest. English, like the generation prompts, because that is what
  // the model reads most reliably.
  async summarizeHistory(
    model: Model,
    priorSummary: string | undefined,
    messages: ChatMessage[],
    signal?: AbortSignal,
  ): Promise<string> {
    const transcript = messages
      .map((m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${TextGenerationService.historyText(m)}`)
      .join("\n");
    const blocks: string[] = [];
    if (priorSummary?.trim()) {
      blocks.push(`Summary of the earlier part of the conversation:\n${priorSummary.trim()}`);
    }
    blocks.push(`The conversation since then:\n${transcript}`);
    return this.requestCompletion(
      model,
      [
        {
          role: "system",
          content:
            "You compress the history of a conversation so it fits a smaller context. " +
            "Read everything below and write ONE summary of it, in English. " +
            "Keep: who the people are and how they relate, the place and the situation, the key events and " +
            "decisions, anything the speakers promised or agreed to, and how the conversation stands at the end. " +
            "Drop: repeated greetings, small talk that led nowhere, and wording that does not change the story. " +
            "Answer with the summary itself — a few sentences of plain prose, no bullet lists, no quotes, no " +
            "preamble. It replaces the messages it summarizes: the model will read it as what already happened.",
        },
        { role: "user", content: blocks.join("\n\n") },
      ],
      signal,
    );
  }

  // ---- the provider client ----

  // Translates a generation prompt to English (manual input may be in another language).
  async translatePrompt(model: Model, text: string): Promise<string> {
    return this.requestCompletion(model, [
      {
        role: "system",
        content:
          "Translate the image generation prompt text into English. " +
          "A tag of the form <imageN> names a reference picture the generator loads, not a word: " +
          "keep every such tag exactly as written. " +
          "Return only the translation, without quotes or explanations.",
      },
      { role: "user", content: text },
    ]);
  }

  // Prepares a prompt for the generator: it is translated to English AND
  // rewritten the way a text-to-image model reads best — the "Make it English"
  // button of the picture editor. Unlike translatePrompt this is not a literal
  // translation: the model may reorder and enrich the text (subject first, then
  // setting, light and style) while keeping everything the user asked for.
  async tunePrompt(model: Model, text: string): Promise<string> {
    return this.requestCompletion(
      model,
      [
        {
          role: "system",
          content:
            "You prepare an image generation prompt for a text-to-image model. " +
            "Rewrite the user's text as ONE prompt in English: keep every subject, action, place and " +
            "detail it mentions; put the subject and the action first, then the setting, the lighting, " +
            "the mood and the style; you may add details that make the picture better, but never people, " +
            "events or objects the text does not imply. " +
            "A tag of the form <imageN> names a reference picture the generator loads: keep every such " +
            "tag exactly as written and keep it attached to the part of the scene it names. " +
            "Answer with the prompt itself: a flowing description of the scene, no lists, no quotes, " +
            'no preamble, no "image of".',
        },
        { role: "user", content: text },
      ],
      undefined,
    );
  }

  // Describes a picture with a model that can see: one sentence saying what is
  // on it — the "Describe the picture" button of the editor. The text becomes
  // the card's caption, which is also what a model without vision is told about
  // the picture in the history.
  //
  // The picture comes either as an image id of the data folder (a picture the
  // chat already has, or one picked from the catalog) or as a data URL (a file
  // the user just picked from disk).
  //
  // The SENTENCE is written in the language the config asks for (input.language
  // — the name, "Russian"; English when nothing is given). It is the user's
  // caption, not a prompt: the generator never sees it.
  async describePicture(
    model: Model,
    input: { imageId?: string; dataUrl?: string; language?: string },
  ): Promise<string> {
    if (!model.supportsImages) {
      throw new Error("The model cannot see pictures — choose a model that supports images");
    }
    let url = "";
    if (input.dataUrl) {
      if (!/^data:image\//.test(input.dataUrl)) throw new Error("Expected a picture data URL");
      url = input.dataUrl;
    } else if (input.imageId) {
      const file = PathHelper.resolveImageId(input.imageId);
      if (!file || !fs.existsSync(file)) throw new Error(`Unknown picture "${input.imageId}"`);
      url = TextGenerationService.imageDataUrl(file);
    }
    if (!url) throw new Error("No picture to describe");
    const language = input.language?.trim() || "English";
    const answer = await this.requestCompletion(
      model,
      [
        {
          role: "system",
          content:
            `You describe pictures for a roleplay chat. Answer with ONE short sentence in ${language}, ` +
            "present tense: who or what is on the picture, what happens, the setting and the light. " +
            "No preamble, no quotes, no lists.",
        },
        {
          role: "user",
          content: [
            { type: "text", text: "What is on this picture?" },
            { type: "image_url", image_url: { url } },
          ],
        },
      ],
      undefined,
    );
    return answer.trim();
  }

  // ---- stage one: what the next picture should show, in words ----

  // The first half of planning a picture nobody wrote down yet: the model reads
  // the dialogue and answers ONE sentence saying what the next picture shows.
  // The sentence is written for a person, not for a generator — it becomes the
  // picture's caption, it is what the user reads and corrects in the picture
  // editor, and it is the input of the second stage
  // (composeImagePromptFromDescription), which turns it into the English prompt
  // and the reference set.
  //
  // Splitting the plan in two is what makes the middle editable. One call that
  // answers prompt + references straight from the dialogue cannot be corrected
  // without throwing both away, and a user who dislikes the IDEA of the picture
  // does not care yet which English prompt it would have been drawn from.
  //
  // Naming people is allowed here (unlike in a generator prompt): this is the
  // human's sentence, and the second stage is the one that has to turn a name
  // into a face.
  async composePictureDescription(
    model: Model,
    input: {
      scene: string;
      cast?: ImageCastMember[];
      images: ImageBrief[];
      // How many pictures of the conversation did not fit the list (the budget
      // of the catalogue) — the model is told, so it does not reach for a
      // picture it was never shown.
      omittedPictures?: number;
      // The name of the language the sentence is written in — "Russian";
      // English when nothing is given.
      language?: string;
      // The look every picture of this chat shares (the chat's style setting).
      style?: string;
      signal?: AbortSignal;
    },
  ): Promise<string> {
    const language = input.language?.trim() || "English";
    const answer = await this.requestCompletion(
      model,
      [
        {
          role: "system",
          content:
            "You decide what picture the next message of the user in a roleplay chat should carry " +
            `and say what it shows.\nAnswer with ONE sentence in ${language} — the caption of a ` +
            "picture that has not been drawn yet: who or what is in it, what happens, where, the " +
            "light. A person reads it first and another call turns it into the drawing prompt, so " +
            "say what the picture SHOWS, not what the scene means.\n" +
            "Rules:\n" +
            "- one concrete moment of the conversation, not a summary of it;\n" +
            "- the people of this chat may be named here — this sentence is not the generator's prompt;\n" +
            "- keep it consistent with the pictures the conversation already has" +
            (input.style ? ` and with the style they share: ${input.style}` : "") + ".\n" +
            "No preamble, no quotes, nothing but the sentence.",
        },
        {
          role: "user",
          content:
            `${input.scene}\n\nPeople in this conversation:\n` +
            `${TextGenerationService.renderCast(input.cast ?? [])}\n\n` +
            `Pictures the conversation already has:\n` +
            `${TextGenerationService.renderPictures(input.images, input.omittedPictures)}`,
        },
      ],
      input.signal,
    );
    return answer.trim().replace(/^["“]+|["”]+$/g, "");
  }

  // ---- stage two: a description of one picture becomes prompt + references ----

  // Turns a description of one picture into what the generator needs. The
  // description reaches it from three places — the user's own words (the 🎨
  // dialog, written in any language and free to name the people of the story), a
  // character's [IMAGE_BY_PROMPT] marker, and the first stage above — and none of
  // them is a drawing prompt: it is a sentence about a still image ("Alice at the
  // window in the morning"). The call therefore does the two jobs a plain
  // translation does not: it writes the prompt the generator reads best, and it
  // says WHICH pictures to draw from, because a description naming a person is
  // exactly the case where the generator needs a face to copy rather than a name
  // it has never heard (see the no-names rule).
  //
  // The subject is given here — the model is not asked to invent what to show,
  // only how. And it answers with no description: the caption is the sentence
  // this call was handed, which is why the JSON schema below has no description
  // field.
  //
  // The answer is JSON the model has to produce — models wrap it in prose or a
  // code fence, so it is extracted rather than parsed as-is, and a plan that
  // cannot be read is reported as null so the caller can fall back to something
  // sensible instead of failing the user's request.
  async composeImagePromptFromDescription(
    model: Model,
    input: {
      // What the picture should show, as it was written (any language, may name
      // the characters and personas of the chat).
      description: string;
      // The dialogue around it — who is here and what just happened — so a
      // sentence like "show them the harbour" lands on the right scene.
      context?: string;
      images: ImageBrief[];
      cast?: ImageCastMember[];
      // How many reference images the generator can take — the planner is told
      // so it does not ask for more than the picture can carry.
      maxRefs?: number;
      // How many pictures of the conversation did not fit the list.
      omittedPictures?: number;
      style?: string;
      signal?: AbortSignal;
    },
  ): Promise<ImagePromptPlan | null> {
    const castRefs = new Set((input.cast ?? []).map((c) => c.ref));
    const maxRefs = input.maxRefs ?? 2;
    const answer = await this.requestCompletion(
      model,
      [
        {
          role: "system",
          content:
            "You turn a description of one picture into what an image generator needs.\n" +
            "The description may be in any language; it says what the picture shows and may name " +
            "people of a roleplay chat. The generator has NEVER heard those names: it understands " +
            "only a visual description and the reference images it is given.\n" +
            "Answer with ONE JSON object and nothing else:\n" +
            '{"name": "2-5 english words naming the picture", ' +
            '"prompt": "the image generation prompt, in english, 1-3 sentences: subjects, action, ' +
            'setting, lighting, style — with a <imageN> tag wherever a part of the picture comes from ' +
            'a reference picture", ' +
            '"orientation": "square | portrait | landscape", ' +
            '"refs": [numbers of the pictures below to draw from], ' +
            '"cast": [the ids of the people who appear in the picture], ' +
            '"subjects": [{"id": "the cast id", "noun": "the 2-4 word english phrase the prompt uses for them"}]}\n' +
            "Rules:\n" +
            "- keep everything the description asks for; add only what a picture needs (framing, " +
            "light, style) and never a person, an event or an object it does not imply;\n" +
            "- the name, the prompt and the subject phrases are in english;\n" +
            "- the prompt describes a single concrete scene, not a story;\n" +
            "- orientation: portrait for a standing person or a tall subject, landscape for a wide " +
            "scene or several people side by side, square otherwise;\n" +
            "- NEVER write a person's name in the prompt. Call a person by how they look " +
            '(the "look" line of their cast entry: "the red-haired woman in a green coat") or by their ' +
            'reference picture ("the woman from <image3>");\n' +
            "- a reference picture is named inside the prompt by a TAG of the form <image1>, <image2> " +
            "and so on, numbered by the list below — the app renumbers them to the order the generator " +
            "actually receives them in, so a tag must always name a picture of that list and never a " +
            "number of its own; use a tag wherever a part of the picture comes from a reference " +
            '(\"the woman from <image2> holds the cup from <image1> against the harbour of <image5>\"), ' +
            "and name every picture you tag in refs;\n" +
            "- for every person you show, put their cast id in cast and give the exact noun phrase you used;\n" +
            `- refs: at most ${maxRefs} numbers from the list below. Every person you show must get their ` +
            "face from a picture: a conversation picture whose \"shows:\" line names that person is the " +
            "best reference for them — it carries the face and the look this conversation already uses — " +
            "and their look reference otherwise; add a conversation picture when the new one must keep " +
            "its place or its style;\n" +
            "- when the picture is about ONE person (their own photo, what they are doing right now), " +
            "that person's look reference goes first." +
            (input.style ? `\n- the pictures of this chat share one style: ${input.style}` : ""),
        },
        {
          role: "user",
          content:
            `The picture to make, in words:\n${input.description}\n\n` +
            (input.context ? `${input.context}\n\n` : "") +
            `People in this conversation:\n${TextGenerationService.renderCast(input.cast ?? [])}\n\n` +
            `Pictures to draw from — name one in the prompt as <imageN>, where N is its # number:\n${TextGenerationService.renderPictures(input.images, input.omittedPictures)}`,
        },
      ],
      input.signal,
    );

    const plan = TextGenerationService.parseJsonPlan(answer);
    if (!plan) return null;
    return TextGenerationService.readPlan(plan, castRefs, input.images.length);
  }

  // The numbered picture list of a planning prompt — what each offered reference
  // is worth and where it came from. Both stages show the same catalogue, so
  // there is one place that decides what a model is told about a picture.
  // `omitted` is how many pictures the budget left out: the model is told the
  // number so an old scene is not invented as a reference.
  private static renderPictures(images: ImageBrief[], omitted = 0): string {
    if (images.length === 0) {
      return "There are no pictures to draw from, so the picture must come from the text alone.";
    }
    const list = images
      .map((img, i) => {
        const bits = [
          img.role === "look"
            ? `a look reference${img.shows ? ` of ${img.shows}` : ""}`
            : img.description
              ? `shows: ${img.description}`
              : "no description",
          img.prompt ? `generated from prompt: ${img.prompt}` : img.origin === "uploaded" ? "uploaded by the user" : "",
          img.age ?? "",
        ].filter(Boolean);
        return `#${i + 1} — ${bits.join("; ")}`;
      })
      .join("\n");
    return omitted > 0 ? `${list}\n(${omitted} older pictures are not listed)` : list;
  }

  // The cast of a planning prompt: who is in the story, what they look like, and
  // which of the pictures below already shows them (the anchor the generator can
  // copy a face from).
  private static renderCast(cast: ImageCastMember[]): string {
    if (cast.length === 0) return "Nobody is known by name in this conversation.";
    return cast
      .map(
        (c) =>
          `${c.ref} — ${c.name}${c.look ? `: ${c.look}` : ""}` +
          (c.anchors.length > 0 ? ` (shown on picture ${c.anchors.join(", ")})` : " (no picture of them)"),
      )
      .join("\n");
  }

  // The plan the model wrote, checked against what actually exists: a reference
  // number outside the list, a cast id it invented or a person without the noun
  // phrase that binds them to a reference are dropped rather than followed,
  // because each of them would tie a real picture to nothing.
  private static readPlan(
    plan: Record<string, unknown>,
    castRefs: Set<string>,
    imageCount: number,
  ): ImagePromptPlan | null {
    const prompt = typeof plan.prompt === "string" ? plan.prompt.trim() : "";
    if (!prompt) return null;
    const refs = Array.isArray(plan.refs)
      ? plan.refs
          .map((n) => (typeof n === "number" ? n : parseInt(String(n), 10)))
          .filter((n) => Number.isFinite(n) && n >= 1 && n <= imageCount)
      : [];
    // Ids the model invented cannot point at anything — a person the planner
    // made up is not in the cast, so the app ignores them rather than binding a
    // reference to nothing.
    const cast = Array.isArray(plan.cast)
      ? plan.cast.filter((x): x is string => typeof x === "string" && castRefs.has(x))
      : [];
    const subjects = Array.isArray(plan.subjects)
      ? plan.subjects
          .map((s) => (s && typeof s === "object" ? (s as Record<string, unknown>) : {}))
          .map((s) => ({
            ref: typeof s.id === "string" ? s.id : "",
            noun: typeof s.noun === "string" ? s.noun.trim() : "",
          }))
          .filter((s) => s.ref && s.noun && castRefs.has(s.ref))
      : [];
    const name = typeof plan.name === "string" ? plan.name.trim() : "";
    const description = typeof plan.description === "string" ? plan.description.trim() : "";
    // The shape the model chose; anything it did not name is square (the one
    // shape every server draws).
    const orientation =
      plan.orientation === "portrait" || plan.orientation === "landscape" ? plan.orientation : "square";
    return {
      name: name || prompt,
      description,
      prompt,
      orientation,
      refs: [...new Set(refs)],
      cast: [...new Set(cast)],
      subjects,
    };
  }

  // Pulls the JSON object out of a model answer (bare, in a ``` fence, or
  // wrapped in a sentence). Null when there is nothing readable in it.
  private static parseJsonPlan(text: string): Record<string, unknown> | null {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
    for (const candidate of [fenced?.[1], text]) {
      if (!candidate) continue;
      const start = candidate.indexOf("{");
      const end = candidate.lastIndexOf("}");
      if (start === -1 || end <= start) continue;
      try {
        const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // try the next candidate
      }
    }
    return null;
  }

  // The main model call of a chat reply: the system prompt + the labeled
  // history (with images for a model that supports them) + an optional closing
  // note. When the provider rejects the request because of an image (a model
  // without an mmproj), the request is retried text-only so the dialogue is
  // not aborted with a 500 error — the reply notes the image was dropped.
  async chatCompletion(
    model: Model,
    systemPrompt: string,
    history: ChatMessage[],
    closingNote?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const toMessages = (withImages: boolean): MessageParam[] => {
      const msgs: MessageParam[] = [
        { role: "system", content: systemPrompt },
        ...history.map((m) => ({
          role: m.role,
          content: withImages ? this.buildContent(model, m) : TextGenerationService.historyText(m),
        })),
      ];
      if (closingNote) {
        // The role reminder must stand at the END of the context, but providers
        // like llama.cpp (Jinja templates) accept system only as the first
        // message — so it is appended to the last user message, or, when the
        // history ends with an assistant reply, as a separate user line in
        // square brackets (like author notes).
        const note = `[${closingNote}]`;
        const last = msgs[msgs.length - 1];
        if (last && last.role === "user") {
          if (typeof last.content === "string") {
            last.content = `${last.content}\n${note}`;
          } else {
            last.content = [...last.content, { type: "text", text: note }];
          }
        } else {
          msgs.push({ role: "user", content: note });
        }
      }
      return msgs;
    };

    try {
      return await this.requestCompletion(model, toMessages(true), signal);
    } catch (err) {
      // A model without an mmproj rejects the image — retry with text only so
      // the dialogue is not aborted with a 500 error. A cancel (an aborted
      // signal) is never retried: its error does not look like an image reject.
      const sentImages = history.some((m) => (m.images?.length ?? 0) > 0);
      if (!sentImages || !TextGenerationService.IMAGE_REJECT_RE.test((err as Error).message)) throw err;
      try {
        const reply = await this.requestCompletion(model, toMessages(false), signal);
        return `⚠️ The model rejected the image — the message was sent without it.\n\n${reply}`;
      } catch {
        throw err;
      }
    }
  }

  // One /chat/completions call: the OpenAI-compatible request (the api key,
  // the reasoning level in both spellings) and the reply extraction.
  private async requestCompletion(
    model: Model,
    messages: MessageParam[],
    signal?: AbortSignal,
  ): Promise<string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const apiKey = this.configuration.resolveApiKey(model);
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

    // The model id may be left empty in the config — then the provider picks the
    // default model itself, so the `model` field is simply not sent.
    const payload: Record<string, unknown> = {
      messages,
      max_tokens: Math.max(256, Math.floor(model.contextSize / 4)),
    };
    if (model.id) payload.model = model.id;
    // The reasoning level (when enabled) is sent in the two common
    // OpenAI-compatible spellings: top-level reasoning_effort (OpenAI,
    // llama.cpp) and reasoning.effort (OpenRouter). When the level is off,
    // chat_template_kwargs.enable_thinking=false is the reliable cross-backend
    // switch (Qwen/llama.cpp): reasoning_effort alone does not turn thinking
    // off on llama.cpp, and a default-on hybrid model would keep thinking.
    // A provider ignores a field it does not know, so this is safe to send.
    if (model.reasoning) {
      payload.reasoning_effort = model.reasoning;
      payload.reasoning = { effort: model.reasoning };
    } else {
      payload.chat_template_kwargs = { enable_thinking: false };
    }
    // How this model is to pick its next token (LlmModel.sampling — the model
    // dialog). A field the user left empty is not sent at all, so the provider
    // keeps its own default. The names are the OpenAI-compatible spellings;
    // top_k and min_p are not OpenAI's own fields but llama.cpp, vLLM, Aphrodite
    // and OpenRouter read them, and a provider ignores a field it does not know.
    const sampling = model.sampling;
    if (sampling?.temperature !== undefined) payload.temperature = sampling.temperature;
    if (sampling?.topP !== undefined) payload.top_p = sampling.topP;
    if (sampling?.topK !== undefined) payload.top_k = sampling.topK;
    if (sampling?.minP !== undefined) payload.min_p = sampling.minP;
    if (sampling?.repetitionPenalty !== undefined) payload.repetition_penalty = sampling.repetitionPenalty;

    const response = await fetch(`${model.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      // The reply can be cancelled by the user (POST /chats/:id/cancel): the
      // abort rejects this fetch, the caller decides what to do with it.
      signal,
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`Provider returned ${response.status}: ${body.slice(0, 500)}`);
    }
    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string | ContentPart[] } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content.map((part) => (part.type === "text" ? part.text : "[image]")).join("\n");
    }
    throw new Error("Provider returned an empty response");
  }

  // Message content for the provider: the words of the line plus the pictures it
  // carries — as image_url data-URIs for a model with vision, as a sentence each
  // for one without. A picture is addressed by its id (a path relative to the
  // data folder); a missing file — a picture that is still being generated, or
  // one the user deleted — is skipped.
  //
  // A neutral card says so in words ("A picture you are shown"), because it has
  // no other text and the model must not read it as the author's message.
  private buildContent(model: Model, message: ChatMessage): string | ContentPart[] {
    const files = (message.images ?? [])
      .map((id) => PathHelper.resolveImageId(id))
      .filter((file): file is string => file !== null && fs.existsSync(file));

    if (!model.supportsImages || files.length === 0) return TextGenerationService.historyText(message);

    const parts: ContentPart[] = [];
    if (isImageMessage(message)) {
      const caption = message.text.trim();
      parts.push({
        type: "text",
        text: caption ? `A picture you are shown, it shows: ${caption}` : "A picture you are shown.",
      });
    } else if (message.text) {
      parts.push({ type: "text", text: message.text });
    }
    for (const file of files) {
      parts.push({ type: "image_url", image_url: { url: TextGenerationService.imageDataUrl(file) } });
    }
    return parts;
  }

  // The text stand-in of a message, for a model that cannot see: a neutral card
  // becomes its description (or a plain note when nobody wrote one); a line is
  // its own words plus one sentence per picture it shows. Without those
  // sentences a message that says "look at this" would arrive with nothing to
  // look at, and the pictures of the line would simply never have existed.
  private static historyText(message: ChatMessage): string {
    if (isImageMessage(message)) {
      const caption = message.text.trim();
      return caption ? `[A picture: ${caption}]` : "[A picture without a description]";
    }
    const shown = TextGenerationService.pictureLines(message);
    if (shown.length === 0) return message.text;
    return [message.text, ...shown].filter((line) => line).join("\n");
  }

  // One sentence per picture a TEXT line carries, built from the caption its row
  // holds. A picture nobody described is still announced — the model has to know
  // a picture was shown, even when nothing says what is on it — but a picture
  // whose file is not there yet (still being drawn) or anymore (deleted) is not:
  // the sentence would describe something nobody can be shown.
  private static pictureLines(message: ChatMessage): string[] {
    return (message.images ?? []).flatMap((id) => {
      const file = PathHelper.resolveImageId(id);
      if (!file || !fs.existsSync(file)) return [];
      const caption = (message.pictures?.[id]?.description ?? "").trim();
      return [caption ? `[A picture shows: ${caption}]` : "[A picture without a description]"];
    });
  }

  private static imageDataUrl(file: string): string {
    const mime = TextGenerationService.MIME_BY_EXT[path.extname(file).toLowerCase()] ?? "image/png";
    return `data:${mime};base64,${fs.readFileSync(file).toString("base64")}`;
  }
}
