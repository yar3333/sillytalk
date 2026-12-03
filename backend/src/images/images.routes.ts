import express from "express";
import { PathHelper } from "../shared/PathHelper";
import { PictureOrientation } from "../shared/ImageMeta";
import { PictureLibraryService } from "./PictureLibraryService";

// The /pictures routes: the picture browser — every picture of the data folder
// with what the images table says about it, and what the browser lets the user do
// with one: edit its description/prompt/references/shape, rename it (which, an id
// being a path, is a real file rename with the cards following it), create one
// that no chat made, draw one again from its own prompt, and the two halves of a
// removal.
//
// The picture id is a path, so it never goes into the URL — the id travels in
// the body, which also keeps this free of any encoding rules for a value that
// legitimately contains "/" and ".".
//
// The thin HTTP layer only: parsing, validation, status codes. The rules of what
// a picture may be named and what follows a rename are in the service.
export function createPicturesRouter(library: PictureLibraryService): express.Router {
  const router = express.Router();

  // A list of picture ids from the body, with anything that is not one of them
  // dropped rather than rejected: a half-parsed list is still an edit of the
  // rest of it.
  function idList(v: unknown): string[] | undefined {
    if (v === undefined) return undefined;
    if (!Array.isArray(v)) return [];
    return v.filter((x): x is string => typeof x === "string" && x.length > 0);
  }

  router.get("/", (_req, res) => {
    res.json({ pictures: library.browse() });
  });

  router.patch("/", (req, res) => {
    const { id, description, prompt, refs, orientation, kind } = req.body ?? {};
    if (typeof id !== "string" || !PathHelper.resolvePictureId(id)) {
      res.status(400).json({ error: "Unknown picture" });
      return;
    }
    for (const [name, value] of [
      ["description", description],
      ["prompt", prompt],
    ] as const) {
      if (value !== undefined && typeof value !== "string") {
        res.status(400).json({ error: `Expected ${name} (string)` });
        return;
      }
    }
    if (orientation !== undefined && orientation !== "square" && orientation !== "portrait" && orientation !== "landscape") {
      res.status(400).json({ error: "Expected square, portrait or landscape" });
      return;
    }
    if (kind !== undefined && kind !== "generated" && kind !== "file") {
      res.status(400).json({ error: "Expected generated or file" });
      return;
    }
    const lists: Record<string, string[] | undefined> = { refs: idList(refs) };
    if (refs !== undefined && lists.refs === undefined) {
      res.status(400).json({ error: "Expected a list of picture ids" });
      return;
    }
    if (lists.refs) {
      for (const ref of lists.refs) {
        if (!PathHelper.resolveImageId(ref)) {
          res.status(400).json({ error: `Unknown picture "${ref}"` });
          return;
        }
      }
    }
    const picture = library.edit(id, {
      ...(typeof description === "string" ? { description } : {}),
      ...(typeof prompt === "string" ? { prompt } : {}),
      ...(lists.refs ? { refs: lists.refs } : {}),
      ...(typeof orientation === "string" ? { orientation: orientation as PictureOrientation } : {}),
      ...(typeof kind === "string" ? { kind: kind as "generated" | "file" } : {}),
    });
    if (!picture) {
      res.status(404).json({ error: `Unknown picture "${id}"` });
      return;
    }
    res.json({ picture });
  });

  // Creates a picture the browser is holding: the path it should live at, the
  // file of it (optional — a picture can be created as the record of a draw that
  // has not happened yet) and the words it carries. The rules of the name are the
  // rename's rules — the folder must exist and the target must be free — and the
  // reason a name is refused is the banner's text.
  router.post("/", (req, res) => {
    const { id, data, description, prompt, refs, orientation } = req.body ?? {};
    if (typeof id !== "string" || !id.trim()) {
      res.status(400).json({ error: "The path of the new picture is required" });
      return;
    }
    for (const [name, value] of [
      ["data", data],
      ["description", description],
      ["prompt", prompt],
    ] as const) {
      if (value !== undefined && typeof value !== "string") {
        res.status(400).json({ error: `Expected ${name} (string)` });
        return;
      }
    }
    const list = refs === undefined ? undefined : idList(refs);
    if (refs !== undefined && list === undefined) {
      res.status(400).json({ error: "Expected a list of picture ids" });
      return;
    }
    if (
      orientation !== undefined &&
      orientation !== "square" &&
      orientation !== "portrait" &&
      orientation !== "landscape"
    ) {
      res.status(400).json({ error: "Expected square, portrait or landscape" });
      return;
    }
    try {
      const picture = library.create({
        id,
        ...(typeof data === "string" && data ? { data } : {}),
        ...(typeof description === "string" ? { description } : {}),
        ...(typeof prompt === "string" ? { prompt } : {}),
        ...(list ? { refs: list } : {}),
        ...(typeof orientation === "string" ? { orientation: orientation as PictureOrientation } : {}),
      });
      res.json({ picture });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Draws one picture again from its own prompt, with no chat behind it. This one
  // answer waits for the generator: a chat picture is drawn in the background
  // because the dialogue must not stop, while here the user is looking at this
  // one picture and the reason a draw failed is the thing he needs — a poll could
  // only report that nothing changed.
  router.post("/regenerate", async (req, res) => {
    const { id, prompt } = req.body ?? {};
    if (typeof id !== "string" || !PathHelper.resolvePictureId(id)) {
      res.status(400).json({ error: "Unknown picture" });
      return;
    }
    if (prompt !== undefined && typeof prompt !== "string") {
      res.status(400).json({ error: "Expected prompt (string)" });
      return;
    }
    try {
      const picture = await library.regenerate(id, typeof prompt === "string" ? prompt : undefined);
      res.json({ picture });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Renames a picture: the file moves, its row moves with it, and every chat
  // card and reference list that named the old path now names the new one. A
  // record whose file is gone (an orphan) still renames — the row moves, and it
  // attaches to a file that already lives at the new id, which is how a
  // description comes back to a picture the user renamed outside the app.
  router.post("/rename", (req, res) => {
    const { id, newId } = req.body ?? {};
    if (typeof id !== "string" || typeof newId !== "string" || !newId.trim()) {
      res.status(400).json({ error: "id and newId are required" });
      return;
    }
    if (!PathHelper.resolvePictureId(id)) {
      res.status(400).json({ error: "Unknown picture" });
      return;
    }
    try {
      const picture = library.rename(id, newId.trim());
      if (!picture) {
        res.status(404).json({ error: `Unknown picture "${id}"` });
        return;
      }
      res.json({ picture });
    } catch (err) {
      // The service says why the name is not usable (already taken, not a
      // picture path, a job still drawing it) — the banner can show it as it is.
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Forgets the record of a picture whose file is gone — the record half of what
  // the browser can delete, so an orphan row does not have to live forever. The
  // service refuses a picture whose file still exists: removing the picture is
  // the other route's job, and clearing the words of a picture that is still
  // there is never what a click on the wrong row should have done.
  router.delete("/", (req, res) => {
    const { id } = req.body ?? {};
    if (typeof id !== "string" || !PathHelper.resolvePictureId(id)) {
      res.status(400).json({ error: "Unknown picture" });
      return;
    }
    try {
      if (!library.forget(id)) {
        res.status(404).json({ error: `Unknown picture "${id}"` });
        return;
      }
      res.json({ forgotten: id });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Removes the FILE of a picture and keeps its record: the description, the
  // prompt and the reference set stay in the images table, and the row becomes an
  // orphan the browser shows dimmed — the words can be attached to another file
  // later or cleared with the route above. What the lines of the chats that show
  // this picture keep is the id, which now names a file that is not there.
  router.post("/delete-file", (req, res) => {
    const { id } = req.body ?? {};
    if (typeof id !== "string" || !PathHelper.resolvePictureId(id)) {
      res.status(400).json({ error: "Unknown picture" });
      return;
    }
    try {
      if (!library.deleteFile(id)) {
        res.status(404).json({ error: `There is no file at "${id}"` });
        return;
      }
      res.json({ deleted: id });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  return router;
}
