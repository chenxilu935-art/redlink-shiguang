'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const pluginDir = path.resolve(__dirname, '../redlink-shiguang');
process.env.REDLINK_PLUGIN_DIR = pluginDir;
const { loadPlugin, memoryVault, note, webp, mp4, ID } = require('./harness.cjs');
const manifest = require(path.join(pluginDir, 'manifest.json'));

const ROOT = '小红书raw/RedNote';
const INBOX = ROOT + '/Inbox';
const BOOKMARKS = ROOT + '/Bookmarks';
const CACHE = ROOT + '/Cache/' + ID;
const TITLE = '媒体策略 🦊';
const NOTE_PATH = INBOX + '/' + TITLE + '.md';
const TOKEN = 'STAGE2_SYNTHETIC_TOKEN';
const COOKIE = 'STAGE2_SYNTHETIC_COOKIE';
const SIGNATURE = 'STAGE2_SYNTHETIC_SIGNATURE';

const imageUrl = key => 'https://example.invalid/' + key + '.webp?signature=' + SIGNATURE;
const movieUrl = 'https://example.invalid/sample.mp4?signature=' + SIGNATURE;
const image = (key, sourceIndex, url = imageUrl(key)) => ({ url, sourceIndex, resourceId: key, role: 'image' });
const article = overrides => note({ title: TITLE, id: ID, type: 'normal', imageList: [], xsecToken: TOKEN, ...overrides });
const page = (items = [], cursor = null) => ({ items, cursor, hasMore: cursor !== null });

function parseYaml(header) {
  const entries = {};
  for (const line of header.split(/\r?\n/)) {
    const match = /^([a-zA-Z][a-zA-Z0-9_]*):\s*(.*)$/.exec(line);
    if (!match) continue;
    try { entries[match[1]] = JSON.parse(match[2]); }
    catch { entries[match[1]] = match[2]; }
  }
  return entries;
}

function inspect(mem, at = NOTE_PATH) {
  const text = mem.files.get(at);
  assert.equal(typeof text, 'string', at);
  const [, frontmatter, body] = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)/.exec(text) || [];
  assert.ok(frontmatter, 'frontmatter exists');
  const fields = parseYaml(frontmatter);
  assert.equal(fields.id, ID);
  for (const key of ['id', 'title', 'author', 'type', 'url', 'coverPath', 'media', 'syncedAt']) assert.ok(Object.hasOwn(fields, key), key);
  assert.ok(Array.isArray(fields.media));
  for (const item of fields.media) {
    if (!item.path) continue;
    assert.match(item.path, new RegExp('^' + CACHE + '/'));
    assert.ok(mem.files.has(item.path), item.path);
  }
  if (fields.coverPath) {
    assert.match(fields.coverPath, new RegExp('^' + CACHE + '/'));
    assert.ok(mem.files.has(fields.coverPath), fields.coverPath);
  }
  for (const [, filename] of body.matchAll(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
    assert.ok(mem.files.has(filename), 'broken Obsidian embed: ' + filename);
  }
  for (const value of [COOKIE, TOKEN, SIGNATURE]) assert.ok(!text.includes(value));
  return { fields, body };
}

async function setup({
  getDetail = async () => article(),
  fetchBinary = async url => url.includes('.mp4') ? mp4() : webp(),
  getPage = async () => page([{ id: ID, xsecToken: TOKEN }]),
  initial = {},
  signedIn = true,
  mem = memoryVault(initial),
} = {}) {
  const calls = { login: 0, list: [], detail: [], binary: [], notices: [], process: [] };
  const env = loadPlugin({ obsidianOverrides: { parseYaml, Notice: class {
    constructor(message) { calls.notices.push(String(message)); }
    setMessage(message) { calls.notices.push(String(message)); return this; }
    hide() {}
  } } });
  const { vault } = mem;
  let activePath = NOTE_PATH;
  vault.process = async (file, updater) => {
    assert.ok(mem.files.has(file.path));
    const next = updater(mem.files.get(file.path));
    mem.files.set(file.path, next);
    calls.process.push(file.path);
    return next;
  };
  const plugin = new env.Plugin({ vault, workspace: { getActiveFile: () => vault.getAbstractFileByPath(activePath) } }, manifest);
  plugin.loadData = async () => signedIn ? { cookies: COOKIE, userId: 'fixture-account' } : {};
  await plugin.onload();
  assert.equal(env.lifecycle.network, 0);
  plugin.api.getMe = async () => { calls.login++; return { userId: 'fixture-account' }; };
  plugin.api.fetchBookmarks = async (cursor, limit) => { calls.list.push({ cursor, limit }); return getPage(cursor, limit); };
  plugin.api.fetchNoteDetail = async (id, token) => { calls.detail.push({ id, token }); return getDetail(id, token); };
  plugin.sign.fetchBinary = async url => { calls.binary.push(url); return fetchBinary(url); };
  return { env, mem, calls, plugin, activate: at => { activePath = at; } };
}

test('pure image post downloads all images in original order and reuses the first file as cover', async () => {
  const pics = [image('first', 0), image('second', 1), image('last', 2)];
  const { plugin, mem, calls } = await setup({ getDetail: () => article({ imageList: pics }) });
  const result = await plugin.runInboxCollection();
  assert.equal(result.imported.length, 1);
  assert.deepEqual(calls.binary, pics.map(pic => pic.url));
  const { fields, body } = inspect(mem);
  assert.equal(fields.mediaType, 'image');
  assert.deepEqual(fields.media.map(item => [item.index, item.sourceIndex, item.resourceId, item.status]),
    [[0, 0, 'first', 'local'], [1, 1, 'second', 'local'], [2, 2, 'last', 'local']]);
  assert.equal(fields.coverPath, fields.media[0].path);
  const positions = fields.media.map(item => body.indexOf(item.path));
  assert.ok(positions[0] >= 0 && positions[0] < positions[1] && positions[1] < positions[2]);
  assert.match(body, /Synthetic body stays unchanged\./);
  assert.equal(mem.writes.filter(write => write.binary).length, 3);
});

test('video post prefers its original cover and keeps only the video as a body slot', async () => {
  const first = image('first', 0);
  const original = image('original-poster', 1);
  const cover = { ...original, role: 'cover', url: imageUrl('original-poster-fallback') };
  const { plugin, mem, calls } = await setup({
    getDetail: () => article({ type: 'video', imageList: [first, original], cover, videoUrl: movieUrl, videoResourceId: 'video-resource' }),
  });
  const result = await plugin.runInboxCollection();
  assert.equal(result.imported.length, 1);
  assert.equal(calls.binary.length, 1);
  assert.match(calls.binary[0], /original-poster/);
  const { fields } = inspect(mem);
  assert.equal(fields.mediaType, 'video');
  assert.ok(fields.coverPath);
  assert.deepEqual(fields.media.map(item => [item.index, item.kind, item.resourceId, item.status, item.path]),
    [[0, 'video', 'video-resource', 'pending', null]]);
});

test('video post tries image_list for a usable poster if its declared cover fails', async () => {
  const cover = { ...image('unavailable-cover', null), role: 'cover' };
  const fallback = image('fallback', 0);
  const { plugin, mem, calls } = await setup({
    getDetail: () => article({ type: 'video', imageList: [fallback, image('later', 1)], cover, videoUrl: movieUrl }),
    fetchBinary: async url => { if (url === cover.url) throw Error(SIGNATURE); return webp(); },
  });
  await plugin.runInboxCollection();
  assert.deepEqual(calls.binary, [cover.url, fallback.url]);
  const { fields } = inspect(mem);
  assert.equal(fields.mediaType, 'video');
  assert.ok(fields.coverPath);
  assert.equal(fields.cover.resourceId, 'fallback');
  assert.deepEqual(fields.media.map(item => [item.kind, item.status]), [['video', 'pending']]);
});

test('video identity without an explicit poster uses an image_list candidate, not image-post download rules', async () => {
  const pics = [image('first-cover-candidate', 0), image('second-cover-candidate', 1)];
  const { plugin, mem, calls } = await setup({
    getDetail: () => article({ imageList: pics, videoResourceId: 'video-without-stream' }),
  });
  assert.equal((await plugin.runInboxCollection()).imported.length, 1);
  assert.deepEqual(calls.binary, [pics[0].url]);
  const { fields } = inspect(mem);
  assert.equal(fields.mediaType, 'video');
  assert.ok(fields.coverPath);
  assert.equal(fields.cover.resourceId, 'first-cover-candidate');
  assert.deepEqual(fields.media.map(item => [item.kind, item.resourceId, item.status]), [['video', 'video-without-stream', 'pending']]);
});

test('a text-only post stays in the image category without downloading media', async () => {
  const { plugin, mem, calls } = await setup();
  assert.equal((await plugin.runInboxCollection()).imported.length, 1);
  const { fields, body } = inspect(mem);
  assert.equal(fields.mediaType, 'image');
  assert.deepEqual(fields.media, []);
  assert.equal(fields.coverPath, null);
  assert.deepEqual(calls.binary, []);
  assert.match(body, /Synthetic body stays unchanged\./);
});

test('pure video downloads its poster and stores the video identity without downloading video', async () => {
  const cover = { ...image('video-poster', null), role: 'cover' };
  const { plugin, mem, calls } = await setup({
    getDetail: () => article({ type: 'video', videoUrl: movieUrl, videoResourceId: 'stable-video', cover }),
  });
  await plugin.runInboxCollection();
  assert.deepEqual(calls.binary, [cover.url]);
  const { fields } = inspect(mem);
  assert.ok(fields.coverPath);
  assert.equal(fields.mediaType, 'video');
  assert.deepEqual(fields.media.map(item => [item.kind, item.index, item.status]), [['video', 0, 'pending']]);
  assert.equal(fields.media[0].resourceId, 'stable-video');
});

test('failed video poster keeps the original text and pending video without a broken reference', async () => {
  const { plugin, mem, calls } = await setup({
    getDetail: () => article({ type: 'video', cover: { ...image('video-poster', null), role: 'cover' } }),
    fetchBinary: async () => { throw Error('fixture failure ' + SIGNATURE); },
  });
  const result = await plugin.runInboxCollection();
  assert.equal(result.imported.length, 1);
  assert.equal(result.failures.length, 0);
  assert.equal(calls.binary.length, 1);
  const { fields, body } = inspect(mem);
  assert.equal(fields.coverPath, null);
  assert.equal(fields.mediaType, 'video');
  assert.equal(fields.media[0].kind, 'video');
  assert.equal(fields.media[0].status, 'pending');
  assert.match(body, /Synthetic body stays unchanged\./);
});

test('pure image download continues after failures and keeps first successful cover', async () => {
  const pics = [image('broken', 0), image('second', 1), image('last', 2)];
  const { plugin, mem, calls } = await setup({
    getDetail: () => article({ imageList: pics }),
    fetchBinary: async url => { if (url === pics[0].url) throw Error(SIGNATURE); return webp(); },
  });
  const result = await plugin.runInboxCollection();
  assert.equal(result.imported.length, 1);
  assert.deepEqual(calls.binary, pics.map(pic => pic.url));
  const { fields } = inspect(mem);
  assert.deepEqual(fields.media.map(item => [item.index, item.status]), [[0, 'failed'], [1, 'local'], [2, 'local']]);
  assert.ok(!fields.media[0].path);
  assert.equal(fields.coverPath, fields.media[1].path);
});

test('duplicate images retain both positions and one physical cached file', async () => {
  const pics = [image('same-resource', 0), image('same-resource', 1, imageUrl('alternate-url'))];
  const { plugin, calls, mem } = await setup({ getDetail: () => article({ imageList: pics }) });
  await plugin.runInboxCollection();
  assert.equal(calls.binary.length, 1);
  const { fields } = inspect(mem);
  assert.equal(fields.media.length, 2);
  assert.equal(fields.media[0].path, fields.media[1].path);
  assert.equal(fields.coverPath, fields.media[0].path);
  assert.equal(mem.writes.filter(write => write.binary).length, 1);
});

test('Markdown write failure leaves media available for a retry on a fresh plugin instance', async () => {
  const pics = [image('first', 0), image('second', 1)];
  const getDetail = () => article({ imageList: pics });
  const { plugin, mem } = await setup({ getDetail });
  const create = mem.vault.create;
  mem.vault.create = async () => { throw Error('fixture write failure'); };
  const first = await plugin.runInboxCollection();
  assert.equal(first.imported.length, 0);
  assert.equal(first.failures.length, 1);
  assert.equal(mem.files.has(NOTE_PATH), false);
  assert.equal(mem.writes.filter(write => write.binary).length, 2);
  mem.vault.create = create;
  const restarted = await setup({ getDetail, mem });
  const retried = await restarted.plugin.runInboxCollection();
  assert.equal(retried.imported.length, 1);
  assert.equal(restarted.calls.binary.length, 0);
  inspect(mem);
});

test('after restart and move to Bookmarks complete local media work without a remote request', async () => {
  const { plugin, mem } = await setup({ getDetail: () => article({ imageList: [image('first', 0)] }) });
  await plugin.runInboxCollection();
  const moved = BOOKMARKS + '/' + TITLE + '.md';
  mem.files.set(moved, mem.files.get(NOTE_PATH));
  mem.files.delete(NOTE_PATH);
  const restarted = await setup({ mem, signedIn: false });
  restarted.activate(moved);
  assert.ok(restarted.plugin.commands.some(command => command.id === 'recover-article-media'));
  await restarted.plugin.recoverActiveMedia();
  inspect(mem, moved);
  assert.equal(restarted.calls.login, 0);
  assert.deepEqual(restarted.calls.list, []);
  assert.deepEqual(restarted.calls.binary, []);
});

test('missing local image is recovered with the fresh collection token after restart', async () => {
  const original = image('first', 0);
  const getDetail = () => article({ imageList: [original] });
  const { plugin, mem } = await setup({ getDetail });
  await plugin.runInboxCollection();
  const { fields, body } = inspect(mem);
  mem.files.delete(fields.media[0].path);
  const freshToken = 'RESTART_SOURCE_TOKEN';
  const restarted = await setup({
    mem,
    getPage: async cursor => cursor === null ? page([], 'second') : page([{ id: ID, xsecToken: freshToken }]),
    getDetail: async (id, token) => { assert.equal(id, ID); assert.equal(token, freshToken); return getDetail(); },
  });
  await restarted.plugin.recoverActiveMedia();
  assert.deepEqual(restarted.calls.list.map(item => item.cursor), [null, 'second']);
  assert.deepEqual(restarted.calls.binary, [original.url]);
  const saved = inspect(mem);
  assert.equal(saved.fields.media[0].status, 'local');
  assert.equal(saved.fields.coverPath, saved.fields.media[0].path);
  assert.equal(saved.body, body);
});

test('unavailable source never guesses a media URL or includes credentials in the failure', async () => {
  const { plugin, mem } = await setup({ getDetail: () => article({ type: 'video', videoUrl: movieUrl }) });
  await plugin.runInboxCollection();
  const restarted = await setup({ mem, getPage: async () => page([]) });
  await assert.rejects(restarted.plugin.recoverActiveMedia(), error => {
    assert.match(error.message, /收藏|来源|匹配|定位/);
    for (const secret of [TOKEN, COOKIE, SIGNATURE]) assert.ok(!error.message.includes(secret));
    return true;
  });
  assert.equal(restarted.calls.list.length, 1);
  assert.deepEqual(restarted.calls.detail, []);
  assert.deepEqual(restarted.calls.binary, []);
  assert.equal(inspect(mem).fields.media[0].status, 'pending');
});

test('video recovery reports a binary failure and the next manual attempt reuses the poster', async () => {
  const cover = { ...image('video-poster', null), role: 'cover' };
  const detail = () => article({ type: 'video', videoUrl: movieUrl, videoResourceId: 'stable-video', cover });
  const { plugin, mem } = await setup({ getDetail: detail });
  assert.equal((await plugin.runInboxCollection()).imported.length, 1);
  const failed = await setup({
    mem,
    getDetail: detail,
    fetchBinary: async () => { throw Error('mock private URL ' + SIGNATURE); },
  });
  const result = await failed.plugin.recoverActiveMedia();
  assert.equal(result.failed, 1);
  assert.equal(inspect(mem).fields.media[0].status, 'failed');
  const retried = await setup({ mem, getDetail: detail });
  assert.equal((await retried.plugin.recoverActiveMedia()).failed, 0);
  assert.deepEqual(retried.calls.binary, [movieUrl]);
  const { fields, body } = inspect(mem);
  assert.equal(fields.media[0].status, 'local');
  assert.match(fields.media[0].path, /\.mp4$/);
  assert.ok(body.includes(fields.media[0].path));
});

test('upstream video normalization observes declared media even without a playable stream', async () => {
  const { env } = await setup();
  const normalized = env.normalizeNote({
    note_id: ID,
    type: 'video',
    title: TITLE,
    desc: 'fixture',
    user: { nickname: '测试用户' },
    video: { video_id: 'upstream-video', cover: { file_id: 'upstream-poster', url_default: imageUrl('video-poster') } },
  });
  assert.equal(normalized.videoDeclared, true);
  assert.equal(normalized.videoResourceId, 'upstream-video');
  assert.equal(normalized.videoCover.resourceId, 'upstream-poster');
});

test('recovery does not replace user edits made while the media request is in flight', async () => {
  const detail = () => article({ imageList: [image('first', 0)] });
  const { plugin, mem } = await setup({ getDetail: detail });
  assert.equal((await plugin.runInboxCollection()).imported.length, 1);
  const original = mem.files.get(NOTE_PATH);
  mem.files.delete(inspect(mem).fields.media[0].path);
  const userEdit = original.replace('Synthetic body stays unchanged.', 'Synthetic body was edited during recovery.');
  const restarted = await setup({
    mem,
    getDetail: detail,
    fetchBinary: async () => { mem.files.set(NOTE_PATH, userEdit); return webp(); },
  });
  await assert.rejects(restarted.plugin.recoverActiveMedia(), /修改|编辑/);
  assert.equal(restarted.calls.binary.length, 1);
  assert.equal(mem.files.get(NOTE_PATH), userEdit);
});

test('Stage 1 note recovery keeps manually added YAML and prose and follows resource identity after source reorder', async () => {
  const old = [
    '---',
    'id: "' + ID + '"',
    'title: "' + TITLE + '"',
    'author: "Synthetic author"',
    'type: "Inbox"',
    'url: "https://www.xiaohongshu.com/explore/' + ID + '"',
    'media: ' + JSON.stringify([
      { kind: 'image', index: 0, sourceIndex: 0, resourceId: 'first' },
      { kind: 'image', index: 1, sourceIndex: 1, resourceId: 'second' },
    ]),
    'coverPath: null',
    'syncedAt: "2026-01-02T03:04:05.000Z"',
    'personalProperty: "keep me"',
    '---',
    '',
    'Original Stage 1 prose.',
    '',
    '[图片 1 · 按需获取]',
    '',
  ].join('\n');
  const reordered = [image('second', 0), image('first', 1)];
  const { plugin, mem, calls } = await setup({
    initial: { [NOTE_PATH]: old },
    getDetail: () => article({ imageList: reordered }),
  });
  await plugin.recoverActiveMedia();
  assert.deepEqual(calls.binary, [reordered[1].url, reordered[0].url]);
  const { fields, body } = inspect(mem);
  assert.equal(fields.personalProperty, 'keep me');
  assert.equal(fields.syncedAt, '2026-01-02T03:04:05.000Z');
  assert.ok(body.startsWith('\nOriginal Stage 1 prose.\n\n[图片 1 · 按需获取]\n'));
  assert.deepEqual(fields.media.map(item => [item.index, item.sourceIndex, item.resourceId, item.status]),
    [[0, 0, 'first', 'local'], [1, 1, 'second', 'local']]);
});

test('video recovery preserves a prior locally embedded image and retains pending video identity', async () => {
  const oldPath = CACHE + '/image-legacy.webp';
  const displayed = 'Legacy material.\n\n![[' + oldPath + ']]';
  const old = [
    '---',
    'id: "' + ID + '"',
    'title: "' + TITLE + '"',
    'author: "Synthetic author"',
    'type: "Inbox"',
    'url: "https://www.xiaohongshu.com/explore/' + ID + '"',
    'mediaType: "mixed"',
    'media: ' + JSON.stringify([
      { kind: 'image', index: 0, sourceIndex: 0, resourceId: 'legacy', path: oldPath, status: 'local' },
      { kind: 'video', index: 1, sourceIndex: 0, resourceId: 'legacy-video', path: null, status: 'pending' },
    ]),
    'cover: ' + JSON.stringify({ kind: 'image', sourceIndex: 0, resourceId: 'legacy', path: oldPath, status: 'local' }),
    'coverPath: ' + JSON.stringify(oldPath),
    'syncedAt: "2026-01-02T03:04:05.000Z"',
    '---',
    '',
    displayed,
    '',
  ].join('\n');
  const { plugin, mem, calls } = await setup({
    initial: { [NOTE_PATH]: old, [oldPath]: webp() },
    getDetail: () => article({ type: 'video', imageList: [image('legacy', 0)], videoResourceId: 'legacy-video', videoUrl: movieUrl }),
  });
  await plugin.recoverActiveMedia();
  const { fields, body } = inspect(mem);
  assert.equal(fields.mediaType, 'video');
  assert.ok(body.includes(displayed));
  assert.ok(fields.media.some(item => item.kind === 'video' && item.resourceId === 'legacy-video'));
  assert.ok(mem.files.has(oldPath));
  assert.ok(calls.binary.every(url => url === movieUrl), 'prior cover should be reusable');
});
