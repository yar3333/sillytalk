import { PictureRefTag } from "./PictureRefTag";

// A reference picture is named inside a generation prompt by a `<imageN>` tag
// whose N is the slot the generator loads that picture into. The planner numbers
// its tags by the catalogue it was shown and the app assembles the real order,
// so the tag is rewritten on the way — and a tag whose picture did not make the
// run must not stay behind describing the picture that took its place.

describe("of", () => {
  it("is the tag of a slot", () => {
    expect(PictureRefTag.of(1)).toBe("<image1>");
    expect(PictureRefTag.of(10)).toBe("<image10>");
  });
});

describe("renumber", () => {
  it("moves every tag to the slot the replacement answers", () => {
    // the model tagged the catalogue (2 = her photo, 5 = the harbour) and the
    // app loaded them as slots 1 and 2
    const prompt = "the woman from <image2> stands at the harbour of <image5>";
    expect(PictureRefTag.renumber(prompt, (n) => (n === 2 ? "<image1>" : n === 5 ? "<image2>" : ""))).toBe(
      "the woman from <image1> stands at the harbour of <image2>",
    );
  });

  it("accepts the loose spellings a hand-edited prompt carries", () => {
    expect(PictureRefTag.renumber("the cup from < image3 >", () => "<image1>")).toBe("the cup from <image1>");
    expect(PictureRefTag.renumber("the cup from <IMAGE3>", () => "<image1>")).toBe("the cup from <image1>");
  });

  it("replaces a tag whose picture is gone with what the replacement says", () => {
    expect(PictureRefTag.renumber("at the harbour of <image3>", (n) => (n === 3 ? "a harbour at dusk" : ""))).toBe(
      "at the harbour of a harbour at dusk",
    );
  });

  it("tidies the spaces a dropped tag leaves behind", () => {
    expect(PictureRefTag.renumber("the woman from  <image3>  holds a cup", () => "")).toBe(
      "the woman from holds a cup",
    );
    expect(PictureRefTag.renumber("a cup from <image3> , nothing else", () => "")).toBe("a cup from, nothing else");
  });

  it("leaves a prompt without tags alone", () => {
    expect(PictureRefTag.renumber("a red fox at the gate", () => "<image1>")).toBe("a red fox at the gate");
  });

  it("does not touch a number that is not a tag", () => {
    expect(PictureRefTag.renumber("image1 and <image1>", (n) => `<image${n + 1}>`)).toBe("image1 and <image2>");
  });
});
