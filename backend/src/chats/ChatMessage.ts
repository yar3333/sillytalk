// What a picture remembers about being drawn: the prompt it was drawn with and
// the images it was drawn from. This is a VIEW of the picture's row of the
// global images table (images/ImageMetaService.ts) — the row is the only copy,
// a chat line never keeps generation data of its own.
import { PictureOrientation } from "../shared/ImageMeta";

export type ImageGenerationData = {
  prompt?: string;
  // Reference images — identifiers, i.e. paths relative to the data folder.
  refs?: string[];
  negativePrompt?: string;
  // upload — somebody brought the file; manual — a picture that was ASKED FOR
  // in words (the 🎨 dialog, a character's [IMAGE_BY_PROMPT]); auto — a picture
  // the app drew on its own (the 📷 picture of the turn).
  source?: "upload" | "manual" | "auto";
  // The generator that produced it and the model that wrote the prompt.
  generator?: string;
  model?: string;
  // The shape this picture is drawn in — its own, decided when its description
  // became a prompt, so a regeneration keeps the same shape.
  orientation?: PictureOrientation;
  width?: number;
  height?: number;
  steps?: number;
  createdAt?: string;
};

// The three kinds of a chat line.
//   "text"    — a line of the dialogue (the default when the field is absent).
//               It carries the author's words and, when the author shows
//               pictures, those pictures too: they are part of the line,
//               rendered right under the words.
//   "image"   — the NEUTRAL picture card: a message that is nothing but one
//               picture and belongs to nobody. Only the two controls that hand a
//               picture to the CONVERSATION make one (the 🖼 disk pick and the 📷
//               picture of the turn), and their files live in the chat's own
//               folder — which is what the id of the picture says out loud.
//   "summary" — the context-compression marker: a message that is nothing but
//               the summary of everything BEFORE it. The model reads its text
//               (folded into the system prompt) INSTEAD of those lines, and the
//               most recent lines after it stay verbatim. On screen it is one
//               thin line ("Context compressed"), not a bubble — it is not
//               something a person said. Only the compression makes one.
export type MessageKind = "text" | "image" | "summary";

// What the app knows about ONE picture of a message: its caption and what it
// was drawn from. All of it is the picture's row of the global
// images table — the message only names the picture by its id, so a picture
// shown inside a line and a picture of a card are described by exactly one
// shape and one source.
export type PictureFacts = {
  // What is visible on the picture — the caption under it, the sentence a model
  // without vision is told in place of the picture. Who is on the picture is
  // part of this sentence, together with the folder its id names.
  description?: string;
  // How it was made (absent for a file the user brought — an upload has no
  // prompt of its own).
  generation?: ImageGenerationData;
};

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  kind?: MessageKind;
  // A line of the dialogue: the words themselves. On a neutral card it is that
  // picture's caption — the card has no words of its own, so the caption of its
  // row is what stands as its text.
  text: string;
  // Image identifiers — paths relative to the data folder
  // ("chats/<chatId>/a-sunset-3f2a1c.png"). Whose picture it is, is written in
  // the id itself: "characters/<id>/…" is a character's, "users/<id>/…" a
  // persona's, "chats/<id>/…" one the conversation owns. A line carries the
  // pictures its author shows (any number); a neutral card carries exactly one.
  images: string[];
  timestamp: number;
  error?: boolean;
  // Author of the message: for user — a persona (users/<id>), for assistant —
  // a character (characters/<id>). Messages keep their author at send time,
  // so switching active chat participants does not rewrite history. The neutral
  // card has no author, and that is the point: it is the conversation's own
  // picture, not something a person said.
  characterId?: string;
  userId?: string;
  // What is known about each picture of `images` (id -> its facts), filled from
  // the images table on every read and never stored in the message: the table
  // is the one place a picture's caption, prompt and cast are written.
  pictures?: Record<string, PictureFacts>;
  // Generation status of the message's images (id -> status). Only the images
  // that are still being generated ("pending") or whose generation failed
  // ("failed") or was cancelled ("cancelled") are listed — an id that is
  // absent from the map is a ready image. The generation runs in the
  // background: the card is saved with its reserved id BEFORE the file exists.
  imageStatus?: Record<string, "pending" | "failed" | "cancelled">;
  // The reason a generated image is "failed" (id -> error text) — shown on the
  // broken-image placeholder.
  imageErrors?: Record<string, string>;
};

// The kind of a message. A message without the field is a text line — the
// field is optional so an ordinary reply stays small in the database.
export function messageKind(message: ChatMessage): MessageKind {
  if (message.kind === "image") return "image";
  if (message.kind === "summary") return "summary";
  return "text";
}

// Whether this line is an image card.
export function isImageMessage(message: ChatMessage): boolean {
  return messageKind(message) === "image";
}

// Whether this line is the context-compression marker.
export function isSummaryMessage(message: ChatMessage): boolean {
  return messageKind(message) === "summary";
}

// The index of the summary marker of a message list — the LAST "summary"
// message, or -1 when there is none. Everything before it is folded into its
// text; everything after it is the verbatim tail the model still reads line by
// line. (A chat carries at most one: a re-compression replaces the old marker.)
export function summaryMarkerIndex(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isSummaryMessage(messages[i])) return i;
  }
  return -1;
}

// The dialogue the model reads line by line: the messages AFTER the summary
// marker (the marker itself is not a line of dialogue — its text goes into the
// system prompt). Without a marker, the whole list.
export function dialogueAfterSummary(messages: ChatMessage[]): ChatMessage[] {
  const index = summaryMarkerIndex(messages);
  return index === -1 ? messages : messages.slice(index + 1);
}
