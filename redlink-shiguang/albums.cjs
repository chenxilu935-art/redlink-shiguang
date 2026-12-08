"use strict";

const ROOT = "小红书raw/RedNote";
const INDEX_PATH = ROOT + "/albums.json";
const albumId = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const noteId = value => typeof value === "string" && /^[a-f0-9]{24}$/.test(value);
const now = () => new Date().toISOString();
const STAGES = {
  account: "无法验证小红书账号。",
  read: "无法读取专辑索引。",
  fetch: "无法获取收藏专辑目录。",
  parse: "无法解析收藏专辑目录。",
  save: "无法保存专辑索引。"
};
const SAFE_REASONS = new Set([
  "请先登录小红书。",
  "登录状态已变化，请重新登录后同步。",
  "当前账号与 albums.json 所属账号不同。请先保留旧索引并切回对应账号，或在独立 Vault 同步。",
  "专辑索引格式无法读取，原文件已保留。",
  "专辑索引格式不支持，请先检查 albums.json，原文件已保留。",
  "专辑索引需要桌面文件系统 Vault。",
  "专辑索引路径无效。",
  "专辑索引不能是链接。",
  "专辑索引目录超出 Vault。",
  "专辑索引在同步期间已被修改，请重新发起同步。",
  "专辑分页响应无法确认完整性。",
  "专辑目录响应格式异常。",
  "专辑身份或名称缺失。",
  "专辑列表分页响应异常。",
  "专辑元数据无效，已保留现有索引。",
  "专辑列表分页没有新记录，已停止。",
  "专辑成员响应格式异常。",
  "专辑成员缺少原帖 ID。",
  "无效的专辑 ID。",
  "尚未找到这个专辑，请先刷新收藏专辑列表。",
  "已有收藏或媒体任务正在运行。",
  "插件或登录状态已变化，请重新发起同步。",
  "已取消专辑同步。"
]);

function safeReason(error) {
  if (SAFE_REASONS.has(error?.message)) return error.message;
  const http = /^HTTP (\d{3})\b/.exec(error?.message || "");
  if (http) {
    if (http[1] === "406") return "平台拒绝了当前请求（HTTP 406），尚未取得专辑数据，请稍后重试。";
    if (http[1] === "401" || http[1] === "403") return "平台未接受当前登录或访问权限，请重新核对登录。";
    if (http[1] === "429") return "平台限制了请求频率，请稍后重试。";
    return "来源返回 HTTP " + http[1] + "，请稍后重试。";
  }
  if (error?.name === "TimeoutError") return "请求超时，请稍后重试。";
  if (error?.code === "EACCES" || error?.code === "EPERM") return "本地文件访问被拒绝，请检查目录权限。";
  if (error?.code === "ENOSPC") return "磁盘空间不足，请检查可用空间。";
  if (error?.code === "EISDIR" || error?.code === "ENOTDIR") return "索引路径被同名文件或文件夹占用。";
  if (error?.code === "ENOENT") return "本地目录在操作期间发生变化，请核对目录。";
  return "操作未完成，请检查网络、登录状态和目录后重试。";
}

function failure(stage, error) {
  const result = new Error((STAGES[stage] || "") + safeReason(error));
  result.albumStage = stage;
  result.albumReason = safeReason(error);
  return result;
}

function errorMessage(error) {
  // Reconstruct only a finite reason, never forward a raw error based on a Chinese prefix.
  if (STAGES[error?.albumStage]) {
    const wrapped = { message: error.albumReason };
    const allowed = [...SAFE_REASONS].includes(error.albumReason) ||
      /^(平台拒绝了当前请求（HTTP 406），尚未取得专辑数据，请稍后重试。|平台未接受当前登录或访问权限，请重新核对登录。|平台限制了请求频率，请稍后重试。|来源返回 HTTP \d{3}，请稍后重试。|请求超时，请稍后重试。|本地文件访问被拒绝，请检查目录权限。|磁盘空间不足，请检查可用空间。|索引路径被同名文件或文件夹占用。|本地目录在操作期间发生变化，请核对目录。|操作未完成，请检查网络、登录状态和目录后重试。)$/.test(error.albumReason || "");
    return STAGES[error.albumStage] + (allowed ? wrapped.message : safeReason(null));
  }
  return safeReason(error);
}

function parseIndex(text) {
  if (text === null) return null;
  let data;
  try { data = JSON.parse(text); }
  catch { throw Error("专辑索引格式无法读取，原文件已保留。"); }
  if (!data || data.schemaVersion !== 1 || !/^sha256:[a-f0-9]{64}$/.test(data.accountKey) ||
      typeof data.updatedAt !== "string" || !Array.isArray(data.albums)) throw Error("专辑索引格式不支持，请先检查 albums.json，原文件已保留。");
  const ids = new Set();
  for (const album of data.albums) {
    if (!album || !albumId(album.id) || ids.has(album.id) || typeof album.name !== "string" ||
        !Array.isArray(album.noteIds) || album.noteIds.some(id => !noteId(id)) ||
        !(album.remoteTotal === null || Number.isSafeInteger(album.remoteTotal) && album.remoteTotal >= 0) ||
        typeof album.membershipComplete !== "boolean" || !(album.lastSyncAt === null || typeof album.lastSyncAt === "string")) {
      throw Error("专辑索引格式不支持，请先检查 albums.json，原文件已保留。");
    }
    ids.add(album.id);
  }
  return data;
}

function indexIO(plugin) {
  if (plugin._albumIO) return plugin._albumIO;
  const adapter = plugin.app.vault.adapter;
  if (typeof adapter.getBasePath !== "function") throw Error("专辑索引需要桌面文件系统 Vault。");
  const fs = require("node:fs/promises"), path = require("node:path"), crypto = require("node:crypto");
  const base = path.resolve(adapter.getBasePath());
  const target = path.resolve(base, INDEX_PATH);
  if (!target.startsWith(base + path.sep)) throw Error("专辑索引路径无效。");
  const read = async () => {
    try {
      if ((await fs.lstat(target)).isSymbolicLink()) throw Error("专辑索引不能是链接。");
      const realBase = await fs.realpath(base), realParent = await fs.realpath(path.dirname(target));
      if (!realParent.startsWith(realBase + path.sep)) throw Error("专辑索引目录超出 Vault。");
      return await fs.readFile(target, "utf8");
    }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  };
  return {
    read,
    async write(text, previous) {
      for (const folder of ["小红书raw", ROOT]) {
        if (!await adapter.exists(folder)) {
          try { await plugin.app.vault.createFolder(folder); }
          catch (error) { if (!await adapter.exists(folder)) throw error; }
        }
      }
      const realBase = await fs.realpath(base), realParent = await fs.realpath(path.dirname(target));
      if (!realParent.startsWith(realBase + path.sep)) throw Error("专辑索引目录超出 Vault。");
      if ((await fs.lstat(target).catch(error => { if (error.code === "ENOENT") return null; throw error; }))?.isSymbolicLink()) throw Error("专辑索引不能是链接。");
      if (await read() !== previous) throw Error("专辑索引在同步期间已被修改，请重新发起同步。");
      const temp = target + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
      await fs.writeFile(temp, text, { encoding: "utf8", flag: "wx" });
      // Same-directory atomic replacement keeps the last complete JSON on failure.
      await fs.rename(temp, target);
    }
  };
}

async function readIndex(plugin) {
  return parseIndex(await indexIO(plugin).read());
}

async function start(plugin) {
  if (plugin._albumRunning || plugin._inboxRunning || plugin._recoveringMedia) throw Error("已有收藏或媒体任务正在运行。");
  plugin._albumRunning = true;
  plugin._albumCancel = false;
  const cookies = plugin.settings.cookies;
  const current = () => !plugin._inboxUnloaded && plugin.settings.cookies === cookies;
  let stage = "account";
  try {
    if (!cookies) throw Error("请先登录小红书。");
    const userId = (await plugin.api.getMe())?.userId;
    if (typeof userId !== "string" || !userId || !current()) throw Error("登录状态已变化，请重新登录后同步。");
    const accountKey = "sha256:" + require("node:crypto").createHash("sha256").update(userId).digest("hex");
    stage = "read";
    const io = indexIO(plugin);
    let previous = await io.read();
    const data = parseIndex(previous) || { schemaVersion: 1, accountKey, updatedAt: now(), albums: [] };
    if (data.accountKey !== accountKey) throw Error("当前账号与 albums.json 所属账号不同。请先保留旧索引并切回对应账号，或在独立 Vault 同步。");
    const check = () => {
      if (!current()) throw Error("插件或登录状态已变化，请重新发起同步。");
      if (plugin._albumCancel) throw Error("已取消专辑同步。");
    };
    const save = async (allowCancelled = false) => {
      if (allowCancelled) { if (!current()) throw Error("登录状态已变化。"); }
      else check();
      data.updatedAt = now();
      const text = JSON.stringify(data, null, 2) + "\n";
      await io.write(text, previous);
      previous = text;
    };
    return { data, userId, check, save };
  } catch (error) {
    plugin._albumRunning = false;
    throw failure(stage, error);
  }
}

function pageCheck(page, cursors) {
  if (!page || !Array.isArray(page.items) || typeof page.hasMore !== "boolean") throw Error("专辑分页响应异常，已保留已知成员。");
  if (page.hasMore && (typeof page.cursor !== "string" || !page.cursor || cursors.has(page.cursor))) throw Error("专辑分页游标缺失或重复，已停止并保留已知成员。");
}

async function syncAlbums(plugin, helpers, onProgress = () => {}) {
  const job = await start(plugin);
  let stage = "fetch";
  try {
    let pageNumber = 1;
    const seen = new Set();
    do {
      job.check();
      stage = "fetch";
      const page = await plugin.api.fetchAlbums(pageNumber, job.userId);
      job.check();
      stage = "parse";
      if (!page || !Array.isArray(page.items) || typeof page.hasMore !== "boolean") throw Error("专辑列表分页响应异常。");
      let added = 0;
      for (const offered of page.items) {
        if (!albumId(offered?.id) || typeof offered.name !== "string" || !offered.name.trim()) throw Error("专辑元数据无效，已保留现有索引。");
        helpers.assertNoCredentials?.(offered.name);
        if (!seen.has(offered.id)) added++;
        seen.add(offered.id);
        let album = job.data.albums.find(item => item.id === offered.id);
        if (!album) {
          album = { id: offered.id, name: offered.name, noteIds: [], remoteTotal: null, membershipComplete: false, lastSyncAt: null };
          job.data.albums.push(album);
        }
        album.name = offered.name;
        if (Number.isSafeInteger(offered.remoteTotal) && offered.remoteTotal >= 0) album.remoteTotal = offered.remoteTotal;
        if (album.remoteTotal !== null && album.remoteTotal !== album.noteIds.length) album.membershipComplete = false;
      }
      stage = "save";
      await job.save();
      stage = "parse";
      onProgress({ checked: seen.size, pages: pageNumber, phase: "albums" });
      if (!page.hasMore) break;
      if (!added) throw Error("专辑列表分页没有新记录，已停止。");
      pageNumber++;
    } while (true);
    return job.data;
  } catch (error) {
    throw failure(stage, error);
  } finally { plugin._albumRunning = false; }
}

async function syncAlbum(plugin, id, helpers, onProgress = () => {}) {
  if (!albumId(id)) throw Error("无效的专辑 ID。");
  const job = await start(plugin);
  const album = job.data.albums.find(item => item.id === id);
  if (!album) { plugin._albumRunning = false; throw Error("尚未找到这个专辑，请先刷新收藏专辑列表。"); }
  const progress = { albumId: id, checked: 0, imported: 0, skipped: 0, failed: 0, pages: 0 };
  const index = new Map(), visited = new Set(), cursors = new Set(), attempted = new Set();
  try {
    album.membershipComplete = false;
    album.syncState = "running";
    delete album.lastError;
    await job.save();
    let cursor = null;
    do {
      job.check();
      const page = await plugin.api.fetchAlbumNotes(id, cursor);
      job.check();
      pageCheck(page, cursors);
      progress.pages++;
      for (const offered of page.items) {
        const note = helpers.idOf(offered?.id);
        if (!note) throw Error("专辑成员缺少有效原帖 ID，已停止并保留已知成员。");
        visited.add(note);
        if (!album.noteIds.includes(note)) album.noteIds.push(note);
      }
      album.syncProgress = { ...progress };
      await job.save();
      for (const offered of page.items) {
        job.check();
        const note = helpers.idOf(offered.id);
        if (attempted.has(note)) { progress.skipped++; continue; }
        attempted.add(note);
        const local = await helpers.existingIds(plugin.app.vault, helpers.parseYaml, index);
        const excluded = await helpers.excludedIds(plugin.app.vault);
        progress.checked++;
        if (local.has(note) || excluded.has(note)) { progress.skipped++; continue; }
        if (!offered.xsecToken) { progress.failed++; continue; }
        const detail = await plugin.api.fetchNoteDetail(note, offered.xsecToken);
        job.check();
        if (!detail || helpers.idOf(detail.id) !== note || typeof detail.desc !== "string") { progress.failed++; continue; }
        if ((await helpers.existingIds(plugin.app.vault, helpers.parseYaml, index)).has(note) || (await helpers.excludedIds(plugin.app.vault)).has(note)) { progress.skipped++; continue; }
        const path = await helpers.availablePath(plugin.app.vault, ROOT + "/Inbox", helpers.displayTitle(detail, offered), note);
        const value = { ...detail, id: note, title: helpers.displayTitle(detail, offered), cover: detail.cover || offered.cover || null, collectedAt: detail.collectedAt ?? offered.collectedAt ?? null };
        const saved = await plugin.writer.write(value, "Inbox", "", [], [], { inboxPath: path, noOverwrite: true, canWrite: () => { job.check(); return true; } });
        job.check();
        if (saved) progress.imported++; else progress.failed++;
        onProgress(progress);
      }
      album.syncProgress = { ...progress };
      await job.save();
      onProgress(progress);
      if (!page.hasMore) break;
      cursor = page.cursor;
      cursors.add(cursor);
    } while (true);
    if (album.remoteTotal !== null && visited.size < album.remoteTotal) throw Error("来源返回的成员少于专辑总数，已保留已知成员，请稍后继续同步。");
    album.noteIds = [...visited];
    album.membershipComplete = true;
    album.syncState = progress.failed ? "partial" : "complete";
    if (!progress.failed) album.lastSyncAt = now();
    await job.save();
    return progress;
  } catch (error) {
    album.syncState = "interrupted";
    album.syncProgress = { ...progress };
    const known = new Map([
      ["已取消专辑同步。", "已取消专辑同步。"],
      ["插件或登录状态已变化，请重新发起同步。", "插件或登录状态已变化，请重新发起同步。"],
      ["专辑分页响应异常，已保留已知成员。", "专辑分页响应异常，已保留已知成员。"],
      ["专辑分页游标缺失或重复，已停止并保留已知成员。", "专辑分页游标缺失或重复，已停止并保留已知成员。"],
      ["专辑成员缺少有效原帖 ID，已停止并保留已知成员。", "专辑成员缺少有效原帖 ID，已停止并保留已知成员。"],
      ["来源返回的成员少于专辑总数，已保留已知成员，请稍后继续同步。", "来源返回的成员少于专辑总数，已保留已知成员，请稍后继续同步。"]
    ]);
    album.lastError = known.get(error?.message) || helpers.remoteReason(error);
    // Do not persist a changed account's state into the previous account's index.
    try { await job.save(true); } catch {}
    throw Error("专辑同步已中断。" + album.lastError + "再次同步会从首页重新分页并跳过已有文章。");
  } finally { plugin._albumRunning = false; }
}

module.exports = { INDEX_PATH, parseIndex, readIndex, syncAlbums, syncAlbum, errorMessage };
