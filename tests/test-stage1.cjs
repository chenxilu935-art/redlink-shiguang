'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const pluginDir = path.resolve(__dirname, '../redlink-shiguang');
process.env.REDLINK_PLUGIN_DIR = pluginDir;
const { loadPlugin, memoryVault, note, webp } = require('./harness.cjs');
const manifest = require(path.join(pluginDir, 'manifest.json'));

const ROOT = '小红书raw/RedNote';
const INBOX = `${ROOT}/Inbox`;
const BOOKMARKS = `${ROOT}/Bookmarks`;
const EXCLUSIONS = `${ROOT}/excluded-ids.json`;
const TOKEN = 'FIXTURE_SECRET_TOKEN';
const COOKIE = 'FIXTURE_SECRET_COOKIE';
const idAt = number => number.toString(16).padStart(24, '0');
const ids = Array.from({ length: 28 }, (_, index) => idAt(index + 1));
const page = (items, cursor = null) => ({ items: items.map(id => ({ id, xsecToken: TOKEN })), cursor, hasMore: cursor !== null });
const article = (id, title = `文章 ${ids.indexOf(id) + 1}`) => note({ id, title, xsecToken: TOKEN });
const oldArticle = (id, title = '已保留') => `---\nid: "${id}"\ntitle: "${title}"\n---\n原始正文。\n`;

// Fixture fields are written as JSON-compatible YAML scalars.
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

async function setup({ pages = { '': page([]) }, initial = {}, getDetail = article } = {}) {
  const calls = { list: [], detail: [], binary: [], renames: [], notices: [] };
  const env = loadPlugin({ obsidianOverrides: { parseYaml, Notice: class {
    constructor(message) { calls.notices.push(String(message)); }
    setMessage(message) { calls.notices.push(String(message)); return this; }
    hide() {}
  } } });
  const mem = memoryVault(initial);
  const create = mem.vault.create;
  mem.vault.create = async (p, content) => {
    assert.equal(await mem.vault.adapter.exists(p), false, `exclusive create: ${p}`);
    return create(p, content);
  };
  const app = { vault: mem.vault, metadataCache: { getFileCache: () => null }, fileManager: {
    renameFile: async (file, to) => {
      assert.equal(await mem.vault.adapter.exists(to), false, `exclusive rename: ${to}`);
      calls.renames.push([file.path, to]);
      mem.files.set(to, mem.files.get(file.path));
      mem.files.delete(file.path);
    },
  } };
  const plugin = new env.Plugin(app, manifest);
  plugin.loadData = async () => ({ cookies: COOKIE, userId: 'fixture-account', autoSyncEnabled: true, rootFolder: 'Other/Folder' });
  await plugin.onload();
  plugin.api.getMe = async () => ({ userId: 'fixture-account' });
  plugin.api.fetchBookmarks = async (cursor, limit) => {
    calls.list.push({ cursor: cursor || '', limit });
    if (typeof pages === 'function') return pages(cursor || '', limit);
    assert.ok(Object.hasOwn(pages, cursor || ''), `unexpected page ${cursor}`);
    return pages[cursor || ''];
  };
  plugin.api.fetchNoteDetail = async (id, token) => {
    calls.detail.push({ id, token });
    return getDetail(id);
  };
  plugin.sign.fetchBinary = async url => {
    calls.binary.push(url);
    return webp();
  };
  if (plugin.engine) plugin.engine.sync = () => { throw Error('legacy sync must not be called'); };
  return { plugin, env, mem, calls };
}

test('standalone build registers explicit batch command and starts offline', async () => {
  const { plugin, env, mem, calls } = await setup();
  assert.equal(manifest.id, 'redlink-shiguang');
  assert.ok(plugin.commands.some(command => command.id === 'collect-new-favorites'));
  assert.equal(env.lifecycle.signInit, 0);
  assert.equal(env.lifecycle.network, 0);
  assert.equal(env.lifecycle.intervals, 0);
  assert.equal(mem.writes.length, 0);
  assert.equal(calls.list.length, 0);
});

test('the registered command drives the automatic import and reports progress and counts', async () => {
  const { plugin, mem, calls } = await setup({ pages: { '': page(ids.slice(0, 1)) } });
  const command = plugin.commands.find(entry => entry.id === 'collect-new-favorites');
  await command.callback();
  assert.equal(calls.list.length, 1);
  assert.equal(mem.files.has(`${INBOX}/文章 1.md`), true);
  assert.match(calls.notices.join('\n'), /第 1 \/ 20 篇/);
  assert.match(calls.notices.at(-1), /已保存 1 篇，跳过 0 篇，失败 0 篇/);
});

test('the reused list API forwards page limits, keeps its throttle and validates response shape', async () => {
  const { env } = await setup();
  const api = new env.Api({}, () => COOKIE, () => 'fixture-account');
  const calls = [];
  let throttles = 0;
  api.throttle = async () => { throttles++; };
  api.signedGet = async (endpoint, args) => {
    calls.push({ endpoint, args });
    return { items: [{ note_id: ids[0], xsec_token: TOKEN }], cursor: 'next', hasMore: 1 };
  };
  const result = await api.fetchBookmarks('previous', 20);
  assert.equal(result.items[0].id, ids[0]);
  assert.equal(result.items[0].xsecToken, TOKEN);
  assert.equal(result.cursor, 'next');
  assert.equal(result.hasMore, true);
  assert.equal(throttles, 1);
  assert.match(calls[0].endpoint, /\/collect\/page$/);
  assert.equal(calls[0].args.cursor, 'previous');
  assert.equal(calls[0].args.num, 20);
  api.signedGet = async () => ({ items: [] });
  await assert.rejects(api.fetchBookmarks(null, 20), { name: 'InvalidCollectionPage' });
});

test('automatic cross-page collection checks local and excluded IDs before requesting details', async () => {
  const saved = oldArticle(ids[0].toUpperCase());
  const pending = oldArticle(ids[1], '待筛选');
  const { plugin, mem, calls } = await setup({
    pages: { '': page(ids.slice(0, 10), 'next'), next: page([ids[8], ...ids.slice(10)]) },
    initial: {
      [`${BOOKMARKS}/与ID无关.md`]: saved,
      [`${INBOX}/另一个标题.md`]: pending,
      [EXCLUSIONS]: JSON.stringify({ ids: [ids[2]] }),
    },
  });
  const progress = [];
  const result = await plugin.runInboxCollection({ onProgress: event => progress.push(event) });
  assert.equal(result.stop, 'limit');
  assert.equal(result.attempted, 20);
  assert.equal(result.imported.length, 20);
  assert.ok(result.skipped.length >= 3);
  assert.equal(result.failures.length, 0);
  assert.deepEqual(calls.list.map(call => call.cursor), ['', 'next']);
  assert.ok(calls.list.every(call => call.limit === 20));
  assert.deepEqual(calls.detail.map(call => call.id), ids.slice(3, 23));
  assert.ok(progress.length > 0);
  assert.equal(mem.files.get(`${BOOKMARKS}/与ID无关.md`), saved);
  assert.equal(mem.files.get(`${INBOX}/另一个标题.md`), pending);
  assert.equal(mem.writes.filter(write => write.p.endsWith('.md')).length, 20);
  const created = mem.files.get(`${INBOX}/文章 4.md`);
  assert.match(created, new RegExp(`^id: ["']?${ids[3]}`, 'm'));
  assert.match(created, /Synthetic body stays unchanged\./);
  assert.match(created, /^media:/m);
});

test('a later trigger imports the unused part of a page without re-requesting stored details', async () => {
  const { plugin, calls } = await setup({ pages: { '': page(ids.slice(0, 15), 'next'), next: page(ids.slice(15)) } });
  const first = await plugin.runInboxCollection();
  const second = await plugin.runInboxCollection();
  assert.equal(first.imported.length, 20);
  assert.equal(second.imported.length, 8);
  assert.equal(second.stop, 'end');
  assert.deepEqual(calls.detail.map(call => call.id), ids);
  assert.deepEqual(calls.list.map(call => call.cursor), ['', 'next', '']);
});

test('article failures count against the cap and do not discard adjacent successes or expose auth', async () => {
  const { plugin, mem, calls } = await setup({
    pages: { '': page(ids.slice(0, 20), 'next'), next: page(ids.slice(20)) },
    getDetail(id) {
      if (id === ids[4]) throw Error(`Transport failed https://example.invalid/?xsec_token=${TOKEN} Cookie: ${COOKIE}`);
      return { ...article(id), imageList: [{ url: `https://example.invalid/first.webp?token=${TOKEN}` }] };
    },
  });
  const result = await plugin.runInboxCollection();
  assert.equal(result.attempted, 20);
  assert.equal(result.imported.length, 19);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].noteId, ids[4]);
  assert.equal(calls.list.length, 1);
  assert.equal(mem.files.has(`${INBOX}/文章 5.md`), false);
  for (const value of [JSON.stringify(result), ...mem.files.values()].filter(value => typeof value === 'string')) {
    assert.ok(!value.includes(TOKEN));
    assert.ok(!value.includes(COOKIE));
  }
});

test('a single signed URL in source text is rejected without changing or exposing original text', async () => {
  const { plugin, mem } = await setup({
    pages: { '': page(ids.slice(0, 2)) },
    getDetail(id) {
      return id === ids[0] ? { ...article(id), desc: `source text https://example.invalid/?xsec_token=${TOKEN}` } : article(id);
    },
  });
  const result = await plugin.runInboxCollection();
  assert.equal(result.failures.length, 1);
  assert.equal(result.imported.length, 1);
  assert.equal(mem.files.has(`${INBOX}/文章 1.md`), false);
  assert.ok(!JSON.stringify(result).includes(TOKEN));
});

test('human title paths handle collision, Unicode and missing titles without overwriting', async () => {
  const existing = oldArticle(idAt(900));
  const { plugin, mem } = await setup({
    pages: { '': page(ids.slice(0, 4)) },
    initial: { [`${INBOX}/同名 🦊.md`]: existing },
    getDetail(id) { return article(id, ['同名 🦊', '同名 🦊', '标题<>:"/\\|?* 🦊', ''][ids.indexOf(id)]); },
  });
  const result = await plugin.runInboxCollection();
  assert.equal(result.imported.length, 4);
  assert.equal(mem.files.get(`${INBOX}/同名 🦊.md`), existing);
  assert.match(mem.files.get(`${INBOX}/同名 🦊 (2).md`), new RegExp(ids[0]));
  assert.match(mem.files.get(`${INBOX}/同名 🦊 (3).md`), new RegExp(ids[1]));
  const basename = path.posix.basename(result.imported[2].path);
  assert.doesNotMatch(basename, /[<>:"/\\|?*]/);
  assert.match(basename, /标题.*🦊/);
  assert.match(mem.files.get(`${INBOX}/${ids[3]}.md`), new RegExp(ids[3]));
});

test('Windows device names and long emoji titles produce valid filenames', async () => {
  const { plugin } = await setup({
    pages: { '': page(ids.slice(0, 3)) },
    getDetail(id) { return article(id, ['AUX', '测' + '🦊'.repeat(70), 'case.md'][ids.indexOf(id)]); },
  });
  const result = await plugin.runInboxCollection();
  assert.equal(result.imported.length, 3);
  const [reserved, long] = result.imported.map(row => path.posix.basename(row.path, '.md'));
  assert.notEqual(reserved.toUpperCase(), 'AUX');
  assert.match(long, /^测🦊+$/u);
  assert.ok(long.length <= 120);
});

test('repeated page cursor stops without losing already stored notes', async () => {
  const { plugin, calls, mem } = await setup({ pages: { '': page(ids.slice(0, 1), 'again'), again: page(ids.slice(0, 1), 'again') } });
  const result = await plugin.runInboxCollection();
  assert.equal(result.stop, 'pagination');
  assert.equal(result.imported.length, 1);
  assert.equal(calls.list.length, 2);
  assert.equal(mem.files.has(`${INBOX}/文章 1.md`), true);
});

test('an unreadable exclusion registry prevents remote collection', async () => {
  const { plugin, calls, mem } = await setup({ initial: { [EXCLUSIONS]: '{bad JSON' } });
  await assert.rejects(plugin.runInboxCollection());
  assert.equal(calls.list.length, 0);
  assert.equal(mem.writes.length, 0);
});

test('rename preview handles three ID notes and apply preserves body, media and title collisions', async () => {
  const original = ids.slice(0, 3).map((id, index) => oldArticle(id, index < 2 ? '同名' : '新标题'));
  const existing = oldArticle(idAt(800));
  const mediaPath = `${ROOT}/Cache/${ids[0]}/image-1.webp`;
  const media = webp();
  const unrelated = oldArticle(ids[3]);
  const { plugin, mem, calls } = await setup({ initial: {
    ...Object.fromEntries(original.map((body, index) => [`${BOOKMARKS}/${ids[index]}.md`, body])),
    [`${BOOKMARKS}/同名.md`]: existing,
    [`${INBOX}/${ids[3]}.md`]: unrelated,
    [mediaPath]: media,
  } });
  const plan = await plugin.previewTitleRenames();
  assert.equal(plan.length, 3);
  assert.equal(calls.renames.length, 0);
  assert.deepEqual(Array.from(plan, item => item.to), [`${BOOKMARKS}/同名 (2).md`, `${BOOKMARKS}/同名 (3).md`, `${BOOKMARKS}/新标题.md`]);
  const result = await plugin.applyTitleRenames(plan);
  assert.equal(result.renamed.length, 3);
  assert.equal(result.skipped.length, 0);
  for (const [index, item] of plan.entries()) {
    assert.equal(mem.files.get(item.to), original[index]);
    assert.equal(mem.files.has(item.from), false);
  }
  assert.equal(mem.files.get(`${BOOKMARKS}/同名.md`), existing);
  assert.equal(mem.files.get(`${INBOX}/${ids[3]}.md`), unrelated);
  assert.equal(mem.files.get(mediaPath), media);
  assert.equal(calls.binary.length, 0);
  assert.equal(calls.list.length, 0);
});

test('rename confirmation rechecks for an intervening title conflict', async () => {
  const from = `${BOOKMARKS}/${ids[0]}.md`;
  const original = oldArticle(ids[0], '预览后同名');
  const { plugin, mem, calls } = await setup({ initial: { [from]: original } });
  const plan = await plugin.previewTitleRenames();
  const intervening = oldArticle(idAt(801));
  mem.files.set(plan[0].to, intervening);
  const result = await plugin.applyTitleRenames(plan);
  assert.equal(result.renamed.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.equal(calls.renames.length, 0);
  assert.equal(mem.files.get(from), original);
  assert.equal(mem.files.get(plan[0].to), intervening);
});
