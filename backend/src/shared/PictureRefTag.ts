// A reference picture is named INSIDE a generation prompt by a tag of the form
// `<imageN>`, where N is the slot of the encoder that picture is loaded into
// (Qwen-Image reads up to ten of them; the ComfyUI workflow of the
// comfyui-sillytalk plugin wires one slot per reference part the app sends). A
// prompt that only says "the first reference image" is prose to such a model —
// the tag is what ties a clause of the sentence to a picture.
//
// The APP owns the slot order: the planner is shown a numbered catalogue and
// answers which pictures it wants, while `ReplyService.finishPlan` assembles the
// final list (a face before a place, one per person before anybody's second) and
// a run may take fewer of them than the plan asked for. So a tag is written in
// one numbering and read in another, and it is rewritten on the way: the planner
// tags by the number of the catalogue entry, finishPlan renumbers that to the
// slot the picture really lands in, and the run does it again when a reference
// is dropped. One place spells the tag, so the writer, the rewriter and the
// guard at the run cannot disagree about what `<image3>` means.
export class PictureRefTag {
  // The tag of one slot (1-based).
  static of(slot: number): string {
    return `<image${slot}>`;
  }

  // Rewrites every tag of a prompt through `replace`, which is given the number
  // as written and answers what stands in its place: the tag of another slot, or
  // an empty string when the picture it named is not going to the generator.
  // Text between the tags is left exactly as it is — only the spaces a dropped
  // tag leaves behind are tidied up.
  static renumber(prompt: string, replace: (n: number) => string): string {
    const rewritten = prompt.replace(PictureRefTag.pattern(), (_whole, digits: string) => replace(Number(digits)));
    return PictureRefTag.tidy(rewritten);
  }

  // A model writes the tag tightly (`<image3>`) almost always; the loose
  // spellings are accepted on the way in so a hand-edited prompt is not silently
  // left un-renumbered — a tag that keeps the planner's numbering points at the
  // wrong picture, which is worse than one that is dropped.
  private static pattern(): RegExp {
    return /<\s*image\s*(\d{1,2})\s*>/gi;
  }

  private static tidy(text: string): string {
    return text
      .replace(/[ \t]{2,}/g, " ")
      .replace(/[ \t]+([,.;:!?])/g, "$1")
      .trim();
  }
}
