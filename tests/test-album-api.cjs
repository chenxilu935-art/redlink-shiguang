"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { install } = require("../redlink-shiguang/album-api.cjs");

test("verified board routes use the session throttle and verified account, without fabricated totals", async () => {
  class Api {}
  install(Api, raw => ({ id: raw.note_id, xsecToken: raw.xsec_token }));
  const api = new Api(), calls = [];
  let throttles = 0;
  api.throttle = async () => { throttles++; };
  api.getCookies = () => "TEST_SESSION";
  api.getUserId = () => "stale-account";
  const replies = [
    { data: { boards: [{ board_id: "board1", title: "虚构专辑" }], has_more: true } },
    { notes: [{ id: "a".repeat(24), xsec_token: "TEST_ONLY", note_card: {} }], cursor: "next", has_more: false }
  ];
  api.sign = { request: async (...args) => { calls.push(args); return replies.shift(); } };
  const list = await api.fetchAlbums(2, "verified-account");
  assert.equal(list.items[0].remoteTotal, null);
  assert.equal(calls[0][0], "/api/sns/web/v1/board/user?user_id=verified-account&num=30&page=2");
  const notes = await api.fetchAlbumNotes("board1", "a b", 20);
  assert.equal(calls[1][0], "/api/sns/web/v1/board/note?board_id=board1&num=20&cursor=a%20b");
  assert.equal(notes.items[0].id, "a".repeat(24));
  assert.equal(throttles, 2);
  api.sign.request = async () => ({ boards: [] });
  assert.equal((await api.fetchAlbums()).hasMore, null);
});

test("keep validated directory data with unknown pagination and still reject refused or malformed responses", async () => {
  class Api {}
  install(Api, value => value);
  const api = new Api();
  api.throttle = async () => {};
  api.getCookies = () => "TEST_ONLY";
  api.getUserId = () => "test-account";
  api.sign = { request: async () => ({
    boards: [{ id: "board", name: "虚构" }], data: { unrelated: true }, has_more: false
  }) };
  assert.equal((await api.fetchAlbums()).items.length, 1);
  api.sign.request = async () => ({ boards: [{ id: "board", name: "虚构" }] });
  const partial = await api.fetchAlbums();
  assert.equal(partial.items.length, 1);
  assert.equal(partial.hasMore, null);
  api.sign.request = async () => ({ unrelated: [] });
  await assert.rejects(api.fetchAlbums(), /格式/);
  api.sign.request = async () => ({ boards: [], has_more: "unknown" });
  await assert.rejects(api.fetchAlbums(), /完整性/);
  api.sign.request = async () => ({ notes: [] });
  await assert.rejects(api.fetchAlbumNotes("board", null), /完整性/);
  api.sign.request = async () => { throw Error("HTTP 406"); };
  await assert.rejects(api.fetchAlbums(), /HTTP 406/);
});

test("built plugin registers the album command and guarded Workspace request without startup requests", async () => {
  process.env.REDLINK_PLUGIN_DIR = require("node:path").resolve(__dirname, "../redlink-shiguang");
  const { loadPlugin, memoryVault } = require("./harness.cjs");
  const notices = [], events = [];
  const env = loadPlugin({ obsidianOverrides: { Notice: class { constructor(message) { notices.push(message); } } } });
  const plugin = new env.Plugin({ vault: memoryVault().vault, workspace: {
    on(name, handler) { const ref = { name, handler }; events.push(ref); return ref; }
  } });
  plugin.registerEvent = reference => { assert.ok(reference); };
  await plugin.onload();
  assert.ok(plugin.commands.some(command => command.id === "sync-albums"));
  const event = events.find(item => item.name === "redlink-shiguang:sync-album-request");
  assert.ok(event);
  event.handler({ albumId: "../bad", token: "TEST_ONLY" });
  assert.match(notices.at(-1), /请求格式/);
  assert.equal(env.lifecycle.network, 0);
  assert.equal(env.lifecycle.saves, 0);
});
