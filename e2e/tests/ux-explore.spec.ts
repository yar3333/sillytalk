import fs from 'fs';
import path from 'path';
import { test, expect, Page } from '@playwright/test';
import {
  MockComfy,
  MockLlm,
  dataUrl,
  makePng,
  startMockComfy,
  startMockLlm,
} from '../helpers/mocks';

// The UX exploration suite. Unlike a real-model run it uses the shared mocks
// (helpers/mocks.ts): a deterministic OpenAI-compatible LLM (with a
// controllable delay) and a mock ComfyUI server, so every scenario is fast and
// does not depend on the user's real models or on a running ComfyUI. Each test
// records a video (test-results/) and screenshots (screenshots/); findings are
// printed as [UX-ISSUE] lines in the reporter output.

const API = 'http://localhost:3211/api';
const SHOTS = 'screenshots';
const DATA = path.resolve(__dirname, '..', 'test-data');
const ASSETS = path.join(DATA, 'ux-assets');
const JSON_HEADERS = { 'Content-Type': 'application/json' };

test.use({ video: 'on' });

let llm: MockLlm | null = null;
let comfy: MockComfy | null = null;

// ------------------------------------------------------------- helpers
let issues: string[] = [];
const issue = (text: string) => {
  issues.push(text);
  console.log(`[UX-ISSUE] ${text}`);
};
const step = (label: string, ms: number) => console.log(`[UX] ${label}: ${ms} ms`);

async function api(p: string, method = 'GET', body?: unknown): Promise<unknown> {
  const res = await fetch(API + p, {
    method,
    headers: JSON_HEADERS,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status}`);
  return res.json();
}

async function setDelay(ms: number): Promise<void> {
  if (llm) await llm.setDelay(ms);
}

async function clearChats(): Promise<void> {
  const chats = (await api('/chats')) as Array<{ id: string }>;
  await Promise.all(chats.map((c) => api(`/chats/${c.id}`, 'DELETE')));
}

// The one removal, refusals ignored: a test that wants a path to be EMPTY does not
// care whether it found a file, a record, both or neither. It matters because every
// picture the mock generator draws has exactly these bytes, so a stranded record of
// an earlier run at a path a later test moves a picture TO is taken for that picture
// by the disk sync — and the row that should have followed the file stays where it
// was. Deleting the picture takes both halves at once, which is what keeps the
// shared data folder free of such records.
async function dropPicture(id: string): Promise<void> {
  await fetch(`${API}/pictures`, {
    method: 'DELETE',
    headers: JSON_HEADERS,
    body: JSON.stringify({ id }),
  });
}

// The catalog is written one card at a time (there is no list-wide PUT), and the
// e2e data dir survives between runs: the setup first deletes what an earlier run
// left (the per-item DELETE takes the folder with it), then writes the two cards
// of each kind this suite expects.
async function setupCatalog(): Promise<void> {
  for (const c of (await api('/characters')) as Array<{ id: string }>) {
    await api(`/characters/${c.id}`, 'DELETE');
  }
  for (const p of (await api('/persons')) as Array<{ id: string }>) {
    await api(`/persons/${p.id}`, 'DELETE');
  }
  for (const [id, name, description] of [
    ['carol', 'Carol', 'A regular user.'],
    ['dave', 'Dave', 'A second persona.'],
  ]) {
    await api(`/persons/${id}`, 'PUT', { name, description });
  }
  for (const [id, name, description] of [
    ['alice', 'Alice', 'A friendly companion.'],
    ['bob', 'Bob', 'A talkative friend.'],
  ]) {
    await api(`/characters/${id}`, 'PUT', { name, description });
  }
  const cfg = (await api('/config')) as Record<string, unknown>;
  await api('/config', 'PUT', {
    ...cfg,
    llmModels: {
      'mock model': {
        id: 'mock',
        baseUrl: llm?.baseUrl ?? 'http://127.0.0.1:0/v1',
        contextSize: 8192,
        supportsImages: true,
      },
    },
    imageGenerators: comfy ? [comfy.generator] : [],
  });
  // Avatars and a character photo: written/uploaded directly — a folder no row
  // names is the user's and nothing sweeps it. The character's picture lives in
  // its folder (no photos/ subfolder any more); the avatar POST picks a disk file
  // and the server keeps its id in the row.
  const photo = makePng(320, 240, 40, 80, 200);
  fs.mkdirSync(path.join(DATA, 'characters', 'alice'), { recursive: true });
  fs.writeFileSync(path.join(DATA, 'characters', 'alice', 'photo1.png'), photo);
  await api('/persons/carol/avatar', 'POST', { data: dataUrl(makePng(64, 64, 140, 60, 160)) });
  await api('/characters/alice/avatar', 'POST', { data: dataUrl(makePng(64, 64, 60, 140, 60)) });
  await api('/characters/bob/avatar', 'POST', { data: dataUrl(makePng(64, 64, 180, 120, 40)) });
}

// Seeds a conversation through the API (fast — the mock delay is respected,
// so set delay 0 before seeding many rounds). Returns the chat id.
async function seedChat(rounds: number, charIds: string[] = ['alice']): Promise<string> {
  const chat = (await api('/chats', 'POST', {
    characterIds: charIds,
    userId: 'carol',
  })) as { id: string };
  for (let i = 0; i < rounds; i++) {
    await api(`/chats/${chat.id}/messages`, 'POST', {
      text: `Message ${i + 1}`,
      images: [],
    });
    await api(`/chats/${chat.id}/reply`, 'POST', { characterId: charIds[0] });
  }
  return chat.id;
}

async function openApp(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.getByTestId('input')).toBeVisible();
}

// The four picture controls live in a menu behind the ONE button at the left
// of the input (📎). A test that clicks one of the controls opens the menu
// first; the menu closes by itself when an item is clicked.
async function openPictureMenu(page: Page): Promise<void> {
  await page.getByTestId('add-menu').click();
}

// The 🎨 menu item: it opens the dialog where the user describes the picture
// they want in their own words and presses OK. OK does not wait for the
// drawing — the server answers with the card and the picture arrives behind
// it — so this helper only fires the request; the test reads the card.
async function askForPicture(page: Page, request: string): Promise<void> {
  await openPictureMenu(page);
  await page.getByTestId('ask-picture').click();
  await expect(page.getByTestId('picture-ask-dialog')).toBeVisible();
  await page.getByTestId('picture-ask-text').fill(request);
  await page.getByTestId('picture-ask-ok').click();
  await expect(page.getByTestId('picture-ask-dialog')).toBeHidden();
}

// The 🖼 menu item: a picture file of the user's disk joins the conversation.
// The hidden file input stays mounted for the whole life of the component, so
// setInputFiles drives it without opening the menu.
async function addPictureFile(page: Page, file: string): Promise<void> {
  await page.setInputFiles('[data-testid=chat-picture-input]', file);
}

const assistantMsgs = (page: Page) => page.locator('.msg:not(.user):not(.error)');
const allMsgs = (page: Page) => page.locator('[data-testid=message]');
// The NEUTRAL picture card: a message that is nothing but one picture and
// belongs to the conversation, produced only by the two controls that hand a
// picture to the chat (🖼 a file of the disk, 📷 the picture of the turn).
const cards = (page: Page) => page.getByTestId('image-card');
const cardImages = (page: Page) => page.locator('[data-testid=image-card] img');
// The MESSAGE ROW of a card. The card itself (`image-card`) is only its body: the
// sender line and the hover buttons (✎, 🗑) belong to the row around it, so a
// test that wants those has to start here, not from `cards()`.
const cardRows = (page: Page) =>
  page.getByTestId('message').filter({ has: page.getByTestId('image-card') });
// A picture that RIDES IN SOMEBODY'S LINE — a 📎 attach, a 🎨 ask, a character's
// marker. It is not a message of its own: its id belongs to the line of the
// person who shows it, so the DOM paints it under their words (`line-picture`,
// with the person's name and avatar over it).
const linePics = (page: Page) => page.getByTestId('line-picture');
const linePicImages = (page: Page) => page.locator('[data-testid=line-picture] img');
const linePicRows = (page: Page) =>
  page.getByTestId('message').filter({ has: page.getByTestId('line-picture') });
// Every picture on the screen, whoever shows it — for the tests that only need
// "a picture appeared" and do not care whose line it rides in.
const anyPicImage = (page: Page) =>
  page.locator('[data-testid=image-card] img, [data-testid=line-picture] img');
// The words of a line come first, its pictures under them. The order is the
// whole point of a picture inside a message, so a test reads it off the DOM
// rather than trusting two separate `toBeVisible`s.
async function blockOrder(row: ReturnType<Page['locator']>): Promise<string[]> {
  return row.evaluate((el) =>
    Array.from(el.querySelectorAll('.msg-text, .picture')).map((n) =>
      n.classList.contains('msg-text') ? 'text' : 'picture',
    ),
  );
}

// ------------------------------------------------------------------ setup
// When this is set, the mock answers a reply whose user message says "MARKER"
// with these words — which is how a test makes a character END ITS LINE with a
// picture marker ([IMAGE_BY_ID …] / [IMAGE_BY_PROMPT …]).
let markerReply: string | null = null;
// The system prompt of the last ordinary reply the mock was asked for: a test
// reads it to see what the character was told about her own pictures.
let lastReplySystem = '';

test.beforeAll(async () => {
  issues = [];
  llm = await startMockLlm(300, {
    customReplies: ({ system, text }) => {
      lastReplySystem = system;
      return markerReply !== null && text.includes('MARKER') ? markerReply : null;
    },
  });
  comfy = await startMockComfy();
  // The scratch folder of the attachment tests (UX 09 writes its picture here).
  fs.mkdirSync(ASSETS, { recursive: true });
});

test.afterAll(async () => {
  // The grace period before the mocks go away: a test that ends with its model
  // call still in flight would otherwise have the mock closed under that call,
  // and the backend would answer itself with a "fetch failed" error bubble in
  // the chat the next test then reads. (Same reason as in app.spec.ts.)
  await new Promise((resolve) => setTimeout(resolve, 1500));
  llm?.close();
  llm = null;
  comfy?.close();
  comfy = null;
});

// What the mock answers to a picture-planning call (null = the model does not
// produce a readable plan). `cast` is who the picture shows and `subjects` the
// noun phrase the prompt uses for each of them.
async function setPlan(plan: {
  name?: string;
  description?: string;
  prompt?: string;
  refs?: number[];
  cast?: string[];
  subjects?: Array<{ id: string; noun: string }>;
} | null): Promise<void> {
  if (llm) await llm.setImagePlan(plan);
}

// What the model answers stage one with: the sentence the 📷 picture is captioned
// by (null = it says nothing, which is the other way the card can break).
async function setPictureDescription(text: string | null): Promise<void> {
  if (llm) await llm.setPictureDescription(text);
}

test.beforeEach(async () => {
  issues = [];
  markerReply = null;
  await setDelay(300);
  await setPictureDescription('A red circle on a white background');
  await setPlan({
    name: 'red circle on paper',
    description: 'A red circle drawn on a white paper sheet',
    prompt: 'a red circle on a white background',
    refs: [],
  });
  await setupCatalog();
  await clearChats();
});

// ------------------------------------------------------------------ tests

test('UX 01: empty state + empty-send error banner', async ({ page }) => {
  await openApp(page);
  await expect(page.locator('.empty')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/ux-01a-empty.png` });
  await page.getByTestId('send').click();
  await expect(page.getByTestId('error-banner')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/ux-01b-empty-send-banner.png` });
});

test('UX 02: baseline send — typing indicator, cancel button, reply', async ({ page }) => {
  await setDelay(1200);
  await openApp(page);
  await page.getByTestId('input').fill('Hello Alice!');
  const t0 = Date.now();
  await page.getByTestId('send').click();
  await expect(page.locator('.msg.user').first()).toBeVisible();
  step('02 user message shown', Date.now() - t0);
  await expect(page.getByTestId('typing')).toBeVisible();
  await expect(page.getByTestId('send')).toHaveText('✕');
  await page.screenshot({ path: `${SHOTS}/ux-02a-typing.png` });
  await expect(assistantMsgs(page).first()).toBeVisible({ timeout: 20000 });
  step('02 reply total (delay 1200)', Date.now() - t0);
  await expect(page.getByTestId('typing')).toBeHidden();
  await expect(page.getByTestId('send')).toHaveText('➤');
  await page.screenshot({ path: `${SHOTS}/ux-02b-reply.png` });
});

test('UX 03: regenerate — in-place border wave on the old message', async ({ page }) => {
  await setDelay(400);
  await openApp(page);
  await page.getByTestId('input').fill('Hello Alice!');
  await page.getByTestId('send').click();
  await expect(assistantMsgs(page).first()).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('typing')).toBeHidden();

  await setDelay(2000);
  const regen = page.locator('.msg-edit.regen');
  // The action buttons are display:none until the bubble is hovered.
  await assistantMsgs(page).last().hover();
  const t0 = Date.now();
  await regen.click();
  // The old message stays visible (dimmed) with an in-place "Regenerating…"
  // state — a wave of brightness runs around the bubble's border.
  await expect(assistantMsgs(page)).toHaveCount(1);
  await expect(page.locator('.msg.regenerating')).toBeVisible();
  // No separate "typing" row below.
  await expect(page.getByTestId('typing')).toBeHidden();
  step('03 in-place indicator appeared after ↻', Date.now() - t0);
  await page.screenshot({ path: `${SHOTS}/ux-03a-regen-inplace.png` });
  await expect(page.locator('.msg.regenerating')).toBeHidden({ timeout: 20000 });
  step('03 regenerate total (delay 2000)', Date.now() - t0);
  await page.screenshot({ path: `${SHOTS}/ux-03b-regen-done.png` });
});

test('UX 04: cancel during regeneration keeps the original reply', async ({ page }) => {
  await setDelay(300);
  await openApp(page);
  await page.getByTestId('input').fill('Hello Alice!');
  await page.getByTestId('send').click();
  await expect(assistantMsgs(page).first()).toBeVisible({ timeout: 15000 });
  const originalText = await assistantMsgs(page).first().locator('.msg-text').textContent();
  await expect(page.getByTestId('typing')).toBeHidden();

  await setDelay(5000);
  const regen = page.locator('.msg-edit.regen');
  await assistantMsgs(page).last().hover();
  await regen.click();
  await expect(page.locator('.msg.regenerating')).toBeVisible();
  // The user changes their mind — cancel (the ✕ send button).
  await page.getByTestId('send').click();
  await expect(page.locator('.msg.regenerating')).toBeHidden({ timeout: 10000 });
  // The original reply is kept (the backend removes it only after the new
  // one is saved; a cancel never reaches that point).
  await expect(assistantMsgs(page)).toHaveCount(1);
  await expect(assistantMsgs(page).first().locator('.msg-text')).toHaveText(originalText?.trim() ?? '');
  await page.screenshot({ path: `${SHOTS}/ux-04-regen-cancel-kept.png` });
});

test('UX 05: delete — single and tail (both armed, two clicks)', async ({
  page,
}) => {
  await setDelay(0);
  await seedChat(4); // 8 messages
  await openApp(page);
  await expect(allMsgs(page)).toHaveCount(8);

  // Neither delete button uses a dialog — the confirm is the armed state of the
  // button, so any dialog during this test is a regression (it gets dismissed).
  let dialogs = 0;
  page.on('dialog', (d) => {
    dialogs += 1;
    d.dismiss();
  });

  // ---- Single delete (🗑): the FIRST click only ARMS the button (it turns
  // red) — nothing is removed and no dialog appears. The SECOND click within
  // the ~2 s window deletes the row (optimistic removal). ----
  const last = allMsgs(page).last();
  await last.hover();
  const delBtn = last.locator('.msg-edit.del');
  await delBtn.click();
  await expect(delBtn).toHaveClass(/armed/);
  await expect(allMsgs(page)).toHaveCount(8); // armed, not deleted yet
  expect(dialogs).toBe(0); // no confirm for the single delete
  const t0 = Date.now();
  await delBtn.click(); // confirm
  await expect(allMsgs(page)).toHaveCount(7);
  step('05 single delete (two clicks) -> DOM updated', Date.now() - t0);
  await page.screenshot({ path: `${SHOTS}/ux-05a-delete-single.png` });

  // A single delete of a MIDDLE message removes only that row — the messages
  // that follow it are kept (unlike the tail delete).
  const midDel = allMsgs(page).nth(3);
  await midDel.hover();
  const midDelBtn = midDel.locator('.msg-edit.del');
  await midDelBtn.click(); // arm
  await midDelBtn.click(); // confirm
  await expect(allMsgs(page)).toHaveCount(6);
  await expect(allMsgs(page).filter({ hasText: 'Message 3' })).toHaveCount(1);
  step('05 single delete (middle) keeps the later messages', 1);

  // The armed state disarms on its own after the ~2 s window — a lone first
  // click never deletes the message.
  const next = allMsgs(page).last();
  await next.hover();
  const delBtn2 = next.locator('.msg-edit.del');
  await delBtn2.click();
  await expect(delBtn2).toHaveClass(/armed/);
  await page.waitForTimeout(2500);
  await expect(delBtn2).not.toHaveClass(/armed/);
  await expect(allMsgs(page)).toHaveCount(6); // nothing removed by the lone click
  step('05 armed state disarms after the window', 1);

  // ---- Tail delete (🧹): armed exactly like the single delete — the first
  // click only turns the button red, the second removes the message and
  // everything after it at once. ----
  const first = allMsgs(page).first();
  await first.hover();
  const tailBtn = first.locator('.msg-edit.del-more');
  await tailBtn.click();
  await expect(tailBtn).toHaveClass(/armed/);
  await expect(allMsgs(page)).toHaveCount(6); // armed, the tail is still there
  const t1 = Date.now();
  await tailBtn.click(); // confirm
  await expect(allMsgs(page)).toHaveCount(0);
  step('05 tail delete (two clicks) -> chat truncated', Date.now() - t1);
  expect(dialogs).toBe(0); // no confirm dialog
  await page.screenshot({ path: `${SHOTS}/ux-05b-delete-truncated-all.png` });

  // A lone first click of the tail delete disarms after the ~2 s window and
  // keeps the messages.
  await seedChat(3); // 6 messages
  await page.goto('/');
  await expect(allMsgs(page)).toHaveCount(6);
  const mid = allMsgs(page).nth(1);
  await mid.hover();
  const midTail = mid.locator('.msg-edit.del-more');
  await midTail.click();
  await expect(midTail).toHaveClass(/armed/);
  await page.waitForTimeout(2500);
  await expect(midTail).not.toHaveClass(/armed/);
  await expect(allMsgs(page)).toHaveCount(6); // nothing removed
});

test('UX 06: delete in a long chat (60 messages) — latency', async ({ page }) => {
  await setDelay(0);
  await seedChat(30); // 60 messages
  await openApp(page);
  await expect(allMsgs(page)).toHaveCount(60);
  const last = allMsgs(page).last();
  await last.hover();
  const delBtn = last.locator('.msg-edit.del');
  await delBtn.click(); // arm
  const t0 = Date.now();
  await delBtn.click(); // confirm -> optimistic removal
  await expect(allMsgs(page)).toHaveCount(59);
  step('06 delete in a 60-message chat -> DOM updated', Date.now() - t0);
  await page.screenshot({ path: `${SHOTS}/ux-06-delete-long-chat.png` });
});

test('UX 07: Enter while generating cancels the reply and keeps the typed text', async ({
  page,
}) => {
  await setDelay(3000);
  await openApp(page);
  // Accept the "cancel the generation?" confirm (a typed message + Enter
  // must not silently abort the in-flight reply).
  page.on('dialog', (d) => d.accept());
  await page.getByTestId('input').fill('Hi Alice!');
  await page.getByTestId('send').click();
  await expect(page.getByTestId('typing')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('input').fill('my next message');
  await page.keyboard.press('Enter');
  // The confirm is shown and, when accepted, the generation is cancelled and
  // the typed text stays in the field (not sent, not queued).
  await expect(page.getByTestId('typing')).toBeHidden({ timeout: 10000 });
  await expect(page.getByTestId('send')).toHaveText('➤');
  const kept = await page.getByTestId('input').inputValue();
  expect(kept).toBe('my next message');
  await page.screenshot({ path: `${SHOTS}/ux-07-enter-cancels.png` });
});

test('UX 08: edit flow — focus, edit bar, save and cancel', async ({ page }) => {
  await setDelay(0);
  await seedChat(2);
  await openApp(page);
  await expect(allMsgs(page)).toHaveCount(4);
  const firstUser = page.locator('.msg.user').first();
  await firstUser.hover();
  await firstUser.locator('.msg-edit.edit').click();
  await expect(page.getByTestId('edit-bar')).toBeVisible();
  await expect(page.getByTestId('input')).toHaveValue('Message 1');
  const focused = await page.evaluate(() => document.activeElement?.tagName === 'TEXTAREA');
  step('08 textarea focused after ✎ (1 = yes)', focused ? 1 : 0);
  if (!focused) issue('edit: the input field is not focused when editing starts');
  await page.screenshot({ path: `${SHOTS}/ux-08a-editing.png` });
  await page.getByTestId('input').fill('Edited first message');
  await page.getByTestId('send').click();
  await expect(firstUser.locator('.msg-text')).toContainText('Edited first', { timeout: 15000 });
  await expect(page.getByTestId('edit-bar')).toBeHidden();
  await page.screenshot({ path: `${SHOTS}/ux-08b-edited.png` });
  // Cancel the edit: the field is cleared back to the empty compose state.
  const second = allMsgs(page).nth(2);
  await second.hover();
  await second.locator('.msg-edit.edit').click();
  await expect(page.getByTestId('edit-bar')).toBeVisible();
  await page.locator('[data-testid=edit-bar] .icon-btn').click();
  await expect(page.getByTestId('edit-bar')).toBeHidden();
  await expect(page.getByTestId('input')).toHaveValue('');
});

test('UX 09: attachments — preview, remove, the picture inside the user message', async ({ page }) => {
  const attach = path.join(ASSETS, 'attach.png');
  fs.writeFileSync(attach, makePng(240, 160, 200, 120, 40));
  await setDelay(300);
  await openApp(page);
  await page.setInputFiles('[data-testid=attach-input]', attach);
  await expect(page.locator('.pending-thumb')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/ux-09a-attached.png` });
  await page.locator('.thumb-x').click();
  await expect(page.locator('.pending-thumb')).toHaveCount(0);
  // Re-attach and send: it is ONE message of theirs — the words they typed and
  // the picture under them. A picture a person shows is part of their line, not
  // a card of its own beside it (that is what the 🖼 / 📷 buttons are for).
  await page.setInputFiles('[data-testid=attach-input]', attach);
  await page.getByTestId('input').fill('Look at this picture');
  await page.getByTestId('send').click();
  const line = linePicRows(page).first();
  await expect(line.locator('img').first()).toBeVisible({ timeout: 15000 });
  await expect(line).toContainText('Look at this picture');
  // Words above, picture below — and no separate picture message anywhere.
  expect(await blockOrder(line)).toEqual(['text', 'picture']);
  await expect(cards(page)).toHaveCount(0);
  // The picture is HERS: its id names the persona's folder, not one chat's, so
  // the same photo shown in another chat tomorrow is the same picture.
  await expect(line.locator('img')).toHaveAttribute('src', /path=users%2Fcarol%2F/);
  // The vision model captions the picture by itself: that sentence is what a
  // chat model that cannot see is told about it in the history. Nothing prints
  // it under the picture any more, so the test reads it where the UI keeps it —
  // the alt text of the image.
  await expect(line.locator('[data-testid=line-picture] img').first()).toHaveAttribute(
    'alt',
    /described by the mock model/,
    { timeout: 15000 },
  );
  await page.screenshot({ path: `${SHOTS}/ux-09b-image-sent.png` });
  await expect(assistantMsgs(page).first()).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('typing')).toBeHidden({ timeout: 15000 });
  // A picture with no words at all is a line that shows only the picture: it
  // prints no empty bubble above it. It has to wait for its turn: during a
  // generation the send button is the cancel, so the reply above finishes first.
  fs.writeFileSync(path.join(ASSETS, 'attach2.png'), makePng(200, 120, 20, 90, 210));
  await page.setInputFiles('[data-testid=attach-input]', path.join(ASSETS, 'attach2.png'));
  await page.getByTestId('send').click();
  await expect(linePics(page)).toHaveCount(2, { timeout: 15000 });
  expect(await blockOrder(linePicRows(page).last())).toEqual(['picture']);
  await page.screenshot({ path: `${SHOTS}/ux-09c-picture-only.png` });
});

test('UX 10: asking for a picture — the dialog, pending, ready; cancel -> broken; fail', async ({
  page,
}) => {
  await openApp(page);
  // The picture controls live in the menu behind the 📎 button of the input
  // bar. The 🎨 item is a request for a picture, not a literal prompt: it opens
  // the dialog where the user says in their own words what the picture should
  // show. The 🖼 item takes a file from disk and needs no generator.
  await expect(page.getByTestId('add-menu')).toBeVisible();
  await openPictureMenu(page);
  await expect(page.getByTestId('ask-picture')).toBeVisible();
  await expect(page.getByTestId('chat-picture')).toBeVisible();
  await page.getByTestId('ask-picture').click();
  await expect(page.getByTestId('picture-ask-dialog')).toBeVisible();
  // The hint names the people of the conversation, because naming them here is
  // what keeps a face the same from one picture to the next.
  await expect(page.getByTestId('picture-ask-dialog')).toContainText('Alice');
  await page.screenshot({ path: `${SHOTS}/ux-10a-ask-dialog.png` });
  await page.getByTestId('picture-ask-cancel').click();
  await expect(page.getByTestId('picture-ask-dialog')).toBeHidden();
  expect(await cards(page).count()).toBe(0);
  expect(await linePics(page).count()).toBe(0);

  // Ask: a placeholder picture appears in THEIR OWN line right away…
  const request = 'красный круг на листе бумаги';
  const t0 = Date.now();
  await askForPicture(page, request);
  await expect(page.getByTestId('img-pending')).toBeVisible({ timeout: 15000 });
  // …and it says what the app is doing: the words go to the planner first.
  await expect(page.getByTestId('img-pending')).toContainText('Planning and drawing');
  step('10 pending placeholder after Ask', Date.now() - t0);
  await page.screenshot({ path: `${SHOTS}/ux-10b-pending.png` });
  // …the chat is NOT blocked while the picture generates in the background.
  await expect(page.getByTestId('send')).toHaveText('➤');
  await expect(page.getByTestId('img-pending')).toBeHidden({ timeout: 25000 });
  await expect(linePicImages(page).first()).toBeVisible();
  const line = linePicRows(page).last();
  // The picture rides in THEIR line and carries their name, because it is their
  // picture. Their own sentence is the picture's caption — the app does not
  // repeat it as the words of the line, which would print it twice.
  await expect(line.locator('[data-testid=msg-sender]')).toHaveText('Carol');
  expect(await blockOrder(line)).toEqual(['picture']);
  // A picture of theirs is filed with the PERSON, which is what its id says:
  // the same request in another chat tomorrow is the same picture with the same
  // row, not a second copy in a second chat folder.
  await expect(line.locator('img')).toHaveAttribute('src', /path=users%2Fcarol%2F/);
  // The line keeps BOTH halves of the picture: the caption is the user's own
  // sentence, kept exactly as it was written (it is the description of the
  // picture, not a prompt), while the drawing prompt is the English plan the
  // model built from it. Neither is printed under the picture — the caption is
  // the image's alt text, the prompt its hover hint.
  const pic = line.locator('[data-testid=line-picture] img');
  await expect(pic).toHaveAttribute('alt', request);
  await expect(pic).toHaveAttribute('title', /a red circle on a white background/);
  // What the generator saw was the plan, never the user's sentence.
  const sent = comfy?.prompts() ?? [];
  expect(sent[sent.length - 1] ?? '').toContain('red circle');
  step('10 picture ready total', Date.now() - t0);
  await page.screenshot({ path: `${SHOTS}/ux-10c-ready.png` });

  // A slow draw, then cancel -> the "cancelled" placeholder (not an error) with
  // Regenerate. The mock generator decides by the PROMPT it is given, so it is
  // the plan that has to say "slow".
  await setPlan({ name: 'slow', description: 'A slow scene', prompt: 'a slow scene', refs: [] });
  await askForPicture(page, 'whatever the user asks for');
  await expect(page.getByTestId('img-pending')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('img-cancel').click();
  await expect(page.getByTestId('img-cancelled')).toBeVisible({ timeout: 10000 });
  await page.screenshot({ path: `${SHOTS}/ux-10d-cancelled.png` });
  await expect(linePics(page).last().getByTestId('img-regen')).toBeVisible();

  // Regenerate the cancelled one -> pending -> ready.
  await linePics(page).last().getByTestId('img-regen').click();
  await expect(page.getByTestId('img-pending')).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId('img-pending')).toBeHidden({ timeout: 25000 });

  // A failing generator -> the broken placeholder carries the error text.
  await setPlan({
    name: 'broken',
    description: 'A failing scene',
    prompt: 'a scene the mock generator fails on',
    refs: [],
  });
  await askForPicture(page, 'one more picture');
  await expect(linePics(page).last().getByTestId('img-broken')).toBeVisible({ timeout: 25000 });
  await expect(linePics(page).last().getByTestId('img-error-text')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/ux-10e-failed.png` });
});

// The 🖼 button: a picture the user already has on disk. It needs no generator
// and no model — the file is the message — and it goes to the CHAT folder unless
// the very same bytes are already a picture of the data folder somewhere.
test('UX 10a: a picture from disk joins the chat as its own neutral card', async ({ page }) => {
  await setDelay(100);
  // A generator is configured, and still this button works with none of it: it
  // is a file, not a drawing.
  await openApp(page);
  const file = path.join(ASSETS, 'from-disk.png');
  fs.mkdirSync(ASSETS, { recursive: true });
  fs.writeFileSync(file, makePng(80, 60, 30, 150, 90));

  await addPictureFile(page, file);
  const card = cardRows(page).last();
  await expect(card).toBeVisible({ timeout: 15000 });
  // The app names the file itself (a data URL carries no name of the disk file),
  // so what identifies it is its home: the CHAT's folder, under a readable slug
  // with the uniqueness suffix.
  await expect(card.locator('img')).toHaveAttribute('src', /path=chats%2F[^%]*%2Fimg-[0-9a-f]{6}\.png/);
  // It is a picture of the conversation, so it belongs to the chat folder; and
  // being a file, it claims no generation — no prompt, no redraw.
  const chatId = ((await api('/chats')) as Array<{ id: string }>)[0].id;
  const stored = (await api(`/chats/${chatId}`)) as {
    messages: Array<{
      kind: string;
      text: string;
      images: string[];
      userId?: string;
      characterId?: string;
      pictures?: Record<string, { generation?: { source?: string; prompt?: string } }>;
    }>;
  };
  const image = stored.messages.find((m) => m.kind === 'image')!;
  expect(image.images[0].startsWith(`chats/${chatId}/`)).toBe(true);
  // A neutral card has no author — not the user, not a character: nobody drew
  // it, the user just brought the file here. The row says only how it got there.
  expect(image.userId).toBeUndefined();
  expect(image.characterId).toBeUndefined();
  // What is KNOWN about the picture is its row of the images table, which the
  // read hands over as the `pictures` map of the line — the message itself
  // carries no generation block of its own, because a line can show several
  // pictures and each one says something different.
  const facts = image.pictures?.[image.images[0]];
  expect(facts?.generation?.source).toBe('upload');
  expect(facts?.generation?.prompt).toBeUndefined();
  // The caption of the picture is mirrored into the card's words, so a reader of
  // the line finds its words in one place (here: there are none).
  expect(image.text).toBe('');
  // A file somebody brought has no prompt, so its hover hint is nothing but the
  // click note — and the card prints no words of its own.
  await expect(card.locator('img')).toHaveAttribute('title', 'Click — open the picture');
  await expect(card.locator('.msg-text')).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/ux-10a2-from-disk.png` });
});

test('UX 10b: the picture editor — the prompt, the description, the file kind', async ({ page }) => {
  await openApp(page);
  // Ask for a picture to edit: the line the editor's target lives in.
  await askForPicture(page, 'a red circle');
  await expect(page.getByTestId('img-pending')).toBeVisible({ timeout: 15000 });
  await expect(linePicImages(page).first()).toBeVisible({ timeout: 25000 });
  const line = linePicRows(page).last();
  // The picture's prompt is the plan the model wrote from the request, not the
  // request itself (which is the caption). It is not printed under the picture —
  // this reads the hover hint the image carries.
  await expect(line.locator('[data-testid=line-picture] img')).toHaveAttribute(
    'title',
    /a red circle on a white background/,
  );

  // The ✎ of the PICTURE opens the editor (not the bottom edit field): a line
  // can show several pictures, so the editor belongs to one of them.
  await line.hover();
  await line.locator('[data-testid=picture-edit]').click();
  const dialog = page.getByTestId('picture-dialog');
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('picture-kind-generated')).toBeChecked();
  // The prompt the editor opens with is the English plan the model wrote from the
  // request — the request itself is the caption, a different field of the row.
  // This is the one place a literal prompt is edited by hand.
  await expect(page.getByTestId('picture-prompt')).toHaveValue('a red circle on a white background');
  await page.screenshot({ path: `${SHOTS}/ux-10b-editor.png` });

  // The two stages, in the order of the fields: "From the chat" writes the IDEA
  // of the picture from the conversation (the caption — the field's own button,
  // so it does replace the user's sentence), and "Prompt and references" turns
  // that sentence into the generator's prompt plus the pictures it borrows faces
  // and places from. The prompt is never written from the dialogue directly.
  await page.getByTestId('picture-description-from-chat').click();
  await expect(page.getByTestId('picture-description')).toHaveValue('A red circle on a white background', {
    timeout: 20000,
  });
  await expect(page.getByTestId('picture-prompt')).toHaveValue('a red circle on a white background');

  await page.getByTestId('picture-description').fill('the same circle, now on a wooden shelf');
  await page.getByTestId('picture-prompt-from-description').click();
  await expect(page.getByTestId('picture-prompt')).toHaveValue('a red circle on a white background', {
    timeout: 20000,
  });
  // With an empty description there is nothing to turn into a prompt, and the
  // button says so instead of asking the model for a guess.
  await page.getByTestId('picture-description').fill('');
  await expect(page.getByTestId('picture-prompt-from-description')).toBeDisabled();
  await page.getByTestId('picture-description').fill('the same circle, now on a wooden shelf');

  // "Make it English" rewrites a typed prompt for the generator.
  await page.getByTestId('picture-prompt').fill('круг');
  await page.getByTestId('picture-prompt-english').click();
  await expect(page.getByTestId('picture-prompt')).toHaveValue('a red circle on a white background', {
    timeout: 20000,
  });

  // "Describe the picture": the model looks at the picture and replaces the
  // description.
  await page.getByTestId('picture-describe').click();
  await expect(page.getByTestId('picture-description')).toHaveValue(/described by the mock model/, {
    timeout: 20000,
  });

  await page.getByTestId('picture-save').click();
  await expect(dialog).toBeHidden();
  // The save reached the line: the picture's hover hint carries the prompt and
  // its alt text carries the new description.
  const savedPic = line.locator('[data-testid=line-picture] img');
  await expect(savedPic).toHaveAttribute('title', /a red circle on a white background/);
  await expect(savedPic).toHaveAttribute('alt', /described by the mock model/);
  await page.screenshot({ path: `${SHOTS}/ux-10b-saved.png` });

  // "From a file": hand the picture a file of the disk — the picture of the line
  // points at it and stops claiming a generation (no prompt, no redraw). There is
  // no pick of the pictures the folder already holds: a reference or a replacement
  // is a file, and the disk is where the user's files are. The words of the line
  // and its OTHER pictures are not touched: the editor edited the one picture it
  // was opened for.
  await line.hover();
  await line.locator('[data-testid=picture-edit]').click();
  await page.getByTestId('picture-kind-file').check();
  await expect(page.getByTestId('picture-prompt')).toHaveCount(0);
  await expect(page.getByTestId('picture-id')).toHaveCount(0);
  // "From the chat" is gone with the prompt: it answers what the NEXT picture of
  // the conversation should show, and a picture that is "just a file" is never
  // drawn, so the sentence would fill the caption with words that lead nowhere.
  await expect(page.getByTestId('picture-description-from-chat')).toHaveCount(0);
  const beforeFile = await line
    .locator('[data-testid=line-picture] img')
    .getAttribute('src');
  const picked = path.join(ASSETS, 'ux-10b-file.png');
  fs.writeFileSync(picked, makePng(180, 180, 30, 200, 90));
  await page.locator('[data-testid=picture-file]').setInputFiles(picked);
  await page.getByTestId('picture-save').click();
  await expect(dialog).toBeHidden();
  // the bytes were filed where this line keeps its pictures — the persona's folder,
  // because the person who shows a picture owns it — and took its place in the line
  // (a NEW id there, not the planned picture's: the app did not draw these bytes).
  const afterFile = await line
    .locator('[data-testid=line-picture] img')
    .getAttribute('src');
  expect(afterFile).toMatch(/path=users%2Fcarol%2F[^/]+\.png/);
  expect(afterFile).not.toBe(beforeFile);
  // The picture stopped claiming a generation, so its hover hint lost the prompt.
  await expect(line.locator('[data-testid=line-picture] img')).toHaveAttribute(
    'title',
    'Click — open the picture',
  );
  await expect(line.getByTestId('img-regenerate')).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/ux-10b-file.png` });
});

test('UX 11: the picture of the user turn (the 📷 button)', async ({ page }) => {
  await setDelay(200);
  // The two stages answer with sentences of their own, so the test can tell
  // which one wrote what: the caption is stage one's answer, the prompt is the
  // plan stage two built from it.
  await setPictureDescription('Alice holds up a red circle, proud of it');
  await openApp(page);
  // The item's availability does not depend on whose message is last: it is in
  // the menu from the start, as long as a generator is available.
  await openPictureMenu(page);
  await expect(page.getByTestId('auto-image')).toBeVisible();
  await page.getByTestId('input').fill('Tell me about the weather');
  await page.getByTestId('send').click();
  await expect(assistantMsgs(page).first()).toBeVisible({ timeout: 15000 });
  // …and it is still there after the characters answered.
  await openPictureMenu(page);
  await expect(page.getByTestId('auto-image')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/ux-11a-turn-button.png` });

  const before = await allMsgs(page).count();
  await page.getByTestId('auto-image').click();
  // The placeholder card is in the chat right away (the plan + the drawing run
  // in the background), showing what the app is doing at the moment.
  await expect(page.getByTestId('img-pending')).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId('img-pending')).toContainText('Planning and drawing');
  expect(await allMsgs(page).count()).toBe(before + 1);
  // The user is not blocked: the input and the send button work as usual.
  await expect(page.getByTestId('send')).toHaveText('➤');
  await page.screenshot({ path: `${SHOTS}/ux-11b-placeholder.png` });

  // The placeholder turns into the planned picture. Its caption is the sentence
  // stage one wrote (the one a user can read and correct), its prompt is what
  // stage two turned that sentence into for the generator.
  await expect(page.getByTestId('img-pending')).toBeHidden({ timeout: 25000 });
  await expect(cardImages(page).first()).toBeVisible();
  // Neither is printed under the picture any more: the caption is the image's
  // alt text, the prompt its hover hint.
  await expect(cardImages(page).first()).toHaveAttribute('alt', /Alice holds up a red circle/);
  await expect(cardImages(page).first()).toHaveAttribute(
    'title',
    /a red circle on a white background/,
  );
  // and the two calls really were two: the second one read the first answer
  expect(llm?.lastDescriptionRequest()).not.toBeNull();
  expect(llm?.lastPlanRequest()?.text ?? '').toContain('Alice holds up a red circle');
  await page.screenshot({ path: `${SHOTS}/ux-11c-planned-picture.png` });

  // The picture is the user's own message now; the 📷 item does not step back —
  // its availability does not depend on whose message is last.
  await openPictureMenu(page);
  await expect(page.getByTestId('auto-image')).toBeVisible();
});

test('UX 11b: a plan the model cannot make leaves a broken card, not a dead one', async ({
  page,
}) => {
  await setDelay(100);
  await setPlan(null); // the model answers the planning call with prose
  await openApp(page);
  await page.getByTestId('input').fill('Hi!');
  await page.getByTestId('send').click();
  await expect(assistantMsgs(page).first()).toBeVisible({ timeout: 15000 });
  await openPictureMenu(page);
  await page.getByTestId('auto-image').click();
  await expect(page.getByTestId('img-pending')).toBeVisible({ timeout: 10000 });
  // The placeholder never hangs: it becomes the broken card with the reason
  // and a Regenerate button, and the chat keeps working.
  await expect(page.getByTestId('img-broken')).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId('img-error-text')).toBeVisible();
  await expect(page.getByTestId('img-regen')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/ux-11b2-unplannable.png` });
  // Regenerating it with the same plan fails the same way, and the user can
  // still send a message meanwhile.
  await page.getByTestId('input').fill('anyway, how are you?');
  await page.getByTestId('send').click();
  await expect(assistantMsgs(page)).toHaveCount(2, { timeout: 20000 });
});

test('UX 12: model failure -> red error bubble', async ({ page }) => {
  const cfg = (await api('/config')) as {
    llmModels: Record<string, unknown>;
    [key: string]: unknown;
  };
  cfg.llmModels['broken model'] = {
    id: 'broken',
    baseUrl: 'http://127.0.0.1:9/v1',
    contextSize: 1024,
    supportsImages: false,
  };
  // The models are global now: the whole app talks with the broken one.
  cfg.chatModel = 'broken model';
  await api('/config', 'PUT', cfg);
  await api('/chats', 'POST', {
    characterIds: ['alice'],
    userId: 'carol',
  });
  await openApp(page);
  await page.getByTestId('input').fill('Hi!');
  await page.getByTestId('send').click();
  await expect(page.locator('.msg.error')).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId('typing')).toBeHidden();
  await page.screenshot({ path: `${SHOTS}/ux-12-error-bubble.png` });
});

test('UX 13: reading up is not yanked to the bottom by a new message', async ({
  page,
}) => {
  await setDelay(0);
  await seedChat(12); // 24 messages
  await setDelay(600);
  await openApp(page);
  await expect(allMsgs(page)).toHaveCount(24);
  // Scroll up and dispatch a real wheel event so the app notices the user is
  // no longer at the bottom (the auto-scroll only follows when at the bottom).
  await page.evaluate(() => {
    const h = document.querySelector('[data-testid=history]');
    if (h) {
      h.scrollTop = 0;
      h.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true }));
    }
  });
  await page.waitForTimeout(200);
  const before = await page.evaluate(
    () => document.querySelector('[data-testid=history]')?.scrollTop ?? -1,
  );
  await page.getByTestId('input').fill('Hello again');
  await page.getByTestId('send').click();
  await expect(assistantMsgs(page)).toHaveCount(13, { timeout: 15000 });
  await page.waitForTimeout(300);
  const after = await page.evaluate(
    () => document.querySelector('[data-testid=history]')?.scrollTop ?? -1,
  );
  step(`13 history scrollTop before=${before} after=${after}`, after - before);
  expect(after).toBeLessThan(before + 200); // the reading position is kept
  await page.screenshot({ path: `${SHOTS}/ux-13-scroll-kept.png` });
});

test('UX 14: long word / long text overflow', async ({ page }) => {
  await setDelay(0);
  const chatId = await seedChat(1);
  await api(`/chats/${chatId}/messages`, 'POST', {
    text: 'X'.repeat(300) + ' end of the long word',
    images: [],
  });
  await openApp(page);
  await page.waitForTimeout(300);
  const pageOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  const historyOverflow = await page.evaluate(() => {
    const h = document.querySelector('[data-testid=history]');
    return h ? h.scrollWidth - h.clientWidth : -1;
  });
  step(`14 overflow page=${pageOverflow}px history=${historyOverflow}px`, pageOverflow);
  if (pageOverflow > 2) issue(`long words overflow the page by ${pageOverflow}px (horizontal scroll)`);
  if (historyOverflow > 2) issue(`long words overflow the history container by ${historyOverflow}px`);
  await page.screenshot({ path: `${SHOTS}/ux-14-overflow.png` });
});

test('UX 15: mobile — layout, message actions without hover, menus', async ({ page }) => {
  await setDelay(0);
  await seedChat(2);
  await openApp(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  const pageOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  if (pageOverflow > 2) issue(`mobile: the page is ${pageOverflow}px wider than the viewport`);
  await page.screenshot({ path: `${SHOTS}/ux-15a-mobile.png` });

  // Message action buttons: on real touch devices (@media (hover:none)) they
  // are always visible (compact, at the top of the bubble) so a tap never hits
  // an invisible button. This Chromium emulates hover, so the buttons stay
  // hidden until a hover — we only check they are reachable via hover here.
  const msg = allMsgs(page).first();
  await msg.hover();
  const delVisible = await msg.locator('.msg-edit.del').isVisible();
  step(`15 message actions visible on hover = ${delVisible}`, 0);
  expect(delVisible).toBe(true);
  await page.screenshot({ path: `${SHOTS}/ux-15b-mobile-message-actions.png` });

  // The participants/persona menus: on a narrow screen the names may collapse
  // to zero width — then their menus are unreachable on a phone.
  const charNameVisible = await page.getByTestId('char-name').isVisible();
  const userNameVisible = await page.getByTestId('user-name').isVisible();
  step(`15 mobile header: char-name visible = ${charNameVisible}, user-name visible = ${userNameVisible}`, 0);
  if (!charNameVisible || !userNameVisible) {
    issue(
      'mobile: the participant and persona names in the header collapse to zero width ' +
        `char=${charNameVisible} / user=${userNameVisible} — their menus (participants, persona switch) are unreachable on a phone`,
    );
  }
  if (charNameVisible) {
    await page.getByTestId('char-name').click();
    await expect(page.getByTestId('char-option').first()).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/ux-15c-mobile-participants.png` });
    await page.mouse.click(10, 400);
  }
  if (userNameVisible) {
    await page.getByTestId('user-name').click();
    await expect(page.getByTestId('user-option').first()).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/ux-15d-mobile-persona.png` });
    await page.mouse.click(10, 400);
  }
  await page.getByTestId('model-chip').click();
  await expect(page.getByTestId('model-option').first()).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/ux-15e-mobile-model.png` });
  await page.mouse.click(10, 400);
  await page.getByTestId('chat-date').click();
  await expect(page.getByTestId('new-chat')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/ux-15f-mobile-chat-menu.png` });
  await page.mouse.click(10, 400);
  await page.getByTestId('menu').click();
  await page.getByTestId('settings').click();
  await expect(page.locator('.settings-body')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/ux-15g-mobile-settings.png` });
});

test('UX 16: a picture opens the lightbox; its reference set is its own', async ({
  page,
}) => {
  await setDelay(200);
  await openApp(page);
  await page.getByTestId('input').fill('Hello Alice');
  await page.getByTestId('send').click();
  await expect(assistantMsgs(page).first()).toBeVisible({ timeout: 15000 });
  await askForPicture(page, 'a red circle');
  await expect(linePicImages(page).first()).toBeVisible({ timeout: 30000 });
  // Clicking the picture only enlarges it. A picture is not an ingredient of the
  // next draw — the references of a picture are the ones its own prompt names,
  // chosen by the planner.
  await linePicImages(page).first().click();
  await expect(page.getByTestId('lightbox')).toBeVisible({ timeout: 5000 });
  await page.screenshot({ path: `${SHOTS}/ux-16-lightbox.png` });
  await page.getByTestId('lightbox-close').click();
  await expect(page.getByTestId('lightbox')).toBeHidden();

  // A second picture whose plan names the first one. Nothing under the picture
  // counts its references any more — the editor is where the reference set is
  // shown, and that is what this checks below.
  await setPlan({
    name: 'the circle again',
    description: 'The same red circle, kept from the first picture',
    prompt: 'the same red circle, <image1> shows it',
    refs: [1],
  });
  await askForPicture(page, 'the same circle again');
  await expect(linePicImages(page).last()).toBeVisible({ timeout: 30000 });
  const last = linePicRows(page).last();
  await last.hover();
  await last.locator('[data-testid=picture-edit]').click();
  const dialog = page.getByTestId('picture-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.refs .ref-thumb')).toHaveCount(1);
  await page.screenshot({ path: `${SHOTS}/ux-16-ref-chip.png` });
  await page.getByTestId('picture-close').click();
  await expect(dialog).toBeHidden();
});

// A person in a picture is a FACE the generator has never heard of: the app has
// to hand it the character's own picture and describe them in plain English,
// never write their name into the prompt.
test('UX 17: a person is drawn from their own pictures, never from their name', async ({
  page,
}) => {
  await setDelay(150);
  await setPlan({
    name: 'alice at the harbour',
    description: 'A woman standing at a harbour at sunset',
    prompt: 'a woman standing at a harbour at sunset, looking at the boats',
    refs: [],
    // the plan says who is in it and what the prompt calls her
    cast: ['char:alice'],
    subjects: [{ id: 'char:alice', noun: 'the woman in the green coat' }],
  });
  await openApp(page);
  await page.getByTestId('input').fill('What are you doing this evening?');
  await page.getByTestId('send').click();
  await expect(assistantMsgs(page).first()).toBeVisible({ timeout: 15000 });
  await openPictureMenu(page);
  await page.getByTestId('auto-image').click();
  await expect(cardImages(page).first()).toBeVisible({ timeout: 30000 });
  await page.screenshot({ path: `${SHOTS}/ux-17-person-from-her-own-photo.png` });

  // What the planner was told: the cast of the conversation, with Alice in it,
  // and the rule that a name never goes into a prompt.
  const asked = llm?.lastPlanRequest();
  expect(asked?.text ?? '').toContain('char:alice');
  expect(asked?.system ?? '').toContain('NEVER write a person');

  // What the generator got: her own picture as the reference, the prompt that
  // binds it to her — and not one word that could be her name.
  const sent = comfy?.prompts() ?? [];
  const prompt = sent[sent.length - 1] ?? '';
  expect(prompt).toContain('<image1> shows the woman in the green coat');
  expect(prompt.toLowerCase()).not.toContain('alice');
  expect((comfy?.uploads() ?? []).length).toBeGreaterThan(0);
});

// One look for the whole conversation: without it every plan picks its own
// technique and the pictures of one chat look like they came from different apps.
test('UX 18: the picture style of the chat is drawn into every picture', async ({ page }) => {
  await setDelay(150);
  await openApp(page);
  await page.getByTestId('input').fill('Hello Alice');
  await page.getByTestId('send').click();
  await expect(assistantMsgs(page).first()).toBeVisible({ timeout: 15000 });
  const chatId = ((await api('/chats')) as Array<{ id: string }>)[0].id;
  await api(`/chats/${chatId}`, 'PATCH', { stylePrompt: 'watercolour, soft edges' });

  await openPictureMenu(page);
  await page.getByTestId('auto-image').click();
  await expect(cardImages(page).first()).toBeVisible({ timeout: 30000 });
  const sent = comfy?.prompts() ?? [];
  expect(sent[sent.length - 1] ?? '').toContain('Style: watercolour, soft edges');
  await page.screenshot({ path: `${SHOTS}/ux-18-chat-style.png` });

  // A regeneration re-uses the stored prompt, which already carries the style —
  // appending it again would stack it once per redraw. (The ↻ of a ready
  // picture is a hover button, like every other action of a message.)
  const card = cards(page).last();
  await card.hover();
  const jobsBefore = (comfy?.prompts() ?? []).length;
  await card.getByTestId('img-regenerate').click();
  await expect(page.getByTestId('img-pending')).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId('img-pending')).toBeHidden({ timeout: 25000 });
  // the one job this redraw started, and the style in it exactly once
  const drawn = (comfy?.prompts() ?? []).slice(jobsBefore);
  expect(drawn).toHaveLength(1);
  expect(drawn[0].split('Style:').length - 1).toBe(1);
  await page.screenshot({ path: `${SHOTS}/ux-18b-regenerated-once.png` });
});

// The vision model: the app talks with one model and lets another one look at
// pictures. The 👁 next to the model chip names the model that will really look
// (a hover hint, it has no room for a name) and its menu picks one — a GLOBAL
// setting like the chat model itself.
test('UX 19: the vision model of the app (the 👁 chip)', async ({ page }) => {
  // A second model that cannot see, next to the vision-capable chat model.
  const cfg = (await api('/config')) as Record<string, unknown> & {
    llmModels: Record<string, unknown>;
  };
  await api('/config', 'PUT', {
    ...cfg,
    llmModels: {
      ...cfg.llmModels,
      'blind model': {
        id: 'blind',
        baseUrl: llm?.baseUrl ?? 'http://127.0.0.1:0/v1',
        contextSize: 8192,
        supportsImages: false,
      },
    },
  });
  await setDelay(100);
  await openApp(page);

  // Nothing is picked: the chat model can see, so it does both jobs.
  const chip = page.getByTestId('vision-chip');
  await expect(chip).toBeVisible();
  await expect(chip).toHaveAttribute('title', /Pictures are described by: mock model/);

  // The menu lists every llm model plus the default row.
  await chip.click();
  await expect(page.getByTestId('vision-option-default')).toBeVisible();
  const options = page.getByTestId('vision-option');
  await expect(options).toHaveText([/mock model/, /blind model/]);
  await page.screenshot({ path: `${SHOTS}/ux-19a-vision-menu.png` });

  // A model that cannot see is an explicit choice — the hint says so instead of
  // pretending the pictures will be described.
  await options.filter({ hasText: 'blind model' }).click();
  await expect(chip).toHaveAttribute('title', /blind model" cannot see pictures/);
  await expect(chip).toHaveClass(/missing/);
  await page.screenshot({ path: `${SHOTS}/ux-19b-blind-pick.png` });
  // The pick is a GLOBAL setting now — it lands in config.json, not in a chat.
  expect(((await api('/config')) as Record<string, unknown>).visionModel).toBe('blind model');

  // Back to the default: the chat model looks again.
  await chip.click();
  await page.getByTestId('vision-option-default').click();
  await expect(chip).not.toHaveClass(/missing/);
  await expect(chip).toHaveAttribute('title', /mock model/);

  // ...and the default means the field is gone from the config, not a value.
  expect(((await api('/config')) as Record<string, unknown>).visionModel).toBeUndefined();
  // A chat carries no model picks at all any more.
  const chatId = ((await api('/chats')) as Array<{ id: string }>)[0]?.id;
  expect(chatId).toBeTruthy();
  const chat = (await api(`/chats/${chatId}`)) as Record<string, unknown>;
  expect(chat).not.toHaveProperty('visionModelId');
  expect(chat).not.toHaveProperty('modelId');
});

// The picture browser is a GRID now: every picture of the data folder as a tile,
// the tiles grouped by the folder that owns them, and a click on a tile opens the
// SAME editor the ✎ of a chat line opens — one dialog with the same fields for one
// picture, whichever way it was reached. So this test follows a picture through the
// grid: the caption written there is the caption the chat card shows, a rename moves
// the file and the card follows it, the reference count is the server's number, and
// one Delete takes the file and the record together. "+ Add picture" and
// "Regenerate" cover what the browser could not do before: a record with nothing but
// words behind it, and the generator that puts the file at the path the user wrote.
test('UX 20: the picture grid edits a picture through the one dialog', async ({ page }) => {
  await setDelay(100);
  await openApp(page);
  await page.getByTestId('input').fill('Hello Alice');
  await page.getByTestId('send').click();
  await expect(assistantMsgs(page).first()).toBeVisible({ timeout: 15000 });
  const chatId = ((await api('/chats')) as Array<{ id: string }>)[0].id;

  // One picture, drawn for the user's turn, ready in the chat.
  await openPictureMenu(page);
  await page.getByTestId('auto-image').click();
  await expect(cardImages(page).first()).toBeVisible({ timeout: 30000 });
  await page.screenshot({ path: `${SHOTS}/ux-20a-chat-card.png` });

  // Open the browser from the ⋮ menu: a grid, not a list beside an editor pane.
  await page.getByTestId('menu').click();
  await page.getByTestId('picture-library').click();
  const library = page.getByTestId('picture-library').last();
  await expect(library).toBeVisible();
  await expect(page.getByTestId('picture-row').first()).toBeVisible();

  // The groups are the folders: a rule separates the pictures of one owner from
  // the next and the head names that OWNER and the FOLDER itself — the folder
  // inside an id is the app's only statement of whose a picture is, and the
  // prefix is what every id under the head starts with, so the head says where on
  // disk the group is as well as who it belongs to.
  const heads = (await page.locator('.group-title').allTextContents()).map((t) => t.trim());
  expect(heads).toContain('Character — Alice');
  expect(heads.some((h) => h.startsWith('Chat — '))).toBe(true);
  const keys = (await page.locator('.group-key').allTextContents()).map((t) => t.trim());
  expect(keys).toContain('characters/alice');
  expect(keys.some((k) => k.startsWith('chats/'))).toBe(true);
  await expect(page.locator('.lib-group').first().locator('.group-rule')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/ux-20b-library.png` });

  // The tile of the picture this chat just drew. Its text is the name INSIDE the
  // folder — the id without the folder the group head already names and without
  // the extension — while the whole id is the tile's hover hint (the selector
  // above reads exactly that attribute, which is the other half of the rule).
  const tileOf = (pictureId: string) => page.locator(`[data-testid=picture-row][title="${pictureId}"]`);
  const nameOf = (pictureId: string) => pictureId.split('/').pop()!.replace(/\.[^.]+$/, '');
  const before = (await api('/pictures')) as { pictures: Array<{ id: string; exists: boolean }> };
  const id = before.pictures.find((p) => p.exists && p.id.startsWith(`chats/${chatId}/`))!.id;
  await expect(tileOf(id).locator('.lib-id')).toHaveText(nameOf(id));

  // A click on the tile opens the picture editor for THAT picture.
  await tileOf(id).click();
  await expect(page.getByTestId('picture-dialog')).toBeVisible();
  await expect(page.getByTestId('picture-id-input')).toHaveValue(id);

  // Edit the description and Save: it lands on the PICTURE row, and the chat card
  // of that picture is the same row, so it re-reads the new caption.
  const caption = 'the circle the user retitled';
  await page.getByTestId('picture-description').fill(caption);
  await page.getByTestId('picture-save').click();
  await expect(async () => {
    const reloaded = (await api(`/chats/${chatId}`)) as {
      messages: Array<{ kind: string; text: string }>;
    };
    const card = reloaded.messages.find((m) => m.kind === 'image');
    expect(card?.text).toBe(caption);
  }).toPass({ timeout: 10000 });

  // Rename the picture from the dialog's ID field: the file moves, the chat card
  // follows the new path, and the dialog goes on editing the picture it moved.
  const newId = id.slice(0, id.lastIndexOf('/') + 1) + 'a-renamed-circle-1a2b3c.png';
  await page.getByTestId('picture-id-input').fill(newId);
  await expect(page.getByTestId('picture-rename')).toBeEnabled();
  await page.getByTestId('picture-rename').click();
  await expect(async () => {
    const after = (await api('/pictures')) as { pictures: Array<{ id: string }> };
    expect(after.pictures.some((p) => p.id === newId)).toBe(true);
    expect(after.pictures.some((p) => p.id === id)).toBe(false);
  }).toPass({ timeout: 10000 });

  const repointed = (await api(`/chats/${chatId}`)) as {
    messages: Array<{ kind: string; images?: string[] }>;
  };
  expect(repointed.messages.find((m) => m.kind === 'image')?.images).toEqual([newId]);
  await page.screenshot({ path: `${SHOTS}/ux-20c-renamed.png` });

  // The reference count: a second picture whose saved prompt names this one makes
  // the tile say so — the number is counted from the other rows on every read, so
  // the grid shows it as soon as the catalog is read again.
  //
  // The second picture is the 📷 one — the app plans it and files it in the chat's
  // folder, and its card begins as a placeholder whose id becomes the file the plan
  // named, so the id is read once the picture is really there.
  await api(`/chats/${chatId}/auto-image`, 'POST');
  let secondId = '';
  await expect(async () => {
    const reloaded = (await api(`/chats/${chatId}`)) as { messages: Array<{ images?: string[] }> };
    const other = reloaded.messages
      .flatMap((m) => m.images ?? [])
      .find((imageId) => imageId !== newId);
    expect(other).toBeTruthy();
    const list = (await api('/pictures')) as { pictures: Array<{ id: string; exists: boolean }> };
    expect(list.pictures.some((p) => p.id === other && p.exists)).toBe(true);
    secondId = other!;
  }).toPass({ timeout: 30000 });
  await api('/pictures', 'PATCH', { id: secondId, refs: [newId] });

  // Re-read the browser: the tile of the referenced picture carries the server's
  // count, the one used by nobody carries no badge.
  await page.getByTestId('picture-close').click();
  await expect(page.getByTestId('picture-dialog')).toBeHidden();
  await page.getByTestId('picture-library-close').click();
  await page.getByTestId('menu').click();
  await page.getByTestId('picture-library').click();
  await expect(tileOf(newId).locator('.use-refs')).toContainText('1 ref');
  await expect(tileOf(secondId).locator('.use-refs')).toHaveCount(0);
  // The same corner also says this picture is SHOWN in a line — the neutral card
  // of the 📷 turn is where it really lives. Two numbers because they answer two
  // questions: seen by a person, and looked at by the generator as a reference.
  await expect(tileOf(newId).locator('.use-shown')).toContainText('1 chat');
  // And the text UNDER the picture is its id alone: the caption and the prompt
  // are what the dialog a click opens says, and printed here they only pushed the
  // one thing a tile cannot be read without — where the file lives — off the card.
  await expect(tileOf(newId).locator('.lib-id')).toHaveText(nameOf(newId));
  await expect(tileOf(newId).locator('.tile-name, .tile-desc, .lib-draws')).toHaveCount(0);

  // The sort pick: "By ID" orders the grid by the path. The filter narrows it to
  // this chat first: the shared test data of the suite holds pictures of earlier
  // runs, and the order is read among these two. The names themselves are not
  // asserted — a drawn picture is named by the plan, so only the RULE is the thing
  // under test: the two ids in alphabetical order.
  await page.getByTestId('picture-filter').fill(chatId);
  await expect(page.getByTestId('picture-row')).toHaveCount(2);
  await page.getByTestId('picture-sort').selectOption('id');
  const order = await page.getByTestId('picture-row').evaluateAll((rows) =>
    rows.map((r) => r.getAttribute('title')),
  );
  expect(order).toEqual([secondId, newId].sort());
  await page.screenshot({ path: `${SHOTS}/ux-20d-sorted-by-id.png` });
  await page.getByTestId('picture-sort').selectOption('newest');
  await page.getByTestId('picture-filter').fill('');

  // A name that is not a picture path is refused, and changes nothing.
  await tileOf(newId).click();
  await page.getByTestId('picture-id-input').fill('config.json');
  await page.getByTestId('picture-rename').click();
  await expect(page.getByTestId('error-banner')).toBeVisible({ timeout: 10000 });
  const still = (await api('/pictures')) as { pictures: Array<{ id: string }> };
  expect(still.pictures.some((p) => p.id === newId)).toBe(true);

  // There is no Discard button any more: the field belongs to the dialog of ONE
  // picture, so closing it and opening another picture is how a refused name is
  // dropped — nothing else can be lost, because nothing else shares the form.
  await page.getByTestId('picture-close').click();
  await tileOf(secondId).click();

  // Deleting a picture: its file and its record go together, armed by a first
  // click like everything here that cannot be undone. There is no second button
  // left to press afterwards, and the line that showed the picture loses it.
  await page.getByTestId('picture-delete').click();
  await expect(page.getByTestId('picture-delete')).toHaveClass(/armed/);
  const beforeDelete = (await api('/pictures')) as { pictures: Array<{ id: string }> };
  expect(beforeDelete.pictures.some((p) => p.id === secondId)).toBe(true);
  await page.getByTestId('picture-delete').click();
  await expect(async () => {
    const after = (await api('/pictures')) as { pictures: Array<{ id: string }> };
    expect(after.pictures.some((p) => p.id === secondId)).toBe(false);
    // and the media route has nothing to hand out for that id any more
    const media = await fetch(`${API}/media?path=${encodeURIComponent(secondId)}`);
    expect(media.ok).toBe(false);
  }).toPass({ timeout: 10000 });
  // the dialog has nothing left to edit and closed itself; the tile is gone too
  await expect(page.getByTestId('picture-dialog')).toBeHidden();
  await expect(tileOf(secondId)).toHaveCount(0);
  await expect(async () => {
    const reloaded = (await api(`/chats/${chatId}`)) as {
      messages: Array<{ images?: string[] }>;
    };
    expect(reloaded.messages.some((m) => (m.images ?? []).includes(secondId))).toBe(false);
  }).toPass({ timeout: 10000 });
  await page.screenshot({ path: `${SHOTS}/ux-20e-picture-deleted.png` });

  // "+ Add picture": a record the user makes himself. It may arrive with nothing
  // but words — a picture he means to draw — and the dialog goes on editing what
  // it created, so Create and Draw are one continuous action.
  await page.getByTestId('picture-add').click();
  const createdId = `chats/${chatId}/a-record-without-a-file-1a2b3c.png`;
  // a picture with no path yet can be neither renamed nor drawn
  expect(await page.getByTestId('picture-rename').count()).toBe(0);
  expect(await page.getByTestId('picture-regenerate').count()).toBe(0);
  await page.getByTestId('picture-id-input').fill(createdId);
  await page.getByTestId('picture-description').fill('a harbour the user described first');
  await page.getByTestId('picture-prompt').fill('a harbour at dusk, low sun, one boat');
  await page.getByTestId('picture-save').click();
  await expect(async () => {
    const list = (await api('/pictures')) as {
      pictures: Array<{ id: string; exists: boolean; prompt?: string }>;
    };
    const row = list.pictures.find((p) => p.id === createdId);
    expect(row?.exists).toBe(false);
    expect(row?.prompt).toBe('a harbour at dusk, low sun, one boat');
  }).toPass({ timeout: 10000 });
  await expect(page.getByTestId('picture-rename')).toBeVisible();
  await expect(page.getByTestId('picture-regenerate')).toBeVisible();

  // "Regenerate" runs the generator on the record: the file appears at the path
  // the user wrote, which is the whole point of a record that came before its
  // pixels.
  await page.getByTestId('picture-regenerate').click();
  await expect(async () => {
    const list = (await api('/pictures')) as { pictures: Array<{ id: string; exists: boolean }> };
    expect(list.pictures.find((p) => p.id === createdId)?.exists).toBe(true);
  }).toPass({ timeout: 30000 });
  // And the DIALOG shows them: the row it reads is the one the run answered with,
  // so the preview stops saying the file is missing. The screenshot below is the
  // record of that moment, so it waits for the picture, not only for the table.
  await expect(
    page.locator('[data-testid=picture-dialog] .preview img'),
  ).toBeVisible({ timeout: 10000 });
  await page.screenshot({ path: `${SHOTS}/ux-20f-created-and-drawn.png` });

  // Leave the shared test data as it was found. A record of bytes that are nowhere
  // any more would be taken for the next test's picture by the sync — every picture
  // this suite draws has exactly these bytes — and the one removal takes both the
  // file and the record, which is what keeps the folder clean.
  await page.getByTestId('picture-close').click();
  await api('/pictures', 'DELETE', { id: createdId });
});

// The disk sync: the pictures are files and the user may touch them outside
// the app. Opening the browser reconciles the table with the disk — a file
// renamed in Explorer takes its row and its chat cards to the new path (the
// match is by extension + size + content hash), a file dropped into a folder
// gets a row of its own.
test('UX 20e: a picture renamed or dropped outside the app is followed by the table', async ({ page }) => {
  await setDelay(50);
  await openApp(page);
  await askForPicture(page, 'a red circle');
  await expect(page.getByTestId('img-pending')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('img-pending')).toBeHidden({ timeout: 25000 });
  const chatId = ((await api('/chats')) as Array<{ id: string }>)[0].id;
  // The picture the user asked for is a picture of THEIR line, filed in the
  // persona's folder — the sync has to follow a file wherever it lives, so this
  // is the users/<id>/ case.
  const line = (
    (await api(`/chats/${chatId}`)) as {
      messages: Array<{ images?: string[] }>;
    }
  ).messages.find((m) => (m.images?.length ?? 0) > 0)!;
  const id = line.images![0];
  expect(id.startsWith('users/carol/')).toBe(true);

  // Let the server learn the facts of the file (this GET is a sync).
  await api('/pictures');

  const file = path.join(DATA, ...id.split('/'));
  const moved = path.join(path.dirname(file), 'moved-by-hand.png');
  const movedId = `${id.slice(0, id.lastIndexOf('/') + 1)}moved-by-hand.png`;

  // Clear the destination BEFORE the move. The DELETE at the bottom does clean it
  // up (one Delete takes the file and the record together), but a run that failed
  // halfway can leave a record of EXACTLY these bytes at the destination, and that
  // tells the sync the file is already accounted for ("the record there remembers
  // these bytes"), so the row of THIS run would never follow it. An empty
  // destination is the state this test needs and leaves.
  await dropPicture(movedId);
  await api('/pictures');

  // The user renames the file on disk.
  fs.renameSync(file, moved);

  // Opening the browser (any read of the catalog) finds it: the row followed
  // the file, the chat card names the new path, the media route serves it.
  await expect(async () => {
    const after = (await api('/pictures')) as { pictures: Array<{ id: string; exists: boolean }> };
    expect(after.pictures.some((p) => p.id === movedId && p.exists)).toBe(true);
    expect(after.pictures.some((p) => p.id === id)).toBe(false);
  }).toPass({ timeout: 10000 });
  const chatAfter = (await api(`/chats/${chatId}`)) as {
    messages: Array<{ images?: string[] }>;
  };
  expect(chatAfter.messages.flatMap((m) => m.images ?? [])).toContain(movedId);
  const media = await fetch(`${API}/media?path=${encodeURIComponent(movedId)}`);
  expect(media.status).toBe(200);

  // A picture dropped into a character's folder gets a row with the
  // facts of its file — the browser shows it as a picture of the library.
  const dropped = path.join(DATA, 'characters', 'bob', 'by-hand.png');
  fs.mkdirSync(path.dirname(dropped), { recursive: true });
  fs.writeFileSync(dropped, makePng(48, 48, 10, 20, 30));
  const list2 = (await api('/pictures')) as {
    pictures: Array<{ id: string; fileSize?: number; fileHash?: string }>;
  };
  const entry = list2.pictures.find((p) => p.id === 'characters/bob/by-hand.png');
  expect(entry).toBeTruthy();
  expect(entry!.fileSize).toBeGreaterThan(0);
  expect(entry!.fileHash).toMatch(/^[0-9a-f]{64}$/);

  // The record of a picture whose file is gone is cleared by the same one Delete
  // that takes a picture that still has one — there is no second half any more.
  fs.rmSync(dropped);
  const orphaned = (await api('/pictures')) as { pictures: Array<{ id: string; exists: boolean }> };
  expect(orphaned.pictures.some((p) => p.id === 'characters/bob/by-hand.png' && !p.exists)).toBe(true);
  await api('/pictures', 'DELETE', { id: 'characters/bob/by-hand.png' });
  const cleared = (await api('/pictures')) as { pictures: Array<{ id: string }> };
  expect(cleared.pictures.some((p) => p.id === 'characters/bob/by-hand.png')).toBe(false);

  // And a picture that DOES have a file is deleted in one click too: the file goes,
  // the record goes, and every chat line that showed the picture stops naming it —
  // a card pointing at a file that no longer exists is a placeholder that can never
  // load, so leaving it behind would be the bug, not the safety.
  const deleted = await fetch(`${API}/pictures`, {
    method: 'DELETE',
    headers: JSON_HEADERS,
    body: JSON.stringify({ id: movedId }),
  });
  expect(deleted.status).toBe(200);
  expect(fs.existsSync(moved)).toBe(false);
  const gone = (await api('/pictures')) as { pictures: Array<{ id: string }> };
  expect(gone.pictures.some((p) => p.id === movedId)).toBe(false);
  const chatFinal = (await api(`/chats/${chatId}`)) as {
    messages: Array<{ images?: string[] }>;
  };
  expect(chatFinal.messages.flatMap((m) => m.images ?? [])).not.toContain(movedId);
});

// A character shares a picture the way it says anything else: at the END OF ITS
// LINE, with a marker the app reads and removes. [IMAGE_BY_ID …] shows a picture
// the character already owns — by the number the app listed for her, or by its
// path; [IMAGE_BY_PROMPT …] asks for a NEW one in her own words, which the app
// plans, draws and files IN THE CHARACTER'S FOLDER, so the face that picture
// establishes is hers in the next one too. Either way the marker never reaches
// the reader, and the picture it named is shown INSIDE her line — her words
// above, the picture under them, her name and avatar over both. It is not a card
// of its own beside the line: a picture a character shows is part of what she
// said.
test('UX 21: a character shares a picture of its own — by id and by request', async ({ page }) => {
  await setDelay(100);
  await openApp(page);

  // ---- [IMAGE_BY_ID] with a path: a picture of her folder ----
  markerReply = 'That was the harbour in the morning. [IMAGE_BY_ID characters/alice/photo1.png]';
  await page.getByTestId('input').fill('MARKER');
  await page.getByTestId('send').click();
  const line = assistantMsgs(page).last();
  await expect(line).toContainText('That was the harbour in the morning', { timeout: 15000 });
  // The picture she showed is part of her line: her words, then the picture.
  await expect(line.locator('[data-testid=line-picture] img')).toHaveAttribute(
    'src',
    /photo1\.png/,
    { timeout: 15000 },
  );
  expect(await blockOrder(line)).toEqual(['text', 'picture']);
  // And it is HER line: the sender over the picture is her name, not the neutral
  // "A picture" of a card the conversation owns.
  await expect(line.locator('[data-testid=msg-sender]')).toHaveText('Alice');
  await expect(cards(page)).toHaveCount(0);
  // The marker is not words a reader ever sees, in the line nor anywhere.
  await expect(page.getByTestId('message').filter({ hasText: 'IMAGE_BY_ID' })).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/ux-21a-character-by-id.png` });

  // What made that possible: the system prompt showed her her OWN pictures with
  // a number each, which is what she is allowed to name.
  expect(lastReplySystem).toContain('[IMAGE_BY_ID');
  expect(lastReplySystem).toContain('characters/alice/photo1.png');

  // ---- [IMAGE_BY_ID] with the NUMBER of the list (the avatar is the first) ----
  markerReply = 'Here I am. [IMAGE_BY_ID 1]';
  await page.getByTestId('input').fill('MARKER the second');
  await page.getByTestId('send').click();
  await expect(linePics(page)).toHaveCount(2, { timeout: 20000 });
  await expect(linePics(page).last().locator('img')).toHaveAttribute('src', /avatar/);
  await page.screenshot({ path: `${SHOTS}/ux-21b-character-by-number.png` });

  // ---- [IMAGE_BY_PROMPT]: a NEW picture, in her own words, into her folder ----
  await setPlan({
    name: 'alice at the harbour',
    description: 'A woman standing at a harbour at sunset',
    prompt: 'a woman standing at a harbour at sunset, looking at the boats',
    refs: [],
    cast: ['char:alice'],
    subjects: [{ id: 'char:alice', noun: 'the woman in the green coat' }],
  });
  const askedFor = 'Alice at the harbour at sunset, the red boat behind her';
  markerReply = `One moment, I will show you. [IMAGE_BY_PROMPT ${askedFor}]`;
  const jobsBefore = (comfy?.prompts() ?? []).length;
  await page.getByTestId('input').fill('MARKER the third');
  await page.getByTestId('send').click();

  // The line arrives with its words and the picture it asked for already named
  // in it, pending: the plan and the drawing are in the background, exactly as
  // for the user's own 🎨. The marker text itself is gone.
  const drawn = assistantMsgs(page).last();
  await expect(drawn).toContainText('One moment, I will show you', { timeout: 15000 });
  await expect(page.getByTestId('message').filter({ hasText: 'IMAGE_BY_PROMPT' })).toHaveCount(0);
  await expect(drawn.getByTestId('img-pending')).toBeVisible({ timeout: 15000 });

  // The planner was told what she asked for, in her words, together with the
  // cast of the conversation — so it can match a name to a face.
  await expect(drawn.locator('[data-testid=line-picture] img')).toBeVisible({ timeout: 30000 });
  const asked = llm?.lastPlanRequest();
  expect(asked?.text ?? '').toContain(askedFor);
  expect(asked?.text ?? '').toContain('char:alice');

  // Her sentence stayed the picture's caption — the image's alt text, not a
  // printed line; the file went into HER folder, so it is one of her starter
  // pictures from now on.
  await expect(drawn.locator('[data-testid=line-picture] img')).toHaveAttribute('alt', askedFor);
  const chatId = ((await api('/chats')) as Array<{ id: string }>)[0].id;
  const stored = (await api(`/chats/${chatId}`)) as {
    messages: Array<{
      kind: string;
      role: string;
      images: string[];
      pictures?: Record<string, { generation?: { source?: string; prompt?: string } }>;
    }>;
  };
  // The pictures are the assistant's own lines: three markers, three lines, no
  // extra picture message anywhere.
  const hers = stored.messages.filter((m) => m.role === 'assistant' && (m.images?.length ?? 0) > 0);
  expect(hers).toHaveLength(3);
  expect(stored.messages.some((m) => m.kind === 'image')).toBe(false);
  const newest = hers[hers.length - 1];
  const drawnId = newest.images[newest.images.length - 1];
  expect(drawnId.startsWith('characters/alice/')).toBe(true);
  // The row says the app drew it on its own (the planner of her words), while the
  // picture she merely SHOWED has no drawing behind it at all.
  expect(newest.pictures?.[drawnId]?.generation?.source).toBe('auto');
  const first = hers[0];
  expect(first.pictures?.[first.images[0]]?.generation?.prompt).toBeUndefined();
  await page.screenshot({ path: `${SHOTS}/ux-21c-character-by-request.png` });

  // What the generator got: her own picture as the reference, the sentence that
  // binds it to her, and not one word that could be her name.
  const sent = (comfy?.prompts() ?? []).slice(jobsBefore);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain('<image1> shows the woman in the green coat');
  expect(sent[0].toLowerCase()).not.toContain('alice');
  expect((comfy?.uploads() ?? []).length).toBeGreaterThan(0);
});

// The reference set belongs to the prompt, but the planner is not the only one
// allowed to write it: the picture's own dialog takes a picture out of the set and
// files a file of the disk so a prompt can name it — the disk being the only way
// in, since a reference is a file the user chooses rather than an entry of a list.
// What the redraw then sends is that set, not the model's guess.
test('UX 22: the reference set of a picture is edited in its own dialog', async ({ page }) => {
  await setDelay(150);
  await openApp(page);
  await page.getByTestId('input').fill('Hello Alice');
  await page.getByTestId('send').click();
  await expect(assistantMsgs(page).first()).toBeVisible({ timeout: 15000 });

  // Two pictures: the second one's plan names the first as its reference, which
  // is the set this dialog edits.
  await setPlan({ name: 'the first', description: 'A red circle', prompt: 'a red circle', refs: [] });
  await askForPicture(page, 'a red circle');
  await expect(linePicImages(page).first()).toBeVisible({ timeout: 30000 });
  await setPlan({
    name: 'the second',
    description: 'The same circle again',
    prompt: 'the same circle, <image1> shows it',
    refs: [1],
  });
  await askForPicture(page, 'the same circle again');
  await expect(linePicImages(page).last()).toBeVisible({ timeout: 30000 });

  const line = linePicRows(page).last();
  await line.hover();
  await line.locator('[data-testid=picture-edit]').click();
  const dialog = page.getByTestId('picture-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.refs .ref-thumb')).toHaveCount(1);

  // Taken out of the set. The file is nobody's to delete here — the row of the
  // picture that is left saying nothing is what changes.
  await dialog.getByTestId('picture-ref-remove').click();
  await expect(dialog.locator('.refs .ref')).toHaveCount(0);
  await expect(dialog.locator('.refs-none')).toBeVisible();

  // There is no pick of the pictures the folder already holds — a reference is a
  // file the user chooses, and the disk is where his files are.
  await expect(dialog.getByTestId('picture-ref-add')).toHaveCount(0);

  // A file of the disk: it becomes a picture of this conversation first (a
  // prompt can only name a picture that has an id), then joins the set.
  const file = path.join(ASSETS, 'ux-22-reference.png');
  fs.writeFileSync(file, makePng(200, 200, 210, 40, 40));
  await dialog.locator('[data-testid=picture-ref-file]').setInputFiles(file);
  await expect(dialog.locator('.refs .ref')).toHaveCount(1);
  await page.screenshot({ path: `${SHOTS}/ux-22-reference-set.png` });
  await dialog.getByTestId('picture-save').click();
  await expect(dialog).toBeHidden();

  // What the row holds now.
  const src = await line.locator('[data-testid=line-picture] img').getAttribute('src');
  const editedId = decodeURIComponent(new URL(src ?? '', 'http://x').searchParams.get('path') ?? '');
  expect(editedId).not.toBe('');
  const listing = (await api('/pictures')) as {
    pictures: Array<{ id: string; exists: boolean; refs?: string[] }>;
  };
  const rows = listing.pictures;
  const row = rows.find((p) => p.id === editedId);
  const added = (row?.refs ?? []).find((r) => r.startsWith('chats/')) ?? '';
  expect(row?.refs ?? []).toEqual([added]);
  expect(added).toMatch(/^chats\/[^/]+\/ux-22-reference-png-[0-9a-f]{6}\.png$/);
  // The imported bytes really became a picture of the data folder, not a temp
  // file the dialog forgot about.
  expect(rows.find((p) => p.id === added)?.exists).toBe(true);

  // The redraw draws from the edited set: both references arrive at the
  // generator, the new one under the name the app gave its file.
  const uploadsBefore = (comfy?.uploads() ?? []).length;
  await line.hover();
  await line.locator('[data-testid=img-regenerate]').click();
  await expect(line.locator('[data-testid=img-pending]')).toBeVisible({ timeout: 15000 });
  await expect(line.locator('[data-testid=line-picture] img')).toBeVisible({ timeout: 30000 });
  const sent = (comfy?.uploads() ?? []).slice(uploadsBefore);
  expect(sent).toHaveLength(1);
  expect(sent.some((name) => /^ux-22-reference-png-[0-9a-f]{6}\.png$/.test(name))).toBe(true);
});

// The files of the server, picked where the user actually sits. Settings lists
// the model file and the LoRAs that ComfyUI itself published — the user drops a
// file into its models/diffusion_models/ or models/loras/ and it appears here,
// with nothing to type — and the next draw carries exactly that pick. The app
// sends a shape, never a pixel number: the size in the answer is the server's.
test('UX 23: a model file and a LoRA of the server are picked in the generator dialog and drawn', async ({ page }) => {
  await setDelay(0);
  await openApp(page);
  // The generators live under the header's 🎨 chip now, not in Settings: open
  // the menu and edit the one generator with its ✎.
  await page.getByTestId('gen-chip').click();
  await expect(page.getByTestId('gen-option').first()).toBeVisible();
  await page.getByTestId('gen-edit').first().click();
  await expect(page.getByTestId('generator-dialog')).toBeVisible();

  // The file list is the server's own — the user drops a file into its models/
  // diffusion_models/ and it appears here with nothing to type.
  const file = page.getByTestId('settings-comfy-file');
  await expect(file.locator('option', { hasText: 'mock_model_derivative.safetensors' })).toHaveCount(1);
  const loras = page.getByTestId('settings-comfy-lora');
  await expect(loras).toHaveCount(2);
  await page.screenshot({ path: `${SHOTS}/ux-23a-settings-files.png` });

  await file.selectOption('mock_model_derivative.safetensors');
  await loras.first().check();
  // ticking a LoRA hands it a strength, and the slider is where it is changed
  const slider = page.locator('[data-testid=generator-dialog] input[type=range]');
  await expect(slider).toHaveCount(1);
  await slider.fill('0.4');
  await page.screenshot({ path: `${SHOTS}/ux-23b-settings-lora.png` });
  await page.getByTestId('generator-save').click();
  await expect(page.getByTestId('generator-dialog')).toBeHidden();

  // The config of the app now names both files of the server…
  const cfg = (await api('/config')) as {
    imageGenerators: Array<{ modelFile?: string; loras?: { name: string; strength: number }[] }>;
  };
  expect(cfg.imageGenerators[0].modelFile).toBe('mock_model_derivative.safetensors');
  expect(cfg.imageGenerators[0].loras).toEqual([{ name: 'mock_style_a.safetensors', strength: 0.4 }]);

  // …and the picture asked for in the chat is drawn with them.
  await askForPicture(page, 'a red apple on a wooden table');
  await expect(anyPicImage(page).first()).toBeVisible({ timeout: 30000 });
  const sent = (comfy?.requests() ?? []).at(-1);
  expect(sent).toMatchObject({
    orientation: 'square',
    modelFile: 'mock_model_derivative.safetensors',
    loras: JSON.stringify([{ name: 'mock_style_a.safetensors', strength: 0.4 }]),
  });
  await page.screenshot({ path: `${SHOTS}/ux-23c-drawn-with-them.png` });
});

test('UX 24: a LoRA that would merge into nothing is grey with its reason, and the file decides', async ({
  page,
}) => {
  await setDelay(0);
  await openApp(page);
  await page.getByTestId('gen-chip').click();
  await page.getByTestId('gen-edit').first().click();
  await expect(page.getByTestId('generator-dialog')).toBeVisible();

  const file = page.getByTestId('settings-comfy-file');
  const loras = page.getByTestId('settings-comfy-lora');
  const why = page.getByTestId('settings-comfy-lora-why');
  // The server read the two headers and said which of its LoRAs its own file
  // cannot take. It stays in the list — grey, and saying why — rather than
  // vanishing, because the file a person came for is the thing they need to see.
  await expect(loras).toHaveCount(2);
  await expect(loras.nth(1)).toBeDisabled();
  await expect(why).toContainText('a size this model does not have');
  await page.screenshot({ path: `${SHOTS}/ux-24a-lora-greyed.png` });

  // The other file of the same server takes it, so the pick decides and nothing
  // is hidden: the row lights up and stops explaining.
  await file.selectOption('mock_model_derivative.safetensors');
  await expect(loras.nth(1)).toBeEnabled();
  await expect(why).toHaveCount(0);
  await loras.nth(1).check();
  await page.screenshot({ path: `${SHOTS}/ux-24b-lora-accepted.png` });

  // Back to the workflow's own file and the tick is gone with it: leaving it on
  // would only be answered by a refusal from the server.
  await file.selectOption('');
  await expect(loras.nth(1)).toBeDisabled();
  await expect(loras.nth(1)).not.toBeChecked();
  await page.getByTestId('generator-save').click();
  await expect(page.getByTestId('generator-dialog')).toBeHidden();

  const cfg = (await api('/config')) as { imageGenerators: Array<{ modelFile?: string; loras?: unknown[] }> };
  expect(cfg.imageGenerators[0]).not.toHaveProperty('modelFile');
  expect(cfg.imageGenerators[0]).not.toHaveProperty('loras');
});

// The collected issues are attached to every test run as a JSON artifact.
test.afterEach(async ({ page }, testInfo) => {
  if (issues.length > 0) {
    await testInfo.attach('ux-issues.json', {
      body: JSON.stringify(issues, null, 2),
      contentType: 'application/json',
    });
  }
  void page;
});
