"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { syncAlbums, syncAlbum, readIndex, parseIndex } = require("../redlink-shiguang/albums.cjs");
const { errorMessage } = require("../redlink-shiguang/albums.cjs");
const idAt = number => number.toString(16).padStart(24, "0");
function setup(count = 43) {
  let disk = null;
  const local = new Set(), excluded = new Set(), calls = { detail: [], pages: [], lists: [], writes: 0 };
  const plugin = {
    settings: { cookies: "FIXTURE_COOKIE" }, _inboxUnloaded: false,
    app: { vault: {} },
    _albumIO: {
      async read() { return disk; },
      async write(value, previous) { assert.equal(previous, disk); disk = value; calls.writes++; }
    },
    api: {
      async getMe() { return { userId: "fictional-account" }; },
      async fetchAlbums(page) { calls.lists.push(page); return { items: [{ id: "board-one", name: "虚构专辑", remoteTotal: null }], hasMore: false }; },
      async fetchAlbumNotes(id, cursor) {
        calls.pages.push(cursor);
        const offset = Number(cursor || 0), end = Math.min(offset + 20, count);
        return { items: Array.from({ length: end - offset }, (_, index) => ({ id: idAt(offset + index + 1), title: "虚构标题", xsecToken: "FIXTURE_TOKEN" })), hasMore: end < count, cursor: end < count ? String(end) : null };
      },
      async fetchNoteDetail(id) { calls.detail.push(id); return { id, title: "虚构标题", desc: "虚构正文", tags: ["原始标签"] }; }
    },
    writer: { async write(value, mode, unused, comments, albums, options) { assert.equal(options.canWrite(), true); assert.equal(options.noOverwrite, true); assert.equal(mode, "Inbox"); local.add(value.id); return { path: options.inboxPath }; } }
  };
  const helpers = {
    idOf: id => /^[a-f0-9]{24}$/.test(id || "") ? id : "",
    existingIds: async () => new Set(local), excludedIds: async () => new Set(excluded),
    availablePath: async (_, dir, title, id) => dir + "/" + id + ".md",
    displayTitle: detail => detail.title,
    remoteReason: () => "来源请求失败，请手动重试。",
    assertNoCredentials: text => { assert.ok(!text.includes("FIXTURE_COOKIE")); }
  };
  return { plugin, helpers, local, excluded, calls, disk: () => disk, setDisk: value => { disk = value; } };
}

test("surface the failed stage and fixed reason, never credential-bearing transport text", async () => {
  const env = setup();
  env.plugin.api.fetchAlbums = async () => { throw Error("HTTP 406 https://source.invalid/?token=SECRET Cookie: SECRET"); };
  let failure;
  try { await syncAlbums(env.plugin, env.helpers); } catch (error) { failure = error; }
  assert.match(errorMessage(failure), /无法获取.*HTTP 406/);
  assert.ok(!errorMessage(failure).includes("SECRET"));
  failure.message = "SECRET";
  assert.match(errorMessage(failure), /无法获取.*HTTP 406/);
  assert.equal(env.disk(), null);
  assert.ok(!errorMessage(Error("无法 SECRET https://source.invalid")).includes("SECRET"));
  assert.ok(!errorMessage({ albumStage: "fetch", albumReason: "SECRET" }).includes("SECRET"));
  env.plugin.api.getMe = async () => { throw Error("HTTP 401 Cookie: SECRET"); };
  try { await syncAlbums(env.plugin, env.helpers); } catch (error) { failure = error; }
  assert.match(errorMessage(failure), /无法验证.*登录/);
  env.plugin.api.getMe = async () => ({ userId: "fictional-account" });
  env.plugin.api.fetchAlbums = async () => ({ items: [], hasMore: false });
  env.plugin._albumIO.write = async () => { const error = Error("SECRET"); error.code = "ENOSPC"; throw error; };
  try { await syncAlbums(env.plugin, env.helpers); } catch (error) { failure = error; }
  assert.match(errorMessage(failure), /无法保存.*空间不足/);
  assert.ok(!errorMessage(failure).includes("SECRET"));
});

test("unknown directory pagination retains valid albums without claiming a complete list", async () => {
  const env = setup();
  await syncAlbums(env.plugin, env.helpers);
  await syncAlbum(env.plugin, "board-one", env.helpers);
  const before = await readIndex(env.plugin);
  env.calls.lists.length = 0;
  env.plugin.api.fetchAlbums = async page => {
    env.calls.lists.push(page);
    return { items: [{ id: "board-two", name: "另一虚构专辑", remoteTotal: null }], hasMore: null };
  };
  const partial = await syncAlbums(env.plugin, env.helpers);
  assert.equal(partial.albumListComplete, false);
  assert.deepEqual(env.calls.lists, [1]);
  assert.ok(partial.albums.some(album => album.id === "board-two"));
  assert.deepEqual(partial.albums.find(album => album.id === "board-one"), before.albums[0]);
  env.plugin.api.fetchAlbums = async () => ({ items: [], hasMore: false });
  assert.equal((await syncAlbums(env.plugin, env.helpers)).albumListComplete, true);
});

test("full selected album exceeds twenty and incrementally skips local/excluded notes", async () => {
  const env = setup();
  env.local.add(idAt(1)); env.excluded.add(idAt(2));
  await syncAlbums(env.plugin, env.helpers);
  assert.equal(env.calls.detail.length, 0);
  const first = await syncAlbum(env.plugin, "board-one", env.helpers);
  assert.equal(first.imported, 41);
  assert.deepEqual(env.calls.pages, [null, "20", "40"]);
  const data = await readIndex(env.plugin);
  assert.equal(data.albums[0].noteIds.length, 43);
  assert.equal(data.albums[0].membershipComplete, true);
  assert.ok(data.albums[0].lastSyncAt);
  assert.match(data.accountKey, /^sha256:[a-f0-9]{64}$/);
  assert.ok(!env.disk().includes("FIXTURE_"));
  const next = await syncAlbum(env.plugin, "board-one", env.helpers);
  assert.equal(next.imported, 0);
  assert.equal(env.calls.detail.length, 41);
});

test("interruption preserves confirmed members and resumes safely from first page", async () => {
  const env = setup(); await syncAlbums(env.plugin, env.helpers);
  const fetch = env.plugin.api.fetchAlbumNotes;
  env.plugin.api.fetchAlbumNotes = async (...args) => { if (args[1] === "20") throw Error("network FIXTURE_SECRET"); return fetch(...args); };
  await assert.rejects(syncAlbum(env.plugin, "board-one", env.helpers), /中断/);
  const partial = await readIndex(env.plugin);
  assert.equal(partial.albums[0].noteIds.length, 20);
  assert.equal(partial.albums[0].membershipComplete, false);
  assert.equal(env.local.size, 20);
  assert.ok(!env.disk().includes("FIXTURE_SECRET"));
  env.plugin.api.fetchAlbumNotes = fetch;
  const resumed = await syncAlbum(env.plugin, "board-one", env.helpers);
  assert.equal(resumed.imported, 23);
  assert.equal(env.local.size, 43);
});

test("account mismatch and changed session preserve the existing index", async () => {
  const env = setup(2); await syncAlbums(env.plugin, env.helpers);
  const before = env.disk();
  env.plugin.api.getMe = async () => ({ userId: "another-account" });
  await assert.rejects(syncAlbum(env.plugin, "board-one", env.helpers), /账号不同/);
  assert.equal(env.disk(), before);
  env.plugin.api.getMe = async () => ({ userId: "fictional-account" });
  env.plugin.api.fetchAlbumNotes = async () => { env.plugin.settings.cookies = "NEW_FIXTURE_COOKIE"; return { items: [], hasMore: false }; };
  await assert.rejects(syncAlbum(env.plugin, "board-one", env.helpers), /中断/);
  assert.equal(env.local.size, 0);
  assert.equal((await readIndex(env.plugin)).albums[0].membershipComplete, false);
  assert.equal(env.plugin._albumRunning, false);
});

test("loop cursors, malformed index and I/O failures never claim completion", async () => {
  const env = setup(21); await syncAlbums(env.plugin, env.helpers);
  env.plugin.api.fetchAlbumNotes = async () => ({ items: [{ id: idAt(1), xsecToken: "x" }], hasMore: true, cursor: "loop" });
  await assert.rejects(syncAlbum(env.plugin, "board-one", env.helpers), /中断/);
  assert.equal((await readIndex(env.plugin)).albums[0].membershipComplete, false);
  const valid = env.disk();
  env.plugin._albumIO.write = async () => { throw Error("disk unavailable"); };
  await assert.rejects(syncAlbum(env.plugin, "board-one", env.helpers), /中断/);
  assert.equal(env.disk(), valid);
  env.setDisk('{"schemaVersion":2}');
  await assert.rejects(syncAlbums(env.plugin, env.helpers), /格式/);
  assert.equal(env.disk(), '{"schemaVersion":2}');
  assert.throws(() => parseIndex("{INVALID_PRIVATE_TEXT"));
});

test("one note belongs to multiple source albums without duplicate download", async () => {
  const env = setup(1);
  env.plugin.api.fetchAlbums = async () => ({ items: [{ id: "one", name: "一" }, { id: "two", name: "二" }], hasMore: false });
  await syncAlbums(env.plugin, env.helpers);
  await syncAlbum(env.plugin, "one", env.helpers);
  await syncAlbum(env.plugin, "two", env.helpers);
  const data = await readIndex(env.plugin);
  assert.deepEqual(data.albums.map(album => album.noteIds), [[idAt(1)], [idAt(1)]]);
  assert.equal(env.calls.detail.length, 1);
});

test("three hundred members complete in fifteen sequential pages", async () => {
  const env = setup(300); await syncAlbums(env.plugin, env.helpers);
  const result = await syncAlbum(env.plugin, "board-one", env.helpers);
  assert.equal(result.imported, 300);
  assert.equal(env.calls.pages.length, 15);
  assert.equal((await readIndex(env.plugin)).albums[0].noteIds.length, 300);
});

test("cancel keeps confirmed membership and persists an actionable interrupted state", async () => {
  const env = setup(25); await syncAlbums(env.plugin, env.helpers);
  await assert.rejects(syncAlbum(env.plugin, "board-one", env.helpers, () => { env.plugin._albumCancel = true; }), /已取消/);
  const data = await readIndex(env.plugin);
  assert.equal(data.albums[0].syncState, "interrupted");
  assert.equal(data.albums[0].lastError, "已取消专辑同步。");
  assert.equal(data.albums[0].noteIds.length, 20);
  assert.equal(data.albums[0].membershipComplete, false);
  assert.equal(env.plugin._albumRunning, false);
});
