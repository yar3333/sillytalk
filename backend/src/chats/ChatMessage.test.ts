import { ChatMessage, dialogueAfterSummary, isSummaryMessage, summaryMarkerIndex } from "./ChatMessage";

// A message of the given kind — the helpers only read `kind`, so nothing else
// about it matters here.
function msg(kind: ChatMessage["kind"], text = "x"): ChatMessage {
  return { id: "m" + Math.random().toString(36).slice(2), role: "user", kind, text, images: [], timestamp: 0 };
}

describe("the context-compression message helpers", () => {
  it("isSummaryMessage recognises only the marker kind", () => {
    expect(isSummaryMessage(msg("summary"))).toBe(true);
    expect(isSummaryMessage(msg("text"))).toBe(false);
    expect(isSummaryMessage(msg("image"))).toBe(false);
    expect(isSummaryMessage(msg(undefined))).toBe(false);
  });

  it("summaryMarkerIndex finds the LAST marker, or -1 when there is none", () => {
    expect(summaryMarkerIndex([msg("text"), msg("summary"), msg("text")])).toBe(1);
    expect(summaryMarkerIndex([msg("text"), msg("summary"), msg("text"), msg("summary")])).toBe(3);
    expect(summaryMarkerIndex([msg("text"), msg("image")])).toBe(-1);
    expect(summaryMarkerIndex([])).toBe(-1);
  });

  it("dialogueAfterSummary returns everything after the last marker", () => {
    const a = msg("text", "a");
    const s = msg("summary", "s");
    const b = msg("text", "b");
    const c = msg("text", "c");
    expect(dialogueAfterSummary([a, s, b, c])).toEqual([b, c]);
    // Without a marker the whole list is the dialogue.
    expect(dialogueAfterSummary([a, b])).toEqual([a, b]);
    // The marker as the last line leaves nothing after it.
    expect(dialogueAfterSummary([a, s])).toEqual([]);
  });
});