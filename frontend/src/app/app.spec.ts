import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { vi } from 'vitest';
import { App } from './app';
import {
  AppConfig,
  ApiService,
  Chat,
  ChatMessage,
  Character,
  ChatSummary,
  ComfyUiServerCatalogue,
  ComfyUiSettings,
  Picture,
  PictureFacts,
  PictureLanguage,
  User,
} from '../services/api';
import { InputPanel } from '../components/input-panel/input-panel';
import { MessageRow } from '../components/message-row/message-row';
import { Settings } from '../components/settings/settings';
import { GeneratorDialog } from '../components/generator-dialog/generator-dialog';
import { TopBar } from '../components/top-bar/top-bar';
import { ChatSwitcherDialog } from '../components/chat-switcher-dialog/chat-switcher-dialog';
import { ChatSettingsDialog } from '../components/chat-settings-dialog/chat-settings-dialog';
import { PictureDialog } from '../components/picture-dialog/picture-dialog';
import { PictureLibraryComponent } from '../components/picture-library/picture-library';
import { ChatStore } from '../services/chat-store';
import { ConfigStore } from '../services/config-store';
import { ImageStore } from '../services/image-store';
import { PictureLibraryStore } from '../services/picture-library-store';
import {
  DEFAULT_REASONING_LEVELS,
  chatLabelOf,
  chatHintOf,
  chatTimeOf,
  chatTitleOf,
  chatUserLabelOf,
  messageCountLabel,
  parseReasoningLevels,
  splitNarration,
} from '../services/helpers';
import { UiStore } from '../services/ui-store';

describe('App', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
    }).compileComponents();
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    expect(app).toBeTruthy();
  });

  it('should render the app root', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.app')).toBeTruthy();
  });
});

describe('chat labels (helpers.ts)', () => {
  it('the message count in the chat label', () => {
    expect(messageCountLabel(0)).toBe('0 messages');
    expect(messageCountLabel(1)).toBe('1 message');
    expect(messageCountLabel(2)).toBe('2 messages');
    expect(messageCountLabel(5)).toBe('5 messages');
    expect(messageCountLabel(11)).toBe('11 messages');
    expect(messageCountLabel(21)).toBe('21 messages');
    expect(messageCountLabel(22)).toBe('22 messages');
    expect(messageCountLabel(25)).toBe('25 messages');
    expect(messageCountLabel(101)).toBe('101 messages');
  });

  it('chat labels in the list: the character, the persona and the last message date', () => {
    const characters: Character[] = [{ id: 'c1', name: 'Alice', description: '' }];
    const users: User[] = [{ id: 'u1', name: 'Bob', description: '' }];
    const cs: ChatSummary = {
      id: 'ch1',
      createdAt: 0,
      characterIds: ['c1'],
      userId: 'u1',
      messageCount: 5,
      lastMessageAt: 0,
    };
    expect(chatLabelOf(characters, cs)).toBe('Alice');
    expect(chatUserLabelOf(users, cs)).toBe('Bob');
    expect(chatTimeOf(cs)).toBe('');
    cs.lastMessageAt = new Date(2026, 8, 28, 19, 46).getTime();
    expect(chatTimeOf(cs)).toContain('28/09/2026');
    // several participants — the first + "+N" (the order = the reply priority)
    expect(chatLabelOf(characters, { ...cs, characterIds: ['c1', 'c2'] })).toBe('Alice +1');
    // unknown ids — fallbacks, does not break
    expect(chatLabelOf(characters, { ...cs, characterIds: ['nope'] })).toBe('nope');
    expect(chatUserLabelOf(users, { ...cs, userId: 'nope' })).toBe('—');
  });

  it('splitNarration: the /* ... */ descriptions are highlighted, the markers are removed', () => {
    expect(splitNarration('Hello. /*I sat at the bar.*/ How are you?')).toEqual([
      { text: 'Hello. ', narration: false },
      { text: 'I sat at the bar.', narration: true },
      { text: ' How are you?', narration: false },
    ]);
  });

  it('splitNarration: an unclosed /* stays regular text', () => {
    expect(splitNarration('broken /* tag')).toEqual([
      { text: 'broken /* tag', narration: false },
    ]);
  });
});

describe('reasoning levels (helpers.ts)', () => {
  it('an empty list falls back to the default set', () => {
    expect(parseReasoningLevels('')).toEqual(DEFAULT_REASONING_LEVELS);
    expect(parseReasoningLevels(' , , ')).toEqual(DEFAULT_REASONING_LEVELS);
  });

  it('parses the comma-separated levels, trimming whitespace', () => {
    expect(parseReasoningLevels('low, medium, high')).toEqual(['low', 'medium', 'high']);
    expect(parseReasoningLevels(' low ,, max ')).toEqual(['low', 'max']);
  });
});

describe('ImageStore — the background image generation', () => {
  // The regeneration/cancel requests are controlled manually: the test feeds
  // the "pending"/"failed" chat the server returns. The chat polling (while an
  // image is pending) runs on the 1500 ms interval, advanced with fake timers.
  // ImageStore applies the server chat through ChatStore.applyChat (the
  // one-way ImageStore -> ChatStore dependency).
  let resolveRegen!: (v: { chat: Chat }) => void;
  let rejectRegen!: (err: Error) => void;
  let cancelResolve!: (v: { chat: Chat }) => void;
  let getChatCalls = 0;
  const fakeApi = {
    getConfig: () => Promise.resolve({ llmModels: {} }),
    imageStatus: () => Promise.resolve({ available: false }),
    getCharacters: () => Promise.resolve([]),
    getUsers: () => Promise.resolve([]),
    getChats: () => Promise.resolve([]),
    mediaUrl: (id: string) => `http://localhost:3000/api/media?path=${encodeURIComponent(id)}`,
    // The polling: the first read still returns the pending chat, the next
    // one — the ready one (so the timer stops).
    getChat: () => {
      getChatCalls += 1;
      return Promise.resolve(getChatCalls <= 1 ? pendingChat : readyChat);
    },
    regenerateImage: () =>
      new Promise<{ chat: Chat }>((res, rej) => {
        resolveRegen = res;
        rejectRegen = rej;
      }),
    cancelImage: () =>
      new Promise<{ chat: Chat }>((res) => {
        cancelResolve = res;
      }),
  };

  const baseChat: Chat = {
    id: 'chat-1',
    createdAt: 0,
    characterIds: ['char-1'],
    userId: 'user-1',
    messages: [
      {
        id: 'msg-1',
        role: 'assistant',
        text: 'an image',
        images: ['img-1.png'],
        timestamp: 1,
      },
    ],
  };
  const pendingChat: Chat = {
    ...baseChat,
    messages: [
      { ...baseChat.messages[0], imageStatus: { 'img-1.png': 'pending' as const } },
    ],
  };
  const readyChat: Chat = {
    ...baseChat,
    messages: [baseChat.messages[0]],
  };

  beforeEach(async () => {
    getChatCalls = 0;
    vi.useFakeTimers();
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [{ provide: ApiService, useValue: fakeApi }],
    }).compileComponents();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('applies the server chat (the image becomes "pending") and polls until it is ready', async () => {
    const fixture = TestBed.createComponent(App);
    const imageStore = fixture.componentInstance.imageStore;
    const chatStore = fixture.componentInstance.chatStore;
    const imgStatus = () => chatStore.chat()?.messages[0].imageStatus?.['img-1.png'];
    chatStore.chat.set(baseChat);

    const p = imageStore.regenerateImage('msg-1', 'img-1.png');
    resolveRegen({ chat: pendingChat });
    await p;
    expect(imgStatus()).toBe('pending');

    // First poll (1500 ms) still sees the image pending.
    await vi.advanceTimersByTimeAsync(1500);
    expect(getChatCalls).toBe(1);
    expect(imgStatus()).toBe('pending');

    // Second poll picks up the ready chat and the timer stops.
    await vi.advanceTimersByTimeAsync(1500);
    expect(getChatCalls).toBe(2);
    expect(chatStore.chat()?.messages[0].imageStatus).toBeUndefined();

    // No pending images left — no further reads.
    await vi.advanceTimersByTimeAsync(3000);
    expect(getChatCalls).toBe(2);
  });

  it('cancelImage applies the server chat (the image becomes the "broken" one)', async () => {
    const fixture = TestBed.createComponent(App);
    const imageStore = fixture.componentInstance.imageStore;
    const chatStore = fixture.componentInstance.chatStore;
    const ui = TestBed.inject(UiStore);
    chatStore.chat.set(pendingChat);

    imageStore.cancelImage('msg-1', 'img-1.png');
    const failedChat: Chat = {
      ...baseChat,
      messages: [
        {
          ...baseChat.messages[0],
          imageStatus: { 'img-1.png': 'failed' as const },
          imageErrors: { 'img-1.png': 'Generation cancelled' },
        },
      ],
    };
    cancelResolve({ chat: failedChat });
    await vi.advanceTimersByTimeAsync(0);

    expect(chatStore.chat()?.messages[0].imageStatus?.['img-1.png']).toBe('failed');
    expect(chatStore.chat()?.messages[0].imageErrors?.['img-1.png']).toBe('Generation cancelled');
    expect(ui.error()).toBe('');
    // No pending images — the polling timer does not start.
    await vi.advanceTimersByTimeAsync(3000);
    expect(getChatCalls).toBe(0);
  });

  it('an image whose generation failed stays "failed" (no polling runs)', async () => {
    const fixture = TestBed.createComponent(App);
    const chatStore = fixture.componentInstance.chatStore;
    const failedChat: Chat = {
      ...baseChat,
      messages: [
        {
          ...baseChat.messages[0],
          imageStatus: { 'img-1.png': 'failed' as const },
          imageErrors: { 'img-1.png': 'boom' },
        },
      ],
    };
    chatStore.chat.set(failedChat);
    await vi.advanceTimersByTimeAsync(3000);
    expect(getChatCalls).toBe(0);
    expect(chatStore.chat()?.messages[0].imageStatus?.['img-1.png']).toBe('failed');
  });

  it('a failed regenerateImage request surfaces the error banner', async () => {
    const fixture = TestBed.createComponent(App);
    const imageStore = fixture.componentInstance.imageStore;
    const chatStore = fixture.componentInstance.chatStore;
    const ui = TestBed.inject(UiStore);
    chatStore.chat.set(baseChat);

    const p = imageStore.regenerateImage('msg-1', 'img-1.png');
    rejectRegen(new Error('boom'));
    await p;

    expect(ui.error()).toBe('boom');
  });
});

describe('InputPanel — message editing', () => {
  // An image is addressed by its id (a path relative to the data folder) and
  // served through the media route.
  const mediaUrl = (id: string) => `http://localhost:3000/api/media?path=${encodeURIComponent(id)}`;
  let store: ChatStore;

  beforeEach(async () => {
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [InputPanel],
      providers: [
        {
          provide: ApiService,
          useValue: {
            getConfig: () => Promise.resolve({ llmModels: {} }),
            imageStatus: () => Promise.resolve({ available: false }),
            getCharacters: () => Promise.resolve([]),
            getUsers: () => Promise.resolve([]),
            getChats: () => Promise.resolve<ChatSummary[]>([]),
            mediaUrl,
          },
        },
      ],
    }).compileComponents();
    store = TestBed.inject(ChatStore);
  });

  function fixtureWith(
    message: ChatMessage,
  ): { fixture: ComponentFixture<InputPanel>; el: HTMLElement } {
    const fixture = TestBed.createComponent(InputPanel);
    fixture.detectChanges();
    store.chat.set({
      id: 'chat-1',
      createdAt: 0,
      characterIds: ['c1'],
      userId: 'u1',
      messages: [message],
    });
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  it('startEdit substitutes the text only: the message picture is not re-attached', async () => {
    const { fixture, el } = fixtureWith({
      id: 'msg-1',
      role: 'user',
      kind: 'image',
      text: 'a red boat on the lake',
      images: ['chat-1/a-red-boat-1a2b3c.png'],
      timestamp: 1,
    });

    store.startEdit(store.chat()!.messages[0]);
    fixture.detectChanges();
    await fixture.whenStable();

    // The field carries text: editing a card corrects its description, the
    // picture itself stays where it is (no thumbnail to re-post).
    const ta = el.querySelector('textarea') as HTMLTextAreaElement;
    expect(ta.value).toBe('a red boat on the lake');
    expect(store.pendingImages()).toEqual([]);
    expect(el.querySelector('.pending')).toBeNull();
  });

  it('an attachment is previewed: a fresh data URL as-is, an existing picture through the media route', async () => {
    const { fixture, el } = fixtureWith({
      id: 'msg-1',
      role: 'user',
      text: 'hi',
      images: [],
      timestamp: 1,
    });
    store.onImagesAdded(['data:image/png;base64,aGVsbG8=', 'chat-1/a-red-boat-1a2b3c.png']);
    fixture.detectChanges();
    await fixture.whenStable();

    const imgs = el.querySelectorAll<HTMLElement>('.pending .pending-thumb img');
    expect(imgs).toHaveLength(2);
    expect(imgs[0].getAttribute('src')).toBe('data:image/png;base64,aGVsbG8=');
    expect(imgs[1].getAttribute('src')).toBe(mediaUrl('chat-1/a-red-boat-1a2b3c.png'));
  });

  it('cancelEdit clears the field and the attached list', async () => {
    const { fixture, el } = fixtureWith({
      id: 'msg-1',
      role: 'user',
      text: 'hello',
      images: ['img-1.png'],
      timestamp: 1,
    });

    store.startEdit(store.chat()!.messages[0]);
    store.onImagesAdded(['data:image/png;base64,aGVsbG8=']);
    fixture.detectChanges();
    await fixture.whenStable();

    const ta = el.querySelector('textarea') as HTMLTextAreaElement;
    expect(ta.value).toBe('hello');
    expect(store.pendingImages()).toHaveLength(1);

    store.cancelEdit();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(ta.value).toBe('');
    expect(store.pendingImages()).toEqual([]);
    expect(el.querySelector('[data-testid=edit-bar]')).toBeNull();
  });

  // The bug this guards: while editing, an image-generation poll (or a reply)
  // re-applies the chat — the edit effect must NOT re-read the (still-unchanged)
  // message text from it and reset the field. The user keeps whatever they type.
  it('a chat refresh while editing does not reset the typed text', async () => {
    const { fixture, el } = fixtureWith({
      id: 'msg-1',
      role: 'user',
      text: 'original',
      images: [],
      timestamp: 1,
    });

    store.startEdit(store.chat()!.messages[0]);
    fixture.detectChanges();
    await fixture.whenStable();

    const ta = el.querySelector('textarea') as HTMLTextAreaElement;
    ta.value = 'edited text';
    expect(ta.value).toBe('edited text');

    // The server re-applies the chat — the message is still unedited server-side,
    // a brand-new conversation object (like an image-generation poll would return).
    store.applyChat({
      ...store.chat()!,
      messages: [{ id: 'msg-1', role: 'user', text: 'original', images: [], timestamp: 1 }],
    });
    fixture.detectChanges();
    await fixture.whenStable();

    // The field must keep the in-progress edit, not snap back to the original.
    expect(ta.value).toBe('edited text');
  });

  // The bug this guards: while a reply was generating the button was the
  // cancel (✕), so editing an existing message and pressing it aborted the
  // generation instead of saving the edit. Editing must win: the button is ✓
  // and saves (PATCH), the in-flight generation keeps running untouched.
  it('saves the edit while a reply is generating (button = ✓, no cancel)', async () => {
    const api = TestBed.inject(ApiService) as unknown as {
      patchMessage: (chatId: string, messageId: string, body: unknown) => Promise<{ chat: Chat }>;
    };
    let patched: { chatId: string; messageId: string; body: unknown } | null = null;
    api.patchMessage = (chatId: string, messageId: string, body: unknown) => {
      patched = { chatId, messageId, body };
      const c = store.chat()!;
      return Promise.resolve({
        chat: {
          ...c,
          messages: c.messages.map((m) =>
            m.id === messageId ? { ...m, ...(body as Partial<ChatMessage>) } : m,
          ),
        },
      });
    };

    const { fixture, el } = fixtureWith({
      id: 'msg-1',
      role: 'user',
      text: 'old text',
      images: [],
      timestamp: 1,
    });

    store.sending.set(true);
    store.startEdit(store.chat()!.messages[0]);
    fixture.detectChanges();
    await fixture.whenStable();

    const btn = el.querySelector('[data-testid=send]') as HTMLButtonElement;
    expect(btn.textContent?.trim()).toBe('✓');
    expect(btn.classList.contains('cancel')).toBe(false);

    const ta = el.querySelector('textarea') as HTMLTextAreaElement;
    ta.value = 'edited while generating';
    btn.click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(patched).not.toBeNull();
    // The PATCH carries the text alone — the pictures are separate messages.
    expect(patched!.body).toEqual({ text: 'edited while generating' });
    // cancelGeneration was NOT called — the generation is still running.
    expect(store.sending()).toBe(true);
    expect(store.editTargetId()).toBeNull();
  });
});

describe('ChatStore — empty send ("another message from the AI")', () => {
  const baseChat: Chat = {
    id: 'chat-1',
    createdAt: 0,
    characterIds: ['char-1'],
    userId: 'user-1',
    messages: [{ id: 'msg-1', role: 'user', text: 'hello', images: [], timestamp: 1 }],
  };

  async function setup(nextReply: (id: string, characterId: string) => Promise<{ chat: Chat; reply: ChatMessage | null }>) {
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      providers: [
        {
          provide: ApiService,
          useValue: {
            nextReply,
            getChat: () => Promise.resolve(baseChat),
            getConfig: () => Promise.resolve({ llmModels: {} }),
            imageStatus: () => Promise.resolve({ available: false }),
            getCharacters: () => Promise.resolve([]),
            getUsers: () => Promise.resolve([]),
            getChats: () => Promise.resolve([]),
          },
        },
      ],
    }).compileComponents();
    const store = TestBed.inject(ChatStore);
    store.chat.set(baseChat);
    return store;
  }

  // The "deleted the last AI reply (🗑) and pressed the empty send" scenario:
  // only the user message is left in the history — the model must
  // answer it, like on a normal send.
  it('an empty send after deleting the AI reply answers the last user message', async () => {
    let resolveNext!: (v: { chat: Chat; reply: ChatMessage | null }) => void;
    const nextReply = () =>
      new Promise<{ chat: Chat; reply: ChatMessage | null }>((res) => {
        resolveNext = res;
      });
    const store = await setup(nextReply);

    const ok = store.send('   ');
    expect(ok).toBe(true);
    expect(store.sending()).toBe(true);
    expect(store.typingCharacterId()).toBe('char-1');

    const reply: ChatMessage = {
      id: 'msg-2',
      role: 'assistant',
      text: 'continuing…',
      images: [],
      timestamp: 2,
    };
    resolveNext({
      chat: { ...baseChat, messages: [...baseChat.messages, reply] },
      reply,
    });
    // flushable: wait for the end of the reply queue.
    await new Promise((r) => setTimeout(r, 0));

    expect(store.sending()).toBe(false);
    expect(store.typingCharacterId()).toBeNull();
    expect(store.chat()?.messages[store.chat()!.messages.length - 1]).toEqual(reply);
  });

  it('an empty send in an empty chat does not start the reply queue but shows an error', async () => {
    let called = 0;
    const store = await setup(() => {
      called += 1;
      return Promise.resolve({ chat: baseChat, reply: null });
    });
    const ui = TestBed.inject(UiStore);
    store.chat.set({ ...baseChat, messages: [] });

    const ok = store.send('');
    expect(ok).toBe(false);
    expect(called).toBe(0);
    expect(ui.error()).toBe('Write something to start the conversation');
  });
});

describe('ChatStore — canceling the generation', () => {
  const baseChat: Chat = {
    id: 'chat-1',
    createdAt: 0,
    characterIds: ['char-1', 'char-2'],
    userId: 'user-1',
    messages: [{ id: 'msg-1', role: 'user', text: 'hello', images: [], timestamp: 1 }],
  };

  const tick = () => new Promise((r) => setTimeout(r, 0));

  async function setup(
    nextReply: (
      id: string,
      characterId: string,
      signal?: AbortSignal,
    ) => Promise<{ chat: Chat; reply: ChatMessage | null }>,
  ) {
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      providers: [
        {
          provide: ApiService,
          useValue: {
            nextReply,
            // the server answers a send with the chat AND the user's own line
            postMessage: () =>
              Promise.resolve({ chat: baseChat, message: baseChat.messages[0] ?? null }),
            cancelReply: () => Promise.resolve({ chat: baseChat }),
            getChat: () => Promise.resolve(baseChat),
            getConfig: () => Promise.resolve({ llmModels: {} }),
            imageStatus: () => Promise.resolve({ available: false }),
            getCharacters: () => Promise.resolve([]),
            getUsers: () => Promise.resolve([]),
            getChats: () => Promise.resolve<ChatSummary[]>([]),
          },
        },
      ],
    }).compileComponents();
    const store = TestBed.inject(ChatStore);
    store.chat.set(baseChat);
    return store;
  }

  it('cancelGeneration aborts the in-flight reply, stops the queue, no error banner', async () => {
    const signals: AbortSignal[] = [];
    const store = await setup((id, characterId, signal) => {
      if (signal) signals.push(signal);
      return new Promise(() => {}); // the reply never comes (a slow model)
    });

    expect(store.send('hello')).toBe(true);
    expect(store.sending()).toBe(true);
    await tick();
    expect(store.typingCharacterId()).toBe('char-1');
    expect(signals).toHaveLength(1);

    store.cancelGeneration();

    expect(store.sending()).toBe(false);
    expect(store.typingCharacterId()).toBeNull();
    expect(signals[0].aborted).toBe(true);

    // The queue is over: no request for the second character was started,
    // and a cancel is not an error (no banner).
    await tick();
    expect(signals).toHaveLength(1);
    expect(TestBed.inject(UiStore).error()).toBe('');
  });

  it('a send after a cancel starts a fresh generation', async () => {
    let call = 0;
    const reply: ChatMessage = {
      id: 'msg-2',
      role: 'assistant',
      characterId: 'char-1',
      text: 'hi',
      images: [],
      timestamp: 2,
    };
    const replyChat: Chat = { ...baseChat, messages: [...baseChat.messages, reply] };
    const store = await setup((id, characterId) => {
      call += 1;
      if (call === 1) return new Promise(() => {}); // the first one hangs
      // the second send: char-1 answers, char-2 stays silent — the queue ends
      return Promise.resolve({
        chat: replyChat,
        reply: characterId === 'char-1' ? reply : null,
      });
    });

    store.send('hello');
    await tick();
    expect(store.sending()).toBe(true);
    store.cancelGeneration();
    await tick();
    expect(store.sending()).toBe(false);

    expect(store.send('again')).toBe(true);
    await tick();
    // the whole queue (2 participants) is done
    expect(store.sending()).toBe(false);
    expect(store.typingCharacterId()).toBeNull();
    expect(store.chat()?.messages.at(-1)).toEqual(reply);
  });
});

describe('ConfigStore — the entity CRUD (models / characters / users)', () => {
  // The fake mirrors the SERVER catalog: one card is written or deleted per call
  // and the answer is the whole list, exactly as the per-item endpoints behave.
  // Seeding the initial catalog is the test's job (it sets the fake's list).
  let lastConfig: AppConfig | undefined;
  let serverCharacters: Character[] = [];
  let serverUsers: User[] = [];
  const cloneCalls: string[] = [];
  const fakeApi = {
    putConfig: (cfg: AppConfig) => {
      lastConfig = cfg;
      return Promise.resolve(cfg);
    },
    putCharacter: (character: Character) => {
      serverCharacters = serverCharacters.some((c) => c.id === character.id)
        ? serverCharacters.map((c) => (c.id === character.id ? character : c))
        : [...serverCharacters, character];
      return Promise.resolve(serverCharacters);
    },
    deleteCharacter: (id: string) => {
      serverCharacters = serverCharacters.filter((c) => c.id !== id);
      return Promise.resolve({ deleted: true, characters: serverCharacters });
    },
    putUser: (user: User) => {
      serverUsers = serverUsers.some((u) => u.id === user.id)
        ? serverUsers.map((u) => (u.id === user.id ? user : u))
        : [...serverUsers, user];
      return Promise.resolve(serverUsers);
    },
    deleteUser: (id: string) => {
      serverUsers = serverUsers.filter((u) => u.id !== id);
      return Promise.resolve({ deleted: true, users: serverUsers });
    },
    cloneCharacter: (id: string) => {
      cloneCalls.push('character:' + id);
      const src = serverCharacters.find((c) => c.id === id);
      const copy: Character = {
        id: id + '-copy',
        name: (src?.name ?? '?') + ' (copy)',
        description: src?.description ?? '',
      };
      return Promise.resolve({ id: copy.id, characters: [...serverCharacters, copy] });
    },
    cloneUser: (id: string) => {
      cloneCalls.push('user:' + id);
      const src = serverUsers.find((u) => u.id === id);
      const copy: User = {
        id: id + '-copy',
        name: (src?.name ?? '?') + ' (copy)',
        description: src?.description ?? '',
      };
      return Promise.resolve({ id: copy.id, users: [...serverUsers, copy] });
    },
  };

  const tick = () => new Promise((r) => setTimeout(r, 0));

  beforeEach(async () => {
    lastConfig = undefined;
    serverCharacters = [];
    serverUsers = [];
    cloneCalls.length = 0;
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      providers: [{ provide: ApiService, useValue: fakeApi }],
    }).compileComponents();
  });

  it('model: create, rename, delete and clone (a unique " copy" name)', async () => {
    const store = TestBed.inject(ConfigStore);
    store.config.set({
      listen: '0.0.0.0:3210',
      llmModels: { old: { id: 'o', baseUrl: 'http://x', contextSize: 100, supportsImages: false } },
      imageGenerators: [],
    });

    store.saveModel(null, 'new', { id: 'n', baseUrl: 'http://y', contextSize: 200, supportsImages: true });
    await tick();
    expect(Object.keys(lastConfig!.llmModels).sort()).toEqual(['new', 'old']);

    // a name change renames the entry (the old key disappears)
    store.saveModel('old', 'renamed', { id: 'o2', baseUrl: 'http://x', contextSize: 100, supportsImages: false });
    await tick();
    expect(Object.keys(lastConfig!.llmModels).sort()).toEqual(['new', 'renamed']);

    store.deleteModel('new');
    await tick();
    expect(Object.keys(lastConfig!.llmModels)).toEqual(['renamed']);

    store.cloneModel('renamed');
    await tick();
    expect(Object.keys(lastConfig!.llmModels).sort()).toEqual(['renamed', 'renamed copy']);

    // the next clone gets the next free name
    store.cloneModel('renamed');
    await tick();
    expect(Object.keys(lastConfig!.llmModels).sort()).toEqual(['renamed', 'renamed copy', 'renamed copy 2']);
  });

  it('character: create, update, delete and clone (one card per request)', async () => {
    const store = TestBed.inject(ConfigStore);
    // the catalog the server holds (the store shows what the server answers)
    serverCharacters = [
      { id: 'a', name: 'A', description: '' },
      { id: 'b', name: 'B', description: '' },
    ];
    store.characters.set(serverCharacters);

    // create: the id is generated here
    store.saveCharacter(null, 'C', 'desc');
    await tick();
    expect(serverCharacters.map((c) => c.name).sort()).toEqual(['A', 'B', 'C']);
    const created = serverCharacters.find((c) => c.name === 'C')!;
    expect(created.id).toMatch(/^c\d+$/);

    store.saveCharacter('a', 'A2', 'new desc');
    await tick();
    expect(serverCharacters.find((c) => c.id === 'a')).toEqual({
      id: 'a',
      name: 'A2',
      description: 'new desc',
    });

    store.deleteCharacter('b');
    await tick();
    expect(serverCharacters.map((c) => c.id)).toEqual(['a', created.id]);
    expect(store.characters().map((c) => c.id)).toEqual(['a', created.id]);

    const cloned = store.cloneCharacter('a');
    await tick();
    expect(cloneCalls).toEqual(['character:a']);
    // resolves with the copy's id and updates the list
    expect(await cloned).toBe('a-copy');
    expect(store.characters().map((c) => c.id)).toEqual(['a', created.id, 'a-copy']);
  });

  it('user: create, update, delete and clone (one card per request)', async () => {
    const store = TestBed.inject(ConfigStore);
    serverUsers = [{ id: 'u1', name: 'U1', description: '' }];
    store.users.set(serverUsers);

    store.saveUser(null, 'U2', '');
    await tick();
    expect(serverUsers.map((u) => u.name).sort()).toEqual(['U1', 'U2']);
    const created = serverUsers.find((u) => u.name === 'U2')!;
    expect(created.id).toMatch(/^u\d+$/);

    store.saveUser('u1', 'U1 renamed', 'describes the persona');
    await tick();
    expect(serverUsers.find((u) => u.id === 'u1')).toEqual({
      id: 'u1',
      name: 'U1 renamed',
      description: 'describes the persona',
    });

    store.deleteUser('u1');
    await tick();
    expect(serverUsers.map((u) => u.id)).toEqual([created.id]);

    const cloned = store.cloneUser(created.id);
    await tick();
    expect(cloneCalls).toEqual(['user:' + created.id]);
    // resolves with the copy's id and updates the list
    expect(await cloned).toBe(created.id + '-copy');
    expect(store.users().map((u) => u.id)).toEqual([created.id, created.id + '-copy']);
  });
});

// ---- the picture of the user's turn (the 📷 button) ----

const fakeApiForTurnButton = (overrides: Record<string, unknown> = {}) => ({
  getConfig: () => Promise.resolve({ llmModels: {} }),
  imageStatus: () => Promise.resolve({ available: true }),
  // the menu's re-probe has no endpoint in this fixture; the store swallows
  // the failure, so the availability the test sets itself stays in place
  refreshImageStatus: () => Promise.reject(new Error('no probe endpoint here')),
  getCharacters: () => Promise.resolve([]),
  getUsers: () => Promise.resolve([]),
  getChats: () => Promise.resolve<ChatSummary[]>([]),
  mediaUrl: (id: string) => `http://localhost:3000/api/media?path=${encodeURIComponent(id)}`,
  ...overrides,
});

// A chat of the 📷 / title tests. The creation date is fixed so the default
// title is a known string ("03.08.2026, 12:00").
const CHAT_CREATED_AT = new Date(2026, 7, 3, 12, 0).getTime();
const turnChat = (messages: ChatMessage[]): Chat => ({
  id: 'chat-1',
  createdAt: CHAT_CREATED_AT,
  characterIds: ['c1'],
  userId: 'u1',
  messages,
});
const assistantLine: ChatMessage = {
  id: 'a1',
  role: 'assistant',
  kind: 'text',
  characterId: 'c1',
  text: 'a line of the character',
  images: [],
  timestamp: 2,
};
const userLine: ChatMessage = {
  id: 'u1',
  role: 'user',
  kind: 'text',
  userId: 'u1',
  text: 'mine',
  images: [],
  timestamp: 1,
};

describe('InputPanel — the 📷 picture-of-the-turn button', () => {
  beforeEach(async () => {
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [InputPanel],
      providers: [{ provide: ApiService, useValue: fakeApiForTurnButton() }],
    }).compileComponents();
  });

  function storeWith(chat: Chat, sending = false): ChatStore {
    const store = TestBed.inject(ChatStore);
    store.chat.set(chat);
    store.sending.set(sending);
    TestBed.inject(ConfigStore).imageGenAvailable.set(true);
    return store;
  }

  it('the button asks the server to draw the picture of the turn and applies the placeholder chat back', async () => {
    const api = TestBed.inject(ApiService) as unknown as {
      autoImage: (chatId: string) => Promise<{ chat: Chat }>;
    };
    let asked = '';
    const placeholderChat = turnChat([
      userLine,
      assistantLine,
      {
        id: 'card-1',
        role: 'user',
        kind: 'image',
        userId: 'u1',
        text: '',
        images: ['chat-1/a-picture-for-the-conversation-1a2b3c.png'],
        pictures: {
          'chat-1/a-picture-for-the-conversation-1a2b3c.png': { generation: { source: 'auto', model: 'm1' } },
        },
        imageStatus: { 'chat-1/a-picture-for-the-conversation-1a2b3c.png': 'pending' as const },
        timestamp: 3,
      },
    ]);
    api.autoImage = (chatId: string) => {
      asked = chatId;
      return Promise.resolve({ chat: placeholderChat });
    };

    const store = storeWith(turnChat([userLine, assistantLine]));
    const fixture = TestBed.createComponent(InputPanel);
    fixture.detectChanges();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    // the picture controls live in the menu behind the one trigger button
    const menuButton = el.querySelector('[data-testid=add-menu]') as HTMLButtonElement;
    menuButton.click();
    fixture.detectChanges();
    const button = el.querySelector('[data-testid=auto-image]') as HTMLButtonElement;
    expect(button).toBeTruthy();
    button.click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(asked).toBe('chat-1');
    // the placeholder card is in the history right away, generating in the
    // background — the input stays usable
    const messages = store.chat()!.messages;
    expect(messages[messages.length - 1].kind).toBe('image');
    expect(el.querySelector('[data-testid=input]')).toBeTruthy();
  });

  it('no 📷 when there is no generator to draw with', async () => {
    const store = storeWith(turnChat([userLine, assistantLine]));
    TestBed.inject(ConfigStore).imageGenAvailable.set(false);
    const fixture = TestBed.createComponent(InputPanel);
    fixture.detectChanges();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('[data-testid=add-menu]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid=auto-image]')).toBeNull();
    // and the action itself refuses without a chat of its own
    store.chat.set(null);
    expect(() => TestBed.inject(ImageStore).requestTurnImage()).not.toThrow();
  });
});

describe('MessageRow — the pictures of a line', () => {
  const mediaUrl = (id: string) => `http://localhost:3000/api/media?path=${encodeURIComponent(id)}`;
  const cardImage = 'chat-1/a-red-boat-at-dusk-1a2b3c.png';

  beforeEach(async () => {
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [MessageRow],
      providers: [{ provide: ApiService, useValue: fakeApiForTurnButton() }],
    }).compileComponents();
  });

  function renderMessage(message: ChatMessage): { fixture: ComponentFixture<MessageRow>; el: HTMLElement } {
    const fixture = TestBed.createComponent(MessageRow);
    fixture.componentRef.setInput('message', message);
    fixture.componentRef.setInput('isLast', false);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  it('a neutral card shows the picture alone — no caption, no prompt, no reference count', () => {
    const { el } = renderMessage({
      id: 'card-1',
      role: 'user',
      kind: 'image',
      userId: 'u1',
      // the server writes the picture's caption into a card's text too; the row
      // is what the card reads, so the fixture carries it the way a read does
      text: 'a red boat on a calm lake at dusk',
      images: [cardImage],
      pictures: {
        [cardImage]: {
          description: 'a red boat on a calm lake at dusk',
          generation: { prompt: 'a red boat, the sky orange', refs: ['chat-1/a-harbour-9f8e7d.png'], source: 'auto' },
        },
      },
      timestamp: 3,
    });

    const img = el.querySelector('.card-body img') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe(mediaUrl(cardImage));
    // The picture is its own statement: the sentence and the prompt are not
    // printed (they live in the hover hint and in the ✎), and the mirrored
    // caption is not printed as the card's words either.
    expect(el.querySelector('[data-testid=card-caption]')).toBeNull();
    expect(el.querySelector('[data-testid=card-prompt]')).toBeNull();
    expect(el.querySelector('[data-testid=card-refs]')).toBeNull();
    expect(el.querySelector('.msg-text')).toBeNull();
    // what the picture is said to show still reaches the DOM — as its alt text
    expect(img.getAttribute('alt')).toBe('a red boat on a calm lake at dusk');
    // a drawn picture can be redrawn; everything else about it (the prompt,
    // the description, the file) lives in the picture editor dialog
    expect(el.querySelector('[data-testid=img-regenerate]')).toBeTruthy();
    // the row's own ✎ is enough for a card — it has exactly one picture
    expect(el.querySelector('[data-testid=picture-edit]')).toBeNull();
    expect(el.querySelector('[data-testid=img-edit-prompt]')).toBeNull();
    expect(el.querySelector('[data-testid=img-replace]')).toBeNull();
  });

  it('a text line shows its words ABOVE its pictures, which carry no captions', () => {
    const boat = 'users/me/a-boat-1a2b3c.png';
    const fox = 'users/me/a-fox-4d5e6f.png';
    const { el } = renderMessage({
      id: 'msg-7',
      role: 'user',
      kind: 'text',
      userId: 'u1',
      text: 'look at these',
      images: [boat, fox],
      pictures: {
        [boat]: { description: 'a red boat', generation: { prompt: 'a red boat at dusk', source: 'manual' } },
        [fox]: { description: 'a fox in the snow' },
      },
      timestamp: 4,
    });

    // the words first, then the pictures — the order of the DOM is the layout
    expect(el.querySelector('.msg-text')?.textContent).toContain('look at these');
    const pictures = [...el.querySelectorAll('[data-testid=line-picture]')];
    expect(pictures).toHaveLength(2);
    expect(pictures[0].querySelector('img')?.getAttribute('src')).toBe(mediaUrl(boat));
    expect(pictures[1].querySelector('img')?.getAttribute('src')).toBe(mediaUrl(fox));
    expect(pictures[0].querySelector('[data-testid=card-caption]')).toBeNull();
    expect(pictures[1].querySelector('[data-testid=card-caption]')).toBeNull();
    // each picture still says what it shows — in its alt text, not on screen
    expect(pictures[0].querySelector('img')?.getAttribute('alt')).toBe('a red boat');
    expect(pictures[1].querySelector('img')?.getAttribute('alt')).toBe('a fox in the snow');
    // only the picture with a prompt can be redrawn, and each picture of a line
    // carries its own ✎: the editor edits one picture, not the whole line
    expect(pictures[0].querySelector('[data-testid=img-regenerate]')).toBeTruthy();
    expect(pictures[1].querySelector('[data-testid=img-regenerate]')).toBeNull();
    expect(pictures.map((p) => p.querySelectorAll('[data-testid=picture-edit]').length)).toEqual([1, 1]);
    // a line is not a card, so it is never labelled as one
    expect(el.querySelector('[data-testid=image-card]')).toBeNull();
    expect(el.querySelector('[data-testid=msg-sender]')?.textContent).not.toBe('A picture');
  });

  it('the ✎ of one picture of a line opens the editor for THAT picture', () => {
    const imageStore = TestBed.inject(ImageStore);
    const boat = 'users/me/a-boat-1a2b3c.png';
    const fox = 'users/me/a-fox-4d5e6f.png';
    const { el } = renderMessage({
      id: 'msg-8',
      role: 'assistant',
      kind: 'text',
      characterId: 'c1',
      text: 'here you are',
      images: [boat, fox],
      timestamp: 4,
    });
    const edits = [...el.querySelectorAll('[data-testid=picture-edit]')] as HTMLButtonElement[];
    edits[1].click();
    expect(imageStore.pictureEdit()).toEqual({ kind: 'message', messageId: 'msg-8', image: fox });
  });

  it('a line that was nothing but picture markers saves no empty words', () => {
    const { el } = renderMessage({
      id: 'msg-9',
      role: 'assistant',
      kind: 'text',
      characterId: 'c1',
      text: '',
      images: ['characters/alice/at-the-harbour-1a2b3c.png'],
      pictures: { 'characters/alice/at-the-harbour-1a2b3c.png': { description: 'Alice at the harbour' } },
      timestamp: 5,
    });
    // an empty bubble in front of a picture would be the only thing on screen
    expect(el.querySelector('.msg-text')).toBeNull();
    expect(el.querySelector('[data-testid=line-picture] img')).toBeTruthy();
    expect(el.querySelector('[data-testid=card-caption]')).toBeNull();
  });

  it('the ✎ of a card opens the picture editor for that card', () => {
    const imageStore = TestBed.inject(ImageStore);
    const { el } = renderMessage({
      id: 'card-6',
      role: 'user',
      kind: 'image',
      userId: 'u1',
      text: 'a red boat on a calm lake',
      images: [cardImage],
      pictures: { [cardImage]: { description: 'a red boat on a calm lake', generation: { prompt: 'a red boat', source: 'manual' } } },
      timestamp: 3,
    });
    (el.querySelector('[data-testid=msg-edit]') as HTMLButtonElement).click();
    expect(imageStore.pictureEdit()).toEqual({ kind: 'message', messageId: 'card-6', image: cardImage });
  });

  it('the ✎ of a text message still starts the inline edit', () => {
    const chatStore = TestBed.inject(ChatStore);
    const imageStore = TestBed.inject(ImageStore);
    const { el } = renderMessage({
      id: 'msg-2',
      role: 'user',
      kind: 'text',
      userId: 'u1',
      text: 'just words',
      images: [],
      timestamp: 3,
    });
    (el.querySelector('[data-testid=msg-edit]') as HTMLButtonElement).click();
    expect(chatStore.editTargetId()).toBe('msg-2');
    expect(imageStore.pictureEdit()).toBeNull();
  });

  it('a picture somebody brought has no prompt, so it offers no redraw', () => {
    const photo = 'chats/chat-1/my-photo-1a2b3c.jpg';
    const { el } = renderMessage({
      id: 'card-2',
      role: 'user',
      kind: 'image',
      userId: 'u1',
      text: 'my own photo',
      images: [photo],
      pictures: { [photo]: { description: 'my own photo', generation: { source: 'upload' } } },
      timestamp: 3,
    });
    // Nothing is printed under a picture at all, so what a file without a prompt
    // loses is the redraw — there is nothing stored to draw from.
    expect(el.querySelector('[data-testid=img-regenerate]')).toBeNull();
    expect(el.querySelector('[data-testid=img-edit-prompt]')).toBeNull();
    expect(el.querySelector('[data-testid=img-replace]')).toBeNull();
  });

  it('a pending auto picture says it is being planned and drawn, and can be cancelled', () => {
    const { el } = renderMessage({
      id: 'card-3',
      role: 'user',
      kind: 'image',
      userId: 'u1',
      text: '',
      images: [cardImage],
      pictures: { [cardImage]: { generation: { source: 'auto', model: 'm1' } } },
      imageStatus: { [cardImage]: 'pending' as const },
      timestamp: 3,
    });
    expect(el.querySelector('[data-testid=img-pending]')).toBeTruthy();
    expect(el.querySelector('.img-placeholder-label')?.textContent).toContain('Planning and drawing');
    expect(el.querySelector('[data-testid=img-cancel]')).toBeTruthy();
    // nothing is agreed about the picture yet — and nothing is printed about it
    // either: the placeholder is the whole line
    expect(el.querySelectorAll('.card-caption, .card-prompt, .card-refs')).toHaveLength(0);
  });

  it('a manual pending picture is just "generating", and a failed one offers a redraw', () => {
    const pending = renderMessage({
      id: 'card-4',
      role: 'user',
      kind: 'image',
      userId: 'u1',
      text: '',
      images: [cardImage],
      pictures: { [cardImage]: { generation: { prompt: 'a red fox', source: 'manual' } } },
      imageStatus: { [cardImage]: 'pending' as const },
      timestamp: 3,
    });
    expect(pending.el.querySelector('.img-placeholder-label')?.textContent).toContain('Generating');
    expect(pending.el.querySelector('.img-placeholder-label')?.textContent).not.toContain('Planning');

    const failed = renderMessage({
      id: 'card-5',
      role: 'user',
      kind: 'image',
      userId: 'u1',
      text: '',
      images: [cardImage],
      pictures: { [cardImage]: { generation: { prompt: 'a red fox', source: 'manual' } } },
      imageStatus: { [cardImage]: 'failed' as const },
      imageErrors: { [cardImage]: 'GPU exploded' },
      timestamp: 3,
    });
    expect(failed.el.querySelector('[data-testid=img-broken]')).toBeTruthy();
    expect(failed.el.querySelector('[data-testid=img-regen]')).toBeTruthy();
    expect(failed.el.querySelector('.img-error-text')?.textContent).toBe('GPU exploded');
  });

  it('a text message without pictures is still a plain bubble', () => {
    const { el } = renderMessage({
      id: 'msg-1',
      role: 'assistant',
      kind: 'text',
      characterId: 'c1',
      text: 'just words',
      images: [],
      timestamp: 1,
    });
    expect(el.querySelector('[data-testid=image-card]')).toBeNull();
    expect(el.querySelector('[data-testid=line-picture]')).toBeNull();
    expect(el.querySelector('.msg-text')?.textContent).toContain('just words');
  });
});

describe('PictureDialog — the picture editor', () => {
  const mediaUrl = (id: string) => `http://localhost:3000/api/media?path=${encodeURIComponent(id)}`;
  const cardImage = 'chat-1/a-red-fox-1a2b3c.png';
  const otherImage = 'characters/alice/photo1.jpg';

  type Patched = { chatId: string; messageId: string; image: string; patch: Record<string, unknown> };
  let patched: Patched[];
  let replaced: Array<{ chatId: string; messageId: string; image: string; data: string }>;
  let described: Array<{ chatId: string; image?: string; data?: string }>;
  let tuned: Array<{ chatId: string; prompt: string }>;
  let planned: Array<{ chatId: string; description: string; messageId?: string }>;
  let fromChat: Array<{ chatId: string; messageId?: string }>;
  let imported: Array<{ chatId: string; data: string; name?: string }>;
  let chat: Chat;

  // A line whose one picture is the editor's target. The words the dialog edits
  // are the PICTURE's row (`facts`), not the line's — a line can show several
  // pictures and each of them says something different.
  function card(facts: PictureFacts = {}, over: Partial<ChatMessage> = {}): ChatMessage {
    const description = facts.description ?? 'a fox in the snow';
    const generation = facts.generation ?? { prompt: 'a red fox', source: 'manual' as const };
    return {
      id: 'card-1',
      role: 'user',
      kind: 'image',
      userId: 'u1',
      text: description,
      images: [cardImage],
      pictures: {
        [cardImage]: { description, generation },
      },
      timestamp: 2,
      ...over,
    };
  }

  function fakeApiForPicture() {
    return {
      mediaUrl,
      // The one catalog: ids with their row (the browser and the card editor read
      // the same list).
      listPictures: () =>
        Promise.resolve({
          pictures: [
            { id: cardImage, description: 'a fox in the snow', exists: true },
            { id: otherImage, exists: true },
          ],
        }),
      describePictureFromChat: (chatId: string, messageId?: string) => {
        fromChat.push({ chatId, messageId });
        return Promise.resolve({ description: 'an idea the model took from the dialogue' });
      },
      composePromptFromDescription: (chatId: string, description: string, messageId?: string) => {
        planned.push({ chatId, description, messageId });
        return Promise.resolve({
          prompt: 'a planned prompt',
          // the plan names these pictures in order, so they belong to the prompt
          refs: ['chat-1/the-fox-face-9f8e7d.png'],
          name: 'a fox at the shore',
          // the shape the plan chose for the picture
          orientation: 'portrait',
        });
      },
      tunePicturePrompt: (chatId: string, prompt: string) => {
        tuned.push({ chatId, prompt });
        return Promise.resolve({ prompt: 'a tuned english prompt' });
      },
      describePicture: (chatId: string, body: { image?: string; data?: string }) => {
        described.push({ chatId, ...body });
        return Promise.resolve({ description: 'a picture the model saw' });
      },
      patchPicture: (
        chatId: string,
        messageId: string,
        image: string,
        patch: Record<string, unknown>,
      ) => {
        patched.push({ chatId, messageId, image, patch });
        return Promise.resolve({ chat });
      },
      replaceImage: (chatId: string, messageId: string, image: string, data: string) => {
        replaced.push({ chatId, messageId, image, data });
        return Promise.resolve({ chat });
      },
      // A reference file of the disk becomes a picture of the conversation
      // first — the server answers with the id the prompt can name.
      importPicture: (chatId: string, data: string, name?: string) => {
        imported.push({ chatId, data, name });
        return Promise.resolve({ id: 'chat-1/a-face-on-disk-0a1b2c.png' });
      },
      getConfig: () => Promise.resolve({ llmModels: {} }),
      imageStatus: () => Promise.resolve({ available: false }),
      getCharacters: () => Promise.resolve([]),
      getUsers: () => Promise.resolve([]),
      getChats: () => Promise.resolve([]),
    };
  }

  async function render(
    message: ChatMessage,
    image?: string,
  ): Promise<{ fixture: ComponentFixture<PictureDialog>; el: HTMLElement }> {
    chat = {
      id: 'chat-1',
      createdAt: 0,
      characterIds: ['c1'],
      userId: 'u1',
      messages: [message],
    };
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [PictureDialog],
      providers: [{ provide: ApiService, useValue: fakeApiForPicture() }],
    }).compileComponents();
    TestBed.inject(ChatStore).chat.set(chat);
    TestBed.inject(ImageStore).openPictureEdit(message.id, image ?? message.images[0]);
    const fixture = TestBed.createComponent(PictureDialog);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  const tick = () => new Promise((r) => setTimeout(r, 0));

  beforeEach(() => {
    patched = [];
    replaced = [];
    described = [];
    tuned = [];
    planned = [];
    fromChat = [];
    imported = [];
  });

  it('a generated card opens in "generated" with its prompt and description, and Save keeps it generated', async () => {
    const { el } = await render(card());
    expect((el.querySelector('[data-testid=picture-kind-generated]') as HTMLInputElement).checked).toBe(true);
    const prompt = el.querySelector('[data-testid=picture-prompt]') as HTMLTextAreaElement;
    expect(prompt.value).toBe('a red fox');
    expect((el.querySelector('[data-testid=picture-description]') as HTMLTextAreaElement).value).toBe(
      'a fox in the snow',
    );
    // the "from a file" pick is not part of this form
    expect(el.querySelector('[data-testid=picture-id]')).toBeNull();

    (el.querySelector('[data-testid=picture-save]') as HTMLButtonElement).click();
    await tick();

    expect(patched).toEqual([
      {
        chatId: 'chat-1',
        messageId: 'card-1',
        image: cardImage,
        patch: {
          description: 'a fox in the snow',
          kind: 'generated',
          prompt: 'a red fox',
          orientation: 'square',
        },
      },
    ]);
    // the dialog closes itself after a successful save
    expect(TestBed.inject(ImageStore).pictureEdit()).toBeNull();
  });

  it('the description field comes before the prompt: the idea, then what draws it', async () => {
    const { el } = await render(card());
    const order = [...el.querySelectorAll('[data-testid=picture-description], [data-testid=picture-prompt]')];
    expect(order.map((n) => n.getAttribute('data-testid'))).toEqual(['picture-description', 'picture-prompt']);
  });

  it('"From the chat" writes the IDEA of the picture, not its prompt', async () => {
    const { el } = await render(card());
    (el.querySelector('[data-testid=picture-description-from-chat]') as HTMLButtonElement).click();
    await tick();
    await tick();
    expect(fromChat).toEqual([{ chatId: 'chat-1', messageId: 'card-1' }]);
    expect((el.querySelector('[data-testid=picture-description]') as HTMLTextAreaElement).value).toBe(
      'an idea the model took from the dialogue',
    );
    // the generator's prompt is a different thing and a different call — the
    // dialogue does not become it directly
    expect(planned).toEqual([]);
    expect((el.querySelector('[data-testid=picture-prompt]') as HTMLTextAreaElement).value).toBe('a red fox');
  });

  it('"Prompt and references" turns the description into the prompt it draws from', async () => {
    const { el } = await render(card());
    (el.querySelector('[data-testid=picture-prompt-from-description]') as HTMLButtonElement).click();
    await tick();
    await tick();
    // the sentence the field holds is the input of the call, as the user wrote it
    expect(planned).toEqual([{ chatId: 'chat-1', description: 'a fox in the snow', messageId: 'card-1' }]);
    expect((el.querySelector('[data-testid=picture-prompt]') as HTMLTextAreaElement).value).toBe(
      'a planned prompt',
    );
    // the shape the plan chose fills the orientation pick, ready to be corrected
    expect((el.querySelector('[data-testid=picture-orientation]') as HTMLSelectElement).value).toBe('portrait');
    // the idea stays what it was — the user may still correct it
    expect((el.querySelector('[data-testid=picture-description]') as HTMLTextAreaElement).value).toBe(
      'a fox in the snow',
    );

    (el.querySelector('[data-testid=picture-prompt-english]') as HTMLButtonElement).click();
    await tick();
    await tick();
    expect(tuned).toEqual([{ chatId: 'chat-1', prompt: 'a planned prompt' }]);
    expect((el.querySelector('[data-testid=picture-prompt]') as HTMLTextAreaElement).value).toBe(
      'a tuned english prompt',
    );
  });

  it('there is nothing to turn into a prompt while the description is empty', async () => {
    const { el } = await render(card({ description: '' }));
    expect((el.querySelector('[data-testid=picture-prompt-from-description]') as HTMLButtonElement).disabled).toBe(
      true,
    );
    (el.querySelector('[data-testid=picture-prompt-from-description]') as HTMLButtonElement).click();
    await tick();
    expect(planned).toEqual([]);
  });

  it('"Describe the picture" asks the model about the card picture', async () => {
    const { el } = await render(card());
    (el.querySelector('[data-testid=picture-describe]') as HTMLButtonElement).click();
    await tick();
    await tick();
    expect(described).toEqual([{ chatId: 'chat-1', image: cardImage }]);
    expect((el.querySelector('[data-testid=picture-description]') as HTMLTextAreaElement).value).toBe(
      'a picture the model saw',
    );
  });

  it('"Prompt and references" also hands over the pictures its prompt names, and Save keeps them with it', async () => {
    const face = 'chat-1/the-fox-face-9f8e7d.png';
    const { fixture, el } = await render(card());
    (el.querySelector('[data-testid=picture-prompt-from-description]') as HTMLButtonElement).click();
    await tick();
    await tick();
    fixture.detectChanges();

    // the reference set the prompt speaks about is shown under it
    const thumbs = [...el.querySelectorAll('.ref-thumb')] as HTMLImageElement[];
    expect(thumbs.map((t) => t.getAttribute('src'))).toEqual([mediaUrl(face)]);

    (el.querySelector('[data-testid=picture-save]') as HTMLButtonElement).click();
    await tick();

    // a redraw reads the prompt AND the pictures it names — one without the
    // other would draw something else
    expect(patched).toEqual([
      {
        chatId: 'chat-1',
        messageId: 'card-1',
        image: cardImage,
        patch: {
          description: 'a fox in the snow',
          kind: 'generated',
          prompt: 'a planned prompt',
          refs: [face],
          // the shape the plan chose travels with the prompt it was made for
          orientation: 'portrait',
        },
      },
    ]);
  });

  // The planner is not the only one allowed to write the reference set: the
  // dialog takes a picture out of it and puts another in — one the app already
  // owns, or a file of the disk, which the server files first because a prompt
  // can only name a picture that has an id.
  it('the reference set is edited here: a chip goes out, a file of the disk puts one in', async () => {
    const { fixture, el } = await render(
      card({ generation: { prompt: 'a red fox', source: 'manual', refs: [otherImage] } }),
    );
    fixture.detectChanges();
    expect(el.querySelectorAll('.refs .ref')).toHaveLength(1);

    // Out of the set. The file is not this dialog's to delete, and every other
    // picture that names it keeps naming it.
    (el.querySelector('[data-testid=picture-ref-remove]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelectorAll('.refs .ref')).toHaveLength(0);
    expect(el.querySelector('.refs-none')).not.toBeNull();

    // In, from disk: the bytes are filed first and the id they came back with
    // joins the set. There is no pick of the pictures the folder already holds —
    // a reference is a file the user chooses, and the disk is where his files are.
    const input = el.querySelector('[data-testid=picture-ref-file]') as HTMLInputElement;
    expect(el.querySelector('[data-testid=picture-ref-add]')).toBeNull();
    const file = new File([new Uint8Array([1, 2, 3])], 'face.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change'));
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 10));
      fixture.detectChanges();
      if (el.querySelectorAll('.refs .ref').length === 1) break;
    }
    expect(el.querySelectorAll('.refs .ref')).toHaveLength(1);
    expect(imported).toHaveLength(1);
    expect(imported[0].chatId).toBe('chat-1');
    expect(imported[0].name).toBe('face.png');
    expect(imported[0].data.startsWith('data:image/png')).toBe(true);

    (el.querySelector('[data-testid=picture-save]') as HTMLButtonElement).click();
    await tick();
    // the edited set travels with the prompt it belongs to
    expect(patched[0]?.patch['refs']).toEqual(['chat-1/a-face-on-disk-0a1b2c.png']);
  });

  it('the dialog offers no "who is on this picture" control — the picture says it itself', async () => {
    const { fixture, el } = await render(card({ description: 'Alice holds a red fox in the snow' }));
    fixture.detectChanges();
    // Who a picture shows reads off the picture itself — whose folder it lives
    // in and what its description says — so the editor offers no chips for it
    // and Save has nothing to say about it.
    expect(el.querySelectorAll('[data-testid=picture-depicts]')).toHaveLength(0);

    (el.querySelector('[data-testid=picture-save]') as HTMLButtonElement).click();
    await tick();
    expect(patched[0]?.patch).not.toHaveProperty('depicts');
  });

  it('a picture nobody touched is saved without touching its references', async () => {
    const { fixture, el } = await render(card({ generation: { prompt: 'a red fox', source: 'auto', refs: [otherImage] } }));
    fixture.detectChanges();
    (el.querySelector('[data-testid=picture-save]') as HTMLButtonElement).click();
    await tick();

    // only what the dialog actually shows: the description and the prompt
    expect(patched[0]?.patch).toEqual({
      description: 'a fox in the snow',
      kind: 'generated',
      prompt: 'a red fox',
      orientation: 'square',
    });
  });

  it('a picture somebody brought opens in "from a file": no prompt, no catalog pick, only the disk', async () => {
    const { el } = await render(card({ generation: { source: 'upload' }, description: 'my photo' }));
    expect((el.querySelector('[data-testid=picture-kind-file]') as HTMLInputElement).checked).toBe(true);
    expect(el.querySelector('[data-testid=picture-prompt]')).toBeNull();
    // the picture of the data folder is not picked from a list: a file the user
    // hands this card comes from his disk
    expect(el.querySelector('[data-testid=picture-id]')).toBeNull();
    expect(el.querySelector('[data-testid=picture-file]')).not.toBeNull();
    // and the dialog says where the picture lives, whatever screen it came from
    expect((el.querySelector('[data-testid=picture-id-input]') as HTMLInputElement).value).toBe(cardImage);

    (el.querySelector('[data-testid=picture-save]') as HTMLButtonElement).click();
    await tick();

    expect(patched).toEqual([
      {
        chatId: 'chat-1',
        messageId: 'card-1',
        image: cardImage,
        patch: { description: 'my photo', kind: 'file' },
      },
    ]);
  });

  it('a file picked from disk is previewed, saved and then given the description', async () => {
    const { fixture, el } = await render(card({ generation: { source: 'upload' }, description: 'my photo' }));
    const input = el.querySelector('[data-testid=picture-file]') as HTMLInputElement;
    const file = new File([new Uint8Array([1, 2, 3])], 'cat.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change'));
    // the file is read asynchronously (FileReader) — wait for the preview
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 10));
      fixture.detectChanges();
      const src = (el.querySelector('.preview img') as HTMLImageElement).getAttribute('src') ?? '';
      if (src.startsWith('data:image/png')) break;
    }

    const preview = el.querySelector('.preview img') as HTMLImageElement;
    expect(preview.getAttribute('src')?.startsWith('data:image/png')).toBe(true);

    (el.querySelector('[data-testid=picture-save]') as HTMLButtonElement).click();
    await tick();
    await tick();

    expect(replaced).toHaveLength(1);
    expect(replaced[0].image).toBe(cardImage);
    expect(replaced[0].data.startsWith('data:image/png')).toBe(true);
    // the description lands on the swapped card
    expect(patched).toEqual([
      {
        chatId: 'chat-1',
        messageId: 'card-1',
        image: cardImage,
        patch: { description: 'my photo', kind: 'file' },
      },
    ]);
  });

  // A line can show several pictures and the dialog edits ONE of them, so the
  // request names the picture twice over: which of the line's pictures it is
  // (`image`) and which picture it should point at instead (`repointTo`).
  it('of a line with two pictures it edits the one that was opened', async () => {
    const boat = 'users/me/a-boat-9f8e7d.png';
    const message: ChatMessage = {
      id: 'msg-3',
      role: 'user',
      kind: 'text',
      userId: 'u1',
      text: 'look at these',
      images: [cardImage, boat],
      pictures: {
        [cardImage]: { description: 'a fox in the snow', generation: { prompt: 'a red fox', source: 'manual' } },
        [boat]: { description: 'a red boat', generation: { prompt: 'a red boat', source: 'manual' } },
      },
      timestamp: 2,
    };
    const { el } = await render(message, boat);
    expect((el.querySelector('[data-testid=picture-description]') as HTMLTextAreaElement).value).toBe('a red boat');
    (el.querySelector('[data-testid=picture-save]') as HTMLButtonElement).click();
    await tick();

    expect(patched).toEqual([
      {
        chatId: 'chat-1',
        messageId: 'msg-3',
        image: boat,
        patch: { description: 'a red boat', kind: 'generated', prompt: 'a red boat', orientation: 'square' },
      },
    ]);
  });
});

// The picture browser: every picture of the data folder in one GRID, grouped by
// the folder its id names, with a rule between the groups. The browser does not
// edit a picture itself any more — a tile opens the same dialog the ✎ of a chat
// line opens — so what lives here is the grid: what a tile says, how the tiles are
// grouped and ordered, and that a click hands the RIGHT picture to the editor.
describe('PictureLibrary — the picture grid', () => {
  // Real ids: a path relative to the data folder, so the group a tile falls into
  // is the folder that owns the picture.
  const boat = 'chats/chat-1/a-red-boat-1a2b3c.png';
  const anchor = 'characters/alice/photo1.jpg';
  const own = 'users/carol/self-portrait-1a2b3c.png';
  const lost = 'chats/chat-9/gone-1a2b3c.png';
  let listed: Picture[];

  function fakeApi(): any {
    return {
      mediaUrl: (id: string) => '/api/media?path=' + encodeURIComponent(id),
      listPictures: () => Promise.resolve({ pictures: listed }),
      getCharacters: () => Promise.resolve([]),
      getUsers: () => Promise.resolve([]),
      getChats: () => Promise.resolve([]),
    };
  }

  async function render(): Promise<{ fixture: ComponentFixture<PictureLibraryComponent>; el: HTMLElement }> {
    await TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [PictureLibraryComponent],
      providers: [{ provide: ApiService, useValue: fakeApi() }],
    });
    // The group heads name their owner, and the names come from the catalogs the
    // app already holds: a tile of characters/alice/ says "Alice", not "alice".
    const config = TestBed.inject(ConfigStore);
    config.characters.set([{ id: 'alice', name: 'Alice', description: '', avatar: null }]);
    config.users.set([{ id: 'carol', name: 'Carol', description: '', avatar: null }]);
    const summary: ChatSummary = {
      id: 'chat-1',
      name: 'Harbour',
      createdAt: 0,
      characterIds: [],
      userId: 'u1',
      messageCount: 0,
      lastMessageAt: 0,
    };
    TestBed.inject(ChatStore).chats.set([summary]);
    TestBed.inject(PictureLibraryStore).openLibrary();
    await new Promise((r) => setTimeout(r, 0));
    const fixture = TestBed.createComponent(PictureLibraryComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  const tick = () => new Promise((r) => setTimeout(r, 0));
  const tiles = (el: HTMLElement) => [...el.querySelectorAll('[data-testid=picture-row]')] as HTMLElement[];
  const tileOf = (el: HTMLElement, id: string) => tiles(el).find((t) => t.getAttribute('title') === id)!;
  const order = (el: HTMLElement) => tiles(el).map((t) => t.getAttribute('title'));

  beforeEach(() => {
    listed = [
      {
        id: boat,
        description: 'a red boat on a calm lake',
        prompt: 'a red boat at dusk',
        refs: [anchor],
        exists: true,
        modifiedAt: 300,
      },
      { id: anchor, exists: true, modifiedAt: 200 },
      { id: own, exists: true, modifiedAt: 100 },
      { id: lost, description: 'a picture with no file', exists: false },
    ];
  });

  it('shows every picture as a tile, and marks the one whose file is gone', async () => {
    const { el } = await render();
    expect(tiles(el)).toHaveLength(4);
    const tile = tileOf(el, boat);
    expect(tile.querySelector('.lib-id')!.textContent).toContain('a-red-boat-1a2b3c');
    // the words of a picture are NOT printed on a tile: the picture is its own
    // statement and the dialog opened by a click is where its caption and its
    // prompt are read — here they only pushed the id off the card
    expect(tile.textContent).not.toContain('a red boat on a calm lake');
    expect(tile.querySelector('.tile-desc')).toBeNull();
    // a record whose file is gone is shown as gone, not hidden: it is a picture
    // the user can still point at another file, or clear
    expect(tileOf(el, lost).classList.contains('gone')).toBe(true);
    expect(tileOf(el, lost).querySelector('.tile-gone')).not.toBeNull();
  });

  it('groups the tiles by the folder that owns them, each group with its own rule, name and folder', async () => {
    const { el } = await render();
    const heads = [...el.querySelectorAll('[data-testid=picture-group] .group-title')].map(
      (h) => h.textContent!.trim(),
    );
    // the folder inside an id is the app's only statement of whose a picture is,
    // so the grouping says exactly that — and a group carries the rule that
    // separates it from the one above
    expect(heads).toEqual(['Chat — Harbour', 'Character — Alice', 'Persona — Carol', 'Chat — chat-9']);
    expect(el.querySelectorAll('.group-rule').length).toBe(4);
    // the head names the FOLDER too: it is the prefix every id under it starts
    // with, so the group says where on disk it is and not only who owns it
    const keys = [...el.querySelectorAll('[data-testid=picture-group] .group-key')].map(
      (h) => h.textContent!.trim(),
    );
    expect(keys).toEqual(['chats/chat-1', 'characters/alice', 'users/carol', 'chats/chat-9']);
    // a folder nothing names any more keeps its path rather than an invented name
    expect(heads[3]).toBe('Chat — chat-9');
  });

  it('a tile opens the picture editor for THAT picture; "+ Add picture" opens it for a new one', async () => {
    const { fixture, el } = await render();
    const imageStore = TestBed.inject(ImageStore);
    expect(imageStore.pictureEdit()).toBeNull();

    tileOf(el, anchor).click();
    fixture.detectChanges();
    expect(imageStore.pictureEdit()).toEqual({ kind: 'library', id: anchor });

    (el.querySelector('[data-testid=picture-add]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(imageStore.pictureEdit()).toEqual({ kind: 'new' });
  });

  it('the tile shows the full id of the picture — the whole path it lives at', async () => {
    const { el } = await render();
    const idLine = tileOf(el, boat).querySelector('.lib-id')!.textContent!.trim();
    // the name inside its folder, not the path: the head above the group already
    // names the folder and every id under it starts with exactly that, and the
    // extension of a picture says nothing the thumbnail does not
    expect(idLine).toBe('a-red-boat-1a2b3c');
    expect(idLine).not.toContain('chats/');
    expect(idLine).not.toContain('.png');
    // the whole id is not lost — it is the tile's hover hint, which is what the
    // editor's ID field writes and what the filter matches
    expect(tileOf(el, boat).getAttribute('title')).toBe(boat);
    // and a name is never cut: a long one wraps, it is not ellipsized
    expect(idLine).not.toContain('…');
  });

  it('a record with a prompt and no file says nothing is drawn yet', async () => {
    listed = listed.map((p) => (p.id === lost ? { ...p, prompt: 'a lighthouse in a storm' } : p));
    const { el } = await render();
    // the difference matters: a lost picture and a picture waiting for its
    // generator look the same until you say which one it is
    expect(tileOf(el, lost).querySelector('.tile-gone')!.textContent).toContain('nothing drawn yet');
  });

  it('the filter narrows the grid by path and by description', async () => {
    const { el } = await render();
    const filter = el.querySelector('[data-testid=picture-filter]') as HTMLInputElement;
    filter.value = 'calm lake';
    filter.dispatchEvent(new Event('input'));
    await tick();
    expect(tiles(el)).toHaveLength(1);
    expect(tiles(el)[0].textContent).toContain('a-red-boat');

    filter.value = '';
    filter.dispatchEvent(new Event('input'));
    await tick();
    expect(tiles(el)).toHaveLength(4);
  });

  it('the filter is an AND over its words, each found in the id or the description', async () => {
    const { el } = await render();
    const filter = el.querySelector('[data-testid=picture-filter]') as HTMLInputElement;
    const show = (value: string) => {
      filter.value = value;
      filter.dispatchEvent(new Event('input'));
    };

    // one word of the id and one of the description of the SAME picture
    show('boat calm');
    await tick();
    expect(tiles(el)).toHaveLength(1);

    // a word of the path filters by folder: only the picture of chat-9 is left
    show('chat-9');
    await tick();
    expect(tiles(el)).toHaveLength(1);
    expect(tiles(el)[0].getAttribute('title')).toBe(lost);

    // words that belong to two different pictures match NOTHING — every word has
    // to be found on one picture, or a filter would answer "and" with an "or"
    show('calm gone');
    await tick();
    expect(tiles(el)).toHaveLength(0);
    expect(el.querySelector('[data-testid=picture-empty]')).not.toBeNull();
  });

  it('the order: newest first, or by the folder path and the file path', async () => {
    const { fixture, el } = await render();
    // by default the order the server sends: newest file first, an orphan last
    expect(order(el)).toEqual([boat, anchor, own, lost]);

    const sort = el.querySelector('[data-testid=picture-sort]') as HTMLSelectElement;
    sort.value = 'id';
    sort.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    // by ID the grid reads down the folders in alphabetical order and the tiles
    // inside one folder by their path — the grouping is what a group is, so this
    // mode orders the folders first
    expect(order(el)).toEqual([anchor, boat, lost, own]);

    sort.value = 'newest';
    sort.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(order(el)).toEqual([boat, anchor, own, lost]);
  });

  it('writes on the picture how often it is used — in a chat, and as a reference', async () => {
    // Both numbers are the server's (it counts the chat lines and the other rows'
    // refs on every read) — the grid only says the numbers it was given. They sit
    // on the corner of the picture itself, because the picture is what the eye
    // lands on and a badge under it is read after the picture is already judged.
    listed = listed.map((p) =>
      p.id === anchor
        ? { ...p, referencedBy: 2, shownIn: 3 }
        : p.id === boat
          ? { ...p, referencedBy: 1, shownIn: 1 }
          : p,
    );
    const { el } = await render();
    const boatCorner = tileOf(el, boat).querySelector('.tile-use')!;
    expect(boatCorner.querySelector('.use-refs')!.textContent).toContain('1 ref');
    expect(boatCorner.querySelector('.use-refs')!.textContent).not.toContain('refs');
    expect(boatCorner.querySelector('.use-shown')!.textContent).toContain('1 chat');
    expect(tileOf(el, anchor).querySelector('.use-refs')!.textContent).toContain('2 refs');
    expect(tileOf(el, anchor).querySelector('.use-shown')!.textContent).toContain('3 chats');
    // the corner is too small to say what it counts — the hover hint does
    expect(boatCorner.getAttribute('title')).toContain('shown in 1 chat line(s)');
    expect(boatCorner.getAttribute('title')).toContain('used as a reference by 1 other picture(s)');
    // a picture nobody uses carries no corner at all
    expect(tileOf(el, own).querySelector('.tile-use')).toBeNull();
  });

  it('says when the same bytes live at another path (a copy the user or a clone made)', async () => {
    const copy = 'chat-2/a-red-boat-4d5e6f.png';
    listed = listed.map((p) => (p.id === boat ? { ...p, sameAs: [copy] } : p));
    const { el } = await render();
    // the copies are a corner chip like the other counts — the text under a tile
    // is its id and nothing else
    const badge = tileOf(el, boat).querySelector('.tile-use .use-copies')!;
    expect(badge.textContent!.trim()).toBe('1 copy');
    // the chip names the other file, so the user can decide which one to keep
    expect(badge.getAttribute('title')).toContain(copy);
    expect(tileOf(el, anchor).querySelector('.use-copies')).toBeNull();
  });
});

// The SAME editor dialog, opened for a picture of the data folder (a tile of the
// browser) and for a picture that does not exist yet (its "+ Add picture"). Only
// where the write goes is different — the images table rather than the chat; the
// fields, the kind pick, the ID with its Rename and the one Delete are the ones a
// picture of a line shows.
describe('PictureDialog — a picture of the data folder', () => {
  const boat = 'chat-1/a-red-boat-1a2b3c.png';
  const anchor = 'characters/alice/photo1.jpg';
  let listed: Picture[];
  let edited: { id: string; patch: Record<string, unknown> }[];
  let renamed: { id: string; newId: string }[];
  let created: Record<string, unknown>[];
  let regenerated: { id: string; prompt?: string }[];
  let deleted: string[];
  let replacedFile: { id: string; data: string }[];
  let renameFails: string | null;

  function fakeApi(): any {
    return {
      mediaUrl: (id: string) => '/api/media?path=' + encodeURIComponent(id),
      listPictures: () => Promise.resolve({ pictures: listed }),
      editPicture: (id: string, patch: Record<string, unknown>) => {
        edited.push({ id, patch });
        const row = listed.find((p) => p.id === id);
        const next = { ...(row ?? { id, exists: true }), ...patch };
        listed = listed.map((p) => (p.id === id ? next : p));
        return Promise.resolve({ picture: next });
      },
      createPicture: (body: Record<string, unknown>) => {
        created.push(body);
        const picture: Picture = {
          id: String(body['id']),
          exists: !!body['data'],
          description: body['description'] as string,
          prompt: body['prompt'] as string,
          refs: body['refs'] as string[],
        };
        listed = [...listed, picture];
        return Promise.resolve({ picture });
      },
      regeneratePicture: (id: string, prompt?: string) => {
        regenerated.push({ id, prompt });
        const row = listed.find((p) => p.id === id)!;
        return Promise.resolve({ picture: { ...row, generator: 'comfyui:8188/qwen' } });
      },
      renamePicture: (id: string, newId: string) => {
        renamed.push({ id, newId });
        if (renameFails) return Promise.reject(new Error(renameFails));
        const row = listed.find((p) => p.id === id)!;
        listed = listed.map((p) => (p.id === id ? { ...p, id: newId } : p));
        return Promise.resolve({ picture: { ...row, id: newId } });
      },
      // The one removal: the file and the record go together, so the tile leaves
      // the catalog entirely.
      deletePicture: (id: string) => {
        deleted.push(id);
        listed = listed.filter((p) => p.id !== id);
        return Promise.resolve({ deleted: id });
      },
      // "From a file" for a picture of the folder: new bytes at the SAME id.
      replacePictureFile: (id: string, data: string) => {
        replacedFile.push({ id, data });
        const row = listed.find((p) => p.id === id)!;
        const next = { ...row, exists: true };
        listed = listed.map((p) => (p.id === id ? next : p));
        return Promise.resolve({ picture: next });
      },
      getCharacters: () => Promise.resolve([]),
      getUsers: () => Promise.resolve([]),
      getChats: () => Promise.resolve([]),
    };
  }

  async function renderLibrary(id: string): Promise<HTMLElement> {
    await TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [PictureDialog],
      providers: [{ provide: ApiService, useValue: fakeApi() }],
    });
    TestBed.inject(PictureLibraryStore).pictures.set(listed);
    TestBed.inject(ImageStore).openLibraryPictureEdit(id);
    const fixture = TestBed.createComponent(PictureDialog);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  async function renderNew(): Promise<HTMLElement> {
    await TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [PictureDialog],
      providers: [{ provide: ApiService, useValue: fakeApi() }],
    });
    TestBed.inject(PictureLibraryStore).pictures.set(listed);
    TestBed.inject(ImageStore).openNewPictureEdit();
    const fixture = TestBed.createComponent(PictureDialog);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const tick = () => new Promise((r) => setTimeout(r, 0));

  beforeEach(() => {
    listed = [
      {
        id: boat,
        description: 'a red boat on a calm lake',
        prompt: 'a red boat at dusk',
        refs: [anchor],
        orientation: 'landscape',
        referencedBy: 2,
        exists: true,
      },
      { id: anchor, exists: true },
      { id: 'chat-9/gone-1a2b3c.png', description: 'a picture with no file', exists: false },
    ];
    edited = [];
    renamed = [];
    created = [];
    regenerated = [];
    deleted = [];
    replacedFile = [];
    renameFails = null;
  });

  it('opens with the row of the picture: its words, its shape, its path', async () => {
    const el = await renderLibrary(boat);
    expect((el.querySelector('[data-testid=picture-description]') as HTMLTextAreaElement).value).toBe(
      'a red boat on a calm lake',
    );
    expect((el.querySelector('[data-testid=picture-prompt]') as HTMLTextAreaElement).value).toBe('a red boat at dusk');
    expect((el.querySelector('[data-testid=picture-orientation]') as HTMLSelectElement).value).toBe('landscape');
    expect(el.querySelectorAll('[data-testid=picture-ref-remove]')).toHaveLength(1);
    expect((el.querySelector('[data-testid=picture-id-input]') as HTMLInputElement).value).toBe(boat);
    // the number the server counts on every read — what tells the user whether a
    // rename has followers, written on the corner of the picture it describes
    const usedBy = el.querySelector('[data-testid=picture-used-by]')!;
    expect(usedBy.textContent!.trim()).toBe('2 refs');
    expect(usedBy.getAttribute('title')).toContain('Used as a reference by 2 other picture(s)');
    // a picture no chat line shows carries no chats chip — the corner says nothing
    // when it has nothing to say
    expect(el.querySelector('[data-testid=picture-use-shown]')).toBeNull();
    // the SAME dialog a chat line opens: the kind is switchable here too, and a
    // picture is not picked from a list of the folder — a file comes from the disk
    expect((el.querySelector('[data-testid=picture-kind-generated]') as HTMLInputElement).checked).toBe(true);
    expect(el.querySelector('[data-testid=picture-id]')).toBeNull();
  });

  it('writes on the corner of the picture how often it is used — in a chat, and as a reference', async () => {
    listed = listed.map((p) => (p.id === boat ? { ...p, shownIn: 3 } : p));
    const el = await renderLibrary(boat);
    const corner = el.querySelector('.preview-use')!;
    // two chips, because "is it used" is two questions: a person looking at it in
    // a conversation, and the generator looking at it as another picture's face
    expect(corner.querySelector('[data-testid=picture-use-shown]')!.textContent!.trim()).toBe('3 chats');
    expect(corner.querySelector('[data-testid=picture-used-by]')!.textContent!.trim()).toBe('2 refs');
    expect(corner.querySelector('[data-testid=picture-use-shown]')!.getAttribute('title')).toContain(
      'Shown in 3 chat line(s)',
    );
  });

  it('keeps the explanation of a field in its tooltip, not in a paragraph under it', async () => {
    const el = await renderLibrary(boat);
    // the field is the hover target: its label and its textarea both carry the
    // rule, because the thing you look at to understand a field IS the field
    const description = el.querySelector('[data-testid=picture-description]')!.closest('label')!;
    expect(description.getAttribute('title')).toContain('Save is still the write');
    const prompt = el.querySelector('[data-testid=picture-prompt]')!.closest('label')!;
    expect(prompt.getAttribute('title')).toContain('<image1>');
    const refs = el.querySelector('[data-testid=picture-ref-remove]')!.closest('.field')!;
    expect(refs.getAttribute('title')).toContain('a redraw keeps the same faces');
    // and the paragraphs are really gone — the room they took belonged to the
    // picture and its fields
    const printed = [...el.querySelectorAll('.dialog-hint')].map((h) => h.textContent).join(' ');
    expect(printed).not.toContain('Save is still the write');
    expect(printed).not.toContain('the button under it');
  });

  it('Save writes the row of the picture — the kind and the shape with it', async () => {
    const el = await renderLibrary(boat);
    const description = el.querySelector('[data-testid=picture-description]') as HTMLTextAreaElement;
    description.value = 'corrected by hand';
    description.dispatchEvent(new Event('input'));
    (el.querySelector('[data-testid=picture-save]') as HTMLButtonElement).click();
    await tick();

    expect(edited).toEqual([
      {
        id: boat,
        patch: {
          description: 'corrected by hand',
          prompt: 'a red boat at dusk',
          refs: [anchor],
          orientation: 'landscape',
          kind: 'generated',
        },
      },
    ]);
    // the dialog stays open: the user may want to draw the picture next
    expect(TestBed.inject(ImageStore).pictureEdit()).toEqual({ kind: 'library', id: boat });
  });

  it('renaming is the ID field\'s own action and the dialog follows the new path', async () => {
    const el = await renderLibrary(boat);
    const rename = el.querySelector('[data-testid=picture-rename]') as HTMLButtonElement;
    expect(rename.disabled).toBe(true);

    const idInput = el.querySelector('[data-testid=picture-id-input]') as HTMLInputElement;
    idInput.value = 'chat-1/a-boat-at-sunset-9z8y7x.png';
    idInput.dispatchEvent(new Event('input'));
    await tick();
    expect((el.querySelector('[data-testid=picture-rename]') as HTMLButtonElement).disabled).toBe(false);

    (el.querySelector('[data-testid=picture-rename]') as HTMLButtonElement).click();
    await tick();
    await tick();

    expect(renamed).toEqual([{ id: boat, newId: 'chat-1/a-boat-at-sunset-9z8y7x.png' }]);
    // the dialog went on editing the same picture at its new path: the words it
    // holds are untouched, only the id moved
    expect(TestBed.inject(ImageStore).pictureEdit()).toEqual({
      kind: 'library',
      id: 'chat-1/a-boat-at-sunset-9z8y7x.png',
    });
    expect((el.querySelector('[data-testid=picture-id-input]') as HTMLInputElement).value).toBe(
      'chat-1/a-boat-at-sunset-9z8y7x.png',
    );
    expect((el.querySelector('[data-testid=picture-description]') as HTMLTextAreaElement).value).toBe(
      'a red boat on a calm lake',
    );
  });

  it('a refused name lands in the error banner and keeps the picture where it was', async () => {
    renameFails = 'There is already a file at "chat-1/x.png"';
    const el = await renderLibrary(boat);
    const idInput = el.querySelector('[data-testid=picture-id-input]') as HTMLInputElement;
    idInput.value = 'chat-1/x.png';
    idInput.dispatchEvent(new Event('input'));
    await tick();
    (el.querySelector('[data-testid=picture-rename]') as HTMLButtonElement).click();
    await tick();

    expect(TestBed.inject(UiStore).error()).toContain('already a file');
    expect(TestBed.inject(ImageStore).pictureEdit()).toEqual({ kind: 'library', id: boat });
  });

  it('"Regenerate" runs the prompt the dialog holds through the generator', async () => {
    const el = await renderLibrary(boat);
    const prompt = el.querySelector('[data-testid=picture-prompt]') as HTMLTextAreaElement;
    prompt.value = 'a blue fox';
    prompt.dispatchEvent(new Event('input'));
    (el.querySelector('[data-testid=picture-regenerate]') as HTMLButtonElement).click();
    await tick();

    // the words the user just wrote, not the ones the row still holds
    expect(regenerated).toEqual([{ id: boat, prompt: 'a blue fox' }]);
  });

  it('a picture with no prompt offers no draw, and says its kind is just a file', async () => {
    listed = listed.map((p) => (p.id === boat ? { ...p, prompt: undefined, refs: undefined } : p));
    const el = await renderLibrary(boat);
    expect(el.querySelector('[data-testid=picture-regenerate]')).toBeNull();
  });

  it('Delete takes the file and the record together — one button, no second half', async () => {
    const el = await renderLibrary(boat);
    const del = el.querySelector('[data-testid=picture-delete]') as HTMLButtonElement;
    // there is no other removal here: the user does not throw the pixels away
    // first and the words afterwards
    expect(el.querySelector('[data-testid=picture-delete-file]')).toBeNull();
    expect(el.querySelector('[data-testid=picture-forget]')).toBeNull();

    // armed by the first click, like every irreversible action here
    del.click();
    await tick();
    expect(deleted).toEqual([]);
    expect(del.classList.contains('armed')).toBe(true);

    del.click();
    await tick();
    await tick();

    expect(deleted).toEqual([boat]);
    expect(TestBed.inject(PictureLibraryStore).pictures().some((p) => p.id === boat)).toBe(false);
    // with the file and the record gone there is nothing left to edit
    expect(TestBed.inject(ImageStore).pictureEdit()).toBeNull();
  });

  it('the same button clears the record of a picture whose file is already gone', async () => {
    const lost = 'chat-9/gone-1a2b3c.png';
    const el = await renderLibrary(lost);
    const del = el.querySelector('[data-testid=picture-delete]') as HTMLButtonElement;

    del.click();
    await tick();
    expect(deleted).toEqual([]);
    expect(del.classList.contains('armed')).toBe(true);

    del.click();
    await tick();
    await tick();

    expect(deleted).toEqual([lost]);
    expect(TestBed.inject(ImageStore).pictureEdit()).toBeNull();
  });

  it('"From a file" hands a picture of the folder a file of the disk, at the same id', async () => {
    const el = await renderLibrary(boat);
    (el.querySelector('[data-testid=picture-kind-file]') as HTMLInputElement).click();
    await tick();
    const input = el.querySelector('[data-testid=picture-file]') as HTMLInputElement;
    const file = new File([new Uint8Array([1, 2, 3])], 'new-boat.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change'));
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 10));
      if (el.querySelector('[data-testid=picture-save]')) break;
    }
    (el.querySelector('[data-testid=picture-save]') as HTMLButtonElement).click();
    await tick();
    await tick();

    // the bytes went to the picture's own path, so nothing that names it follows
    expect(replacedFile).toHaveLength(1);
    expect(replacedFile[0].id).toBe(boat);
    expect(replacedFile[0].data.startsWith('data:image/png')).toBe(true);
    // and the row was told what the picture IS now
    expect(edited[0]).toMatchObject({ id: boat, patch: { kind: 'file' } });
  });

  it('"From a file" loses "From the chat" — a picture that is never drawn has no next picture to plan', async () => {
    const el = await renderLibrary(boat);
    expect(el.querySelector('[data-testid=picture-description-from-chat]')).not.toBeNull();
    expect(el.querySelector('[data-testid=picture-describe]')).not.toBeNull();

    (el.querySelector('[data-testid=picture-kind-file]') as HTMLInputElement).click();
    await tick();

    // "From the chat" answers what the NEXT picture of the conversation should
    // show — an idea for a prompt. A picture declared "just a file" has no prompt
    // and draws nothing, so the sentence would fill the caption with words that
    // lead nowhere.
    expect(el.querySelector('[data-testid=picture-description-from-chat]')).toBeNull();
    // The vision helper stays: it reads the bytes that are really there, and a
    // caption of a file is as useful as one of a drawing.
    expect(el.querySelector('[data-testid=picture-describe]')).not.toBeNull();
  });

  it('"+ Add picture" creates the picture at the path it was given and goes on editing it', async () => {
    const el = await renderNew();
    // a new picture has no path yet, so it cannot be drawn and cannot be renamed
    expect(el.querySelector('[data-testid=picture-regenerate]')).toBeNull();
    expect(el.querySelector('[data-testid=picture-rename]')).toBeNull();
    expect((el.querySelector('[data-testid=picture-id-input]') as HTMLInputElement).value).toBe('');

    const idInput = el.querySelector('[data-testid=picture-id-input]') as HTMLInputElement;
    idInput.value = 'characters/alice/a-harbour-1a2b3c.png';
    idInput.dispatchEvent(new Event('input'));
    const desc = el.querySelector('[data-testid=picture-description]') as HTMLTextAreaElement;
    desc.value = 'a harbour at dusk';
    desc.dispatchEvent(new Event('input'));
    const prompt = el.querySelector('[data-testid=picture-prompt]') as HTMLTextAreaElement;
    prompt.value = 'a harbour at dusk, low sun';
    prompt.dispatchEvent(new Event('input'));
    (el.querySelector('[data-testid=picture-save]') as HTMLButtonElement).click();
    await tick();
    await tick();

    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      id: 'characters/alice/a-harbour-1a2b3c.png',
      description: 'a harbour at dusk',
      prompt: 'a harbour at dusk, low sun',
    });
    // the dialog did not close: it is now the editor of the picture it made, so
    // "Create, then draw it" is one continuous action
    expect(TestBed.inject(ImageStore).pictureEdit()).toEqual({
      kind: 'library',
      id: 'characters/alice/a-harbour-1a2b3c.png',
    });
    expect(el.querySelector('[data-testid=picture-rename]')).not.toBeNull();
    expect(el.querySelector('[data-testid=picture-regenerate]')).not.toBeNull();
  });

  it('a new picture without a path says so instead of asking the server', async () => {
    const el = await renderNew();
    (el.querySelector('[data-testid=picture-save]') as HTMLButtonElement).click();
    await tick();
    expect(created).toEqual([]);
    expect(TestBed.inject(UiStore).error()).toContain('where the picture should live');
  });
});

// Toggling a character out of a chat is a reply-queue decision: it must not
// touch the history it already wrote.
describe('MessageRow — an author that is no longer a participant', () => {
  const alice: Character = { id: 'c1', name: 'Alice', description: '', avatar: null };
  const bob: Character = { id: 'c2', name: 'Bob', description: '', avatar: 'c2-av' };

  beforeEach(async () => {
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [MessageRow],
      providers: [
        {
          provide: ApiService,
          useValue: fakeApiForTurnButton({
            getCharacters: () => Promise.resolve([alice, bob]),
            mediaUrl: (id: string) => 'avatar-of-' + id,
          }),
        },
      ],
    }).compileComponents();
  });

  function renderAuthorLine(message: ChatMessage): HTMLElement {
    const chatStore = TestBed.inject(ChatStore);
    // Bob was switched out of the chat — Alice is its only participant.
    chatStore.chat.set({ ...turnChat([message]), characterIds: ['c1'] });
    TestBed.inject(ConfigStore).characters.set([alice, bob]);

    const fixture = TestBed.createComponent(MessageRow);
    fixture.componentRef.setInput('message', message);
    fixture.componentRef.setInput('isLast', false);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('keeps its name and avatar in the history', () => {
    const el = renderAuthorLine({ ...assistantLine, characterId: 'c2', text: 'a line of Bob' });
    expect(el.querySelector('[data-testid=msg-sender]')?.textContent).toBe('Bob');
    expect(el.querySelector('.avatar img')?.getAttribute('src')).toBe('avatar-of-c2-av');

    // the current participant is unaffected by the lookup change
    const aliceEl = renderAuthorLine({ ...assistantLine, text: 'a line of Alice' });
    expect(aliceEl.querySelector('[data-testid=msg-sender]')?.textContent).toBe('Alice');
    // no avatar file for Alice → the letter of her name, not 'M'
    expect(aliceEl.querySelector('.avatar img')).toBeNull();
    expect(aliceEl.querySelector('.avatar')?.textContent?.trim()).toBe('A');
  });

  it('the participant list still drives who answers next (only the display is catalog-wide)', () => {
    const chatStore = TestBed.inject(ChatStore);
    chatStore.chat.set({ ...turnChat([assistantLine]), characterIds: ['c1'] });
    TestBed.inject(ConfigStore).characters.set([alice, bob]);

    expect(chatStore.chatCharacters().map((c) => c.id)).toEqual(['c1']);
    expect(chatStore.characterOf('c2')?.name).toBe('Bob');
    expect(chatStore.characterNameOf('c2')).toBe('Bob');
    // a character that is gone from the catalog entirely has no name to show
    expect(chatStore.characterOf('gone')).toBeNull();
    expect(chatStore.characterNameOf('gone')).toBe('Model');
  });
});

// ---- the chat name (the header title) and cloning a chat ----

describe('chatTitleOf (helpers.ts)', () => {
  const created = new Date(2026, 7, 3, 12, 0).getTime();

  it('the name wins, the creation date is the default name', () => {
    expect(chatTitleOf({ name: 'Road trip', createdAt: created })).toBe('Road trip');
    expect(chatTitleOf({ createdAt: created })).toContain('03/08/2026');
    expect(chatTitleOf({ createdAt: created })).toContain('12:00');
  });

  it('a blank name is no name, and a row without a creation date falls back to its last message', () => {
    expect(chatTitleOf({ name: '   ', createdAt: created })).toContain('03/08/2026');
    expect(chatTitleOf({ createdAt: 0, lastMessageAt: created })).toContain('03/08/2026');
    expect(chatTitleOf({})).toBe('');
  });
});

describe('chatHintOf (helpers.ts)', () => {
  const characters: Character[] = [
    { id: 'c1', name: 'Alice', description: '' },
    { id: 'c2', name: 'Bob', description: '' },
  ];
  const users: User[] = [{ id: 'u1', name: 'Carol', description: '' }];
  const base: ChatSummary = {
    id: 'ch1',
    createdAt: 0,
    characterIds: ['c1'],
    userId: 'u1',
    messageCount: 3,
    lastMessageAt: 0,
  };

  it('the characters, the persona and the last message date', () => {
    const cs = { ...base, lastMessageAt: new Date(2026, 8, 28, 19, 46).getTime() };
    expect(chatHintOf(characters, users, cs)).toBe('Alice / Carol · 28/09/2026, 19:46');
    // several participants — the first + "+N", like the label did
    expect(chatHintOf(characters, users, { ...cs, characterIds: ['c1', 'c2'] })).toContain('Alice +1 / Carol');
  });

  it('an empty chat has no date to show', () => {
    expect(chatHintOf(characters, users, base)).toBe('Alice / Carol');
  });
});

describe('The chat title and cloning a chat', () => {
  let cloneCalls: string[];
  let patchBodies: Record<string, unknown>[];
  let renameCalls: Array<{ id: string; newId: string }>;
  // What the fake getChats answers with as the only row — the rename stub
  // moves it, so a test can see the list re-read under the new id.
  let listId: string;
  const copyChat: Chat = {
    ...turnChat([]),
    id: 'chat-2',
    name: 'Road trip (copy)',
    createdAt: CHAT_CREATED_AT + 1000,
  };

  beforeEach(async () => {
    cloneCalls = [];
    patchBodies = [];
    renameCalls = [];
    listId = 'chat-2';
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [TopBar, ChatSettingsDialog],
      providers: [
        {
          provide: ApiService,
          useValue: fakeApiForTurnButton({
            cloneChat: (id: string) => {
              cloneCalls.push(id);
              return Promise.resolve(copyChat);
            },
            patchChat: (id: string, patch: Record<string, unknown>) => {
              patchBodies.push(patch);
              return Promise.resolve({ ...turnChat([]), ...patch });
            },
            renameChat: (id: string, newId: string) => {
              renameCalls.push({ id, newId });
              listId = newId;
              return Promise.resolve({ id: newId, chat: { ...turnChat([]), id: newId } });
            },
            getChats: () =>
              Promise.resolve<ChatSummary[]>([
                { ...copyChat, id: listId, messageCount: 0, lastMessageAt: 0 },
              ]),
          }),
        },
      ],
    }).compileComponents();
  });

  function renderHeader(): { store: ChatStore; fixture: ComponentFixture<TopBar>; el: HTMLElement } {
    const store = TestBed.inject(ChatStore);
    store.chat.set(turnChat([]));
    const fixture = TestBed.createComponent(TopBar);
    fixture.detectChanges();
    return { store, fixture, el: fixture.nativeElement as HTMLElement };
  }

  it('the header shows the chat name, or the creation date while the chat has no name', () => {
    const { store, fixture, el } = renderHeader();
    const label = el.querySelector('[data-testid=chat-date]')!;
    expect(label.textContent).toContain('03/08/2026');
    expect(label.textContent).toContain('12:00');

    store.chat.set({ ...turnChat([]), name: 'Road trip' });
    fixture.detectChanges();
    expect(store.chatTitle()).toBe('Road trip');
    expect(label.textContent).toContain('Road trip');
  });

  it('the chat menu has the management items above "Switch to another chat" and Clone chat opens the copy', async () => {
    const { store, fixture, el } = renderHeader();
    (el.querySelector('[data-testid=chat-date]') as HTMLElement).click();
    fixture.detectChanges();
    const cloneBtn = el.querySelector('[data-testid=clone-chat]') as HTMLButtonElement;
    const deleteBtn = el.querySelector('[data-testid=delete-chat]') as HTMLButtonElement;
    expect(cloneBtn).toBeTruthy();
    expect(deleteBtn).toBeTruthy();
    const items = [...el.querySelectorAll('.dropdown [data-testid]')].map((n) =>
      n.getAttribute('data-testid'),
    );
    expect(items).toEqual([
      'new-chat',
      'chat-settings',
      'compress-context',
      'clone-chat',
      'delete-chat',
      'chat-switcher',
    ]);

    cloneBtn.click();
    await new Promise((r) => setTimeout(r, 0));

    expect(cloneCalls).toEqual(['chat-1']);
    expect(store.chat()?.id).toBe('chat-2');
    expect(store.chatTitle()).toBe('Road trip (copy)');
    // the list is re-read so the copy shows up in the chat menu
    expect(store.chats().map((c) => c.id)).toEqual(['chat-2']);
  });

  it('the settings dialog carries the name and saves it trimmed', async () => {
    const store = TestBed.inject(ChatStore);
    store.chat.set({ ...turnChat([]), name: 'Road trip' });
    const fixture = TestBed.createComponent(ChatSettingsDialog);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;

    const input = el.querySelector('[data-testid=chat-name-input]') as HTMLInputElement;
    expect(input.value).toBe('Road trip');
    // the placeholder shows the title an empty field stands for
    expect(input.getAttribute('placeholder')).toContain('03/08/2026');

    input.value = '  Evening at the harbour  ';
    input.dispatchEvent(new Event('input'));
    (el.querySelector('[data-testid=chat-settings-save]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));

    expect(patchBodies[0]).toMatchObject({ name: 'Evening at the harbour' });
    expect(store.chat()?.name).toBe('Evening at the harbour');
    expect(store.chatSettingsOpen()).toBe(false);
  });

  it('clearing the name in the dialog sends an empty name (the date titles the chat again)', async () => {
    const store = TestBed.inject(ChatStore);
    store.chat.set({ ...turnChat([]), name: 'Road trip' });
    const fixture = TestBed.createComponent(ChatSettingsDialog);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;

    const input = el.querySelector('[data-testid=chat-name-input]') as HTMLInputElement;
    input.value = '';
    input.dispatchEvent(new Event('input'));
    (el.querySelector('[data-testid=chat-settings-save]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));

    expect(patchBodies[0]).toMatchObject({ name: '' });
  });

  it('the picture style of the chat is carried and saved with it', async () => {
    const store = TestBed.inject(ChatStore);
    store.chat.set({ ...turnChat([]), stylePrompt: 'watercolour, soft edges' });
    const fixture = TestBed.createComponent(ChatSettingsDialog);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;

    const style = el.querySelector('[data-testid=chat-style-input]') as HTMLTextAreaElement;
    expect(style.value).toBe('watercolour, soft edges');
    style.value = 'photorealistic, 35mm, warm light';
    style.dispatchEvent(new Event('input'));
    (el.querySelector('[data-testid=chat-settings-save]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));

    expect(patchBodies[0]).toMatchObject({ stylePrompt: 'photorealistic, 35mm, warm light' });
  });

  it('the dialog carries the chat ID; Rename wakes only when the field says another name, and Save alone never renames', async () => {
    const store = TestBed.inject(ChatStore);
    store.chat.set(turnChat([]));
    const fixture = TestBed.createComponent(ChatSettingsDialog);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;

    const input = el.querySelector('[data-testid=chat-id-input]') as HTMLInputElement;
    const btn = el.querySelector('[data-testid=chat-rename]') as HTMLButtonElement;
    expect(input.value).toBe('chat-1');
    expect(btn.disabled).toBe(true);

    input.value = 'harbour-talk';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(btn.disabled).toBe(false);

    (el.querySelector('[data-testid=chat-settings-save]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));
    // the ID moves through the explicit Rename only — a Save keeps the folder
    expect(renameCalls).toEqual([]);
    expect(store.chat()?.id).toBe('chat-1');
  });

  it('renaming the chat ID re-opens the chat under the new id and re-reads the chat list', async () => {
    const store = TestBed.inject(ChatStore);
    store.chat.set(turnChat([]));
    const fixture = TestBed.createComponent(ChatSettingsDialog);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;

    const input = el.querySelector('[data-testid=chat-id-input]') as HTMLInputElement;
    input.value = 'harbour-talk';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    (el.querySelector('[data-testid=chat-rename]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));

    expect(renameCalls).toEqual([{ id: 'chat-1', newId: 'harbour-talk' }]);
    expect(store.chat()?.id).toBe('harbour-talk');
    // the dialog stays open on the new name, and the button sleeps again
    expect((el.querySelector('[data-testid=chat-id-input]') as HTMLInputElement).value).toBe(
      'harbour-talk',
    );
    expect((el.querySelector('[data-testid=chat-rename]') as HTMLButtonElement).disabled).toBe(true);
    // the chat list is re-read — its rows are keyed by the id
    expect(store.chats().map((c) => c.id)).toEqual(['harbour-talk']);
  });

});

describe('ChatSwitcherDialog — the chat list with its filter', () => {
  const characters: Character[] = [
    { id: 'c1', name: 'Alice', description: '' },
    { id: 'c2', name: 'Bob', description: '' },
  ];
  const users: User[] = [{ id: 'u1', name: 'Carol', description: '' }];
  const lastMessage = new Date(2026, 8, 28, 19, 46).getTime();
  const named: ChatSummary = {
    id: 'ch-named',
    name: 'Road trip',
    createdAt: CHAT_CREATED_AT,
    characterIds: ['c1', 'c2'],
    userId: 'u1',
    messageCount: 7,
    lastMessageAt: lastMessage,
  };
  const nameless: ChatSummary = { ...named, id: 'ch-nameless', name: undefined };

  beforeEach(async () => {
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [ChatSwitcherDialog],
      providers: [{ provide: ApiService, useValue: fakeApiForTurnButton() }],
    }).compileComponents();
    TestBed.inject(ConfigStore).characters.set(characters);
    TestBed.inject(ConfigStore).users.set(users);
    const store = TestBed.inject(ChatStore);
    store.chat.set({ ...turnChat([]), id: 'ch-nameless' });
    store.chats.set([named, nameless]);
  });

  it('the rows show the title and keep the characters, the persona and the last message date in the hint', () => {
    const fixture = TestBed.createComponent(ChatSwitcherDialog);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;

    const rows = [...el.querySelectorAll('[data-testid=chat-switcher-row]')] as HTMLButtonElement[];
    expect(rows).toHaveLength(2);
    // a named chat: its name on the row, the rest in the hint
    expect(rows[0].textContent).toContain('Road trip');
    expect(rows[0].textContent).not.toContain('Alice');
    expect(rows[0].textContent).toContain('7 messages');
    expect(rows[0].getAttribute('title')).toBe('Alice +1 / Carol · 28/09/2026, 19:46');
    // a nameless chat is titled by its creation date; the hint is the same
    expect(rows[1].textContent).toContain('03/08/2026');
    expect(rows[1].getAttribute('title')).toBe('Alice +1 / Carol · 28/09/2026, 19:46');
  });

  it('the open chat is highlighted with the "current" mark', () => {
    const fixture = TestBed.createComponent(ChatSwitcherDialog);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;

    const rows = [...el.querySelectorAll('[data-testid=chat-switcher-row]')] as HTMLButtonElement[];
    expect(rows[0].className).not.toContain('active');
    expect(rows[1].className).toContain('active');
    expect(rows[1].textContent).toContain('current');
  });

  it('the filter is an AND over its words, matched in the title and the id', () => {
    const fixture = TestBed.createComponent(ChatSwitcherDialog);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const input = el.querySelector('[data-testid=chat-switcher-filter]') as HTMLInputElement;

    const filter = (value: string): HTMLButtonElement[] => {
      input.value = value;
      input.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      return [...el.querySelectorAll('[data-testid=chat-switcher-row]')] as HTMLButtonElement[];
    };

    expect(filter('road')).toHaveLength(1);
    expect(filter('ROAD')).toHaveLength(1);
    // the id matches too (a nameless chat is found by its id)
    expect(filter('ch-nameless')).toHaveLength(1);
    // every word has to be found
    expect(filter('road nameless')).toHaveLength(0);
    expect(filter('nothing here')).toHaveLength(0);
    expect(el.querySelector('[data-testid=chat-switcher-empty]')).toBeTruthy();
    // clearing the filter brings the whole list back
    expect(filter('')).toHaveLength(2);
  });

  it('clicking the open chat only closes the dialog; clicking another one opens it', async () => {
    const store = TestBed.inject(ChatStore);
    const opened: string[] = [];
    const api = TestBed.inject(ApiService) as unknown as { getChat: (id: string) => Promise<Chat> };
    api.getChat = (id: string) => {
      opened.push(id);
      return Promise.resolve({ ...turnChat([]), id });
    };
    const fixture = TestBed.createComponent(ChatSwitcherDialog);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const rows = [...el.querySelectorAll('[data-testid=chat-switcher-row]')] as HTMLButtonElement[];

    rows[1].click(); // the open chat: no fetch, the dialog just closes
    expect(opened).toEqual([]);
    expect(store.chatSwitcherOpen()).toBe(false);

    store.chatSwitcherOpen.set(true);
    rows[0].click();
    expect(opened).toEqual(['ch-named']);
    expect(store.chatSwitcherOpen()).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(store.chat()?.id).toBe('ch-named');
  });
});

describe('ChatStore — the global model picks', () => {
  // The models are settings of the whole app (like the image generators): the
  // header chips write them into the config, and a chat carries none.
  const blind = { id: 'b', baseUrl: 'http://x', contextSize: 100, supportsImages: false };
  const seer = { id: 's', baseUrl: 'http://x', contextSize: 100, supportsImages: true };
  const chat: Chat = {
    id: 'chat-1',
    createdAt: 0,
    characterIds: ['char-1'],
    userId: 'user-1',
    messages: [{ id: 'msg-1', role: 'user', text: 'hello', images: [], timestamp: 1 }],
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));

  async function setup(config: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
    const puts: Record<string, unknown>[] = [];
    const api = {
      getConfig: () =>
        Promise.resolve({
          listen: '127.0.0.1:3210',
          llmModels: { blind, seer },
          imageGenerators: [],
          ...config,
        }),
      putConfig: (cfg: Record<string, unknown>) => {
        puts.push(cfg);
        return Promise.resolve(cfg);
      },
      getChats: () => Promise.resolve([]),
      getCharacters: () => Promise.resolve([{ id: 'char-1', name: 'Alice', description: '' }]),
      getUsers: () => Promise.resolve([{ id: 'user-1', name: 'Me', description: '' }]),
      imageStatus: () => Promise.resolve({ available: false }),
      listPictures: () => Promise.resolve({ pictures: [] as Picture[] }),
      ...extra,
    };
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      providers: [{ provide: ApiService, useValue: api }],
    }).compileComponents();
    const configStore = TestBed.inject(ConfigStore);
    await configStore.loadAll();
    const store = TestBed.inject(ChatStore);
    store.chat.set(chat);
    return { store, api, puts };
  }

  it('names the chat model when it can see pictures', async () => {
    const { store } = await setup({ chatModel: 'seer' });
    expect(store.currentModel()?.name).toBe('seer');
    expect(store.visionModel()?.name).toBe('seer');
    expect(store.canDescribePictures()).toBe(true);
    expect(store.visionModelTitle()).toContain('seer');
  });

  it('falls back to the first model for the chat, and to the first that can see for pictures', async () => {
    const { store } = await setup();
    expect(store.currentModel()?.name).toBe('blind');
    expect(store.visionModel()?.name).toBe('seer');
    expect(store.canDescribePictures()).toBe(true);
  });

  it('honours the vision pick, and its hint says that model cannot see', async () => {
    const { store } = await setup({ chatModel: 'blind', visionModel: 'blind' });
    expect(store.visionModel()?.name).toBe('blind');
    expect(store.canDescribePictures()).toBe(false);
    expect(store.visionModelTitle()).toContain('cannot see pictures');
  });

  it('selectModel writes the global chat model', async () => {
    const { store, puts } = await setup();
    store.selectModel('seer');
    await tick();
    expect(puts[0]).toMatchObject({ chatModel: 'seer' });
    expect(store.currentModel()?.name).toBe('seer');
  });

  it('selectVisionModel writes the global pick (an empty name is the default)', async () => {
    const { store, puts } = await setup({ chatModel: 'blind' });
    store.selectVisionModel('seer');
    await tick();
    expect(puts[0]).toMatchObject({ visionModel: 'seer' });
    store.selectVisionModel('');
    await tick();
    // the field is removed, which is what makes the default rule apply
    expect(puts[1]).not.toHaveProperty('visionModel');
  });

  it('captions the attached picture of the line the user gave no words to', async () => {
    // The 📎 flow: one line of theirs carrying the picture, no caption for it.
    const picture = 'users/carol/a-photo-1a2b3c.png';
    const line: ChatMessage = {
      id: 'msg-2',
      role: 'user',
      kind: 'text',
      userId: 'user-1',
      text: 'look',
      images: [picture],
      timestamp: 2,
    };
    const captioned: Chat = {
      ...chat,
      messages: [...chat.messages, { ...line, pictures: { [picture]: { description: 'a red boat on a calm lake' } } }],
    };
    const captionCalls: string[] = [];
    const { store } = await setup(
      {},
      {
        postMessage: (_id: string, text: string) =>
          Promise.resolve({ chat: captioned, message: { ...line, text } }),
        captionPicture: (_chatId: string, messageId: string, image: string) => {
          captionCalls.push(`${messageId} ${image}`);
          return Promise.resolve({ chat: captioned });
        },
        nextReply: () => Promise.resolve({ chat: captioned, reply: null }),
      },
    );
    store.pendingImages.set(['data:image/png;base64,aGVsbG8=']);
    expect(store.send('look')).toBe(true);
    await tick();
    await tick();
    // the caption is asked for per PICTURE of the line, not per message
    expect(captionCalls).toEqual([`msg-2 ${picture}`]);
    expect(store.chat()?.messages[1].pictures?.[picture]?.description).toBe('a red boat on a calm lake');
  });

  it('does not ask for a caption a picture already has', async () => {
    // The bytes were already a picture of the data folder with a description, so
    // the server sent the line back with that caption on the picture — asking the
    // vision model again would only overwrite what the user wrote there.
    const picture = 'users/carol/a-photo-1a2b3c.png';
    const line: ChatMessage = {
      id: 'msg-2',
      role: 'user',
      kind: 'text',
      userId: 'user-1',
      text: 'look',
      images: [picture],
      pictures: { [picture]: { description: 'my own words about it' } },
      timestamp: 2,
    };
    const captionCalls: string[] = [];
    const { store } = await setup(
      {},
      {
        postMessage: () => Promise.resolve({ chat: { ...chat, messages: [...chat.messages, line] }, message: line }),
        captionPicture: (_chatId: string, messageId: string, image: string) => {
          captionCalls.push(`${messageId} ${image}`);
          return Promise.resolve({ chat });
        },
        nextReply: () => Promise.resolve({ chat, reply: null }),
      },
    );
    store.pendingImages.set(['data:image/png;base64,aGVsbG8=']);
    store.send('look');
    await tick();
    await tick();
    expect(captionCalls).toEqual([]);
  });

  it('does not caption anything when no model of the config can see', async () => {
    const picture = 'users/carol/a-photo-1a2b3c.png';
    const line: ChatMessage = {
      id: 'msg-2',
      role: 'user',
      kind: 'text',
      userId: 'user-1',
      text: 'look',
      images: [picture],
      timestamp: 2,
    };
    const captionCalls: string[] = [];
    const { store } = await setup(
      // nothing in the config can see
      { llmModels: { blind } },
      {
        postMessage: () => Promise.resolve({ chat: { ...chat, messages: [...chat.messages, line] }, message: line }),
        captionPicture: (_chatId: string, messageId: string, image: string) => {
          captionCalls.push(`${messageId} ${image}`);
          return Promise.resolve({ chat });
        },
        nextReply: () => Promise.resolve({ chat, reply: null }),
      },
    );
    store.pendingImages.set(['data:image/png;base64,aGVsbG8=']);
    store.send('look');
    await tick();
    await tick();
    expect(captionCalls).toEqual([]);
  });

  // The banner the 📎 used to raise ("The model "x" does not support images —
  // the photos will not be passed") judged by the chat model alone. A picture
  // still reaches the model through the vision model's caption or through the
  // row of a picture the user already owns, and neither silenced it.
  const hello = 'data:image/png;base64,aGVsbG8='; // the 5 bytes "hello"
  async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  it('does not claim the photos are lost when the vision model will caption them', async () => {
    const { store } = await setup({ chatModel: 'blind', visionModel: 'seer' });
    const ui = TestBed.inject(UiStore);
    store.onImagesAdded([hello]);
    await tick();
    await tick();
    expect(ui.error()).toBe('');
  });

  it('does not claim the photos are lost when the bytes are a picture already described', async () => {
    const picture: Picture = {
      id: 'chats/chat-1/a-red-boat-1a2b3c.png',
      description: 'a red boat on a calm lake',
      exists: true,
      fileSize: 5,
      fileHash: await sha256Hex(new TextEncoder().encode('hello')),
    };
    const { store } = await setup(
      { llmModels: { blind } }, // nothing in the config can see
      { listPictures: () => Promise.resolve({ pictures: [picture] }) },
    );
    const ui = TestBed.inject(UiStore);
    store.onImagesAdded([hello]);
    await tick();
    await tick();
    await tick();
    expect(ui.error()).toBe('');
  });

  it('says what the model will really get when nothing can see and nobody described the picture', async () => {
    const { store } = await setup({ llmModels: { blind } });
    const ui = TestBed.inject(UiStore);
    store.onImagesAdded([hello]);
    await tick();
    await tick();
    await tick();
    expect(ui.error()).toContain('No model that can see pictures');
    expect(ui.error()).toContain('blind');
  });
});

// The Settings dialog: the language a picture's DESCRIPTION is written in. The
// list of languages is the backend's (it is the one that tells a model to write
// in a language), so the pick can never offer something the prompt cannot say;
// the config stores the code.
describe('Settings — the language of the picture descriptions', () => {
  let saved: AppConfig | undefined;
  const languages: PictureLanguage[] = [
    { code: 'en', name: 'English' },
    { code: 'ru', name: 'Russian' },
    { code: 'ja', name: 'Japanese' },
  ];
  const fakeApi = {
    putConfig: (cfg: AppConfig) => {
      saved = cfg;
      return Promise.resolve(cfg);
    },
    imageStatus: () => Promise.resolve({ available: false, comfyUi: [], pictureLanguages: languages }),
  };

  beforeEach(async () => {
    saved = undefined;
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [Settings],
      providers: [{ provide: ApiService, useValue: fakeApi }],
    }).compileComponents();
  });

  async function open(): Promise<{ el: HTMLElement; store: ConfigStore }> {
    const store = TestBed.inject(ConfigStore);
    store.config.set({ listen: '0.0.0.0:3210', llmModels: {}, imageGenerators: [] });
    store.pictureLanguages.set(languages);
    store.openSettings();
    const fixture = TestBed.createComponent(Settings);
    fixture.detectChanges();
    return { el: fixture.nativeElement as HTMLElement, store };
  }

  it('offers the languages of the backend and saves the code of the picked one', async () => {
    const { el } = await open();
    const select = el.querySelector('[data-testid=settings-picture-language]') as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent?.trim())).toEqual(['English', 'Russian', 'Japanese']);
    // a config without the field means English
    expect(select.value).toBe('en');

    select.value = 'ru';
    select.dispatchEvent(new Event('change'));
    (el.querySelector('.actions .btn.primary') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));
    expect(saved?.pictureLanguage).toBe('ru');
  });

  it('shows the language the config already names', async () => {
    const store = TestBed.inject(ConfigStore);
    store.config.set({
      listen: '0.0.0.0:3210',
      llmModels: {},
      imageGenerators: [],
      pictureLanguage: 'ja',
    });
    store.pictureLanguages.set(languages);
    store.openSettings();
    const fixture = TestBed.createComponent(Settings);
    fixture.detectChanges();
    const select = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid=settings-picture-language]',
    ) as HTMLSelectElement;
    expect(select.value).toBe('ja');
  });
});

// The image-generator dialog (opened from the header's 🎨 chip). Everything it
// can be pointed at — the models, the file a model loads, the LoRAs it can
// merge — is a file of that server, so the dialog lists what the server itself
// published and asks the user to type nothing: they drop a file into
// models/diffusion_models/ or models/loras/ and it appears. The shape to draw is
// no longer here at all — it is a property of each picture, chosen when its
// description becomes a prompt.
describe('Generator dialog — a ComfyUI generator uses the files of its own server', () => {
  let saved: AppConfig | undefined;
  const server: ComfyUiServerCatalogue = {
    url: 'http://comfy.test:8188',
    models: [
      {
        code: 'qwen-image-2.1',
        max_refs: 2,
        orientation: 'square',
        sizes: {
          square: [1328, 1328],
          portrait: [1140, 1472],
          landscape: [1472, 1140],
        },
        model_file: 'qwen_image_2.1_int8_convrot.safetensors',
        model_files: {
          folder: 'diffusion_models',
          options: [
            { name: 'qwen_image_2.1_int8_convrot.safetensors', mb: 6919 },
            { name: 'my-qwen-derivative.safetensors', mb: 20000 },
          ],
        },
        // three files in the folder, room for two in its workflow. The server
        // read their headers, so each says per model file whether it merges:
        // style-a lands but not on every layer, style-b is for another model,
        // style-c names layers neither has.
        loras: {
          max: 2,
          options: [
            {
              name: 'style-a.safetensors',
              mb: 200,
              fits: {
                'qwen_image_2.1_int8_convrot.safetensors': {
                  fits: 'yes',
                  reason: '32 of the layers it names are not in this model at all and ComfyUI will skip them',
                },
                'my-qwen-derivative.safetensors': { fits: 'yes' },
              },
            },
            {
              name: 'style-b.safetensors',
              mb: 200,
              fits: {
                'qwen_image_2.1_int8_convrot.safetensors': {
                  fits: 'no',
                  reason: '720 of the layers it names are at a size this model does not have',
                },
                'my-qwen-derivative.safetensors': { fits: 'yes' },
              },
            },
            {
              name: 'style-c.safetensors',
              mb: 200,
              fits: {
                'qwen_image_2.1_int8_convrot.safetensors': {
                  fits: 'unknown',
                  reason: 'none of its layer names occur in this model — it may be for another one',
                },
                'my-qwen-derivative.safetensors': { fits: 'yes' },
              },
            },
          ],
        },
        steps: { min: 4, max: 50, default: 25 },
      },
      { code: 'plain-model', max_refs: 0, steps: { min: 8, max: 8, default: 8 } },
    ],
  };
  const fakeApi = {
    putConfig: (cfg: AppConfig) => {
      saved = cfg;
      return Promise.resolve(cfg);
    },
    imageStatus: () => Promise.resolve({ available: true, comfyUi: [server], pictureLanguages: [] }),
  };

  beforeEach(async () => {
    saved = undefined;
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [GeneratorDialog],
      providers: [{ provide: ApiService, useValue: fakeApi }],
    }).compileComponents();
  });

  // The fixture is handed back, not only its element: a click changes a signal
  // and the lists that follow (which LoRA slots are left, whether a strength
  // slider exists) only exist after change detection ran again.
  async function open(generator: ComfyUiSettings): Promise<{ el: HTMLElement; redraw: () => void }> {
    const store = TestBed.inject(ConfigStore);
    store.config.set({ listen: '0.0.0.0:3210', llmModels: {}, imageGenerators: [{ ...generator }] });
    store.comfyUi.set([server]);
    store.openGeneratorDialog(0);
    const fixture = TestBed.createComponent(GeneratorDialog);
    fixture.detectChanges();
    return {
      el: fixture.nativeElement as HTMLElement,
      redraw: () => {
        fixture.detectChanges();
        return fixture.nativeElement as HTMLElement;
      },
    };
  }

  async function save(el: HTMLElement): Promise<ComfyUiSettings> {
    (el.querySelector('[data-testid=generator-save]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));
    return saved!.imageGenerators[0] as ComfyUiSettings;
  }

  const pick = (el: HTMLElement, testid: string): HTMLSelectElement =>
    el.querySelector(`[data-testid=${testid}]`) as HTMLSelectElement;
  const ticks = (el: HTMLElement): HTMLInputElement[] =>
    [...el.querySelectorAll<HTMLInputElement>('[data-testid=settings-comfy-lora]')];
  const whys = (el: HTMLElement): string[] =>
    [...el.querySelectorAll('[data-testid=settings-comfy-lora-why]')].map((d) => d.textContent?.trim() ?? '');
  const stepsInput = (el: HTMLElement): HTMLInputElement =>
    el.querySelector('[data-testid=settings-comfy-steps]') as HTMLInputElement;

  const base: ComfyUiSettings = {
    kind: 'comfyui',
    url: 'http://comfy.test:8188',
    model: 'qwen-image-2.1',
  };

  it('lists the models, files and LoRAs that server published', async () => {
    const { el } = await open(base);
    expect([...pick(el, 'settings-comfy-model').options].map((o) => o.value)).toEqual([
      'qwen-image-2.1',
      'plain-model',
    ]);
    // its own file is the default pick, the rest of the folder is what a
    // derivative can be drawn with
    expect([...pick(el, 'settings-comfy-file').options].map((o) => o.textContent?.trim())).toEqual([
      "the workflow's own — qwen_image_2.1_int8_convrot.safetensors",
      'my-qwen-derivative.safetensors · 20000 MB',
    ]);
    expect(ticks(el).map((c) => c.checked)).toEqual([false, false, false]);
  });

  it('saves the file, the LoRAs and their strengths as the server names them', async () => {
    const { el, redraw } = await open(base);
    const file = pick(el, 'settings-comfy-file');
    file.value = 'my-qwen-derivative.safetensors';
    file.dispatchEvent(new Event('change'));
    ticks(el)[0].click();
    redraw();
    // a strength belongs to a LoRA that was ticked, and only appears with it
    const slider = el.querySelector('input[type=range]') as HTMLInputElement;
    slider.value = '0.35';
    slider.dispatchEvent(new Event('input'));
    ticks(el)[1].click();
    expect(await save(el)).toMatchObject({
      modelFile: 'my-qwen-derivative.safetensors',
      loras: [
        { name: 'style-a.safetensors', strength: 0.35 },
        { name: 'style-b.safetensors', strength: 1 },
      ],
    });
  });

  it('gives out no more LoRAs than the workflow of the model has slots for', async () => {
    // on the file all three merge into, so only the slots decide what is tickable
    const { el, redraw } = await open({
      ...base,
      modelFile: 'my-qwen-derivative.safetensors',
      loras: [{ name: 'style-a.safetensors', strength: 1 }],
    });
    // one of two slots is taken: the other two files are still tickable
    expect(ticks(el).map((c) => c.disabled)).toEqual([false, false, false]);
    ticks(el)[1].click();
    redraw();
    // …and the workflow is full, so the third file cannot be asked for
    expect(ticks(el).map((c) => c.disabled)).toEqual([false, false, true]);
    const stored = await save(el);
    expect(stored.loras?.map((l) => l.name)).toEqual(['style-a.safetensors', 'style-b.safetensors']);
  });

  it('greys a LoRA that would merge into nothing, and says why', async () => {
    const { el } = await open(base);
    expect(ticks(el).map((c) => c.disabled)).toEqual([false, true, false]);
    expect(whys(el).join(' |')).toContain('a size this model does not have');
    expect(whys(el).join(' |')).toContain('may be for another one');
    // the reason is not hidden behind a hover: it is the row's own line of text
    expect(el.querySelectorAll('.row.dim')).toHaveLength(1);
  });

  it('says so when a LoRA lands only partly, without greying it', async () => {
    const { el } = await open(base);
    // a partial fit is not a refusal: the row is normal and still pickable
    expect(ticks(el)[0].disabled).toBe(false);
    expect(el.querySelectorAll('.row.dim')).toHaveLength(1);
    expect(whys(el)[0]).toContain('not in this model at all');
    ticks(el)[0].click();
    expect((await save(el)).loras?.map((l) => l.name)).toEqual(['style-a.safetensors']);
  });

  it('lets that LoRA in when the file it was made for is the one loaded', async () => {
    const { el, redraw } = await open(base);
    const file = pick(el, 'settings-comfy-file');
    file.value = 'my-qwen-derivative.safetensors';
    file.dispatchEvent(new Event('change'));
    redraw();
    expect(ticks(el).map((c) => c.disabled)).toEqual([false, false, false]);
    expect(whys(el)).toEqual([]);
  });

  it('unchecks a LoRA the newly picked file cannot take', async () => {
    const { el, redraw } = await open({
      ...base,
      modelFile: 'my-qwen-derivative.safetensors',
      loras: [{ name: 'style-b.safetensors', strength: 0.5 }],
    });
    expect(ticks(el)[1].checked).toBe(true);
    const file = pick(el, 'settings-comfy-file');
    file.value = '';
    file.dispatchEvent(new Event('change'));
    redraw();
    // left visible and grey with its reason, but it is out of what gets sent:
    // the server would answer the request with a refusal
    expect(ticks(el)[1].checked).toBe(false);
    expect(ticks(el)[1].disabled).toBe(true);
    expect(whys(el).join(' |')).toContain('a size this model does not have');
    expect(await save(el)).not.toHaveProperty('loras');
  });

  it('shows the file and the LoRAs the config already names', async () => {
    const { el } = await open({
      ...base,
      modelFile: 'my-qwen-derivative.safetensors',
      loras: [{ name: 'style-b.safetensors', strength: 0.6 }],
    });
    expect(pick(el, 'settings-comfy-file').value).toBe('my-qwen-derivative.safetensors');
    expect(ticks(el).map((c) => c.checked)).toEqual([false, true, false]);
    expect((el.querySelector('input[type=range]') as HTMLInputElement).value).toBe('0.6');
  });

  it('offers the step range its server published, with the workflow count as the empty field', async () => {
    const { el } = await open(base);
    const input = stepsInput(el);
    // nothing is sent until the user asks for a count
    expect(input.value).toBe('');
    expect(input.min).toBe('4');
    expect(input.max).toBe('50');
    expect(input.placeholder).toBe("the workflow's own — 25");
  });

  it('saves the step count the user typed', async () => {
    const { el, redraw } = await open(base);
    const input = stepsInput(el);
    input.value = '8';
    input.dispatchEvent(new Event('input'));
    redraw();
    expect(await save(el)).toMatchObject({ steps: 8 });
  });

  it('clears the step count when the field is emptied', async () => {
    const { el, redraw } = await open({ ...base, steps: 8 });
    const input = stepsInput(el);
    input.value = '';
    input.dispatchEvent(new Event('input'));
    redraw();
    expect(await save(el)).not.toHaveProperty('steps');
  });

  it('clamps the step count to the range of the model that is picked', async () => {
    const { el, redraw } = await open({ ...base, steps: 25 });
    const model = pick(el, 'settings-comfy-model');
    model.value = 'plain-model';
    model.dispatchEvent(new Event('change'));
    redraw();
    expect(stepsInput(el).value).toBe('8');
    expect((await save(el)).steps).toBe(8);
  });

  it('drops the step count for a model whose graph owns the sampler', async () => {
    const { el } = await open({ ...base, model: 'gone-model', steps: 12 });
    expect(el.querySelector('[data-testid=settings-comfy-steps]')).toBeNull();
    expect(await save(el)).not.toHaveProperty('steps');
  });

  it('drops what another model of the same server cannot load', async () => {
    const { el, redraw } = await open({
      ...base,
      modelFile: 'my-qwen-derivative.safetensors',
      loras: [{ name: 'style-a.safetensors', strength: 1 }],
    });
    const model = pick(el, 'settings-comfy-model');
    model.value = 'plain-model';
    model.dispatchEvent(new Event('change'));
    redraw();
    expect(el.querySelector('input[type=range]')).toBeNull();
    const stored = await save(el);
    expect(stored.model).toBe('plain-model');
    expect(stored).not.toHaveProperty('modelFile');
    expect(stored).not.toHaveProperty('loras');
  });

  it('keeps a model the server does not answer with instead of rewriting it', async () => {
    // The server is down, or the address was only just typed: the pick still
    // shows what the config says, and saving does not quietly change the model.
    const { el } = await open({ ...base, model: 'gone-model' });
    expect([...pick(el, 'settings-comfy-model').options].map((o) => o.value)[0]).toBe('gone-model');
    expect(pick(el, 'settings-comfy-model').value).toBe('gone-model');
    expect((await save(el)).model).toBe('gone-model');
  });
});
