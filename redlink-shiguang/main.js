// Inlined from media-stage2.cjs for Obsidian's loader.
var ShiguangMedia = (() => {
const module = { exports: {} };
"use strict";

const { createHash } = require("node:crypto");
const IMAGE_EXTENSIONS = [".webp", ".jpg", ".png", ".gif", ".avif"];

function safeId(value) {
  return typeof value === "string" && /^[\w./-]{1,200}$/.test(value) ? value : null;
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function urlKey(value) {
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.pathname === "/") return "";
    const path = url.pathname.split("!")[0];
    return path ? "url-" + hash(url.hostname + path) : "";
  } catch { return ""; }
}

function keys(item) {
  if (!item) return [];
  return [
    item.resourceId && "id-" + hash(item.resourceId),
    item.resourceKey,
    urlKey(item.url),
  ].filter(Boolean);
}

function diskKeys(item) {
  return item.resourceId
    ? [keys(item)[0], item.resourceKey?.startsWith("url-") ? item.resourceKey : null].filter(Boolean)
    : keys(item);
}

function mediaItem(value, kind, index, sourceIndex, role = kind) {
  const resourceId = safeId(value?.resourceId);
  const resourceKey = typeof value?.resourceKey === "string" && /^(?:id|url)-[a-f0-9]{24}$/.test(value.resourceKey)
    ? value.resourceKey : resourceId ? "id-" + hash(resourceId) : urlKey(value?.url);
  return { kind, index, sourceIndex, role, resourceId, resourceKey: resourceKey || null, url: value?.url, path: value?.path };
}

function sameResource(left, right) {
  if (!left || !right || left.kind !== right.kind) return false;
  if (left.resourceId && right.resourceId) return left.resourceId === right.resourceId;
  const rightKeys = keys(right);
  return keys(left).some(key => rightKeys.includes(key));
}

function describe(note, legacyMedia) {
  const imageList = note.imageList || [];
  const hasVideo = Boolean(note.videoUrl || note.videoResourceId || note.videoDeclared || note.type === "video");
  const type = hasVideo ? "video" : "image";
  const images = imageList.filter(image => image.role !== "cover")
    .map((image, index) => mediaItem(image, "image", index, image.sourceIndex ?? index));
  const covers = hasVideo
    ? [note.videoCover, note.cover, ...imageList].filter(Boolean).map(image => mediaItem(image, "image", null, image.sourceIndex ?? null, "cover"))
    : [];
  const video = hasVideo ? mediaItem({ url: note.videoUrl, resourceId: note.videoResourceId }, "video", 0, 0) : null;
  const current = video ? [video] : images;
  const recoveryCandidates = video ? [video, ...covers] : images;
  const effective = Array.isArray(legacyMedia) && legacyMedia.length ? legacyMedia.map((old, index) => {
    if (!old || !["image", "video"].includes(old.kind) || !Number.isInteger(old.sourceIndex) || old.sourceIndex < 0) return null;
    const role = hasVideo && old.kind === "image" ? "cover" : old.kind;
    const original = mediaItem(old, old.kind, Number.isInteger(old.index) ? old.index : index, old.sourceIndex, role);
    const fresh = recoveryCandidates.find(item => sameResource(item, original)) || (
      !original.resourceId && !original.resourceKey
        ? recoveryCandidates.find(item => item.kind === original.kind && item.sourceIndex === original.sourceIndex)
        : null
    );
    if (!fresh) return { ...original, url: null };
    return { ...original, url: fresh.url, legacySlot: !old.status && sameResource(fresh, original),
      resourceId: fresh.resourceId ?? original.resourceId,
      resourceKey: original.resourceKey ?? fresh.resourceKey };
  }).filter(Boolean) : current;
  if (video && !effective.some(item => item.kind === "video")) {
    effective.push({ ...video, index: Math.max(-1, ...effective.map(item => item.index)) + 1 });
  }
  return { media: effective, covers, type };
}

function asPublic(item, path, status) {
  const { kind, index, sourceIndex, role, resourceId, resourceKey } = item;
  return { kind, index, sourceIndex, role, resourceId, resourceKey, path: path || null, status };
}

function mediaExtension(writer, item, bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const ftyp = data.length > 12 && String.fromCharCode(...data.subarray(4, 8)) === "ftyp";
  const imageBrand = /^(?:avif|avis|mif1|heic|heix|hevc|hevx)$/.test(String.fromCharCode(...data.subarray(8, 12)));
  if (item.kind === "video") return ftyp && !imageBrand ? ".mp4" : null;
  const extension = writer.sniffExt(bytes);
  return extension === ".avif" && !imageBrand ? null : extension;
}

async function prepare(writer, note, { recover = false, previous = null } = {}) {
  if (typeof note.id !== "string" || !/^[a-f0-9]{24}$/i.test(note.id)) throw new Error("Invalid note ID");
  const { vault } = writer;
  const root = writer.rootFolder;
  const id = note.id.toLowerCase();
  const directory = root + "/Cache/" + id;
  const { media, covers, type } = describe(note, recover ? previous?.media : null);
  const completed = new Map();
  const attemptedUrls = new Set();
  const oldCover = previous?.cover
    ? mediaItem(previous.cover, "image", null, previous.cover.sourceIndex ?? null, "cover")
    : null;

  async function existing(path, kind) {
    if (typeof path !== "string" || path.includes("\\") || !path.startsWith(directory + "/") &&
        !(kind === "image" && IMAGE_EXTENSIONS.some(ext => path === root + "/Covers/" + id + ext))) return null;
    const filename = path.split("/").at(-1);
    if (path.startsWith(directory + "/") && (path !== directory + "/" + filename ||
        filename.startsWith(".") || /[|\[\]#^\x00-\x1f]/.test(filename))) return null;
    const extensions = kind === "video" ? [".mp4"] : IMAGE_EXTENSIONS;
    if (!extensions.some(ext => filename.endsWith(ext))) return null;
    if (Array.isArray(vault.getAbstractFileByPath?.(path)?.children)) return null;
    return await vault.adapter.exists(path) ? path : null;
  }

  async function resolve(item, download) {
    const extensions = item.kind === "video" ? [".mp4"] : IMAGE_EXTENSIONS;
    const identifiers = keys(item).map(key => item.kind + "-" + key);
    const prefixes = diskKeys(item).map(key => item.kind + "-" + key);
    try {
      let path = identifiers.map(key => completed.get(key)).find(value => value && sameResource(value.item, item))?.path ||
        await existing(item.path, item.kind);
      if (!path && sameResource(item, oldCover)) path = await existing(previous.coverPath, "image");
      if (!path && item.legacySlot) {
        for (const ext of extensions) {
          path = await existing(directory + "/" + item.kind + "-" + (item.sourceIndex + 1) + ext, item.kind);
          if (path) break;
        }
      }
      for (const prefix of prefixes) {
        for (const ext of extensions) {
          if (!path) path = await existing(directory + "/" + prefix + ext, item.kind);
        }
        if (path) break;
      }
      if (!path && download && identifiers.length && urlKey(item.url) && !attemptedUrls.has(item.url)) {
        attemptedUrls.add(item.url);
        const bytes = await writer.fetchBinary(item.url);
        const ext = mediaExtension(writer, item, bytes);
        if (!ext || !extensions.includes(ext)) throw new Error("Invalid media format");
        path = directory + "/" + identifiers[0] + ext;
        await writer.ensureDir(directory);
        if (!await existing(path, item.kind)) await vault.adapter.writeBinary(path, bytes);
      }
      if (path) for (const key of identifiers) completed.set(key, { item, path });
      return asPublic(item, path, path ? "local" : download ? "failed" : "pending");
    } catch {
      return asPublic(item, null, download ? "failed" : "pending");
    }
  }

  let selectedCover = null;
  if (oldCover) {
    const path = await existing(previous.coverPath, "image").catch(() => null);
    if (path) selectedCover = asPublic(oldCover, path, "local");
  }
  if (type === "video" && !selectedCover?.path) {
    for (const cover of covers) {
      selectedCover = await resolve(cover, true);
      if (selectedCover.path) break;
    }
  }
  const results = [];
  for (const item of media) {
    const download = item.role !== "cover" && (recover || item.kind === "image" && type === "image");
    const resolved = await resolve(item, download);
    if (!selectedCover?.path && resolved.path && item.kind === "image") selectedCover = { ...resolved, role: "cover" };
    results.push(resolved);
  }
  // A later alias may yield a file for an earlier failed or pending slot.
  for (const [index, item] of media.entries()) {
    if (!results[index].path) {
      const local = await resolve(item, false);
      if (local.path) results[index] = local;
    }
  }
  return { media: results, coverPath: selectedCover?.path ?? null, cover: selectedCover, type };
}

module.exports = { describe, prepare };

return module.exports;
})();
// Inlined from albums.cjs for Obsidian's loader.
var ShiguangAlbums = (() => {
const module = { exports: {} };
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

return module.exports;
})();
// Inlined from inbox.cjs for Obsidian's loader.
var ShiguangInbox = (() => {
const module = { exports: {} };
"use strict";

const ROOT = "小红书raw/RedNote";
const INBOX = ROOT + "/Inbox";
const BOOKMARKS = ROOT + "/Bookmarks";
const EXCLUSIONS = ROOT + "/excluded-ids.json";
const LIMIT = 20;
const ID = /^[a-f0-9]{24}$/i;
const SOURCE = "当前小红书账号的收藏列表";
const PAGE_TTL = 5 * 60 * 1000;

function idOf(value) {
  return typeof value === "string" && ID.test(value) ? value.toLowerCase() : "";
}

function header(text) {
  return /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text)?.[1] ?? "";
}

function readId(text, parseYaml) {
  const data = header(text);
  if (parseYaml) {
    try {
      const parsed = idOf(parseYaml(data)?.id);
      if (parsed) return parsed;
    } catch {}
  }
  return idOf(/^id:[ \t]*["']?([a-f0-9]{24})["']?(?:[ \t]+#.*)?[ \t]*\r?$/im.exec(data)?.[1]);
}

function inFolder(path, folder) {
  return path.toLowerCase().startsWith(folder.toLowerCase() + "/");
}

async function existingIds(vault, parseYaml, index) {
  const ids = new Set();
  for (const file of vault.getMarkdownFiles()) {
    if (!inFolder(file.path, INBOX) && !inFolder(file.path, BOOKMARKS)) continue;
    const cached = index.get(file.path);
    const id = cached?.file === file && cached.mtime === file.stat?.mtime
      ? cached.id : readId(await vault.read(file), parseYaml);
    if (file.stat) index.set(file.path, { file, mtime: file.stat.mtime, id });
    if (id) ids.add(id);
  }
  return ids;
}

async function excludedIds(vault) {
  if (!await vault.adapter.exists(EXCLUSIONS)) return new Set();
  let ids;
  try { ids = JSON.parse(await vault.adapter.read(EXCLUSIONS))?.ids; } catch {}
  if (!Array.isArray(ids) || ids.some(value => !idOf(value))) {
    throw new Error("排除记录无法读取，请检查 excluded-ids.json。");
  }
  return new Set(ids.map(idOf));
}

function titleStem(title, id, suffix = "") {
  let stem = String(title ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .trim().replace(/[. ]+$/g, "") || id;
  if (stem.startsWith(".") || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)[ ]*(?:\.|$)/i.test(stem)) stem = "_" + stem;
  // Limit UTF-16 length without splitting an emoji surrogate pair.
  let shortened = "";
  for (const character of stem) {
    if (shortened.length + character.length > 120 - suffix.length) break;
    shortened += character;
  }
  return (shortened.replace(/[. ]+$/g, "") || id) + suffix;
}

function pathKey(path) {
  return path.normalize("NFC").toLowerCase();
}

async function availablePath(vault, folder, title, id, reserved = new Set()) {
  // getFiles omits folders. Check abstract files and the adapter as well.
  const occupied = new Set((vault.getAllLoadedFiles?.() ?? vault.getFiles()).map(file => pathKey(file.path)));
  for (let n = 1; ; n++) {
    const stem = titleStem(title, id, n === 1 ? "" : ` (${n})`);
    const path = `${folder}/${stem}.md`;
    const key = pathKey(path);
    if (!occupied.has(key) && !reserved.has(key) && !await vault.adapter.exists(path)) return path;
  }
}

function remoteReason(error) {
  const message = String(error?.message ?? "");
  if (/^(?:HTTP (?:401|403)\b|XHS错误 code=(?:-100|300011|300012)\b|未登录)|登录.*(?:失效|过期)/i.test(message)) return "登录状态不可用，请重新登录后再试。";
  if (/^(?:HTTP 429\b|XHS错误 code=(?:461|471)\b)/i.test(message)) return "平台限制了请求，请稍后手动重试。";
  if (error?.name === "TimeoutError") return "请求超时，请稍后手动重试。";
  return "来源请求失败，请检查网络或登录状态后重试。";
}

function displayTitle(detail, offered) {
  return [detail.title, offered.title].find(title => typeof title === "string" && title.trim())?.trim() || "";
}

function stopForAccountChange(result) {
  result.stop = "login";
  result.error = "插件或登录状态已变更，请重新发起获取。";
  return result;
}

async function run(plugin, parseYaml, onProgress = () => {}) {
  if (plugin._inboxRunning || plugin._albumRunning) throw new Error("已有收藏批次或专辑任务正在运行。");
  plugin._inboxRunning = true;
  const result = { source: SOURCE, checked: 0, attempted: 0, imported: [], skipped: [], failures: [], stop: "end" };
  const update = () => onProgress(result);
  try {
    const { vault } = plugin.app;
    const index = new Map();
    const excluded = await excludedIds(vault);
    const seen = await existingIds(vault, parseYaml, index);
    const cookies = plugin.settings.cookies;
    const canWrite = () => !plugin._inboxUnloaded && plugin.settings.cookies === cookies;
    if (!cookies) {
      result.stop = "login";
      result.error = "请先运行 RedLink 的「登录小红书」命令。";
      return result;
    }
    update();
    let userId = plugin.settings.userId;
    if (!userId || plugin._inboxAccount?.cookies !== cookies) {
      try {
        userId = (await plugin.api.getMe())?.userId;
        if (!userId) throw new Error("未登录");
      } catch (error) {
        result.stop = "login";
        result.error = remoteReason(error);
        return result;
      }
      if (!canWrite()) return stopForAccountChange(result);
      plugin.settings.userId = userId;
      plugin._inboxAccount = { userId, cookies, pages: new Map() };
    }
    const pages = plugin._inboxAccount.pages;
    const attempted = new Set();
    let cursor = null;
    const cursors = new Set();
    while (true) {
      if (!canWrite()) return stopForAccountChange(result);
      let page;
      try {
        const entry = pages.get(cursor);
        // Refresh the head each batch. Reuse a continuation only while it is fresh.
        page = cursor !== null && entry && Date.now() - entry.time < PAGE_TTL
          ? entry.page : await plugin.api.fetchBookmarks(cursor, LIMIT);
      } catch (error) {
        result.stop = error?.name === "InvalidCollectionPage" ? "pagination" : "network";
        result.error = result.stop === "pagination" ? "收藏列表响应格式异常，已停止本批。" : remoteReason(error);
        if (result.error.startsWith("登录状态")) result.stop = "login";
        return result;
      }
      if (!page || !Array.isArray(page.items) || typeof page.hasMore !== "boolean") {
        result.stop = "pagination";
        result.error = "收藏列表响应格式异常，已停止本批。";
        return result;
      }
      const badCursor = page.hasMore && (typeof page.cursor !== "string" || !page.cursor.trim() || cursors.has(page.cursor));
      if (cursor !== null && !badCursor && pages.get(cursor)?.page !== page) {
        pages.delete(cursor);
        pages.set(cursor, { time: Date.now(), page });
        if (pages.size > 12) pages.delete(pages.keys().next().value);
      }
      for (const offered of page.items) {
        if (!canWrite()) return stopForAccountChange(result);
        result.checked++;
        const noteId = idOf(offered?.id);
        const skipReason = !noteId ? "invalid_id" : excluded.has(noteId) ? "excluded" :
          seen.has(noteId) ? "already_imported" : attempted.has(noteId) ? "repeated_in_source" : "";
        if (skipReason) {
          result.skipped.push({ noteId: noteId || null, reason: skipReason });
          continue;
        }
        attempted.add(noteId);
        result.attempted++;
        update();
        let detail, detailError;
        if (!offered.xsecToken) {
          result.failures.push({ noteId, error: "来源未提供详情所需凭据。" });
        } else {
          try { detail = await plugin.api.fetchNoteDetail(noteId, offered.xsecToken); }
          catch (error) {
            detailError = remoteReason(error);
            if (detailError.startsWith("登录状态") || detailError.startsWith("平台限制")) {
              result.failures.push({ noteId, error: detailError });
              result.stop = detailError.startsWith("登录状态") ? "login" : "network";
              result.error = detailError;
              return result;
            }
          }
          if (!canWrite()) return stopForAccountChange(result);
          if (detailError || !detail || idOf(detail.id) !== noteId || typeof detail.desc !== "string") {
            result.failures.push({ noteId, error: detailError || "文章详情不可用或原帖 ID 不匹配。" });
          } else {
            try {
              // Re-read local identity after the request. A note can move while it is in flight.
              if ((await existingIds(vault, parseYaml, index)).has(noteId)) result.skipped.push({ noteId, reason: "already_imported" });
              else if ((await excludedIds(vault)).has(noteId)) result.skipped.push({ noteId, reason: "excluded" });
              else {
                const title = displayTitle(detail, offered);
                const note = { ...detail, id: noteId, title, cover: detail.cover || offered.cover || null, collectedAt: detail.collectedAt ?? offered.collectedAt ?? null };
                const path = await availablePath(vault, INBOX, title, noteId);
                const saved = await plugin.writer.write(note, "Inbox", "", [], [], { inboxPath: path, noOverwrite: true, canWrite });
                if (!canWrite() && !saved) return stopForAccountChange(result);
                if (saved) result.imported.push({ noteId, path: saved.path });
                else result.failures.push({ noteId, error: "写入时目标文件已被占用，可手动重试。" });
              }
            } catch (error) {
              result.failures.push({ noteId, error: error?.name === "CredentialInNote" ? "原帖文字包含认证参数，已跳过写入。" : "写入 Inbox 失败，请检查 Vault 后重试。" });
            }
          }
        }
        update();
        if (result.attempted === LIMIT) { result.stop = "limit"; return result; }
      }
      if (!page.hasMore) return result;
      if (badCursor) {
        result.stop = "pagination";
        result.error = "收藏列表的下一页游标缺失或重复，已停止本批。";
        return result;
      }
      cursor = page.cursor;
      cursors.add(cursor);
    }
  } finally { plugin._inboxRunning = false; }
}

function assertNoCredentials(text) {
  if (/(?:[?&]|&amp;|%3f|%26)(?:xsec_token|x-s(?:-common)?|cookie|web_session|a1|(?:x-amz-|x-oss-)?signature|token|auth_key|wssecret|x-amz-credential|x-oss-credential|policy|key-pair-id)(?:=|%3d)|(?:^|\s)(?:cookie\s*:\s*[^\r\n]+|(?:web_session|xsec_token)\s*=\s*\S+)/im.test(text)) {
    const error = new Error("Credential in article content");
    error.name = "CredentialInNote";
    throw error;
  }
}

const MEDIA_START = "<!-- redlink:media:start -->";
const MEDIA_END = "<!-- redlink:media:end -->";
const RECOVERY_PAGES = 10;

function mediaBody(media, prepared) {
  if (!media.length && prepared?.type !== "video") return "";
  const entries = media.map(item => {
    if (item.path) return "![[" + item.path + "]]";
    const label = item.kind === "video" ? "视频" : "图片 " + (item.sourceIndex + 1);
    return "[" + label + (item.status === "failed" ? " · 获取失败" : " · 待获取") + "]";
  });
  if (prepared?.coverPath && !media.some(item => item.path === prepared.coverPath)) entries.unshift("![[" + prepared.coverPath + "]]");
  else if ((prepared?.mediaType ?? prepared?.type) === "video" && !prepared.coverPath) entries.unshift("> [!redlink-video] 视频封面暂不可用");
  return [MEDIA_START, ...entries, MEDIA_END].join("\n\n");
}

function replaceMedia(text, originalHeader, prepared) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  // Patch only RedLink's generated, single-line fields. Preserve the remaining YAML and body.
  const fields = { media: prepared.media, coverPath: prepared.coverPath, cover: prepared.cover, mediaType: prepared.mediaType ?? prepared.type };
  let nextHeader = originalHeader;
  for (const [key, value] of Object.entries(fields)) {
    const property = new RegExp("^" + key + ":[^\\r\\n]*", "gm");
    const line = key + ": " + JSON.stringify(value ?? null);
    const matches = [...nextHeader.matchAll(property)];
    if (matches.length > 1 || (matches.length && !matches[0][0].slice(key.length + 1).trim())) {
      throw new Error("媒体属性格式已被修改，请先检查笔记属性。");
    }
    nextHeader = matches.length ? nextHeader.replace(property, () => line) : nextHeader + eol + line;
  }
  const delimiter = /^(?:\uFEFF)?---[ \t]*\r?\n/.exec(text)[0];
  const closing = text.slice(delimiter.length + originalHeader.length);
  const bodyStart = /^\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(closing)[0];
  let body = closing.slice(bodyStart.length);
  const start = body.lastIndexOf(MEDIA_START);
  const end = body.lastIndexOf(MEDIA_END);
  const generated = mediaBody(prepared.media, prepared).replace(/\n/g, eol);
  if (start >= 0 && end >= start && body.indexOf(MEDIA_START) === start && body.indexOf(MEDIA_END) === end) {
    body = body.slice(0, start) + generated + body.slice(end + MEDIA_END.length);
  } else if (start === -1 && end === -1 && generated) {
    body += eol + eol + generated + eol;
  }
  return delimiter + nextHeader + bodyStart + body;
}

async function findRecoveryDetail(plugin, id, current) {
  if (!current()) throw new Error("登录状态已变化，请重新执行补取。");
  const me = await plugin.api.getMe();
  if (!me?.userId) throw new Error("未登录");
  if (!current()) throw new Error("登录状态已变化，请重新执行补取。");
  plugin.settings.userId = me.userId;
  let cursor = null;
  const seen = new Set();
  for (let i = 0; i < RECOVERY_PAGES && current(); i++) {
    const page = await plugin.api.fetchBookmarks(cursor, LIMIT);
    const offer = page?.items?.find(item => idOf(item?.id) === id && item.xsecToken);
    if (offer && current()) {
      const detail = await plugin.api.fetchNoteDetail(id, offer.xsecToken);
      if (idOf(detail?.id) === id) return { ...detail, id, cover: detail.cover || offer.cover || null };
      return null;
    }
    if (!page?.hasMore || typeof page.cursor !== "string" || !page.cursor.trim() || seen.has(page.cursor)) break;
    cursor = page.cursor;
    seen.add(cursor);
  }
  return null;
}

async function recoverActiveMedia(plugin, parseYaml) {
  if (plugin._inboxRunning || plugin._recoveringMedia || plugin._albumRunning) throw new Error("已有收藏或媒体任务正在运行。");
  plugin._recoveringMedia = true;
  try {
    const file = plugin.app.workspace.getActiveFile();
    if (!file || (!inFolder(file.path, INBOX) && !inFolder(file.path, BOOKMARKS))) throw new Error("请先打开 Inbox 或 Bookmarks 中的小红书笔记。");
    const originalPath = file.path;
    const vault = plugin.app.vault;
    const text = await vault.read(file);
    const originalHeader = header(text);
    let previous;
    try { previous = parseYaml(originalHeader); } catch {}
    const id = idOf(previous?.id);
    if (!id || !Array.isArray(previous.media)) throw new Error("此笔记缺少可识别的原帖 ID 或媒体清单。");
    const summarize = ({ media, coverPath, mediaType, type }) => {
      const items = media.filter(Boolean);
      return {
        media: items.map(({ kind, index, sourceIndex, status, path, resourceId }) => ({ kind, index, sourceIndex, status, path, resourceId })),
        coverPath, mediaType: mediaType === "video" || type === "video" || items.some(item => item.kind === "video") ? "video" : "image",
        failed: items.filter(item => item.status === "failed").length,
        pending: items.filter(item => item.status === "pending").length
      };
    };
    const hasFile = async path => typeof path === "string" &&
      path.startsWith(ROOT + "/") && !/[\\\x00-\x1f]/.test(path) &&
      !path.split("/").some(part => !part || part.startsWith(".")) &&
      /\.(?:webp|jpe?g|png|gif|avif|mp4)$/i.test(path) && await vault.adapter.exists(path);
    const coverExists = await hasFile(previous.coverPath);
    const isVideo = previous.mediaType === "video" || previous.type === "video" || previous.media.some(item => item?.kind === "video");
    const bodyMedia = isVideo ? previous.media.filter(item => item?.kind !== "image") : previous.media;
    const mediaExists = await Promise.all(bodyMedia.map(item => item && hasFile(item.path)));
    if ((!isVideo && !previous.media.length && !previous.cover && !previous.coverPath) ||
        (coverExists && mediaExists.every(Boolean) && (!isVideo || bodyMedia.some(item => item?.kind === "video")))) return summarize(previous);
    const cookies = plugin.settings.cookies;
    if (!cookies) throw new Error("请先运行 RedLink 的「登录小红书」命令。");
    const current = () => !plugin._inboxUnloaded && plugin.settings.cookies === cookies && file.path === originalPath;
    let detail;
    try { detail = await findRecoveryDetail(plugin, id, current); }
    catch (error) { throw new Error(remoteReason(error)); }
    if (!detail) throw new Error("在当前账号的收藏列表中未找到可用来源，无法补取媒体。");
    if (!current()) throw new Error("笔记或登录状态已变化，请重新打开笔记补取。");
    const prepared = await ShiguangMedia.prepare(plugin.writer,
      isVideo ? { ...detail, videoDeclared: true } : detail, { recover: true, previous });
    if (!current()) throw new Error("笔记或登录状态已变化，请重新打开笔记补取。");
    let changed = false;
    await vault.process(file, latest => {
      if (latest !== text || !current()) return latest;
      changed = true;
      return replaceMedia(latest, originalHeader, prepared);
    });
    if (!changed) throw new Error("笔记在补取期间被修改，已保留编辑。请重新执行补取。");
    return summarize(prepared);
  } finally { plugin._recoveringMedia = false; }
}

async function previewTitleRenames(plugin, parseYaml) {
  const { vault } = plugin.app;
  const reserved = new Set();
  const plan = [];
  for (const file of vault.getMarkdownFiles()) {
    if (!inFolder(file.path, BOOKMARKS)) continue;
    const filename = file.path.split("/").at(-1);
    const nameId = idOf(filename.slice(0, -3));
    if (!nameId) continue;
    const text = await vault.read(file);
    if (readId(text, parseYaml) !== nameId) continue;
    let title;
    try { title = parseYaml(header(text))?.title; } catch { continue; }
    if (typeof title !== "string" || !title.trim() || pathKey(titleStem(title, nameId)) === nameId) continue;
    const path = await availablePath(vault, file.path.slice(0, -(filename.length + 1)), title, nameId, reserved);
    reserved.add(pathKey(path));
    plan.push({ from: file.path, to: path, id: nameId });
  }
  return plan;
}

async function applyTitleRenames(plugin, parseYaml, plan) {
  const { vault, fileManager } = plugin.app;
  const fresh = await previewTitleRenames(plugin, parseYaml);
  const renamed = [], skipped = [];
  for (const item of plan) {
    const file = vault.getAbstractFileByPath(item.from);
    if (!file || !fresh.some(next => next.from === item.from && next.to === item.to && next.id === item.id) || await vault.adapter.exists(item.to)) {
      skipped.push(item.from);
      continue;
    }
    try { await fileManager.renameFile(file, item.to); renamed.push(item.to); }
    catch { skipped.push(item.from); }
  }
  return { renamed, skipped };
}

function install(PluginClass, obsidian, Sign, Api, Writer, Settings, Albums) {
  PluginClass.prototype.runInboxCollection = function ({ onProgress } = {}) {
    if (this._recoveringMedia || this._albumRunning) throw new Error("已有媒体或专辑任务正在运行。");
    return run(this, obsidian.parseYaml, onProgress);
  };
  PluginClass.prototype.recoverActiveMedia = function () { return recoverActiveMedia(this, obsidian.parseYaml); };
  PluginClass.prototype.previewTitleRenames = function () { return previewTitleRenames(this, obsidian.parseYaml); };
  PluginClass.prototype.applyTitleRenames = function (plan) { return applyTitleRenames(this, obsidian.parseYaml, plan); };
  const unload = PluginClass.prototype.onunload;
  PluginClass.prototype.onunload = function () { this._inboxUnloaded = true; this._albumCancel = true; unload.call(this); };
  PluginClass.prototype.onload = async function () {
    this._inboxUnloaded = false;
    this._loginTimers = [];
    await this.loadSettings();
    this.settings.rootFolder = ROOT;
    this.sign = new Sign();
    this.api = new Api(this.sign, () => this.settings.cookies, () => this.settings.userId);
    this.writer = new Writer(this.app.vault, ROOT, true, url => this.sign.fetchBinary(url));
    const collect = async () => {
      if (this._inboxRunning || this._recoveringMedia || this._albumRunning) { new obsidian.Notice("已有收藏、专辑或媒体任务正在运行。"); return; }
      const status = new obsidian.Notice(`RedLink · ${SOURCE} · 正在检查…`, 0);
      const counts = result => `已保存 ${result.imported.length} 篇，跳过 ${result.skipped.length} 篇，失败 ${result.failures.length} 篇`;
      try {
        const result = await this.runInboxCollection({ onProgress: current => {
          status.setMessage(`RedLink · ${SOURCE}\n${current.attempted ? `正在处理第 ${current.attempted} / ${LIMIT} 篇` : "正在检查收藏列表"}\n${counts(current)}`);
        } });
        const ending = result.error ?? (result.stop === "end" ? "已到收藏列表末尾。" : "本批已达到 20 篇尝试上限。");
        const failures = result.failures.map(item => `${item.noteId} · ${item.error}`).join("\n");
        new obsidian.Notice(`RedLink · ${SOURCE}\n${counts(result)}\n${ending}${failures ? "\n" + failures : ""}`, failures ? 18000 : 8000);
      } catch (error) {
        new obsidian.Notice(error.message.startsWith("排除记录") ? error.message : "RedLink 无法读取本地收藏，请检查 Vault 后再试。");
      } finally { status.hide(); }
    };
    let settingsTab;
    const login = async () => {
      if (this._inboxRunning || this._recoveringMedia || this._albumRunning) { new obsidian.Notice("请等待当前任务结束再登录。"); return; }
      const tab = new Settings(this.app, this);
      tab.display = () => settingsTab?.display();
      try { await tab.openLogin(); }
      catch { this.openLoginModal(); }
    };
    const preview = async () => {
      let plan;
      try { plan = await this.previewTitleRenames(); }
      catch { new obsidian.Notice("无法读取旧笔记以生成重命名预览。"); return; }
      if (!plan.length) { new obsidian.Notice("没有需要恢复标题的已保留笔记。"); return; }
      const plugin = this;
      new class extends obsidian.Modal {
        onOpen() {
          this.contentEl.createEl("h2", { text: "恢复已保留笔记的标题" });
          const list = this.contentEl.createEl("ul");
          for (const item of plan) list.createEl("li", { text: `${item.from.split("/").at(-1)} → ${item.to.split("/").at(-1)}` });
          this.contentEl.createEl("p", { text: "使用 Obsidian 的重命名功能处理内部链接。只处理上面列出的笔记。" });
          this.contentEl.createEl("button", { text: "取消" }).onclick = () => this.close();
          this.contentEl.createEl("button", { text: `确认重命名 ${plan.length} 篇` }).onclick = async () => {
            this.close();
            try {
              const result = await plugin.applyTitleRenames(plan);
              new obsidian.Notice(`已重命名 ${result.renamed.length} 篇，跳过 ${result.skipped.length} 篇。`);
            } catch { new obsidian.Notice("无法完成重命名，请重新预览。"); }
          };
        }
      }(this.app).open();
    };
    this.addCommand({ id: "collect-new-favorites", name: "获取新收藏（最多20篇）", callback: collect });
    this.addCommand({ id: "login", name: "登录小红书", callback: login });
    const recover = async () => {
      const status = new obsidian.Notice("正在检查当前文章的媒体…", 0);
      try {
        const result = await this.recoverActiveMedia();
        new obsidian.Notice("本地媒体 " + result.media.filter(item => item?.status === "local").length +
          " 项，失败 " + result.failed + " 项，待获取 " + result.pending + " 项。" +
          (result.coverPath ? "" : " 封面暂不可用。"));
      } catch (error) {
        const message = String(error?.message || "");
        new obsidian.Notice(/^(?:已有收藏或媒体任务正在运行。|请先打开 Inbox 或 Bookmarks 中的小红书笔记。|此笔记缺少可识别的原帖 ID 或媒体清单。|请先运行 RedLink 的「登录小红书」命令。|在当前账号的收藏列表中未找到可用来源，无法补取媒体。|笔记或登录状态已变化，请重新打开笔记补取。|笔记在补取期间被修改，已保留编辑。请重新执行补取。|媒体属性格式已被修改，请先检查笔记属性。|登录状态不可用，请重新登录后再试。|平台限制了请求，请稍后手动重试。|请求超时，请稍后手动重试。|来源请求失败，请检查网络或登录状态后重试。)$/.test(message)
          ? message : "无法保存或检查媒体，请检查 Vault 后重试。");
      }
      finally { status.hide(); }
    };
    this.addCommand({ id: "recover-article-media", name: "补取当前文章的媒体", callback: recover });
    this.addCommand({ id: "preview-title-renames", name: "恢复已保留笔记的标题（先预览）", callback: preview });
    const plugin = this;
    const albumHelpers = { parseYaml: obsidian.parseYaml, existingIds, excludedIds, availablePath,
      displayTitle, remoteReason, idOf, assertNoCredentials, ROOT, INBOX };
    let selectedAlbum = "", albumMessage = "专辑目录只在你主动刷新时获取。", albumStatus;
    const showAlbumStatus = text => {
      albumMessage = text;
      if (albumStatus?.isConnected) albumStatus.setText(text);
    };
    const albumAction = async albumId => {
      if (!Albums) return;
      if (plugin._inboxRunning || plugin._recoveringMedia || plugin._albumRunning) {
        new obsidian.Notice("已有收藏、专辑或媒体任务正在运行。"); return;
      }
      const notice = new obsidian.Notice(albumId ? "正在同步完整专辑…" : "正在刷新收藏专辑目录…", 0);
      const update = result => {
        const message = `已检查 ${result.checked || 0} 篇，保存 ${result.imported || 0} 篇，跳过 ${result.skipped || 0} 篇，失败 ${result.failed || 0} 篇。`;
        notice.setMessage(message);
        showAlbumStatus(message);
      };
      try {
        if (albumId) {
          const result = await Albums.syncAlbum(plugin, albumId, albumHelpers, update);
          update(result);
          new obsidian.Notice("本次专辑任务已结束。请查看专辑的成员遍历状态。", 8000);
        } else {
          const index = await Albums.syncAlbums(plugin, albumHelpers);
          showAlbumStatus(`已保存 ${index.albums.length} 个专辑。选择后可同步完整专辑。`);
          new obsidian.Notice(albumMessage);
        }
      } catch (error) {
        // Only engine-owned messages are shown. Raw transport failures may contain authenticated URLs.
        showAlbumStatus(Albums.errorMessage(error));
        new obsidian.Notice(albumMessage, 10000);
      } finally {
        notice.hide();
        if (!plugin._inboxUnloaded && settingsTab?.containerEl.isConnected) settingsTab.display();
      }
    };
    if (Albums) {
      this.addCommand({ id: "sync-albums", name: "刷新收藏专辑列表", callback: () => albumAction() });
      const requestAlbum = request => {
        if (!request || Array.isArray(request) || typeof request !== "object" ||
            Object.keys(request).length !== 1 || typeof request.albumId !== "string" ||
            !/^[a-zA-Z0-9_-]{1,128}$/.test(request.albumId)) {
          new obsidian.Notice("专辑请求格式无效，请提供有效的 albumId。"); return;
        }
        void albumAction(request.albumId);
      };
      if (this.app.workspace?.on && this.registerEvent) {
        this.registerEvent(this.app.workspace.on("redlink-shiguang:sync-album-request", requestAlbum));
      }
    }
    settingsTab = new class extends obsidian.PluginSettingTab {
      display() {
        const container = this.containerEl;
        container.empty();
        container.createEl("h2", { text: "RedLink（拾光室适配版）" });
        new obsidian.Setting(container).setName("小红书账号")
          .setDesc(plugin.settings.cookies ? "已保存登录信息。采集时会检查登录是否有效。" : "尚未登录。登录后可获取收藏。")
          .addButton(button => button.setButtonText(plugin.settings.cookies ? "重新登录小红书" : "登录小红书")
            .onClick(login));
        new obsidian.Setting(container).setName("收藏目录").setDesc(ROOT);
        new obsidian.Setting(container).setName("获取新收藏")
          .setDesc("每批最多尝试 20 篇新收藏，保存到 Inbox。")
          .addButton(button => button.setButtonText("获取新收藏（最多20篇）").onClick(collect));
        if (Albums) {
          const generation = (this.albumGeneration || 0) + 1;
          this.albumGeneration = generation;
          new obsidian.Setting(container).setName("小红书收藏专辑")
            .setDesc("先刷新你账号中的专辑目录，再选择要完整同步的专辑。")
            .addButton(button => button.setButtonText("刷新收藏专辑列表").onClick(() => albumAction()));
          const albumArea = container.createDiv();
          albumStatus = container.createEl("p", { text: albumMessage, attr: { role: "status" } });
          new obsidian.Setting(container).setName("中断专辑同步")
            .setDesc("保留已经保存的文章与成员，下次可重新分页并跳过本地文章。")
            .addButton(button => button.setButtonText("停止当前专辑任务").onClick(() => {
              if (!plugin._albumRunning) { new obsidian.Notice("当前没有专辑任务。"); return; }
              plugin._albumCancel = true;
              showAlbumStatus("正在停止专辑任务，已保存内容会保留。");
            }));
          void Albums.readIndex(plugin).then(index => {
            if (plugin._inboxUnloaded || this.albumGeneration !== generation) return;
            const albums = index?.albums || [];
            if (!albums.length) { albumArea.createEl("p", { text: "尚无本地专辑目录。" }); return; }
            if (!albums.some(album => album.id === selectedAlbum)) selectedAlbum = albums[0].id;
            new obsidian.Setting(albumArea).setName("选择收藏专辑")
              .addDropdown(dropdown => {
                for (const album of albums) dropdown.addOption(album.id, `${album.name} · ${album.id}`);
                dropdown.setValue(selectedAlbum).onChange(value => { selectedAlbum = value; });
              })
              .addButton(button => button.setButtonText("同步完整专辑").onClick(() => albumAction(selectedAlbum)));
            for (const album of albums) {
              albumArea.createEl("p", { text: `${album.name} · 已确认 ${album.noteIds.length} 篇` +
                (album.remoteTotal === null ? "" : ` / 来源总数 ${album.remoteTotal}`) +
                (album.membershipComplete ? " · 成员分页已遍历" : " · 成员分页尚未完整遍历") });
            }
          }).catch(() => {
            if (this.albumGeneration === generation && !plugin._inboxUnloaded) {
              albumArea.createEl("p", { text: "专辑索引暂不可读。原文件已保留，请检查目录或索引格式。" });
            }
          });
        }
        new obsidian.Setting(container).setName("当前文章媒体")
          .setDesc("打开 Inbox 或 Bookmarks 中的文章，再补取其待获取媒体。")
          .addButton(button => button.setButtonText("补取当前文章的媒体").onClick(recover));
        new obsidian.Setting(container).setName("媒体下载方式")
          .setDesc("图文收藏保存正文图片；视频收藏先保存封面，视频由你主动补取。已有本地媒体会复用。");
      }
    }(this.app, this);
    this.addSettingTab(settingsTab);
  };
}

module.exports = { mediaBody, assertNoCredentials, install, existingIds, excludedIds, availablePath,
  displayTitle, remoteReason, idOf, ROOT, INBOX };

return module.exports;
})();

// REDLINK_MEDIA_BEGIN - embedded from redlink-media.js for Obsidian plugin loading
var RedLinkMedia = (() => {
"use strict";

// RedLink 1.5.0 extension: keep collection/login code intact; media is explicit.
function describeMedia(note) {
  const media = (note.imageList || []).filter(image => image.role !== "cover").map((image, index) => ({
    kind: "image", index, sourceIndex: image.sourceIndex ?? index,
    role: image.role || "image", resourceId: image.resourceId || null,
    url: image.url
  }));
  if (note.videoUrl) media.push({ kind: "video", index: media.length, sourceIndex: 0, role: "video", resourceId: null, url: note.videoUrl });
  return media;
}

function sameResource(a, b) {
  if (!a || !b) return false;
  if (a.resourceId && b.resourceId) return a.resourceId === b.resourceId;
  function key(value) { try { const url = new URL(value); return url.host + url.pathname.split("!")[0]; } catch { return ""; } }
  const first = key(a.url);
  return !!first && first === key(b.url);
}

function coverFromRaw(raw, images) {
  const value = raw.cover ?? raw.video?.cover ?? raw.video?.image;
  const cover = value ? {
    url: typeof value === "string" ? value : value.url_default ?? value.url ?? "",
    resourceId: value.file_id ?? value.id ?? null, role: "cover", sourceIndex: null
  } : images.length ? { ...images[0], role: "cover" } : null;
  if (cover) cover.sourceIndex = images.find(image => sameResource(image, cover))?.sourceIndex ?? null;
  return cover;
}

async function saveCover(writer, note, legacyFolder, previousText = null) {
  let previousCover = null;
  try { previousCover = JSON.parse(scalar(frontmatter(previousText || ""), "cover") || "null"); } catch {}
  const previousPath = scalar(frontmatter(previousText || ""), "coverPath");
  const cover = note.cover || (note.imageList?.length ? { ...note.imageList[0], role: "cover" } : previousCover);
  if (previousPath && previousPath !== "null" && previousPath.startsWith(writer.rootFolder + "/") && !previousPath.split("/").some(p => p.startsWith(".")) && await writer.vault.adapter.exists(previousPath)) return { cover, coverPath: previousPath };
  if (!cover?.url) return { cover: cover || null, coverPath: null };
  try {
    const formats = [".webp", ".jpg", ".png", ".gif", ".avif"];
    const prefix = `${writer.rootFolder}/Covers/${note.id}`;
    for (const ext of formats) if (await writer.vault.adapter.exists(prefix + ext)) return { cover, coverPath: prefix + ext };
    const image = note.imageList?.find(item => sameResource(item, cover));
    if (image && legacyFolder) for (const ext of formats) {
      const old = `${legacyFolder}/${(image.sourceIndex ?? 0) + 1}${ext}`;
      if (await writer.vault.adapter.exists(old)) return { cover, coverPath: old };
    }
    if (image) for (const ext of formats) {
      const cached = `${writer.rootFolder}/Cache/${note.id}/image-${(image.sourceIndex ?? 0) + 1}${ext}`;
      if (await writer.vault.adapter.exists(cached)) return { cover, coverPath: cached };
    }
    // Prefer the article image URL when it represents the same resource.
    const bytes = await writer.fetchBinary(image?.url || cover.url);
    const ext = writer.sniffExt(bytes);
    if (!ext) return { cover, coverPath: null };
    await writer.ensureDir(`${writer.rootFolder}/Covers`);
    const path = prefix + ext;
    await writer.vault.adapter.writeBinary(path, bytes);
    return { cover, coverPath: path };
  } catch { return { cover, coverPath: null }; }
}

function localAddedAt(previousText) {
  return previousText === null ? new Date().toISOString() : scalar(frontmatter(previousText), "localAddedAt") || null;
}

function cachePath(value, root) {
  if (typeof value !== "string" || !value || value.includes("\\") || /[:\x00-\x1f]/.test(value)) throw new Error("Invalid cacheFolder: use a Vault-relative folder");
  const parts = value.split("/");
  if (parts.some(p => !p || p.startsWith(".") || /[. ]$/.test(p) || /[<>\"|?*]/.test(p))) throw new Error("Invalid cacheFolder");
  const target = value.toLowerCase(), base = root.toLowerCase();
  if (target === base || ["bookmarks", "media", "covers", "posts", "likes", "users", "search"].some(p => target === `${base}/${p}` || target.startsWith(`${base}/${p}/`))) throw new Error("cacheFolder must not contain original articles or media");
  return value;
}

function frontmatter(text) {
  return /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] || "";
}
function scalar(header, key) {
  const value = new RegExp(`^${key}:\\s*(.+)$`, "m").exec(header)?.[1]?.trim();
  if (!value) return "";
  if (value.startsWith('"')) { try { return JSON.parse(value); } catch { return ""; } }
  return value.replace(/^'(.*)'$/, "$1");
}

function safeError(error) {
  return String(error?.message || error).replace(/https?:\/\/[^\s"'<>]+/gi, "[media URL]").replace(/xsec_token=[^\s&]+/gi, "xsec_token=[redacted]");
}

function isMp4(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  return data.length > 12 && data[4] === 102 && data[5] === 116 && data[6] === 121 && data[7] === 112;
}

async function fetchArticleMedia(plugin, { noteId, cacheFolder } = {}) {
  if (typeof noteId !== "string" || !/^[a-f0-9]{24}$/i.test(noteId)) throw new Error("Invalid noteId");
  noteId = noteId.toLowerCase();
  const root = plugin.settings.rootFolder.replace(/\/+$/, "");
  const folder = cachePath(cacheFolder, root);
  const vault = plugin.app.vault;
  let text;
  for (const file of vault.getMarkdownFiles().filter(f => f.path.startsWith(root + "/"))) {
    const candidate = await vault.read(file);
    if (String(scalar(frontmatter(candidate), "id")).toLowerCase() === noteId) { text = candidate; break; }
  }
  if (text === undefined) throw new Error("Article not found in the configured RedLink folder");
  const header = frontmatter(text);
  let cover = null;
  try { cover = JSON.parse(scalar(header, "cover") || "null"); } catch {}
  const coverPath = scalar(header, "coverPath");
  let media;
  const encoded = /^media:\s*(\[.*\])\s*$/m.exec(header)?.[1];
  if (encoded) {
    media = JSON.parse(encoded);
    if (!Array.isArray(media)) throw new Error("Invalid media manifest");
  }
  const token = (() => { try { return new URL(scalar(header, "url")).searchParams.get("xsec_token") || ""; } catch { return ""; } })();
  // Legacy articles already have local embeds; do not redownload their media.
  if (!media) {
    const assets = [], failures = [];
    let index = 0, imageIndex = 0, videoIndex = 0;
    for (const match of text.matchAll(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
      const path = match[1];
      if (path.startsWith(root + "/Media/") && !path.split("/").some(p => p === "..")) {
        const kind = /\.mp4$/i.test(path) ? "video" : "image";
        const item = { index: index++, sourceIndex: kind === "video" ? videoIndex++ : imageIndex++, kind, path, reused: true };
        if (await vault.adapter.exists(path)) assets.push(item);
        else failures.push({ index: item.index, sourceIndex: item.sourceIndex, kind, error: "Existing local media is missing" });
      }
    }
    if (index) return { noteId, assets, failures };
  }
  let refreshed = false, refreshPromise;
  function refresh() {
    return refreshPromise ||= (async () => {
    if (!token) throw new Error("source_token_required: reopen the source article or update its source link");
    const detail = await plugin.api.fetchNoteDetail(noteId, token);
    if (!detail || String(detail.id).toLowerCase() !== noteId) throw new Error("detail_unavailable");
    refreshed = true;
    return describeMedia(detail);
    })();
  }
  if (!media) media = await refresh();
  const assets = [], failures = [];
  let refreshedMedia;
  for (const item of media) {
    try {
      if (!["image", "video"].includes(item.kind) || !Number.isInteger(item.sourceIndex) || item.sourceIndex < 0) throw new Error("Invalid media entry");
      if (item.kind === "image" && sameResource(item, cover) && coverPath && coverPath !== "null" && coverPath.startsWith(root + "/") && !coverPath.split("/").some(p => p.startsWith(".")) && await vault.adapter.exists(coverPath)) {
        assets.push({ index: item.index, sourceIndex: item.sourceIndex, kind: item.kind, path: coverPath, reused: true });
        continue;
      }
      const prefix = `${folder}/${noteId}/${item.kind}-${item.sourceIndex + 1}`;
      let path;
      for (const ext of item.kind === "video" ? [".mp4"] : [".webp", ".jpg", ".png", ".gif", ".avif"]) {
        if (await vault.adapter.exists(prefix + ext)) { path = prefix + ext; break; }
      }
      if (path) { assets.push({ index: item.index, sourceIndex: item.sourceIndex, kind: item.kind, path, reused: true }); continue; }
      async function download(url) {
        if (typeof url !== "string" || !/^https?:\/\//i.test(url)) throw new Error("Invalid media URL");
        const bytes = await plugin.sign.fetchBinary(url.replace(/^http:/i, "https:"));
        const ext = item.kind === "image" ? plugin.writer.sniffExt(bytes) : isMp4(bytes) ? ".mp4" : null;
        if (!ext) throw new Error("Unrecognized or empty media response");
        return { bytes, ext };
      }
      let result;
      try { result = await download(item.url); }
      catch (error) {
        if (refreshed && !refreshedMedia) throw error;
        refreshedMedia ||= await refresh();
        const current = refreshedMedia.find(m => m.kind === item.kind && m.sourceIndex === item.sourceIndex && m.role === item.role);
        if (!current) throw new Error("Media no longer available in source detail");
        result = await download(current.url);
      }
      await plugin.writer.ensureDir(`${folder}/${noteId}`);
      path = prefix + result.ext;
      await vault.adapter.writeBinary(path, result.bytes);
      assets.push({ index: item.index, sourceIndex: item.sourceIndex, kind: item.kind, path, reused: false });
    } catch (error) {
      failures.push({ index: item.index, sourceIndex: item.sourceIndex, kind: item.kind, error: safeError(error) });
    }
  }
  return { noteId, assets, failures };
}

function install(PluginClass) {
  PluginClass.prototype.fetchArticleMedia = function (options) { return fetchArticleMedia(this, options).catch(error => { throw new Error(safeError(error)); }); };
}

return { describeMedia, fetchArticleMedia, install, coverFromRaw, sameResource, saveCover, localAddedAt };

})();
// REDLINK_MEDIA_END
var Ne=Object.create;var wt=Object.defineProperty;var Re=Object.getOwnPropertyDescriptor;var Me=Object.getOwnPropertyNames;var De=Object.getPrototypeOf,Fe=Object.prototype.hasOwnProperty;var Le=(n,t)=>{for(var e in t)wt(n,e,{get:t[e],enumerable:!0})},Jt=(n,t,e,s)=>{if(t&&typeof t=="object"||typeof t=="function")for(let i of Me(t))!Fe.call(n,i)&&i!==e&&wt(n,i,{get:()=>t[i],enumerable:!(s=Re(t,i))||s.enumerable});return n};var Y=(n,t,e)=>(e=n!=null?Ne(De(n)):{},Jt(t||!n||!n.__esModule?wt(e,"default",{value:n,enumerable:!0}):e,n)),Be=n=>Jt(wt({},"__esModule",{value:!0}),n);var Fs={};Le(Fs,{default:()=>$t});module.exports=Be(Fs);var f=require("obsidian");var Nt={general:"\u7EFC\u5408",time_descending:"\u6700\u65B0",popularity_descending:"\u6700\u591A\u70B9\u8D5E",comment_count_descending:"\u6700\u591A\u8BC4\u8BBA",collect_count_descending:"\u6700\u591A\u6536\u85CF"},Z={posts:"\u4E2A\u4EBA\u5E16\u5B50",bookmarks:"\u6536\u85CF",likes:"\u70B9\u8D5E"},qt={posts:"Posts",bookmarks:"Bookmarks",likes:"Likes"},Yt={cookies:"",a1Cookie:"",userId:"",userName:"",rootFolder:"\u5c0f\u7ea2\u4e66raw/RedNote",syncTarget:"bookmarks",syncBatchSize:5,autoSyncEnabled:!1,syncIntervalMinutes:10,syncTags:!0,syncAlbums:!1,enableAiClassify:!1,openaiApiKey:"",openaiBaseUrl:"https://api.openai.com/v1",openaiModel:"gpt-4o-mini",aiCategories:[],syncCursors:{posts:null,bookmarks:null,likes:null},syncedIds:{posts:[],bookmarks:[],likes:[]},allSynced:{posts:!1,bookmarks:!1,likes:!1},searchKeywords:[],searchSort:"general",searchNoteType:"\u4E0D\u9650",searchTimeFilter:"\u4E0D\u9650",searchRangeFilter:"\u4E0D\u9650",searchPosFilter:"\u4E0D\u9650",searchBatchSize:20,autoSearchEnabled:!1,searchIntervalMinutes:60,searchPages:{},searchedNoteIds:{},searchAllSynced:{},enableAiTagging:!1,hotspotCategories:[],followedAccounts:[],followMinDelayMin:1,followMaxDelayMin:10,autoFollowEnabled:!1,followIntervalMinutes:60,enableCommentSync:!1,commentMaxCount:100,enableSearchCommentSync:!1,searchCommentMaxCount:100,enableFollowCommentSync:!1,followCommentMaxCount:100};var me=require("obsidian");var G=Y(require("crypto")),Zt=["Google Inc. (Intel)|ANGLE (Intel, Intel(R) HD Graphics 520 (0x1912) Direct3D11 vs_5_0 ps_5_0, D3D11)","Google Inc. (Intel)|ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00003EA0) Direct3D11 vs_5_0 ps_5_0, D3D11)","Google Inc. (Intel)|ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E9B) Direct3D11 vs_5_0 ps_5_0, D3D11)","Google Inc. (Intel)|ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x000046A8) Direct3D11 vs_5_0 ps_5_0, D3D11)","Google Inc. (AMD)|ANGLE (AMD, AMD Radeon Graphics (0x00001636) Direct3D11 vs_5_0 ps_5_0, D3D11)","Google Inc. (AMD)|ANGLE (AMD, AMD Radeon RX 580 2048SP (0x00006FDF) Direct3D11 vs_5_0 ps_5_0, D3D11)","Google Inc. (NVIDIA)|ANGLE (NVIDIA, NVIDIA GeForce GTX 1060 6GB (0x000010DE) Direct3D11 vs_5_0 ps_5_0, D3D11)","Google Inc. (NVIDIA)|ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x0000250F) Direct3D11 vs_5_0 ps_5_0, D3D11)","Google Inc. (NVIDIA)|ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 (0x00002786) Direct3D11 vs_5_0 ps_5_0, D3D11)"],Qt={resolutions:["1366;768","1600;900","1920;1080","2560;1440","3840;2160"],weights:[.25,.15,.4,.15,.05]},He="PDF Viewer,Chrome PDF Viewer,Chromium PDF Viewer,Microsoft Edge PDF Viewer,WebKit built-in PDF",Oe='system-ui, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Noto Color Emoji", -apple-system, "Segoe UI", Roboto, Ubuntu, Cantarell, "Noto Sans", sans-serif, BlinkMacSystemFont, "Helvetica Neue", Arial, "PingFang SC", "PingFang TC", "PingFang HK", "Microsoft Yahei", "Microsoft JhengHei"',se="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/",Ue="ZmserbBoHQtNP+wOcza/LpngG8yJq42KWYj0DSfdikx3VT16IlUAFM97hECvuRX5",Xe="MfgqrsbcyzPQRStuvC7mn501HIJBo2DEFTKdeNOwxWXYZap89+/A4UVLhijkl63G",ze="71a302257793271ddd273bcee3e4b98d9d7935e1da33f5765e2ea8afb6dc77a51a499d23b67c20660025860cbf13d4540d92497f58686c574e508f46e1956344f39139bf4faf22a3eef120b79258145b2feb5193b6478669961298e79bedca646e1a693a926154a5a7a1bd1cf0dedb742f917a747a1e388b234f2277516db7116035439730fa61e9822a0eca7bff72d8",je=[121,104,96,41],Ve=144,te=[115,248,83,102,103,201,181,131,99,94,4,68,250,132,21],Ge=[0,1,18,1,0,0,0,0,0,0,3,0,0,0,0],Ke=[2,97,51,16],We=[1831565813,461845907,2246822507,3266489909],z=4294967295,ne="4.2.6",Mt="xhs-pc-web",ie="Windows",Je="mns0301_",qe="XYS_",Ye="xhswebmplfbt",oe="abcdef0123456789",pt="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0",Ze={s0:5,s1:"",x0:"1",x1:ne,x2:ie,x3:Mt,x4:"4.86.0",x5:"",x6:"",x7:"",x8:"",x9:-596800761,x10:0,x11:"normal"},Qe={x0:ne,x1:Mt,x2:ie,x3:"",x4:""};function re(n,t){let e=new Map;for(let s=0;s<n.length;s++)e.set(n.charCodeAt(s),t.charCodeAt(s));return e}function ae(n,t){let e=[];for(let s=0;s<n.length;s++){let i=n.charCodeAt(s);e.push(String.fromCharCode(t.get(i)??i))}return e.join("")}var ts=re(se,Ue),es=re(se,Xe);function Rt(n){let t=typeof n=="string"?Buffer.from(n,"utf-8"):Buffer.from(n);return ae(t.toString("base64"),ts)}function ss(n){return ae(Buffer.from(n).toString("base64"),es)}function ht(n,t){return Math.floor(Math.random()*(t-n+1))+n}function Q(n,t=4){if(t<=4){let s=[];for(let i=0;i<t;i++)s.push(n&255),n=n>>>8;return s}let e=Buffer.alloc(t);return e.writeBigUInt64LE(BigInt(n)),Array.from(e)}function ce(n){let t=new Uint8Array(n.length/2);for(let e=0;e<n.length;e+=2)t[e/2]=parseInt(n.substring(e,e+2),16);return t}function j(n,t){return(n<<t|n>>>32-t)>>>0}function ns(n){let[t,e,s,i]=We,c=n.length;t=(t^c)>>>0,e=(e^c<<8&z)>>>0,s=(s^c<<16&z)>>>0,i=(i^c<<24&z)>>>0;let a=Buffer.from(n);for(let g=0;g<Math.floor(c/8);g++){let m=a.readUInt32LE(g*8),w=a.readUInt32LE(g*8+4);t=j(t+m&z^s,7),e=j((m^e)+i&z,11),s=j(s+w&z^t,13),i=j((i^w)+e&z,17)}let o=(t^c)>>>0,u=(e^o)>>>0,l=(s+u&z)>>>0,d=(i^l)>>>0;t=(j(o,9)+j(l,17)&z)>>>0,e=(j(u,13)^j(d,19))>>>0,s=(j(l,17)+t&z)>>>0,i=(j(d,19)^e)>>>0;let h=[];for(let g of[t,e,s,i])h.push(...Q(g,4));return h}function is(n){let t=n.indexOf("{"),e=n.indexOf("?");return t!==-1&&e!==-1?n.substring(0,Math.min(t,e)):t!==-1?n.substring(0,t):e!==-1?n.substring(0,e):n}function os(n,t,e,s){let i=[];i.push(...je);let c=G.default.randomBytes(4).readUInt32LE(0),a=Q(c,4);i.push(...a);let o=a[0],u=Math.floor(s*1e3),l=Q(u,8);i.push(...l),i.push(...Q(Math.floor((s-ht(10,50))*1e3),8)),i.push(...Q(ht(15,50),4)),i.push(...Q(ht(1e3,1200),4)),i.push(...Q(Buffer.byteLength(e,"utf-8"),4));let d=ce(n);for(let b=0;b<8;b++)i.push(d[b]^o);i.push(52);let h=Buffer.from(t,"utf-8");for(let b=0;b<52;b++)i.push(b<h.length?h[b]:0);i.push(10);let g=Buffer.from(Mt,"utf-8");for(let b=0;b<10;b++)i.push(b<g.length?g[b]:0);i.push(1),i.push(o^te[0]);for(let b=1;b<15;b++)i.push(te[b]^Ge[b]);let m=G.default.createHash("md5").update(is(e),"utf-8").digest("hex"),w=[];for(let b=0;b<32;b+=2)w.push(parseInt(m.substring(b,b+2),16));let T=ns([...l,...w]);i.push(...Ke);for(let b of T)i.push(b^o);return i}function rs(n){let t=ce(ze),e=new Uint8Array(n.length);for(let s=0;s<n.length;s++)e[s]=(n[s]^(s<t.length?t[s]:0))&255;return e}var ee=3988292384,bt=null;function as(n){if(!bt){bt=new Uint32Array(256);for(let s=0;s<256;s++){let i=s;for(let c=0;c<8;c++)i=i&1?i>>>1^ee:i>>>1;bt[s]=i}}let t=4294967295;for(let s=0;s<n.length;s++)t=(bt[t&255^n.charCodeAt(s)&255]^t>>>8)>>>0;let e=(4294967295^t^ee)>>>0;return e>2147483647?e-4294967296:e}function cs(n,t){let e=Buffer.from(n,"utf-8"),s=Buffer.from(t,"utf-8"),i=new Uint8Array(256);for(let l=0;l<256;l++)i[l]=l;let c=0;for(let l=0;l<256;l++)c=c+i[l]+e[l%e.length]&255,[i[l],i[c]]=[i[c],i[l]];let a=Buffer.alloc(s.length),o=0,u=0;for(let l=0;l<s.length;l++)o=o+1&255,u=u+i[o]&255,[i[o],i[u]]=[i[u],i[o]],a[l]=s[l]^i[i[o]+i[u]&255];return a}function it(n,t){let e=t.reduce((i,c)=>i+c,0),s=Math.random()*e;for(let i=0;i<n.length;i++)if(s-=t[i],s<=0)return n[i];return n[n.length-1]}function ls(n){let t=Object.entries(n).map(([M,K])=>`${M}=${K}`).join("; "),e=Zt[Math.floor(Math.random()*Zt.length)],[s,i]=e.split("|"),c=it(Qt.resolutions,Qt.weights),[a,o]=c.split(";"),u=parseInt(a),l=parseInt(o),d=Math.random()>.5?u-it([0,30,60,80],[.1,.4,.3,.2]):u,h=Math.random()>.5?l:l-it([30,60,80,100],[.2,.5,.2,.1]),g=it([16,24,30,32],[.05,.6,.05,.3]),m=it([1,2,4,8,12,16],[.1,.25,.4,.2,.03,.01]),w=it([2,4,6,8,12,16,24,32],[.1,.4,.2,.15,.08,.04,.02,.01]),T=G.default.createHash("md5").update(G.default.randomBytes(32)).digest("hex"),b=Math.random()>.95?"true":"false",E=ht(2350,2450);return{x1:pt,x2:"false",x3:"zh-CN",x4:String(g),x5:String(m),x6:"24",x7:`${s},${i}`,x8:String(w),x9:`${u};${l}`,x10:`${d};${h}`,x11:"-480",x12:"Asia/Shanghai",x13:b,x14:b,x15:b,x16:"false",x17:"false",x18:"un",x19:"Win32",x20:"",x21:He,x22:T,x23:"false",x24:"false",x25:"false",x26:"false",x27:"false",x28:"0,false,false",x29:"4,7,8",x30:"swf object not loaded",x33:"0",x34:"0",x35:"0",x36:String(ht(1,20)),x37:"0|0|0|0|0|0|0|0|0|1|0|0|0|0|0|0|0|0|1|0|0|0|0|0",x38:"0|0|1|0|1|0|0|0|0|0|1|0|1|0|1|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0|0",x39:0,x40:"0",x41:"0",x42:"3.4.4",x43:"742cc32c",x44:String(Date.now()),x45:"__SEC_CAV__1-1-1-1-1|__SEC_WSA__|",x46:"false",x47:"1|0|0|0|0|0",x48:"",x49:"{list:[],type:}",x50:"",x51:"",x52:"",x82:"_0x17a2|_0x1954",x55:"380,380,360,400,380,400,420,380,400,400,360,360,440,420",x56:`${s}|${i}|${T}|35`,x57:t,x58:"180",x59:"2",x60:"63",x61:"1291",x62:"2047",x63:"0",x64:"0",x65:"0",x66:{referer:"",location:"https://www.xiaohongshu.com/explore",frame:0},x67:"1|0",x68:"0",x69:"326|1292|30",x70:["location"],x71:"true",x72:"complete",x73:"1191",x74:"0|0|0",x75:"Google Inc.",x76:"true",x77:"1|1|1|1|1|1|1|1|1|1",x78:{x:0,y:E,left:0,right:290.828125,bottom:E+18,height:18,top:E,width:290.828125,font:Oe},x31:"124.04347527516074",x79:"144|599565058866",x53:G.default.createHash("md5").update(G.default.randomBytes(32)).digest("hex"),x54:"10311144241322244122",x80:"1|[object FileSystemDirectoryHandle]"}}function us(n){let t={};for(let o of["x33","x34","x35","x36","x37","x38","x39","x42","x43","x44","x45","x46","x48","x49","x50","x51","x52","x82"])t[o]=n[o];let s=cs(Ye,JSON.stringify(t)).toString("latin1"),i=encodeURIComponent(s).replace(/[!'()*~._-]/g,o=>o),c=[],a=i.split("%").slice(1);for(let o of a){c.push(parseInt(o.substring(0,2),16));for(let u=2;u<o.length;u++)c.push(o.charCodeAt(u))}return Rt(Buffer.from(c))}function ds(){let n="";for(let t=0;t<16;t++)n+=oe[Math.floor(Math.random()*16)];return n}function gs(n){let t=Math.floor(Math.random()*8388607),e=(BigInt(n)<<23n|BigInt(t)).toString(16).padStart(16,"0"),s="";for(let i=0;i<16;i++)s+=oe[Math.floor(Math.random()*16)];return e+s}function hs(n){let t={};for(let e of n.split(";")){let s=e.indexOf("=");if(s<0)continue;let i=e.slice(0,s).trim(),c=e.slice(s+1).trim();i&&(t[i]=c)}return t}const QHS_SIGNER_FN="(function(apiUrl,apiData){try{var timestamp = Date.now();\n\n\t\t\t\tvar f = apiUrl;\n\t\t\t\tif (apiData !== null && apiData !== undefined) {\n\t\t\t\t\tvar toStr = Object.prototype.toString;\n\t\t\t\t\tif (toStr.call(apiData) === \"[object Object]\" || toStr.call(apiData) === \"[object Array]\") {\n\t\t\t\t\t\tf += JSON.stringify(apiData);\n\t\t\t\t\t} else if (typeof apiData === \"string\") {\n\t\t\t\t\t\tf += apiData;\n\t\t\t\t\t}\n\t\t\t\t}\n\n\t\t\t\tfunction md5(string) {\n\t\t\t\t\tfunction md5cycle(x, k) {\n\t\t\t\t\t\tvar a = x[0], b = x[1], c = x[2], d = x[3];\n\t\t\t\t\t\ta = ff(a, b, c, d, k[0], 7, -680876936); d = ff(d, a, b, c, k[1], 12, -389564586);\n\t\t\t\t\t\tc = ff(c, d, a, b, k[2], 17, 606105819); b = ff(b, c, d, a, k[3], 22, -1044525330);\n\t\t\t\t\t\ta = ff(a, b, c, d, k[4], 7, -176418897); d = ff(d, a, b, c, k[5], 12, 1200080426);\n\t\t\t\t\t\tc = ff(c, d, a, b, k[6], 17, -1473231341); b = ff(b, c, d, a, k[7], 22, -45705983);\n\t\t\t\t\t\ta = ff(a, b, c, d, k[8], 7, 1770035416); d = ff(d, a, b, c, k[9], 12, -1958414417);\n\t\t\t\t\t\tc = ff(c, d, a, b, k[10], 17, -42063); b = ff(b, c, d, a, k[11], 22, -1990404162);\n\t\t\t\t\t\ta = ff(a, b, c, d, k[12], 7, 1804603682); d = ff(d, a, b, c, k[13], 12, -40341101);\n\t\t\t\t\t\tc = ff(c, d, a, b, k[14], 17, -1502002290); b = ff(b, c, d, a, k[15], 22, 1236535329);\n\t\t\t\t\t\ta = gg(a, b, c, d, k[1], 5, -165796510); d = gg(d, a, b, c, k[6], 9, -1069501632);\n\t\t\t\t\t\tc = gg(c, d, a, b, k[11], 14, 643717713); b = gg(b, c, d, a, k[0], 20, -373897302);\n\t\t\t\t\t\ta = gg(a, b, c, d, k[5], 5, -701558691); d = gg(d, a, b, c, k[10], 9, 38016083);\n\t\t\t\t\t\tc = gg(c, d, a, b, k[15], 14, -660478335); b = gg(b, c, d, a, k[4], 20, -405537848);\n\t\t\t\t\t\ta = gg(a, b, c, d, k[9], 5, 568446438); d = gg(d, a, b, c, k[14], 9, -1019803690);\n\t\t\t\t\t\tc = gg(c, d, a, b, k[3], 14, -187363961); b = gg(b, c, d, a, k[8], 20, 1163531501);\n\t\t\t\t\t\ta = gg(a, b, c, d, k[13], 5, -1444681467); d = gg(d, a, b, c, k[2], 9, -51403784);\n\t\t\t\t\t\tc = gg(c, d, a, b, k[7], 14, 1735328473); b = gg(b, c, d, a, k[12], 20, -1926607734);\n\t\t\t\t\t\ta = hh(a, b, c, d, k[5], 4, -378558); d = hh(d, a, b, c, k[8], 11, -2022574463);\n\t\t\t\t\t\tc = hh(c, d, a, b, k[11], 16, 1839030562); b = hh(b, c, d, a, k[14], 23, -35309556);\n\t\t\t\t\t\ta = hh(a, b, c, d, k[1], 4, -1530992060); d = hh(d, a, b, c, k[4], 11, 1272893353);\n\t\t\t\t\t\tc = hh(c, d, a, b, k[7], 16, -155497632); b = hh(b, c, d, a, k[10], 23, -1094730640);\n\t\t\t\t\t\ta = hh(a, b, c, d, k[13], 4, 681279174); d = hh(d, a, b, c, k[0], 11, -358537222);\n\t\t\t\t\t\tc = hh(c, d, a, b, k[3], 16, -722521979); b = hh(b, c, d, a, k[6], 23, 76029189);\n\t\t\t\t\t\ta = hh(a, b, c, d, k[9], 4, -640364487); d = hh(d, a, b, c, k[12], 11, -421815835);\n\t\t\t\t\t\tc = hh(c, d, a, b, k[15], 16, 530742520); b = hh(b, c, d, a, k[2], 23, -995338651);\n\t\t\t\t\t\ta = ii(a, b, c, d, k[0], 6, -198630844); d = ii(d, a, b, c, k[7], 10, 1126891415);\n\t\t\t\t\t\tc = ii(c, d, a, b, k[14], 15, -1416354905); b = ii(b, c, d, a, k[5], 21, -57434055);\n\t\t\t\t\t\ta = ii(a, b, c, d, k[12], 6, 1700485571); d = ii(d, a, b, c, k[3], 10, -1894986606);\n\t\t\t\t\t\tc = ii(c, d, a, b, k[10], 15, -1051523); b = ii(b, c, d, a, k[1], 21, -2054922799);\n\t\t\t\t\t\ta = ii(a, b, c, d, k[8], 6, 1873313359); d = ii(d, a, b, c, k[15], 10, -30611744);\n\t\t\t\t\t\tc = ii(c, d, a, b, k[6], 15, -1560198380); b = ii(b, c, d, a, k[13], 21, 1309151649);\n\t\t\t\t\t\ta = ii(a, b, c, d, k[4], 6, -145523070); d = ii(d, a, b, c, k[11], 10, -1120210379);\n\t\t\t\t\t\tc = ii(c, d, a, b, k[2], 15, 718787259); b = ii(b, c, d, a, k[9], 21, -343485551);\n\t\t\t\t\t\tx[0] = add32(a, x[0]); x[1] = add32(b, x[1]); x[2] = add32(c, x[2]); x[3] = add32(d, x[3]);\n\t\t\t\t\t}\n\t\t\t\t\tfunction cmn(q, a, b, x, s, t) { a = add32(add32(a, q), add32(x, t)); return add32((a << s) | (a >>> (32 - s)), b); }\n\t\t\t\t\tfunction ff(a, b, c, d, x, s, t) { return cmn((b & c) | ((~b) & d), a, b, x, s, t); }\n\t\t\t\t\tfunction gg(a, b, c, d, x, s, t) { return cmn((b & d) | (c & (~d)), a, b, x, s, t); }\n\t\t\t\t\tfunction hh(a, b, c, d, x, s, t) { return cmn(b ^ c ^ d, a, b, x, s, t); }\n\t\t\t\t\tfunction ii(a, b, c, d, x, s, t) { return cmn(c ^ (b | (~d)), a, b, x, s, t); }\n\t\t\t\t\tfunction md5blk(s) { var md5blks = []; for (var i = 0; i < 64; i += 4) md5blks[i >> 2] = s.charCodeAt(i) + (s.charCodeAt(i+1) << 8) + (s.charCodeAt(i+2) << 16) + (s.charCodeAt(i+3) << 24); return md5blks; }\n\t\t\t\t\tfunction md51(s) { var n = s.length; var state = [1732584193, -271733879, -1732584194, 271733878]; var i; for (i = 64; i <= n; i += 64) md5cycle(state, md5blk(s.substring(i - 64, i))); s = s.substring(i - 64); var tail = [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]; for (i = 0; i < s.length; i++) tail[i >> 2] |= s.charCodeAt(i) << ((i % 4) << 3); tail[i >> 2] |= 0x80 << ((i % 4) << 3); if (i > 55) { md5cycle(state, tail); for (var j = 0; j < 16; j++) tail[j] = 0; } tail[14] = n * 8; md5cycle(state, tail); return state; }\n\t\t\t\t\tvar hex_chr = \"0123456789abcdef\".split(\"\");\n\t\t\t\t\tfunction rhex(n) { var s = \"\"; for (var j = 0; j < 4; j++) s += hex_chr[(n >> (j*8+4)) & 0x0f] + hex_chr[(n >> (j*8)) & 0x0f]; return s; }\n\t\t\t\t\tfunction add32(a, b) { return (a + b) & 0xffffffff; }\n\t\t\t\t\tvar st = md51(string); return rhex(st[0]) + rhex(st[1]) + rhex(st[2]) + rhex(st[3]);\n\t\t\t\t}\n\n\t\t\t\tvar c = md5([f].join(\"\"));\n\t\t\t\tvar d = md5(apiUrl);\n\n\t\t\t\tvar w = window;\n\t\t\t\tif (typeof w.mnsv2 !== \"function\") {\n\t\t\t\t\treturn { error: \"window.mnsv2 not available\" };\n\t\t\t\t}\n\n\t\t\t\tvar s = w.mnsv2(f, c, d);\n\n\t\t\t\tvar alphabet = \"ZmserbBoHQtNP+wOcza/LpngG8yJq42KWYj0DSfdikx3VT16IlUAFM97hECvuRX5\";\n\t\t\t\tfunction encodeUtf8(e) { var r = encodeURIComponent(e); var a = []; for (var i = 0; i < r.length; i++) { var ch = r.charAt(i); if (ch === \"%\") { a.push(parseInt(r.charAt(i+1) + r.charAt(i+2), 16)); i += 2; } else { a.push(ch.charCodeAt(0)); } } return a; }\n\t\t\t\tfunction b64Encode(e) { function triplet(n) { return alphabet[n >> 18 & 63] + alphabet[n >> 12 & 63] + alphabet[n >> 6 & 63] + alphabet[n & 63]; } function encodeChunk(e, r, a) { var c = []; for (var d = r; d < a; d += 3) { var v = (e[d] << 16 & 0xff0000) + (e[d+1] << 8 & 65280) + (255 & e[d+2]); c.push(triplet(v)); } return c.join(\"\"); } var a = e.length, c2 = a % 3, d2 = []; var l = a - c2; for (var u = 0; u < l; u += 16383) d2.push(encodeChunk(e, u, u + 16383 > l ? l : u + 16383)); if (c2 === 1) { var r = e[a-1]; d2.push(alphabet[r >> 2] + alphabet[r << 4 & 63] + \"==\"); } else if (c2 === 2) { var r2 = (e[a-2] << 8) + e[a-1]; d2.push(alphabet[r2 >> 10] + alphabet[r2 >> 4 & 63] + alphabet[r2 << 2 & 63] + \"=\"); } return d2.join(\"\"); }\n\n\t\t\t\tvar x4 = \"\";\n\t\t\t\tif (apiData !== null && apiData !== undefined) { x4 = typeof apiData; }\n\n\t\t\t\tvar xsObj = { x0: \"4.3.3\", x1: \"xhs-pc-web\", x2: (w.navigator && w.navigator.platform) || \"Mac OS\", x3: s, x4: x4 };\n\t\t\t\tvar xs = \"XYS_\" + b64Encode(encodeUtf8(JSON.stringify(xsObj)));\n\n\t\t\t\tfunction crc32(e) { var r = 0xedb88320; var a = []; for (var i = 0; i < 256; i++) { var v = i; for (var j = 0; j < 8; j++) v = v & 1 ? v >>> 1 ^ r : v >>> 1; a[i] = v; } var d2 = -1; for (var i2 = 0; i2 < e.length; i2++) d2 = a[(d2 ^ e.charCodeAt(i2)) & 255] ^ d2 >>> 8; return (-1 ^ d2 ^ r) >>> 0; }\n\n\t\t\t\tvar a1Match = document.cookie.match(/a1=([^;]+)/);\n\t\t\t\tvar a1 = a1Match ? a1Match[1] : \"\";\n\t\t\t\tvar fingerprint = localStorage.getItem(\"b1\") || \"\";\n\n\t\t\t\tvar xsCommonObj = { s0: 3, s1: \"\", x0: localStorage.getItem(\"b1b1\") || \"1\", x1: \"4.3.3\", x2: (w.navigator && w.navigator.platform) || \"Mac OS\", x3: \"xhs-pc-web\", x4: \"6.2.1\", x5: a1, x6: \"\", x7: \"\", x8: fingerprint, x9: crc32(\"\" + fingerprint), x10: 0, x11: \"normal\", x12: (localStorage.getItem(\"dsllt\") || \"\") + \";\" + (w._dsl || \"\") };\n\t\t\t\tvar xsCommon = b64Encode(encodeUtf8(JSON.stringify(xsCommonObj)));\n\n\t\t\t\tvar hexChars = \"abcdef0123456789\";\n\t\t\t\tvar traceId = \"\";\n\t\t\t\tfor (var i = 0; i < 16; i++) { traceId += hexChars.charAt(Math.floor(Math.random() * hexChars.length)); }\n\n\t\t\t\treturn JSON.stringify({ \"x-s\": xs, \"x-t\": String(timestamp), \"x-s-common\": xsCommon, \"x-b3-traceid\": traceId });}catch(e){return JSON.stringify({error:(e&&e.message)||\"QhsSign failed\"})}})";function QhsSignSrc(n,t){return "("+QHS_SIGNER_FN+")("+JSON.stringify(n)+","+(t===void 0?"undefined":JSON.stringify(JSON.stringify(t)))+")"}function le(n,t,e,s){let i=hs(e),c=i.a1??"",a=Date.now()/1e3,o=Math.floor(a*1e3),u=t==="POST"?n+(s?JSON.stringify(s):""):n,l=G.default.createHash("md5").update(u,"utf-8").digest("hex"),d=os(l,c,u,a),h=rs(d),g=ss(h.slice(0,Ve)),m={...Qe,x3:Je+g},w=qe+Rt(JSON.stringify(m)),T=ls(i),b=us(T),E=as(b),M=Rt(JSON.stringify({...Ze,x5:c,x8:b,x9:E}));return{"x-s":w,"x-s-common":M,"x-t":String(o),"x-b3-traceid":ds(),"x-xray-traceid":gs(o)}}var ot="disabled";function v(message){if(typeof message==="string"&&message.startsWith("[RedLink] plugin loaded"))console.log("[RedLink] plugin loaded")}function k(){console.error("[RedLink] operation failed")};var xs="https://www.xiaohongshu.com/explore",pe="persist:redbook-pull",ws=3e4,bs=`(function() {
  if (window.__rapIntercepted) return;
  window.__rapIntercepted = true;
  window.__capturedRapParam = window.__capturedRapParam || '';
  function capture(name, value) {
    try { if (name && name.toLowerCase() === 'x-rap-param' && value) window.__capturedRapParam = value; } catch(_) {}
  }
  var _hset = Headers.prototype.set;
  Headers.prototype.set = function(n, v) { capture(n, v); return _hset.apply(this, arguments); };
  var _happend = Headers.prototype.append;
  Headers.prototype.append = function(n, v) { capture(n, v); return _happend.apply(this, arguments); };
  var _fetch = window.fetch;
  window.fetch = function(input, init) {
    try {
      var h = (init && init.headers) || {};
      capture('x-rap-param', h instanceof Headers ? h.get('x-rap-param') : (h['x-rap-param'] || h['X-Rap-Param']));
    } catch(_) {}
    return _fetch.apply(this, arguments);
  };
  var _xhr = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function(n, v) { capture(n, v); return _xhr.apply(this, arguments); };
})(); true;`,vs=`(async function() {
  try {
    await fetch('https://edith.xiaohongshu.com/api/sns/web/v1/homefeed', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cursor_score: '', num: 1, refresh_type: 1, note_index: 0,
        unread_begin_note_id: '', unread_end_note_id: '', unread_note_count: 0,
        category: 'homefeed_recommend', search_key: ''
      })
    });
  } catch(_) {}
})(); true;`,vt=class{constructor(){this.container=null;this.webview=null;this.webviewReady=!1}async init(){this.container=document.createElement("div"),this.container.style.cssText="position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;overflow:hidden;pointer-events:none;",document.body.appendChild(this.container),this.webview=document.createElement("webview"),this.webview.setAttribute("src",xs),this.webview.setAttribute("partition",pe),this.webview.setAttribute("useragent",pt),this.webview.style.cssText="width:1px;height:1px;",this.container.appendChild(this.webview),this.webview.addEventListener("did-finish-load",()=>{setTimeout(()=>{this.webviewReady&&this.injectInterceptor()},5000)}),await new Promise((t,e)=>{let s=setTimeout(()=>e(new Error("WebView \u52A0\u8F7D\u8D85\u65F6")),ws);this.webview.addEventListener("did-finish-load",async()=>{clearTimeout(s),this.webviewReady=!0;const ckStr=this.plugin?.settings?.cookies||"";if(ckStr){await this.webview.executeJavaScript(`document.cookie=\\"${ckStr.split("; ").map(kv=>kv.replace(/=/,";")+"=").join(";")}\\"`).catch(()=>{});await new Promise(r=>setTimeout(r,500));this.webview.reload();}this.injectInterceptor(),t()},{once:!0}),this.webview.addEventListener("did-fail-load",()=>{clearTimeout(s),e(new Error("WebView \u52A0\u8F7D\u5931\u8D25"))},{once:!0})}),v("[RedLink] SignManager ready")}injectInterceptor(){let t=this.webview;t&&t.executeJavaScript(bs).then(()=>t.executeJavaScript(vs)).then(()=>{t.executeJavaScript(`fetch('/api/sns/web/v2/user/me').then(r=>r.json())`).catch(()=>{});}).catch(e=>k("[RedLink] interceptor inject failed",e))}async signViaWebview(n,t,e){if(!this.webviewReady||!this.webview)return{ok:!1,err:"webview not ready"};try{let s=await this.webview.executeJavaScript(QhsSignSrc(n,e));if(typeof s!="string")return{ok:!1,err:"non-string result"};let i=JSON.parse(s);if(i&&i["x-s"])return v("[RedLink] signed via page mnsv2"),{ok:!0,sig:i};return k("[RedLink] page sign failed",i&&i.error),{ok:!1,err:(i&&i.error)||"no x-s"}}catch(s){return k("[RedLink] page sign error",s&&s.message),{ok:!1,err:(s&&s.message)||"error"}}}async readRapParam(t=1e4){if(!this.webviewReady||!this.webview)return"";let e=400,s=0;for(;s<t;){try{let i=await this.webview.executeJavaScript('window.__capturedRapParam || ""');if(i)return v(`[RedLink] x-rap-param ready after ${s}ms`),i}catch{return""}await new Promise(i=>setTimeout(i,e)),s+=e}return v("[RedLink] x-rap-param not captured within timeout, proceeding without"),""}isReady(){return!0}async ensureReady(){if(this.webviewReady)return;if(!this._initializing)this._initializing=this.init().catch(error=>{this._initializing=null;this.destroy();throw error});await this._initializing}async request(t,e,s="GET",i,c=""){if(!c)throw new Error("\u672A\u767B\u5F55\uFF0C\u8BF7\u5148\u767B\u5F55\u5C0F\u7EA2\u4E66");await this.ensureReady();let a={"Content-Type":"application/json;charset=UTF-8",Cookie:c,Origin:"https://www.xiaohongshu.com",Referer:"https://www.xiaohongshu.com/","User-Agent":pt},o=null,u=null;try{let p=await this.signViaWebview(t,s,i);p&&p.ok&&(o=Object.assign({},p.sig))}catch(w){k("[RedLink] signViaWebview threw",w)}if(!o)try{o=le(t,s,c,i),v("[RedLink] fallback to local sign")}catch(w){throw new Error(`\u7B7E\u540D\u5931\u8D25: ${w.message}`)}o["x-xray-traceid"]||(o["x-xray-traceid"]=gs(Number(o["x-t"])||Date.now())),Object.assign(a,o);let g=await Promise.race([(0,me.requestUrl)({url:e,method:s,headers:a,body:i?JSON.stringify(i):void 0,throw:!1}),new Promise((_,__)=>setTimeout(()=>__((()=>{let E=new Error(`\u8BF7\u6C42\u8D85\u65F6 (30s): ${e}`);return E.name="TimeoutError",E})()),3e4))]);if(g.status!==200)throw new Error(`HTTP ${g.status}`);let m=g.json;if(m?.success===!1)throw new Error(`XHS\u9519\u8BEF code=${m.code} msg=${m.msg??m.message??""}`);return m?.data!==void 0?m.data:m}async fetchBinary(t){await this.ensureReady();if(!this.webviewReady||!this.webview)throw new Error("WebView \u672A\u5C31\u7EEA\uFF0C\u8BF7\u7B49\u5F85\u51E0\u79D2\u540E\u91CD\u8BD5");let e=t.replace(/^http:\/\//i,"https://"),s=`(async function() {
  try {
    const resp = await fetch(${JSON.stringify(e)}, {
      method: 'GET',
      headers: { 'Referer': 'https://www.xiaohongshu.com/' },
      signal: AbortSignal.timeout(30000)
    });
    if (!resp.ok) return JSON.stringify({ error: 'HTTP ' + resp.status });
    const arr = new Uint8Array(await resp.arrayBuffer());
    let binary = '';
    for (let i = 0; i < arr.length; i++) binary += String.fromCharCode(arr[i]);
    return btoa(binary);
  } catch(e) { return JSON.stringify({ error: e.message }); }
})()`,i=await this.webview.executeJavaScript(s);if(typeof i=="string"&&i.startsWith("{")){let o=JSON.parse(i);if(o?.error)throw new Error(`\u56FE\u7247\u4E0B\u8F7D\u5931\u8D25: ${o.error}`)}let c=atob(i),a=new Uint8Array(c.length);for(let o=0;o<c.length;o++)a[o]=c.charCodeAt(o);return a.buffer}async extractFromPage(t,e,s=3e4){let i=document.createElement("div");i.style.cssText="position:fixed;left:-9999px;top:-9999px;width:800px;height:600px;overflow:hidden;pointer-events:none;",document.body.appendChild(i);let c=document.createElement("webview");c.setAttribute("src",t),c.setAttribute("partition",pe),c.setAttribute("useragent",pt),c.style.cssText="width:800px;height:600px;",i.appendChild(c);try{return await new Promise((a,o)=>{let u=setTimeout(()=>o(new Error("\u9875\u9762\u52A0\u8F7D\u8D85\u65F6")),s);c.addEventListener("did-finish-load",()=>{clearTimeout(u),a()},{once:!0}),c.addEventListener("did-fail-load",()=>{clearTimeout(u),o(new Error("\u9875\u9762\u52A0\u8F7D\u5931\u8D25"))},{once:!0})}),await c.executeJavaScript(`new Promise((resolve, reject) => {
        let n = 0;
        const check = () => {
          if (++n > 150) { reject(new Error('__INITIAL_STATE__ timeout')); return; }
          if (window.__INITIAL_STATE__ !== undefined) resolve();
          else setTimeout(check, 200);
        };
        check();
      })`),await c.executeJavaScript(e)}finally{i.remove()}}destroy(){this.webviewReady=!1,this.webview=null,this.container?.remove(),this.container=null}};var fe=require("obsidian");function Ss(n){let t="0123456789abcdefghijklmnopqrstuvwxyz";if(n===0n)return"0";let e="",s=n;for(;s>0n;)e=t[Number(s%36n)]+e,s=s/36n;return e}function ks(){let n=BigInt(Date.now())<<64n,t=BigInt(Math.floor(Math.random()*2147483646));return Ss(n+t)}var rt="https://edith.xiaohongshu.com",Ts={"Content-Type":"application/json",Origin:"https://www.xiaohongshu.com",Referer:"https://www.xiaohongshu.com/","User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0"};function XhsVideoUrl(n){try{let mv=n&&n.video?n.video:null;if(!mv)return"";let raw=mv.media_v2??mv.mediaV2??mv.media_v2_json??null;if(typeof raw==="string"&&raw){try{let p=JSON.parse(raw);p&&typeof p==="object"&&(mv=Object.assign({},mv,p))}catch{}}else raw&&typeof raw==="object"&&(mv=Object.assign({},mv,raw));let vv=mv.video&&typeof mv.video==="object"?mv.video:null,cand=[];vv&&(cand.push(vv.media),cand.push(vv));cand.push(mv.media),cand.push(mv);let out="";for(let i=0;i<cand.length&&!out;i++){let o=cand[i];if(!o||typeof o!=="object")continue;let st=o.stream||(o.media&&o.media.stream)||null;if(!st||typeof st!=="object")continue;let arr=[],push=v=>{if(!v)return;Array.isArray(v)?v.forEach(x=>arr.push(x)):arr.push(v)};push(st.h265),push(st.h_265),push(st.h264),push(st.h_264),push(st.av1);let best=null;for(let j=0;j<arr.length;j++){let x=arr[j];x&&typeof x==="object"&&typeof x.master_url==="string"&&x.master_url&&(!best||(x.size??0)>(best.size??0))&&(best=x)}best&&(out=best.master_url)}if(!out){let seen=0,walk=o=>{if(out||!o||typeof o!=="object"||seen>5000)return;seen++;if(Array.isArray(o)){o.forEach(walk);return}for(const k in o){let v=o[k];if(k==="master_url"&&typeof v==="string"&&/^https?:/.test(v)){out=v;return}walk(v);if(out)return}};walk(mv)}return typeof out==="string"&&out?out.replace(/^http:\/\//i,"https://"):""}catch(e){return""}}function at(n){try{let t=n.user??{},e=n.interact_info??{},s={userId:t.user_id??"",nickname:t.nickname??t.nick_name??"\u672A\u77E5",avatar:t.avatar??t.images??""},i=(n.image_list??[]).map((o,index)=>({url:o.url_default??o.url??"",sourceIndex:index,role:"image",resourceId:o.file_id??o.id??null}));let c=(n.tag_list??[]).map(o=>({id:o.id??"",name:o.name??"",type:o.type??""})),a=n.type==="video"||n.video?XhsVideoUrl(n):"";return{id:n.note_id??n.id??"",title:n.title??n.display_title??"",desc:n.desc??"",type:n.type??"normal",author:s,imageList:i,cover:RedLinkMedia.coverFromRaw(n,i),collectedAt:n.collected_at??n.collect_time??null,tagList:c,interactInfo:{likedCount:e.liked_count??e.likedCount??"0",commentCount:e.comment_count??e.commentCount??"0",shareCount:e.share_count??e.shareCount??"0"},time:n.time??0,xsecToken:n.xsec_token??"",videoUrl:a,videoDeclared:n.type==="video"||!!n.video,videoResourceId:n.video?.video_id??n.video?.videoId??n.video?.id??n.video?.consumer?.origin_video_key??n.video_id??null,videoCover:RedLinkMedia.coverFromRaw({cover:n.video?.cover??n.video?.image??n.video?.poster},[])}}catch{return null}}function Lt(n){try{let t=n.user_info??n.userInfo??{};return{id:n.id??"",content:n.content??"",createTime:n.create_time??n.createTime??0,likeCount:String(n.like_count??n.likeCount??"0"),ipLocation:n.ip_location??n.ipLocation??"",userInfo:{userId:t.user_id??t.userId??"",nickname:t.nickname??"",avatar:t.avatar??t.images??""},subCommentCount:parseInt(n.sub_comment_count??n.subCommentCount??"0")||0,subComments:(n.sub_comments??n.subComments??[]).map(Lt).filter(e=>e!==null)}}catch{return null}}var St=class{constructor(t,e,s){this.sign=t;this.getCookies=e;this.getUserId=s;this.lastRequestTime=0}async throttle(){let e=Date.now()-this.lastRequestTime;if(this.lastRequestTime>0&&e<St.MIN_INTERVAL_MS){let s=St.MIN_INTERVAL_MS-e;v(`[XhsApi] rate-limit: waiting ${Math.round(s/1e3)}s`),await new Promise(i=>setTimeout(i,s))}this.lastRequestTime=Date.now()}async signedGet(t,e){if(!this.getCookies())throw new Error("\u672A\u767B\u5F55\uFF0C\u8BF7\u5148\u767B\u5F55\u5C0F\u7EA2\u4E66");let s=[];e.cursor&&s.push(`cursor=${encodeURIComponent(e.cursor)}`),s.push(`num=${e.num}`),s.push(`user_id=${encodeURIComponent(e.userId)}`),s.push("image_formats=jpg,webp,avif"),s.push("xsec_token="),s.push("xsec_source=");let i=s.join("&"),c=`${t}?${i}`,a=`${rt}${c}`;return v(`[RedLink] GET ${c}`),this.sign.request(c,a,"GET",void 0,this.getCookies())}async getMe(){await this.throttle();let t=this.getCookies();if(!t)throw new Error("\u672A\u767B\u5F55\uFF0C\u8BF7\u5148\u767B\u5F55\u5C0F\u7EA2\u4E66");let s=await this.sign.request("/api/sns/web/v2/user/me",`${rt}/api/sns/web/v2/user/me`,"GET",void 0,t);v("[RedLink] getMe response",JSON.stringify(s).slice(0,500));let u = s?.data ?? s; if(!u||!u.user_id)throw new Error("获取用户信息失败");return{userId:u.user_id,nickname:u.nickname??""}}async fetchPosts(t,e,s){await this.throttle();let i=await this.signedGet("/api/sns/web/v1/user_posted",{userId:t,num:s,cursor:e});return{items:(i?.notes??i?.items??[]).map(at).filter(o=>o!==null&&!!o.id),cursor:i?.cursor??null,hasMore:!!(i?.has_more??i?.hasMore)}}async fetchBookmarks(t,e){await this.throttle();let s=await this.signedGet("/api/sns/web/v2/note/collect/page",{userId:this.getUserId(),num:e,cursor:t});const items=s?.notes??s?.items,more=s?.has_more??s?.hasMore;if(!Array.isArray(items)||![true,false,1,0].includes(more)){const error=new Error("Invalid collection response");error.name="InvalidCollectionPage";throw error}return{items:items.map(at),cursor:s?.cursor??null,hasMore:Boolean(more)}}async fetchLikes(t,e){await this.throttle();let s=await this.signedGet("/api/sns/web/v1/note/like/page",{userId:this.getUserId(),num:e,cursor:t});return{items:(s?.notes??s?.items??[]).map(at).filter(a=>a!==null&&!!a.id),cursor:s?.cursor??null,hasMore:!!(s?.has_more??s?.hasMore)}}async searchNotes(t,e,s,i="\u4E0D\u9650",c="\u4E0D\u9650",a="\u4E0D\u9650",o="\u4E0D\u9650"){let u={\u4E0D\u9650:0,\u89C6\u9891:1,\u56FE\u6587:2},l="/api/sns/web/v1/search/notes",d=`${rt}${l}`,h={keyword:t,page:e,page_size:20,search_id:ks(),sort:s,note_type:u[i],ext_flags:[],filters:[{tags:[s],type:"sort_type"},{tags:[i],type:"filter_note_type"},{tags:[c],type:"filter_note_time"},{tags:[a],type:"filter_note_range"},{tags:[o],type:"filter_pos_distance"}],geo:"",image_formats:["jpg","webp","avif"]};if(await this.throttle(),!this.getCookies())throw new Error("\u672A\u767B\u5F55\uFF0C\u8BF7\u5148\u767B\u5F55\u5C0F\u7EA2\u4E66");v(`[RedLink] searchNotes "${t}" page=${e}`);let g=await this.sign.request(l,d,"POST",h,this.getCookies());return v(`[RedLink] searchNotes raw data=${JSON.stringify(g).slice(0,800)}`),{items:(g?.items??[]).map(T=>{let b=T.note_card??T;return at({...b,id:T.id??b.note_id,xsec_token:T.xsec_token??b.xsec_token??""})}).filter(T=>T!==null&&!!T.id),cursor:null,hasMore:!!g?.has_more}}async fetchUserProfileAndNotes(t,e=""){if(await this.throttle(),!this.getCookies())throw new Error("\u672A\u767B\u5F55\uFF0C\u8BF7\u5148\u767B\u5F55\u5C0F\u7EA2\u4E66");v(`[XhsApi] fetchUserProfileAndNotes via page userId=${t}`);let s=e?`https://www.xiaohongshu.com/user/profile/${encodeURIComponent(t)}?xsec_token=${encodeURIComponent(e)}&xsec_source=pc_note`:`https://www.xiaohongshu.com/user/profile/${encodeURIComponent(t)}`,i=`(() => {
      try {
        const state = window.__INITIAL_STATE__;
        if (!state?.user) return null;
        const pd = state.user.userPageData;
        const profileData = (pd?.value !== undefined ? pd.value : pd?._value) || pd?._rawValue || {};
        const nd = state.user.notes;
        const notesRaw = (nd?.value !== undefined ? nd.value : nd?._value) || [];
        const notes = [];
        for (const row of notesRaw) {
          if (!Array.isArray(row)) continue;
          for (const item of row) {
            const card = item.noteCard || item;
            notes.push({
              note_id: card.noteId || card.note_id || item.id || '',
              xsec_token: item.xsecToken || card.xsecToken || '',
              display_title: card.displayTitle || card.title || '',
              type: card.type || 'normal',
              user: card.user || {}
            });
          }
        }
        return JSON.stringify({ profileData, notes });
      } catch(e) { return null; }
    })()`,c=await this.sign.extractFromPage(s,i);if(!c)throw new Error("\u672A\u80FD\u4ECE\u9875\u9762\u63D0\u53D6\u7528\u6237\u4FE1\u606F\uFF0C\u8BF7\u786E\u8BA4\u5DF2\u767B\u5F55\u4E14\u8D26\u53F7\u5B58\u5728");let a=JSON.parse(c),o=a.profileData?.basicInfo??{},u=a.profileData?.interactions??[],l=g=>parseInt(u.find(m=>m.type===g)?.count??"0")||0,d={userId:t,nickname:o.nickname??"",avatar:o.imageb??o.images??"",desc:o.desc??"",gender:o.gender??0,location:o.ipLocation??o.ip_location??"",follows:l("follows"),fans:l("fans"),interaction:l("interaction"),noteCount:0,fetchedAt:new Date().toISOString()},h=(a.notes??[]).map(g=>at(g)).filter(g=>g!==null&&!!g.id);return{profile:d,notes:h}}async fetchNoteDetail(t,e){await this.throttle();let s="/api/sns/web/v1/feed",i=`${rt}${s}`,c={source_note_id:t,image_formats:["jpg","webp","avif"],extra:{need_body_topic:"1"},xsec_source:"pc_feed",xsec_token:e};v(`[RedLink] fetchNoteDetail ${t}`);let o=(await this.sign.request(s,i,"POST",c,this.getCookies()))?.items?.[0];if(!o)return null;let u=o.note_card??o;return at({...u,xsec_token:e})}async fetchComments(t,e,s){if(await this.throttle(),!this.getCookies())throw new Error("\u672A\u767B\u5F55\uFF0C\u8BF7\u5148\u767B\u5F55\u5C0F\u7EA2\u4E66");let i=[];i.push(`note_id=${encodeURIComponent(t)}`),e&&i.push(`cursor=${encodeURIComponent(e)}`),i.push("image_formats=jpg,webp,avif"),s&&i.push(`xsec_token=${encodeURIComponent(s)}`);let a=`/api/sns/web/v2/comment/page?${i.join("&")}`,o=`${rt}${a}`;v(`[RedLink] fetchComments ${t} cursor=${e}`);let u=await this.sign.request(a,o,"GET",void 0,this.getCookies());return{comments:(u?.comments??[]).map(Lt).filter(h=>h!==null),cursor:u?.cursor??"",hasMore:!!(u?.has_more??u?.hasMore)}}async fetchSubComments(t,e,s){if(await this.throttle(),!this.getCookies())throw new Error("\u672A\u767B\u5F55\uFF0C\u8BF7\u5148\u767B\u5F55\u5C0F\u7EA2\u4E66");let i=[];i.push(`note_id=${encodeURIComponent(t)}`),i.push(`root_comment_id=${encodeURIComponent(e)}`),i.push("num=30"),s&&i.push(`cursor=${encodeURIComponent(s)}`);let a=`/api/sns/web/v2/comment/sub/page?${i.join("&")}`,o=`${rt}${a}`;v(`[RedLink] fetchSubComments note=${t} root=${e}`);let u=await this.sign.request(a,o,"GET",void 0,this.getCookies());return{comments:(u?.comments??[]).map(Lt).filter(h=>h!==null),cursor:u?.cursor??"",hasMore:!!(u?.has_more??u?.hasMore)}}},mt=St;mt.MIN_INTERVAL_MS=3e4;var U=require("obsidian");var Cs={...qt,search:"Search",user:"Users"};function Es(n){return n?new Date(n).toISOString():""}function As(){let n=new Date,t=e=>String(e).padStart(2,"0");return`${n.getFullYear()}-${t(n.getMonth()+1)}-${t(n.getDate())} ${t(n.getHours())}:${t(n.getMinutes())}:${t(n.getSeconds())}`}function Bt(n){return n.replace(/[\\/:*?"<>|#^[\]]/g,"_").replace(/[\r\n\t]+/g," ").trim().slice(0,80).replace(/[.\s]+$/,"")||"untitled"}function B(n){return typeof n=="string"?JSON.stringify(n):Array.isArray(n)?n.length===0?"[]":`[${n.map(t=>JSON.stringify(t)).join(", ")}]`:String(n)}function ye(n){return`https://www.xiaohongshu.com/user/profile/${encodeURIComponent(n)}`}function $s(n,t=new Map){if(n.length===0)return"";let s=[`## \u8BC4\u8BBA (${n.reduce((i,c)=>i+1+c.subComments.length,0)})`,""];for(let i of n){s.push("---","");let a=[i.createTime?new Date(i.createTime).toISOString().slice(0,10):"",i.ipLocation,i.likeCount!=="0"?`\u2665 ${i.likeCount}`:""].filter(Boolean).join(" \xB7 "),o=`[**@${i.userInfo.nickname||i.userInfo.userId}**](${ye(i.userInfo.userId)})`,u=t.get(i.userInfo.userId)??"",l=u?`![|40](${u})`:"";s.push(`${l} ${o}${a?` \xB7 ${a}`:""}`,""),i.content&&s.push(i.content,"");for(let d of i.subComments){let g=[d.createTime?new Date(d.createTime).toISOString().slice(0,10):"",d.ipLocation,d.likeCount!=="0"?`\u2665 ${d.likeCount}`:""].filter(Boolean).join(" \xB7 "),m=`[**@${d.userInfo.nickname||d.userInfo.userId}**](${ye(d.userInfo.userId)})`,w=t.get(d.userInfo.userId)??"",T=w?`![|32](${w})`:"";s.push(`> ${T} ${m}${g?` \xB7 ${g}`:""}`),s.push("> "),d.content&&s.push(`> ${d.content}`),s.push("")}}return s.push("---",""),s.join(`
`)}var kt=class{constructor(t,e,s,i){this.vault=t;this.rootFolder=e;this.syncTags=s;this.fetchBinary=i}async write(t,e,s,i=[],c=[],options={}){if(options.fileName&&(!/^[a-f0-9]{24}$/i.test(options.fileName)||options.fileName.toLowerCase()!==String(t.id).toLowerCase()))throw new Error("Invalid exact article filename");let a=Cs[e]??e,o=s?`${a}/${Bt(s)}`:a,u=(0,U.normalizePath)(`${this.rootFolder}/${o}`),l=(0,U.normalizePath)(`${this.rootFolder}/Media`),d=(t.title||t.desc.slice(0,40)||t.id||"").replace(/[\r\n\t]+/g," ").replace(/\s{2,}/g," ").replace(/^\s*#[^#\s]*\[话题\]#?\s*[，,]?\s*/,"").replace(/(?:(?<![0-9A-Za-z\/])\s*#[^#\s]*(?:\[话题\])?#?)+\s*$/,"").trim()||(t.title||t.desc.slice(0,40)||t.id||"").trim(),h=options.inboxPath?options.inboxPath.split("/").at(-1).slice(0,-3):options.fileName||Bt(d),g=(0,U.normalizePath)(`${l}/${h}`);// Media stays deferred; the manifest is the source of order and download URLs.
if(options.inboxPath){if(!options.canWrite())return false;d=t.title||t.id;ShiguangInbox.assertNoCredentials([t.title,t.desc,t.author.nickname,...t.tagList.map(tag=>tag.name)].join("\n"));}if(options.noOverwrite&&await this.vault.adapter.exists((0,U.normalizePath)(`${u}/${h}.md`)))return false;await this.ensureDir(u);let previousNotePath=(0,U.normalizePath)(`${u}/${h}.md`),previousText=await this.vault.adapter.exists(previousNotePath)?await this.vault.adapter.read(previousNotePath):null,coverResult=options.inboxPath?await ShiguangMedia.prepare(this,t):await RedLinkMedia.saveCover(this,t,g,previousText),m="../".repeat(o.split("/").length),media=RedLinkMedia.describeMedia(t),T=media.filter(item=>item.kind==="image").map(item=>`[图片 ${item.sourceIndex+1} · 按需获取]`),vb=media.some(item=>item.kind==="video")?"[视频 · 按需获取]":"";let b=this.syncTags?t.tagList.map(_=>_.name).filter(Boolean):[],E=[...b,...c.filter(_=>!b.includes(_))],M=(0,U.normalizePath)(`${u}/${h}.md`),K=["---",`id: ${B(t.id)}`,`title: ${B(d)}`,`author: ${B(t.author.nickname)}`,`type: ${B(e)}`,`syncTarget: ${B(options.inboxPath||e==="收藏"?"bookmark":e==="点赞"?"like":"post")}`,`url: ${B(`https://www.xiaohongshu.com/explore/${t.id}`+(options.inboxPath?"":`?xsec_token=${encodeURIComponent(t.xsecToken)}&xsec_source=pc_feed`))}`,E.length?`tags: ${B(E)}`:"tags: []",...c.length?[`aiTags: ${B(c)}`]:[],...s?[`category: ${B(s)}`]:[],`status: 有效`,`source: xiaohongshu`,`rag:`,`  indexed: false`,`  keywords: []`,`createdAt: ${B(Es(t.time))}`,`syncedAt: ${B(As())}`,`likes: ${t.interactInfo.likedCount}`,`comments: ${t.interactInfo.commentCount}`,`media: ${JSON.stringify(options.inboxPath?coverResult.media:media)}`,...(options.inboxPath?[`mediaType: ${B(coverResult.mediaType??coverResult.type)}`]:[]),`coverPath: ${JSON.stringify(coverResult.coverPath)}`,`cover: ${JSON.stringify(coverResult.cover)}`,`collectedAt: ${JSON.stringify(t.collectedAt??null)}`,`localAddedAt: ${JSON.stringify(RedLinkMedia.localAddedAt(previousText))}`,"---"].join(`
`),yt=options.inboxPath?ShiguangInbox.mediaBody(coverResult.media,coverResult):[...T,vb].filter(Boolean).join(`

`),xt=[t.desc.trim(),yt].filter(Boolean).join(`

`),X=new Map;let O=$s(i,X),et=`${K}

${xt}${O?`

`+O:`
`}`;if(options.inboxPath)ShiguangInbox.assertNoCredentials(et);if(options.noOverwrite){if(await this.vault.adapter.exists(M)||options.canWrite&&!options.canWrite())return false;await this.vault.create(M,et)}else await this.vault.adapter.exists(M)?await this.vault.adapter.read(M)!==et&&await this.vault.adapter.write(M,et):await this.vault.create(M,et);return {path:M}}async writeUserNote(t,e){await this.write(t,"user",e)}async writeUserProfile(t){let e=(0,U.normalizePath)(`${this.rootFolder}/Users/${Bt(t.nickname)}`);await this.ensureDir(e);let s=(0,U.normalizePath)(`${e}/_profile.md`),i=t.gender===1?"\u7537":t.gender===2?"\u5973":"\u672A\u77E5",c=["---",`userId: ${B(t.userId)}`,`nickname: ${B(t.nickname)}`,`location: ${B(t.location)}`,`follows: ${t.follows}`,`fans: ${t.fans}`,`interaction: ${t.interaction}`,`noteCount: ${t.noteCount}`,`fetchedAt: ${B(t.fetchedAt)}`,"---","",`# ${t.nickname}`,"",...t.desc?[`${t.desc}`,""]:[],"| | |","|---|---|",`| \u6027\u522B | ${i} |`,`| \u4F4D\u7F6E | ${t.location||"\u2014"} |`,`| \u5173\u6CE8 | ${t.follows} |`,`| \u7C89\u4E1D | ${t.fans} |`,`| \u83B7\u8D5E\u4E0E\u6536\u85CF | ${t.interaction} |`,""].join(`
`);await this.vault.adapter.exists(s)?await this.vault.adapter.read(s)!==c&&await this.vault.adapter.write(s,c):await this.vault.create(s,c)}get root(){return this.rootFolder}async ensureDir(t){let e=t.split("/").filter(Boolean);for(let s=1;s<=e.length;s++){let i=e.slice(0,s).join("/");await this.vault.adapter.exists(i)||await this.vault.createFolder(i)}}guessExt(t){let e=t.split("?")[0].toLowerCase();return e.endsWith(".png")?".png":e.endsWith(".webp")?".webp":e.endsWith(".gif")?".gif":".jpg"}isExtCertain(t){let e=t.split("?")[0].toLowerCase();return e.endsWith(".png")||e.endsWith(".webp")||e.endsWith(".gif")}sniffExt(t){try{let e=t instanceof Uint8Array?t:new Uint8Array(t||[]);if(e.length<12)return null;let s=(n,o)=>e[n]===o;return s(0,82)&&s(1,73)&&s(2,70)&&s(3,70)&&s(8,87)&&s(9,69)&&s(10,66)&&s(11,80)?".webp":s(0,137)&&s(1,80)&&s(2,78)&&s(3,71)?".png":s(0,71)&&s(1,73)&&s(2,70)&&s(3,56)?".gif":s(0,255)&&s(1,216)&&s(2,255)?".jpg":s(4,102)&&s(5,116)&&s(6,121)&&s(7,112)?".avif":null}catch(e){return null}}};var C=require("obsidian");var Tt=require("obsidian");async function xe(n,t,e,s,i,c,a){if(!s.length||!i||!c)return null;let o=e.length?e.map(h=>`#${h}`).join(" "):"\u65E0",u=`\u6807\u9898\uFF1A${n}
\u5185\u5BB9\uFF1A${t.slice(0,500)}
\u6807\u7B7E\uFF1A${o}`,l=s.join(`
`),d=`\u8BF7\u6839\u636E\u4EE5\u4E0B\u5185\u5BB9\u548C\u6807\u7B7E\uFF0C\u4ECE\u7ED9\u5B9A\u7684\u5206\u7C7B\u5217\u8868\u4E2D\u9009\u62E9\u6700\u5408\u9002\u7684\u5206\u7C7B\uFF1A

\u5185\u5BB9\uFF1A
${u}

\u53EF\u7528\u5206\u7C7B\uFF1A
${l}

\u8981\u6C42\uFF1A
1. \u53EA\u8FD4\u56DE\u5206\u7C7B\u540D\u79F0\uFF0C\u4E0D\u8981\u5176\u4ED6\u6587\u5B57
2. \u5FC5\u987B\u4ECE\u4E0A\u8FF0\u5217\u8868\u4E2D\u9009\u62E9\u4E00\u4E2A

\u5206\u7C7B\u7ED3\u679C\uFF1A`;try{let h=await(0,Tt.requestUrl)({url:`${c.replace(/\/$/,"")}/chat/completions`,method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${i}`},body:JSON.stringify({model:a,messages:[{role:"system",content:"\u4F60\u662F\u4E00\u4E2A\u4E13\u4E1A\u7684\u5185\u5BB9\u5206\u7C7B\u52A9\u624B\u3002\u8BF7\u6839\u636E\u63D0\u4F9B\u7684\u5185\u5BB9\u548C\u6807\u7B7E\uFF0C\u4ECE\u7ED9\u5B9A\u7684\u5206\u7C7B\u5217\u8868\u4E2D\u9009\u62E9\u6700\u5408\u9002\u7684\u5206\u7C7B\u3002"},{role:"user",content:d}],max_tokens:50}),throw:!1});if(h.status!==200)return k("[AIClassifier] HTTP",h.status,h.text?.slice(0,200)),null;let g=h.json?.choices?.[0]?.message?.content?.trim()??"";v("[AIClassifier] raw result:",g);let m=s.find(w=>g===w)??s.find(w=>g.includes(w));return m?(v(`[AIClassifier] classified as: ${m}`),m):null}catch(h){return k("[AIClassifier] Error:",h.message),null}}async function Ct(n,t,e,s,i,c){if(!s||!i)return[];let a=e.length?e.map(u=>`#${u}`).join(" "):"\u65E0",o=`\u8BF7\u4E3A\u4EE5\u4E0B\u5C0F\u7EA2\u4E66\u7B14\u8BB0\u751F\u6210 3\u20136 \u4E2A\u8BED\u4E49\u6807\u7B7E\uFF0C\u7528\u4E8E\u77E5\u8BC6\u5E93\u5206\u7C7B\u68C0\u7D22\u3002

\u6807\u9898\uFF1A${n}
\u6B63\u6587\uFF1A${t.slice(0,600)}
\u5DF2\u6709\u6807\u7B7E\uFF1A${a}

\u8981\u6C42\uFF1A
1. \u53EA\u8F93\u51FA\u4E00\u4E2A JSON \u6570\u7EC4\uFF0C\u683C\u5F0F\uFF1A["\u6807\u7B7E1", "\u6807\u7B7E2", ...]
2. \u6BCF\u4E2A\u6807\u7B7E 2\u20138 \u4E2A\u4E2D\u6587\u5B57\uFF0C\u6982\u5FF5\u6E05\u6670\uFF0C\u4E0D\u91CD\u590D\u5DF2\u6709\u6807\u7B7E
3. \u4F18\u5148\u9009\u62E9\u4E3B\u9898\u9886\u57DF\u3001\u53D7\u4F17\u7FA4\u4F53\u3001\u5185\u5BB9\u7C7B\u578B\u7B49\u7EF4\u5EA6
4. \u4E0D\u8981\u8F93\u51FA\u5176\u4ED6\u4EFB\u4F55\u6587\u5B57

\u6807\u7B7E\u6570\u7EC4\uFF1A`;try{let u=await(0,Tt.requestUrl)({url:`${i.replace(/\/$/,"")}/chat/completions`,method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${s}`},body:JSON.stringify({model:c,messages:[{role:"system",content:"\u4F60\u662F\u4E00\u4E2A\u4E13\u4E1A\u7684\u5185\u5BB9\u6807\u7B7E\u751F\u6210\u52A9\u624B\uFF0C\u53EA\u8F93\u51FA JSON \u6570\u7EC4\uFF0C\u4E0D\u8F93\u51FA\u5176\u4ED6\u5185\u5BB9\u3002"},{role:"user",content:o}],max_tokens:150,temperature:.3}),throw:!1});if(u.status!==200)return k("[AITagger] HTTP",u.status,u.text?.slice(0,200)),[];let l=u.json?.choices?.[0]?.message?.content?.trim()??"";v("[AITagger] raw:",l);let d=l.replace(/^```json\s*/i,"").replace(/^```\s*/i,"").replace(/\s*```$/i,"").trim(),h=JSON.parse(d);return Array.isArray(h)?h.map(g=>String(g).trim()).filter(Boolean):[]}catch(u){return k("[AITagger] Error:",u.message),[]}}async function we(n,t,e){try{let s=`${t.replace(/\/$/,"")}/chat/completions`;v("[testAiConfig] URL:",s),v("[testAiConfig] Model:",e);let i=await(0,Tt.requestUrl)({url:s,method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${n}`},body:JSON.stringify({model:e,messages:[{role:"user",content:"Reply with just 'OK' to confirm."}],max_tokens:10}),throw:!1});return v("[testAiConfig] Status:",i.status),v("[testAiConfig] Response body:",i.text?.slice(0,200)),i.status===200?{ok:!0,message:"\u2705 AI \u914D\u7F6E\u53EF\u7528\uFF01"}:{ok:!1,message:`\u274C HTTP ${i.status}: ${i.text?.slice(0,100)}`}}catch(s){return k("[testAiConfig] Error:",s.message),{ok:!1,message:`\u274C ${s.message}`}}}var Et=class{constructor(t,e,s,i,c){this.settings=t;this.api=e;this.writer=s;this.saveData=i;this.onAuthFail=c;this.syncing=!1}isSyncing(){return this.syncing}async sync(t){if(this.syncing){new C.Notice("RedLink\uFF1A\u540C\u6B65\u6B63\u5728\u8FDB\u884C\u4E2D\uFF0C\u8BF7\u7A0D\u5019");return}if(this.settings.allSynced[t]){new C.Notice(`RedLink\uFF1A${Z[t]}\u5DF2\u5168\u90E8\u540C\u6B65\u5B8C\u6BD5`);return}if(!this.settings.a1Cookie){new C.Notice("RedLink\uFF1A\u8BF7\u5148\u767B\u5F55\u5C0F\u7EA2\u4E66");return}if(t==="posts"&&!this.settings.userId){new C.Notice("RedLink\uFF1A\u6B63\u5728\u83B7\u53D6\u8D26\u53F7\u4FE1\u606F\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5");return}this.syncing=!0;let e=Z[t];new C.Notice(`RedLink\uFF1A\u5F00\u59CB\u540C\u6B65${e}\u2026`);let s=0,i=0,__pg=0,__cap=60;try{for(;;){if(++__pg>__cap){k(`[SyncEngine] page cap ${__cap} reached, stop this round`);break}let a=this.settings.syncCursors[t],{items:o,cursor:u,hasMore:l}=await this.fetch(t,a);if(o.length===0&&!u){this.settings.allSynced[t]=!0,await this.saveData();break}let d=new Set(this.settings.syncedIds[t]),h=o.filter(g=>!d.has(g.id));if(h.length===0&&o.length>0){if(!u){k("[SyncEngine] no cursor returned, stop this round");break}this.settings.syncCursors[t]=u,await this.saveData();await V(5e3,25e3);continue}for(let g of h){let m=g;try{let E=await this.api.fetchNoteDetail(g.id,g.xsecToken);E&&(m=E),await V(3e3,15e3)}catch(E){k("[SyncEngine] fetchNoteDetail error:",E.message)}let w;if(this.settings.enableAiClassify&&this.settings.aiCategories.length>0&&this.settings.openaiApiKey)try{w=await xe(m.title||m.desc.slice(0,40),m.desc,m.tagList.map(E=>E.name),this.settings.aiCategories,this.settings.openaiApiKey,this.settings.openaiBaseUrl,this.settings.openaiModel)??void 0,w&&v(`[SyncEngine] AI classified "${m.title}" \u2192 ${w}`)}catch(E){k("[SyncEngine] AI classify error:",E.message)}let T=[];if(this.settings.enableCommentSync)try{T=await this.fetchAllComments(m.id,m.xsecToken,this.settings.commentMaxCount)}catch(E){k("[SyncEngine] fetchAllComments error:",E.message)}let b=[];try{b=await this.getAiTags(m)||[]}catch(E){k("[SyncEngine] getAiTags threw:",E&&E.message)}try{await this.writer.write(m,t,w,T,b),this.settings.syncedIds[t].push(g.id),s++}catch(E){k(`[SyncEngine] write failed id=${m&&m.id} type=${m&&m.type} title=${m&&m.title} videoUrl=${m&&m.videoUrl} images=${m&&m.imageList?m.imageList.length:"n/a"}: ${E&&E.message}`),k("[SyncEngine] write stack:",E&&E.stack)}}if(i+=o.length-h.length,this.settings.syncCursors[t]=u,await this.saveData(),!u){this.settings.allSynced[t]=!0,await this.saveData();break}await V(5e3,25e3)}let c=s>0?`RedLink\uFF1A${e}\u540C\u6B65\u5B8C\u6210\uFF0C\u65B0\u589E ${s} \u7BC7`+(i>0?`\uFF0C\u8DF3\u8FC7 ${i} \u7BC7\uFF08\u5DF2\u5B58\u5728\uFF09`:""):`RedLink\uFF1A${e}\u65E0\u65B0\u5185\u5BB9`;new C.Notice(c)}catch(c){k("[RedLink] sync error:",c&&c.message),k("[RedLink] sync stack:",c&&c.stack),/code=-100|\u767B\u5F55\u5DF2\u8FC7\u671F/.test(String(c&&c.message||""))?(k("[SyncEngine] \u767B\u5F55\u5DF2\u8FC7\u671F -> \u5DF2\u81EA\u52A8\u5173\u95ED\u5B9A\u65F6\u540C\u6B65"),typeof this.onAuthFail=="function"&&this.onAuthFail()):new C.Notice(`RedLink\uFF1A\u540C\u6B65\u51FA\u9519 \u2014 ${c.message}`),k("[RedLink] sync error")}finally{this.syncing=!1}}async syncSearch(){if(v(`[SyncEngine] syncSearch called, syncing=${this.syncing}, keywords=${this.settings.searchKeywords.length}, hasCookie=${!!this.settings.a1Cookie}`),this.syncing){new C.Notice("RedLink\uFF1A\u540C\u6B65\u6B63\u5728\u8FDB\u884C\u4E2D\uFF0C\u8BF7\u7A0D\u5019");return}if(!this.settings.searchKeywords.length){new C.Notice("RedLink\uFF1A\u8BF7\u5148\u5728\u8BBE\u7F6E\u4E2D\u6DFB\u52A0\u641C\u7D22\u5173\u952E\u8BCD");return}if(!this.settings.a1Cookie){new C.Notice("RedLink\uFF1A\u8BF7\u5148\u767B\u5F55\u5C0F\u7EA2\u4E66");return}this.syncing=!0;let t=0;try{for(let e=0;e<this.settings.searchKeywords.length;e++){let s=this.settings.searchKeywords[e];if(v(`[SyncEngine] keyword="${s}" allSynced=${this.settings.searchAllSynced[s]} page=${this.settings.searchPages[s]??1}`),this.settings.searchAllSynced[s])continue;new C.Notice(`RedLink\uFF1A\u641C\u7D22\u300C${s}\u300D\u2026`);let i=0,c=this.settings.searchBatchSize;try{for(;c>0;){let a=this.settings.searchPages[s]??1,{items:o,hasMore:u}=await this.api.searchNotes(s,a,this.settings.searchSort,this.settings.searchNoteType,this.settings.searchTimeFilter,this.settings.searchRangeFilter,this.settings.searchPosFilter);if(o.length===0){this.settings.searchAllSynced[s]=!0,await this.saveData();break}this.settings.searchedNoteIds[s]||(this.settings.searchedNoteIds[s]=[]);let l=new Set(this.settings.searchedNoteIds[s]),d=o.filter(m=>!l.has(m.id));if(d.length===0){this.settings.searchPages[s]=a+1,await this.saveData(),u||(this.settings.searchAllSynced[s]=!0,await this.saveData());break}let h=d.slice(0,c);for(let m of h){let w=m;try{let E=await this.api.fetchNoteDetail(m.id,m.xsecToken);E&&(w=E),await V(3e3,15e3)}catch(E){k("[SyncEngine] search fetchNoteDetail error:",E.message)}let T=[];if(this.settings.enableSearchCommentSync)try{T=await this.fetchAllComments(w.id,w.xsecToken,this.settings.searchCommentMaxCount)}catch(E){k("[SyncEngine] fetchAllComments error:",E.message)}let b=await this.getAiTags(w);await this.writer.write(w,"search",s,T,b),this.settings.searchedNoteIds[s].push(m.id),i++,t++,c--}if(h.length===d.length){if(this.settings.searchPages[s]=a+1,await this.saveData(),!u){this.settings.searchAllSynced[s]=!0,await this.saveData();break}c>0&&await V(8e3,2e4)}else await this.saveData()}new C.Notice(`RedLink\uFF1A\u300C${s}\u300D\u5B8C\u6210\uFF0C\u65B0\u589E ${i} \u7BC7`)}catch(a){new C.Notice(`RedLink\uFF1A\u300C${s}\u300D\u51FA\u9519 \u2014 ${a.message}`),k(`[SyncEngine] search error for "${s}":`,a.message)}e<this.settings.searchKeywords.length-1&&await V(15e3,3e4)}t>0?new C.Notice(`RedLink\uFF1A\u641C\u7D22\u540C\u6B65\u5B8C\u6210\uFF0C\u5171\u65B0\u589E ${t} \u7BC7`):new C.Notice("RedLink\uFF1A\u641C\u7D22\u65E0\u65B0\u5185\u5BB9")}catch(e){new C.Notice(`RedLink\uFF1A\u641C\u7D22\u540C\u6B65\u51FA\u9519 \u2014 ${e.message}`),k("[SyncEngine] syncSearch error:",e)}finally{this.syncing=!1}}async syncFollowedAccounts(){if(this.syncing){new C.Notice("RedLink\uFF1A\u540C\u6B65\u6B63\u5728\u8FDB\u884C\u4E2D\uFF0C\u8BF7\u7A0D\u5019");return}if(!this.settings.followedAccounts.length){new C.Notice("RedLink\uFF1A\u8BF7\u5148\u5728\u8BBE\u7F6E\u4E2D\u6DFB\u52A0\u8BA2\u9605\u8D26\u53F7");return}if(!this.settings.a1Cookie){new C.Notice("RedLink\uFF1A\u8BF7\u5148\u767B\u5F55\u5C0F\u7EA2\u4E66");return}this.syncing=!0;let t=0;new C.Notice(`RedLink\uFF1A\u5F00\u59CB\u540C\u6B65 ${this.settings.followedAccounts.length} \u4E2A\u8BA2\u9605\u8D26\u53F7\u2026`);try{for(let e=0;e<this.settings.followedAccounts.length;e++){let s=this.settings.followedAccounts[e],i=s.nickname||s.userId;new C.Notice(`RedLink\uFF1A\u6B63\u5728\u52A0\u8F7D\u300C${i}\u300D\u7684\u4E3B\u9875\u2026`);let c=0;try{let{profile:a,notes:o}=await this.api.fetchUserProfileAndNotes(s.userId);i=a.nickname||i,s.nickname=i,await this.writer.writeUserProfile(a),v(`[SyncEngine] profile fetched for ${i}, ${o.length} notes on page`);let u=new Set(s.fetchedNoteIds),l=o.filter(d=>!u.has(d.id)).slice(0,30);if(l.length===0)new C.Notice(`RedLink\uFF1A\u300C${i}\u300D\u65E0\u65B0\u5185\u5BB9`);else{new C.Notice(`RedLink\uFF1A\u540C\u6B65\u300C${i}\u300D${l.length} \u7BC7\u65B0\u5E16\u5B50\u2026`);for(let d of l){let h=d;try{let w=await this.api.fetchNoteDetail(d.id,d.xsecToken);w&&(h=w),await V(3e3,12e3)}catch(w){k("[SyncEngine] follow fetchNoteDetail error:",w.message)}let g=[];if(this.settings.enableFollowCommentSync)try{g=await this.fetchAllComments(h.id,h.xsecToken,this.settings.followCommentMaxCount)}catch(w){k("[SyncEngine] fetchAllComments error:",w.message)}let m=await this.getAiTags(h);await this.writer.write(h,"user",i,g,m),s.fetchedNoteIds.push(d.id),c++,t++}s.lastFetchedAt=new Date().toISOString(),await this.saveData(),new C.Notice(`RedLink\uFF1A\u300C${i}\u300D\u5B8C\u6210\uFF0C\u65B0\u589E ${c} \u7BC7`)}}catch(a){new C.Notice(`RedLink\uFF1A\u300C${i}\u300D\u51FA\u9519 \u2014 ${a.message}`),k(`[SyncEngine] follow sync error for ${s.userId}:`,a.message)}if(e<this.settings.followedAccounts.length-1){let a=this.settings.followMinDelayMin*60*1e3,o=this.settings.followMaxDelayMin*60*1e3;await V(a,o)}}t>0?new C.Notice(`RedLink\uFF1A\u8BA2\u9605\u540C\u6B65\u5B8C\u6210\uFF0C\u5171\u65B0\u589E ${t} \u7BC7`):new C.Notice("RedLink\uFF1A\u8BA2\u9605\u8D26\u53F7\u65E0\u65B0\u5185\u5BB9")}catch(e){new C.Notice(`RedLink\uFF1A\u8BA2\u9605\u540C\u6B65\u51FA\u9519 \u2014 ${e.message}`),k("[SyncEngine] syncFollowedAccounts error:",e)}finally{this.syncing=!1}}async fetchAllComments(t,e,s){let i=Math.max(1,s),c=[],a=0,o="",u=!0;for(;a<i;){u||await V(3e4,3e5),u=!1;let l=[],d="",h=!1;try{let g=await this.api.fetchComments(t,o,e);l=g.comments,d=g.cursor,h=g.hasMore}catch(g){k("[SyncEngine] fetchComments error:",g.message);break}if(l.length===0)break;for(let g of l){if(a>=i)break;if(a++,g.subCommentCount>g.subComments.length&&a<i){await V(3e4,3e5);try{let{comments:m}=await this.api.fetchSubComments(t,g.id,""),w=i-a;g.subComments=m.slice(0,w),a+=g.subComments.length}catch(m){k("[SyncEngine] fetchSubComments error:",m.message),a+=g.subComments.length}}else{let m=i-a;g.subComments=g.subComments.slice(0,m),a+=g.subComments.length}c.push(g)}if(o=d,!h)break}return v(`[SyncEngine] fetched ${a} comments (${c.length} top-level) for ${t}`),c}async getAiTags(t){if(!this.settings.enableAiClassify||!this.settings.enableAiTagging||!this.settings.openaiApiKey)return[];try{return await Ct(t.title||t.desc.slice(0,40),t.desc,t.tagList.map(e=>e.name),this.settings.openaiApiKey,this.settings.openaiBaseUrl,this.settings.openaiModel)}catch(e){return k("[SyncEngine] getAiTags error:",e.message),[]}}async fetch(t,e){let s=this.settings.syncBatchSize;switch(t){case"posts":return this.api.fetchPosts(this.settings.userId,e,s);case"bookmarks":return this.api.fetchBookmarks(e,s);case"likes":return this.api.fetchLikes(e,s)}}};function V(n,t){let e=Math.floor(Math.random()*(t-n+1))+n;return new Promise(s=>setTimeout(s,e))}var R=require("obsidian");var Ht=require("obsidian");function Ot(n){if(!n)return 0;let t=n.trim();return t.endsWith("\u4E07")?Math.round(parseFloat(t)*1e4):t.endsWith("k")||t.endsWith("K")?Math.round(parseFloat(t)*1e3):parseInt(t)||0}async function be(n,t,e,s){if(!t||!e)return[];let i=`\u8BF7\u4E3A\u5C0F\u7EA2\u4E66\u70ED\u70B9\u5206\u6790\u751F\u6210 4\u20138 \u4E2A\u641C\u7D22\u5173\u952E\u8BCD\uFF0C\u5206\u7C7B\u540D\u79F0\u4E3A\uFF1A\u300C${n}\u300D\u3002

\u8981\u6C42\uFF1A
1. \u53EA\u8F93\u51FA\u4E00\u4E2A JSON \u6570\u7EC4\uFF0C\u683C\u5F0F\uFF1A["\u5173\u952E\u8BCD1", "\u5173\u952E\u8BCD2", ...]
2. \u5173\u952E\u8BCD\u987B\u662F\u7528\u6237\u5728\u5C0F\u7EA2\u4E66\u5B9E\u9645\u641C\u7D22\u7684\u8BCD\u8BED\uFF0C2\u20138 \u4E2A\u5B57\uFF0C\u8D34\u8FD1\u771F\u5B9E\u641C\u7D22\u4E60\u60EF
3. \u8986\u76D6\u8BE5\u5206\u7C7B\u4E0B\u4E0D\u540C\u7EC6\u5206\u65B9\u5411\uFF0C\u4FBF\u4E8E\u6293\u53D6\u591A\u6837\u5316\u70ED\u70B9\u5185\u5BB9
4. \u4E0D\u8981\u8F93\u51FA\u5176\u4ED6\u4EFB\u4F55\u6587\u5B57

\u5173\u952E\u8BCD\u6570\u7EC4\uFF1A`;try{let c=await(0,Ht.requestUrl)({url:`${e.replace(/\/$/,"")}/chat/completions`,method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${t}`},body:JSON.stringify({model:s,messages:[{role:"system",content:"\u4F60\u662F\u4E00\u4F4D\u719F\u6089\u5C0F\u7EA2\u4E66\u5E73\u53F0\u7684\u5185\u5BB9\u8FD0\u8425\u4E13\u5BB6\uFF0C\u64C5\u957F\u9884\u5224\u70ED\u95E8\u641C\u7D22\u5173\u952E\u8BCD\u3002\u53EA\u8F93\u51FA JSON \u6570\u7EC4\uFF0C\u4E0D\u8F93\u51FA\u5176\u4ED6\u5185\u5BB9\u3002"},{role:"user",content:i}],max_tokens:200,temperature:.5}),throw:!1});if(c.status!==200)return v("[HotspotKeyword] HTTP "+c.status),[];let a=c.json?.choices?.[0]?.message?.content?.trim()??"";v("[HotspotKeyword] raw:",a);let o=a.replace(/^```json\s*/i,"").replace(/^```\s*/i,"").replace(/\s*```$/i,"").trim(),u=JSON.parse(o);return Array.isArray(u)?u.map(l=>String(l).trim()).filter(Boolean).slice(0,8):[]}catch(c){return v("[HotspotKeyword] error: "+c.message),[]}}async function ve(n,t,e,s,i){if(!e||!s)return null;let c=`https://www.xiaohongshu.com/explore/${n.id}?xsec_token=${encodeURIComponent(n.xsecToken)}&xsec_source=pc_feed`,a=`\u4F60\u662F\u4E00\u4F4D\u4E13\u4E1A\u7684\u5C0F\u7EA2\u4E66\u5185\u5BB9\u7B56\u7565\u5206\u6790\u5E08\u3002\u8BF7\u5BF9\u4EE5\u4E0B\u5C0F\u7EA2\u4E66\u7B14\u8BB0\u8FDB\u884C\u6DF1\u5EA6\u5206\u6790\uFF0C\u4E25\u683C\u6309\u7167 JSON \u683C\u5F0F\u8F93\u51FA\uFF0C\u4E0D\u8981\u5305\u542B\u4EFB\u4F55\u5176\u4ED6\u6587\u5B57\u3002

\u7B14\u8BB0\u4FE1\u606F\uFF1A
\u6807\u9898\uFF1A${n.title||"\uFF08\u65E0\u6807\u9898\uFF09"}
\u6B63\u6587\uFF1A${n.desc.slice(0,800)||"\uFF08\u65E0\u6B63\u6587\uFF09"}
\u70B9\u8D5E\uFF1A${n.interactInfo.likedCount} | \u8BC4\u8BBA\uFF1A${n.interactInfo.commentCount} | \u8F6C\u53D1\uFF1A${n.interactInfo.shareCount}
\u6807\u7B7E\uFF1A${n.tagList.map(o=>o.name).join("\u3001")||"\u65E0"}

\u8BF7\u8F93\u51FA\u4EE5\u4E0B JSON\uFF08\u6240\u6709\u5B57\u6BB5\u5747\u4E3A\u7EAF\u6587\u5B57\uFF0C\u4E0D\u8D85\u8FC7 150 \u5B57\uFF09\uFF1A
{
  "titleFormula": "\u6807\u9898\u7684\u6784\u6210\u516C\u5F0F\u4E0E\u5957\u8DEF\uFF0C\u5982\uFF1A\u75DB\u70B9+\u89E3\u51B3\u65B9\u6848\u3001\u6570\u5B57+\u7ED3\u679C\u3001\u7591\u95EE\u5F0F\u6807\u9898\u7B49",
  "openingHook": "\u5F00\u5934\u7684\u5438\u5F15\u624B\u6CD5\uFF0C\u524D\u4E24\u53E5\u7684\u94A9\u5B50\u7B56\u7565",
  "contentStructure": "\u5185\u5BB9\u7684\u6574\u4F53\u7ED3\u6784\u6846\u67B6\uFF0C\u5982\uFF1A\u95EE\u9898-\u5206\u6790-\u65B9\u6848-\u884C\u52A8\uFF0C\u6216\u60AC\u5FF5-\u5C55\u5F00-\u9AD8\u6F6E-\u6536\u5C3E",
  "emotionalTriggers": "\u6838\u5FC3\u60C5\u7EEA\u89E6\u53D1\u70B9\uFF0C\u5229\u7528\u4E86\u54EA\u4E9B\u60C5\u7EEA\u5171\u9E23\uFF08\u7126\u8651\u3001\u597D\u5947\u3001\u8BA4\u540C\u3001\u5411\u5F80\u7B49\uFF09",
  "visualStyle": "\u63A8\u6D4B\u6216\u5206\u6790\u89C6\u89C9/\u6392\u7248\u98CE\u683C\u504F\u597D\uFF08\u5982\u5C01\u9762\u98CE\u683C\u3001\u6587\u5B57\u6392\u7248\u3001\u56FE\u7247\u8272\u8C03\uFF09",
  "interactionScript": "\u5F15\u5BFC\u4E92\u52A8\u7684\u8BDD\u672F\u7B56\u7565\uFF0C\u5982\u6C42\u8D5E/\u6C42\u8BC4\u8BBA/\u63D0\u95EE\u5F15\u5BFC\u7B49",
  "conversionHook": "\u8F6C\u5316\u4E0E\u7559\u5B58\u94A9\u5B50\uFF0C\u5982\u5F15\u5BFC\u5173\u6CE8\u3001\u5F15\u5BFC\u79C1\u4FE1\u3001\u7559\u4E0B\u60AC\u5FF5\u7B49"
}`;try{let o=await(0,Ht.requestUrl)({url:`${s.replace(/\/$/,"")}/chat/completions`,method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${e}`},body:JSON.stringify({model:i,messages:[{role:"system",content:"\u4F60\u662F\u4E13\u4E1A\u7684\u5C0F\u7EA2\u4E66\u5185\u5BB9\u7B56\u7565\u5206\u6790\u5E08\uFF0C\u64C5\u957F\u62C6\u89E3\u7206\u6B3E\u5185\u5BB9\u7ED3\u6784\u3002\u8F93\u51FA\u65F6\u53EA\u8FD4\u56DE JSON\uFF0C\u4E0D\u8981\u5305\u542B markdown \u4EE3\u7801\u5757\u6807\u8BB0\u3002"},{role:"user",content:a}],max_tokens:800,temperature:.3}),throw:!1});if(o.status!==200)return k("[HotspotAnalyzer] HTTP",o.status,o.text?.slice(0,200)),null;let u=o.json?.choices?.[0]?.message?.content?.trim()??"";v("[HotspotAnalyzer] raw:",u.slice(0,400));let l=u.replace(/^```json\s*/i,"").replace(/^```\s*/i,"").replace(/\s*```$/i,"").trim(),d;try{d=JSON.parse(l)}catch{return k("[HotspotAnalyzer] JSON parse failed for note",n.id),null}return{noteId:n.id,title:n.title||n.desc.slice(0,40)||n.id,url:c,likedCount:n.interactInfo.likedCount,commentCount:n.interactInfo.commentCount,keyword:t,titleFormula:d.titleFormula??"",openingHook:d.openingHook??"",contentStructure:d.contentStructure??"",emotionalTriggers:d.emotionalTriggers??"",visualStyle:d.visualStyle??"",interactionScript:d.interactionScript??"",conversionHook:d.conversionHook??""}}catch(o){return k("[HotspotAnalyzer] Error:",o.message),null}}var Is=6,_s=30,zt=15;function Ut(n,t){let e=Math.floor(Math.random()*(t-n+1))+n;return new Promise(s=>setTimeout(s,e))}function ke(){let n=new Date,t=e=>String(e).padStart(2,"0");return`${n.getFullYear()}-${t(n.getMonth()+1)}-${t(n.getDate())}`}function Ps(){let n=new Date,t=e=>String(e).padStart(2,"0");return`${n.getFullYear()}-${t(n.getMonth()+1)}-${t(n.getDate())} ${t(n.getHours())}:${t(n.getMinutes())}:${t(n.getSeconds())}`}function Xt(n){return n.replace(/[\\/:*?"<>|#^[\]]/g,"_").trim().slice(0,80)||"untitled"}function Se(n){return`https://www.xiaohongshu.com/explore/${n.id}?xsec_token=${encodeURIComponent(n.xsecToken)}&xsec_source=pc_feed`}function Ns(n,t,e){let s=ke(),i=`[${n.keywords.map(o=>`"${o}"`).join(", ")}]`,a=[["---",`category: "${n.name}"`,`date: "${s}"`,`keywords: ${i}`,`analyzedAt: "${Ps()}"`,`noteCount: ${t.length}`,"---"].join(`
`),"",`# ${n.name} \u70ED\u70B9\u5206\u6790\u62A5\u544A \xB7 ${s}`,"","## \u6570\u636E\u6C47\u603B\uFF08\u70B9\u8D5E\u6392\u540D\u524D 30\uFF09","","| \u6392\u540D | \u6807\u9898 | \u70B9\u8D5E | \u8BC4\u8BBA | \u6765\u6E90\u5173\u952E\u8BCD |","|:----:|------|-----:|-----:|-----------|"];t.forEach(({note:o,keyword:u},l)=>{let d=`[${o.title||o.id}](${Se(o)})`;a.push(`| ${l+1} | ${d} | ${o.interactInfo.likedCount} | ${o.interactInfo.commentCount} | ${u} |`)}),a.push("","---","",`## \u6DF1\u5EA6\u5206\u6790\uFF08\u524D ${Math.min(zt,t.length)} \u6761\uFF09`,"");for(let o=0;o<Math.min(zt,t.length);o++){let{note:u,keyword:l}=t[o],d=e[o],h=u.title||u.id,g=Se(u);if(a.push(`### ${o+1}. [${h}](${g})`),a.push(""),a.push(`**\u57FA\u7840\u6570\u636E** \u70B9\u8D5E ${u.interactInfo.likedCount} \xB7 \u8BC4\u8BBA ${u.interactInfo.commentCount} \xB7 \u8F6C\u53D1 ${u.interactInfo.shareCount} \xB7 \u6765\u6E90\u5173\u952E\u8BCD\u300C${l}\u300D`),a.push(""),u.desc&&(a.push("**\u6B63\u6587\u6458\u8981**"),a.push(""),a.push(`> ${u.desc.slice(0,200).replace(/\n/g,`
> `)}${u.desc.length>200?"\u2026":""}`),a.push("")),d){let m=[["\u6807\u9898\u516C\u5F0F",d.titleFormula],["\u5F00\u5934\u94A9\u5B50",d.openingHook],["\u5185\u5BB9\u7ED3\u6784",d.contentStructure],["\u60C5\u7EEA\u89E6\u53D1\u70B9",d.emotionalTriggers],["\u89C6\u89C9\u98CE\u683C",d.visualStyle],["\u4E92\u52A8\u8BDD\u672F",d.interactionScript],["\u8F6C\u5316\u94A9\u5B50",d.conversionHook]];for(let[w,T]of m)a.push(`**${w}**`),a.push(""),a.push(T||"\u2014"),a.push("")}else a.push("*\uFF08AI \u5206\u6790\u5931\u8D25\u6216\u672A\u542F\u7528\uFF09*"),a.push("");a.push("---","")}return a.join(`
`)}var At=class{constructor(t,e,s,i,c){this.settings=t;this.api=e;this.vault=s;this.writer=i;this.saveData=c;this.running=!1}isRunning(){return this.running}async analyzeCategory(t){if(this.running){new R.Notice("\u70ED\u70B9\u7BA1\u7406\uFF1A\u5206\u6790\u6B63\u5728\u8FDB\u884C\u4E2D\uFF0C\u8BF7\u7A0D\u5019");return}if(!this.settings.a1Cookie){new R.Notice("\u70ED\u70B9\u7BA1\u7406\uFF1A\u8BF7\u5148\u767B\u5F55\u5C0F\u7EA2\u4E66");return}if(!t.keywords.length){new R.Notice(`\u70ED\u70B9\u7BA1\u7406\uFF1A\u8BF7\u5148\u4E3A\u300C${t.name}\u300D\u6DFB\u52A0\u5173\u952E\u8BCD`);return}this.running=!0,new R.Notice(`\u70ED\u70B9\u7BA1\u7406\uFF1A\u5F00\u59CB\u5206\u6790\u300C${t.name}\u300D\uFF0C\u5171 ${t.keywords.length} \u4E2A\u5173\u952E\u8BCD\u2026`);try{let e=new Map;for(let l=0;l<t.keywords.length;l++){let d=t.keywords[l];new R.Notice(`\u70ED\u70B9\u7BA1\u7406\uFF1A\u641C\u7D22\u5173\u952E\u8BCD\u300C${d}\u300D\uFF08${l+1}/${t.keywords.length}\uFF09\u2026`);try{let{items:h}=await this.api.searchNotes(d,1,"popularity_descending"),g=h.slice(0,Is);for(let m of g)e.has(m.id)||e.set(m.id,{note:m,keyword:d});v(`[HotspotEngine] keyword="${d}" fetched ${g.length} notes`)}catch(h){new R.Notice(`\u70ED\u70B9\u7BA1\u7406\uFF1A\u5173\u952E\u8BCD\u300C${d}\u300D\u641C\u7D22\u5931\u8D25 \u2014 ${h.message}`),k(`[HotspotEngine] search error for "${d}":`,h.message)}l<t.keywords.length-1&&await Ut(3e3,1e4)}if(e.size===0){new R.Notice(`\u70ED\u70B9\u7BA1\u7406\uFF1A\u300C${t.name}\u300D\u672A\u83B7\u53D6\u5230\u4EFB\u4F55\u5185\u5BB9`);return}let s=[...e.values()].sort((l,d)=>Ot(d.note.interactInfo.likedCount)-Ot(l.note.interactInfo.likedCount)).slice(0,_s);new R.Notice(`\u70ED\u70B9\u7BA1\u7406\uFF1A\u53BB\u91CD\u540E\u5171 ${s.length} \u6761\uFF0C\u5F00\u59CB\u83B7\u53D6\u8BE6\u60C5\u2026`);for(let l=0;l<s.length;l++){let d=s[l];try{let h=await this.api.fetchNoteDetail(d.note.id,d.note.xsecToken);h&&(d.note=h),v(`[HotspotEngine] detail fetched ${l+1}/${s.length}: ${d.note.id}`)}catch(h){k(`[HotspotEngine] fetchNoteDetail error (${d.note.id}):`,h.message)}l<s.length-1&&await Ut(3e3,8e3)}let i=this.settings.enableAiClassify&&!!this.settings.openaiApiKey;new R.Notice(`\u70ED\u70B9\u7BA1\u7406\uFF1A\u4FDD\u5B58 ${s.length} \u7BC7\u5E16\u5B50\u5230 ${this.writer.root}/Hotspots/${Xt(t.name)}/\u2026`);for(let{note:l}of s)try{let d=[];if(i&&this.settings.enableAiTagging)try{d=await Ct(l.title||l.desc.slice(0,40),l.desc,l.tagList.map(h=>h.name),this.settings.openaiApiKey,this.settings.openaiBaseUrl,this.settings.openaiModel)}catch{}await this.writer.write(l,"Hotspots",t.name,[],d)}catch(d){k(`[HotspotEngine] write note error (${l.id}):`,d.message)}let c=[],a=Math.min(zt,s.length);if(i){new R.Notice(`\u70ED\u70B9\u7BA1\u7406\uFF1A\u5F00\u59CB AI \u6DF1\u5EA6\u5206\u6790\u524D ${a} \u6761\u2026`);for(let l=0;l<a;l++){let{note:d,keyword:h}=s[l];try{let g=await ve(d,h,this.settings.openaiApiKey,this.settings.openaiBaseUrl,this.settings.openaiModel);c.push(g),v(`[HotspotEngine] analyzed ${l+1}/${a}: ${d.id}`)}catch(g){k(`[HotspotEngine] analyze error (${d.id}):`,g.message),c.push(null)}l<a-1&&await Ut(1e3,3e3)}}else{for(let l=0;l<a;l++)c.push(null);new R.Notice("\u70ED\u70B9\u7BA1\u7406\uFF1A\u672A\u914D\u7F6E AI\uFF0C\u8DF3\u8FC7\u6DF1\u5EA6\u5206\u6790\uFF08\u53EF\u5728 AI \u5206\u7C7B\u8BBE\u7F6E\u4E2D\u914D\u7F6E\uFF09")}let o=Ns(t,s,c);await this.writeReport(t.name,o);let u=this.settings.hotspotCategories.find(l=>l.name===t.name);u&&(u.lastAnalyzedAt=new Date().toISOString(),await this.saveData()),new R.Notice(`\u70ED\u70B9\u7BA1\u7406\uFF1A\u300C${t.name}\u300D\u5B8C\u6210\uFF0C\u5E16\u5B50\u2192Hotspots/${Xt(t.name)}/\uFF0C\u62A5\u544A\u2192\u2026/\u62A5\u544A/`)}catch(e){new R.Notice(`\u70ED\u70B9\u7BA1\u7406\uFF1A\u300C${t.name}\u300D\u51FA\u9519 \u2014 ${e.message}`),k("[HotspotEngine] analyzeCategory error:",e)}finally{this.running=!1}}async writeReport(t,e){let s=this.writer.root,i=(0,R.normalizePath)(`${s}/Hotspots/${Xt(t)}/\u62A5\u544A`);await this.writer.ensureDir(i);let c=`${ke()}.md`,a=(0,R.normalizePath)(`${i}/${c}`);await this.vault.adapter.exists(a)?await this.vault.adapter.write(a,e):await this.vault.create(a,e),v(`[HotspotEngine] report written to ${a}`)}};var ct=require("obsidian"),Ce=Y(require("fs")),Ee=Y(require("os")),Ae=Y(require("path")),Rs="https://www.xiaohongshu.com/explore",Te="persist:redbook-pull",$e="120",Ms="120.0.6099.129",Ds=`
;(function () {
  var VER = '${$e}';
  var FULL = '${Ms}';
  var brands = [
    { brand: 'Not/A)Brand', version: '8' },
    { brand: 'Chromium', version: VER },
    { brand: 'Google Chrome', version: VER },
  ];
  var fullVersionList = [
    { brand: 'Not/A)Brand', version: '8.0.0.0' },
    { brand: 'Chromium', version: FULL },
    { brand: 'Google Chrome', version: FULL },
  ];
  try {
    Object.defineProperty(navigator, 'userAgentData', {
      get: function () {
        return {
          brands: brands,
          mobile: false,
          platform: 'macOS',
          getHighEntropyValues: function () {
            return Promise.resolve({
              architecture: 'arm',
              bitness: '64',
              brands: brands,
              fullVersionList: fullVersionList,
              mobile: false,
              platform: 'macOS',
              platformVersion: '14.0.0',
              uaFullVersion: FULL,
            });
          },
        };
      },
      configurable: true,
    });
  } catch (_) {}
})();
`,ft=class extends ct.Modal{constructor(e,s,i){super(e);this.webview=null;this.statusEl=null;this.settings=s,this.onSuccess=i}onOpen(){this.modalEl.addClass("redbook-pull-login-modal");let{contentEl:e}=this;e.empty();this.openLoginWindow()}async openLoginWindow(){
  this.setStatus("正在打开登录窗口...");
  try{
    const { remote } = require("electron");
    const BrowserWindow = remote.BrowserWindow;
    const win = new BrowserWindow({
      width: 1000,
      height: 800,
      title: "登录小红书",
      webPreferences: {
        partition: pe,
        nodeIntegration: false,
        contextIsolation: true
      }
    });
    // 先彻底清空所有旧登录数据
    const { session } = remote;
    const ses = session.fromPartition("persist:redbook-pull");
    await ses.clearStorageData({storages:["cookies","localstorage","sessionstorage","cache"]});
    win.loadURL("https://www.xiaohongshu.com/login");
    this.loginWindow = win;
    this.setStatus("请在弹出的窗口中扫码登录...");
    
    // 自动检测登录成功
    this.autoCheckInterval = setInterval(async () => {
      if (win.isDestroyed()) {
        clearInterval(this.autoCheckInterval);
        return;
      }
      try {
        const { session } = require("electron").remote;
        const cookies = await win.webContents.session.cookies.get({url:"https://www.xiaohongshu.com"});
        const hasWebSession = cookies.some(c => c.name === "web_session" && c.value.length > 10);
        const hasA1 = cookies.some(c => c.name === "a1" && c.value.length > 10);
        if (hasWebSession && hasA1) {
          clearInterval(this.autoCheckInterval);
          this.setStatus("检测到登录成功，正在保存...");
          const cookieStr = cookies.map(c => c.name + "=" + c.value).join("; ");
          const a1 = cookies.find(c => c.name === "a1").value;
          this.settings.cookies = cookieStr;
          this.settings.a1Cookie = a1;
          win.close();
          new ct.Notice("登录成功");
          this.onSuccess();
          this.close();
        }
      } catch(e) {}
    }, 2000); // 每2秒检测一次
  }catch(e){
    this.setStatus("打开窗口失败：" + e.message);
  }
}
async handleLoginComplete(){if(this.webview){this.setStatus("\u6B63\u5728\u63D0\u53D6\u767B\u5F55\u4FE1\u606F\u2026");try{let e="",s="",i="";try{let o=window.require("electron"),{session:u}=o.remote??o,d=await u.fromPartition("persist:redbook-pull").cookies.get({url:"https://www.xiaohongshu.com"});e=d.map(h=>`${h.name}=${h.value}`).join("; "),s=d.find(h=>h.name==="a1")?.value??"",i=d.find(h=>h.name==="web_session")?.value??""}catch{e=await this.webview.executeJavaScript("document.cookie");let o=e.match(/a1=([^;]+)/);s=o?o[1]:"";let u=e.match(/web_session=([^;]+)/);i=u?u[1]:""}if(!e){this.setStatus("\u274C \u672A\u68C0\u6D4B\u5230 Cookie\uFF0C\u8BF7\u786E\u4FDD\u5DF2\u767B\u5F55");return}if(!i){this.setStatus("\u274C \u672A\u68C0\u6D4B\u5230\u767B\u5F55\u4F1A\u8BDD\uFF0C\u8BF7\u5148\u5728\u4E0A\u65B9\u9875\u9762\u5B8C\u6210\u5C0F\u7EA2\u4E66\u8D26\u53F7\u767B\u5F55");return}if(!s){this.setStatus("\u274C \u672A\u68C0\u6D4B\u5230 a1 Cookie\uFF0C\u8BF7\u786E\u4FDD\u5DF2\u5B8C\u6210\u767B\u5F55");return}this.setStatus("\u6B63\u5728\u9A8C\u8BC1\u767B\u5F55\u72B6\u6001\u2026");let a=(await(0,ct.requestUrl)({url:"https://edith.xiaohongshu.com/api/sns/web/v2/user/me",method:"GET",headers:{"Content-Type":"application/json",Origin:"https://www.xiaohongshu.com",Referer:"https://www.xiaohongshu.com/","User-Agent":"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",Cookie:e},throw:!1})).json?.data;if(!a?.user_id){this.setStatus("\u274C \u767B\u5F55\u9A8C\u8BC1\u5931\u8D25\uFF0C\u8BF7\u5148\u5B8C\u6210\u5C0F\u7EA2\u4E66\u626B\u7801\u767B\u5F55\u540E\u518D\u70B9\u51FB\u6B64\u6309\u94AE");return}this.settings.cookies=e,this.settings.a1Cookie=s,this.setStatus(`\u2705 \u767B\u5F55\u6210\u529F\uFF1A${a.nickname??a.user_id}`),new ct.Notice("RedLink\uFF1A\u767B\u5F55\u6210\u529F"),setTimeout(()=>{this.onSuccess(),this.close()},400)}catch(e){this.setStatus(`\u274C \u51FA\u9519\uFF1A${e.message}`)}}}setStatus(e){this.statusEl&&this.statusEl.setText(e)}onClose(){this.contentEl.empty(),this.webview=null,this.statusEl=null}};var $t=class extends f.Plugin{constructor(){super(...arguments);this.autoSyncTimer=null;this.autoSearchTimer=null;this.autoFollowTimer=null}async onload(){}onunload(){this._loginTimers&&this._loginTimers.forEach(function(t){clearInterval(t)}),this._loginTimers=[],this.stopAutoSync(),this.stopAutoSearch(),this.stopAutoFollow(),this.sign.destroy()}async loadSettings(){this.settings=Object.assign({},Yt,await this.loadData())}async saveSettings(){await this.saveData(this.settings)}rebuildEngine(){this.writer=new kt(this.app.vault,this.settings.rootFolder,this.settings.syncTags,e=>this.sign.fetchBinary(e)),this.engine=new Et(this.settings,this.api,this.writer,()=>this.saveSettings(),()=>{this.settings.autoSyncEnabled=!1,this.stopAutoSync(),this.saveSettings(),new f.Notice("\u3010\u9700\u8981\u91CD\u65B0\u767B\u5F55\u3011\u5C0F\u7EA2\u4E66\u767B\u5F55\u5DF2\u8FC7\u671F\uFF0C\u5DF2\u81EA\u52A8\u5173\u95ED\u300C\u5B9A\u65F6\u81EA\u52A8\u540C\u6B65\u300D\u3002\u8BF7\u5230\u8BBE\u7F6E\u9762\u677F\u70B9\u300C\u91CD\u65B0\u767B\u5F55\u300D\u626B\u7801\uFF0C\u4E4B\u540E\u518D\u624B\u52A8\u6253\u5F00\u3002",0)}),this.engine.sync=((sync)=>async(target)=>{if(target==="bookmarks")return this.openCollectionSelector();if(this.settings.a1Cookie&&!this.settings.userId)await this.fetchUserInfo();return sync(target)})(this.engine.sync.bind(this.engine)),this.hotspot=new At(this.settings,this.api,this.app.vault,this.writer,()=>this.saveSettings())}async analyzeAllHotspots(){let e=this.settings.hotspotCategories;if(!e.length){new f.Notice("\u70ED\u70B9\u7BA1\u7406\uFF1A\u8BF7\u5148\u5728\u8BBE\u7F6E\u4E2D\u6DFB\u52A0\u70ED\u70B9\u5206\u7C7B");return}for(let s of e)await this.hotspot.analyzeCategory(s)}openLoginModal(){new ft(this.app,this.settings,async()=>{await this.saveSettings()}).open()}async fetchUserInfo(){try{let{userId:e,nickname:s}=await this.api.getMe();this.settings.userId=e,this.settings.userName=s,await this.saveSettings(),new f.Notice(`RedLink\uFF1A\u5DF2\u767B\u5F55\u4E3A ${s}`)}catch(e){k("[RedLink] fetchUserInfo failed",e)}}startAutoSync(){this.stopAutoSync();let e=this.settings.syncIntervalMinutes*60*1e3;this.autoSyncTimer=window.setInterval(()=>{this.settings.autoSyncEnabled?this.engine.sync(this.settings.syncTarget):this.stopAutoSync()},e)}stopAutoSync(){this.autoSyncTimer!==null&&(window.clearInterval(this.autoSyncTimer),this.autoSyncTimer=null)}startAutoSearch(){this.stopAutoSearch();let e=this.settings.searchIntervalMinutes*60*1e3;this.autoSearchTimer=window.setInterval(()=>{this.engine.syncSearch()},e)}stopAutoSearch(){this.autoSearchTimer!==null&&(window.clearInterval(this.autoSearchTimer),this.autoSearchTimer=null)}startAutoFollow(){this.stopAutoFollow();let e=this.settings.followIntervalMinutes*60*1e3;this.autoFollowTimer=window.setInterval(()=>{this.engine.syncFollowedAccounts()},e)}stopAutoFollow(){this.autoFollowTimer!==null&&(window.clearInterval(this.autoFollowTimer),this.autoFollowTimer=null)}},jt=class extends f.PluginSettingTab{constructor(e,s){super(e,s);this.plugin=s}display(){let{containerEl:e}=this;e.empty(),e.addClass("redlink-settings");let s=[{svg:"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"#4f8ef7\" stroke-width=\"1.7\" stroke-linecap=\"round\" stroke-linejoin=\"round\" style=\"display:block;flex:0 0 18px;\"><path d=\"M8 7a4 4 0 1 0 8 0a4 4 0 0 0 -8 0\"/><path d=\"M6 21v-2a4 4 0 0 1 4 -4h4a4 4 0 0 1 4 4v2\"/></svg>",color:"#4f8ef7"},{svg:"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"#4caf82\" stroke-width=\"1.7\" stroke-linecap=\"round\" stroke-linejoin=\"round\" style=\"display:block;flex:0 0 18px;\"><path d=\"M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4\"/><path d=\"M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4\"/></svg>",color:"#4caf82"},{svg:"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"#9c6fe8\" stroke-width=\"1.7\" stroke-linecap=\"round\" stroke-linejoin=\"round\" style=\"display:block;flex:0 0 18px;\"><path d=\"M16 18a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2zm0 -12a2 2 0 0 1 2 2a2 2 0 0 1 2 -2a2 2 0 0 1 -2 -2a2 2 0 0 1 -2 2zm-7 12a6 6 0 0 1 6 -6a6 6 0 0 1 -6 -6a6 6 0 0 1 -6 6a6 6 0 0 1 6 6z\"/></svg>",color:"#9c6fe8"},{svg:"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"#f4973b\" stroke-width=\"1.7\" stroke-linecap=\"round\" stroke-linejoin=\"round\" style=\"display:block;flex:0 0 18px;\"><path d=\"M10 10m-7 0a7 7 0 1 0 14 0a7 7 0 1 0 -14 0\"/><path d=\"M21 21l-6 -6\"/></svg>",color:"#f4973b"},{svg:"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"#ff2442\" stroke-width=\"1.7\" stroke-linecap=\"round\" stroke-linejoin=\"round\" style=\"display:block;flex:0 0 18px;\"><path d=\"M9 7m-4 0a4 4 0 1 0 8 0a4 4 0 1 0 -8 0\"/><path d=\"M3 21v-2a4 4 0 0 1 4 -4h4a4 4 0 0 1 4 4v2\"/><path d=\"M16 3.13a4 4 0 0 1 0 7.75\"/><path d=\"M21 21v-2a4 4 0 0 0 -3 -3.85\"/></svg>",color:"#ff2442"},{svg:"<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"#e8632a\" stroke-width=\"1.7\" stroke-linecap=\"round\" stroke-linejoin=\"round\" style=\"display:block;flex:0 0 18px;\"><path d=\"M12 12c2 -2.96 0 -7 -1 -8c0 3.038 -1.773 4.741 -3 6c-1.226 1.26 -2 3.24 -2 5a6 6 0 1 0 12 0c0 -1.532 -1.056 -3.94 -2 -5c-1.786 3 -2.791 3 -4 2z\"/></svg>",color:"#e8632a"}],i=0,c=(r,p)=>{let y=i===0,x=s[i++%s.length],S=e.createEl("div");S.style.cssText=`margin:${y?"4px":"20px"} 0 0 0;`;let A=S.createEl("div");A.style.cssText="padding:9px 0;cursor:pointer;user-select:none;display:flex;align-items:center;gap:8px;";let ar=A.createEl("span",{text:y?"\u25BE":"\u25B8"});ar.style.cssText="font-size:11px;color:var(--text-muted);line-height:1;width:12px;flex:0 0 12px;text-align:center;";let ic=A.createEl("span");ic.style.cssText="display:flex;align-items:center;justify-content:center;width:18px;height:18px;flex:0 0 18px;";ic.innerHTML=x.svg;let P=A.createEl("span",{text:r});P.style.cssText="font-size:15px;font-weight:700;color:var(--text-normal);letter-spacing:0.01em;";let F=S.createEl("div");F.style.cssText=`padding:0 0 8px 20px;display:${y?"block":"none"};`;if(p){let nt=F.createEl("p",{text:p});nt.style.cssText="margin:0 0 8px 0;font-size:12px;color:var(--text-muted);line-height:1.5;"}A.onclick=()=>{let op=F.style.display==="none";F.style.display=op?"block":"none";ar.textContent=op?"\u25BE":"\u25B8"};return F},a=(r,p,y,x,S)=>{let A=r.createEl("div");A.style.cssText="margin:4px 0 4px 0;",new f.Setting(A).setName("\u{1F4AC} \u6293\u53D6\u8BC4\u8BBA").setDesc("\u6BCF\u6B21\u8BF7\u6C42\u95F4\u9694 30 \u79D2\u20135 \u5206\u949F\uFF0C\u5F00\u542F\u540E\u540C\u6B65\u8017\u65F6\u663E\u8457\u589E\u52A0").addToggle($=>$.setValue(p).onChange(y)),new f.Setting(A).setName("\u6700\u5927\u8BC4\u8BBA\u6570").setDesc("\u6BCF\u5E16\u6293\u53D6\u4E3B\u8BC4\u8BBA + \u5B50\u8BC4\u8BBA\u7684\u603B\u4E0A\u9650\uFF0C\u9ED8\u8BA4 100").addText($=>{$.inputEl.type="number",$.inputEl.min="10",$.inputEl.max="500",$.inputEl.style.width="72px",$.setValue(String(x)).onChange(async P=>{let F=parseInt(P);!isNaN(F)&&F>=10&&await S(F)})})},o=c("\u8D26\u53F7\u8BBE\u7F6E"),u=!!this.plugin.settings.a1Cookie,l=this.plugin.settings.userName,d=new f.Setting(o).setName(u?`\u5DF2\u767B\u5F55\uFF1A${l||"\u672A\u77E5\u7528\u6237"}`:"\u672A\u767B\u5F55\u5C0F\u7EA2\u4E66").setDesc(u?"Cookie \u6709\u6548\u671F\u7EA6 30\u201390 \u5929\uFF0C\u8FC7\u671F\u540E\u91CD\u65B0\u767B\u5F55\u5373\u53EF":"\u767B\u5F55\u540E\u624D\u80FD\u540C\u6B65\u5185\u5BB9");u?d.addButton(r=>r.setButtonText("\u91CD\u65B0\u767B\u5F55").onClick(()=>this.openLogin())):d.addButton(r=>r.setButtonText("\u767B\u5F55").setCta().onClick(()=>this.openLogin()));let h=o.createEl("div");h.style.cssText="margin:4px 0 8px 0;padding:0;";
h.createEl("div",{text:"同步缓存"}).style.cssText="font-size:12px;color:var(--text-muted);margin-bottom:6px;";
for(let[r,p]of Object.entries(Z)){let y=this.plugin.settings.syncedIds[r]?.length??0;let row=h.createEl("div");row.style.cssText="display:flex;justify-content:space-between;align-items:center;padding:4px 0;";let nameEl=row.createEl("span",{text:p});nameEl.style.cssText="font-size:14px;color:var(--text-normal);";let numEl=row.createEl("span",{text:y+" 条"});numEl.style.cssText="font-size:16px;font-weight:600;color:var(--text-normal);";}new f.Setting(o).setName("\u6E05\u9664\u540C\u6B65\u7F13\u5B58").setDesc("\u91CD\u7F6E\u5DF2\u540C\u6B65\u8BB0\u5F55\uFF0C\u4E0D\u4F1A\u5220\u9664\u5DF2\u6709\u6587\u4EF6\uFF0C\u4E0B\u6B21\u540C\u6B65\u4F1A\u91CD\u65B0\u62C9\u53D6\u5168\u90E8\u5185\u5BB9").addButton(r=>r.setButtonText("\u6E05\u9664\u7F13\u5B58").setWarning().onClick(async()=>{for(let p of Object.keys(Z))this.plugin.settings.syncCursors[p]=null,this.plugin.settings.syncedIds[p]=[],this.plugin.settings.allSynced[p]=!1;await this.plugin.saveSettings(),new f.Notice("RedLink\uFF1A\u540C\u6B65\u7F13\u5B58\u5DF2\u6E05\u9664"),this.display()}));let g=c("\u540C\u6B65\u8BBE\u7F6E");new f.Setting(g).setName("立即同步").setDesc("点击立即开始同步").addButton(r=>r.setButtonText("立即同步").setCta().onClick(async()=>{await this.plugin.fetchUserInfo().catch(()=>{});this.plugin.engine.sync(this.plugin.settings.syncTarget)}));new f.Setting(g).setName("\u5B58\u50A8\u76EE\u5F55").setDesc("\u540C\u6B65\u5185\u5BB9\u5728 Vault \u4E2D\u7684\u6839\u76EE\u5F55\u540D").addText(r=>r.setPlaceholder("RedNote").setValue(this.plugin.settings.rootFolder).onChange(async p=>{this.plugin.settings.rootFolder=p.trim()||"RedNote",await this.plugin.saveSettings(),this.plugin.rebuildEngine()}));let m=g.createEl("div");m.style.cssText="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:4px 0;";let w=m.createEl("div");w.style.cssText="padding:10px 14px;border-radius:8px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);",w.createEl("div",{text:"\u540C\u6B65\u5185\u5BB9"}).style.cssText="font-size:12px;color:var(--text-muted);margin-bottom:6px;";let T=w.createEl("select");T.style.cssText="width:100%;background:var(--background-primary);color:var(--text-normal);border:1px solid var(--background-modifier-border);border-radius:4px;padding:4px 8px;font-size:13px;cursor:pointer;";for(let[r,p]of Object.entries(Z)){let y=T.createEl("option",{text:p,value:r});r===this.plugin.settings.syncTarget&&(y.selected=!0)}T.addEventListener("change",async()=>{this.plugin.settings.syncTarget=T.value,await this.plugin.saveSettings()});let b=m.createEl("div");b.style.cssText="padding:10px 14px;border-radius:8px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);",b.createEl("div",{text:"\u6BCF\u6279\u6570\u91CF"}).style.cssText="font-size:12px;color:var(--text-muted);margin-bottom:6px;";let E=b.createEl("div",{text:"\u5EFA\u8BAE 5\u201310\uFF0C\u8FC7\u5927\u6613\u89E6\u53D1\u9650\u6D41"});E.style.cssText="font-size:11px;color:var(--text-faint);margin-bottom:6px;";let M=b.createEl("input");M.type="number",M.min="1",M.max="20",M.value=String(this.plugin.settings.syncBatchSize),M.style.cssText="width:72px;padding:4px 8px;border-radius:4px;font-size:13px;border:1px solid var(--background-modifier-border);background:var(--background-primary);color:var(--text-normal);",M.addEventListener("change",async()=>{let r=parseInt(M.value);!isNaN(r)&&r>=1&&r<=20&&(this.plugin.settings.syncBatchSize=r,await this.plugin.saveSettings())});let K=g.createEl("div");K.style.cssText="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:8px 0;";let yt=K.createEl("div");yt.style.cssText="border-radius:8px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);overflow:hidden;padding:2px 14px;",new f.Setting(yt).setName("\u540C\u6B65\u6807\u7B7E").setDesc("\u5199\u5165 frontmatter").addToggle(r=>r.setValue(this.plugin.settings.syncTags).onChange(async p=>{this.plugin.settings.syncTags=p,await this.plugin.saveSettings(),this.plugin.rebuildEngine()}));let xt=K.createEl("div");xt.style.cssText="border-radius:8px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);overflow:hidden;padding:2px 14px;",new f.Setting(xt).setName("\u540C\u6B65\u4E13\u8F91").setDesc("\u6536\u85CF\u6309\u4E13\u8F91\u5206\u76EE\u5F55").addToggle(r=>r.setValue(this.plugin.settings.syncAlbums).onChange(async p=>{this.plugin.settings.syncAlbums=p,await this.plugin.saveSettings()})),a(g,this.plugin.settings.enableCommentSync,async r=>{this.plugin.settings.enableCommentSync=r,await this.plugin.saveSettings()},this.plugin.settings.commentMaxCount,async r=>{this.plugin.settings.commentMaxCount=r,await this.plugin.saveSettings()}),new f.Setting(g).setName("\u5B9A\u65F6\u81EA\u52A8\u540C\u6B65").setDesc("\u540E\u53F0\u6309\u56FA\u5B9A\u95F4\u9694\u540C\u6B65\uFF0C\u9047\u9650\u6D41\u6216\u767B\u5F55\u5931\u6548\u65F6\u81EA\u52A8\u5173\u95ED").addToggle(r=>r.setValue(this.plugin.settings.autoSyncEnabled).onChange(async p=>{this.plugin.settings.autoSyncEnabled=p,await this.plugin.saveSettings(),p?this.plugin.startAutoSync():this.plugin.stopAutoSync(),this.display()})),this.plugin.settings.autoSyncEnabled&&new f.Setting(g).setName("\u540C\u6B65\u95F4\u9694\uFF08\u5206\u949F\uFF09").setDesc("\u6700\u5C0F 5 \u5206\u949F").addText(r=>{r.inputEl.style.width="64px",r.setValue(String(this.plugin.settings.syncIntervalMinutes)).onChange(async p=>{let y=parseInt(p);!isNaN(y)&&y>=5&&(this.plugin.settings.syncIntervalMinutes=y,await this.plugin.saveSettings(),this.plugin.startAutoSync())})});let X=c("AI \u5206\u7C7B","\u53EF\u9009\uFF1A\u540C\u6B65\u65F6\u81EA\u52A8\u5C06\u7B14\u8BB0\u5F52\u5165\u6307\u5B9A\u5206\u7C7B\u76EE\u5F55");if(new f.Setting(X).setName("\u542F\u7528 AI \u5206\u7C7B").addToggle(r=>r.setValue(this.plugin.settings.enableAiClassify).onChange(async p=>{this.plugin.settings.enableAiClassify=p,await this.plugin.saveSettings(),this.display()})),this.plugin.settings.enableAiClassify){let r=X.createEl("div");r.style.cssText="margin:4px 0 8px 0;padding:0;border:none;",new f.Setting(r).setName("API Key").addText(x=>{x.inputEl.type="password",x.setPlaceholder("sk-...").setValue(this.plugin.settings.openaiApiKey).onChange(async S=>{this.plugin.settings.openaiApiKey=S.trim(),await this.plugin.saveSettings()})}),new f.Setting(r).setName("Base URL").setDesc("\u9700\u542B /v1\uFF0C\u5982 https://api.openai.com/v1").addText(x=>x.setPlaceholder("https://api.openai.com/v1").setValue(this.plugin.settings.openaiBaseUrl).onChange(async S=>{this.plugin.settings.openaiBaseUrl=S.trim(),await this.plugin.saveSettings()})),new f.Setting(r).setName("\u6A21\u578B").addText(x=>x.setPlaceholder("gpt-4o-mini").setValue(this.plugin.settings.openaiModel).onChange(async S=>{this.plugin.settings.openaiModel=S.trim(),await this.plugin.saveSettings()}));let p=new f.Setting(r).setName("\u6D4B\u8BD5\u8FDE\u63A5").setDesc("\u9A8C\u8BC1 API Key \u548C\u6A21\u578B\u662F\u5426\u53EF\u7528").addButton(x=>x.setButtonText("\u6D4B\u8BD5").onClick(async()=>{x.setDisabled(!0),x.setButtonText("\u6D4B\u8BD5\u4E2D\u2026");let{ok:S,message:A}=await we(this.plugin.settings.openaiApiKey,this.plugin.settings.openaiBaseUrl,this.plugin.settings.openaiModel);x.setDisabled(!1),x.setButtonText("\u6D4B\u8BD5"),p.setDesc(A),p.descEl.style.color=S?"var(--color-green)":"var(--text-error)"}));new f.Setting(X).setName("AI \u6253\u6807").setDesc("\u540C\u6B65\u65F6\u81EA\u52A8\u4E3A\u6BCF\u7BC7\u7B14\u8BB0\u751F\u6210 3\u20136 \u4E2A\u8BED\u4E49\u6807\u7B7E\uFF0C\u8FFD\u52A0\u5230 frontmatter tags \u5B57\u6BB5\uFF0C\u540C\u65F6\u5199\u5165 aiTags \u5B57\u6BB5").addToggle(x=>x.setValue(this.plugin.settings.enableAiTagging).onChange(async S=>{this.plugin.settings.enableAiTagging=S,await this.plugin.saveSettings()})),new f.Setting(X).setName("\u5206\u7C7B\u5217\u8868").setDesc("\u8F93\u5165\u5206\u7C7B\u540D\u6309\u56DE\u8F66\u6DFB\u52A0\uFF1B\u70B9\u51FB \xD7 \u5220\u9664").addButton(x=>x.setButtonText("\u4ECE\u4E13\u8F91\u76EE\u5F55\u52A0\u8F7D").onClick(async()=>{let S=await this.loadAlbumFolders(),A=0;for(let $ of S)this.plugin.settings.aiCategories.includes($)||(this.plugin.settings.aiCategories.push($),A++);await this.plugin.saveSettings(),A&&new f.Notice(`RedLink\uFF1A\u5DF2\u52A0\u8F7D ${A} \u4E2A\u5206\u7C7B`),this.display()}));let y=X.createEl("div");y.style.cssText="padding:0 16px;",this.renderChips(y,this.plugin.settings.aiCategories,async x=>{this.plugin.settings.aiCategories=this.plugin.settings.aiCategories.filter(S=>S!==x),await this.plugin.saveSettings(),this.display()},async x=>{this.plugin.settings.aiCategories.includes(x)||(this.plugin.settings.aiCategories.push(x),await this.plugin.saveSettings(),this.display())},"\u8F93\u5165\u5206\u7C7B\u540D\uFF0C\u6309\u56DE\u8F66\u6DFB\u52A0")}let O=c("\u5173\u952E\u8BCD\u540C\u6B65","\u6309\u5173\u952E\u8BCD\u641C\u7D22\u5C0F\u7EA2\u4E66\u5E76\u540C\u6B65\u5339\u914D\u7B14\u8BB0");new f.Setting(O).setName("\u5173\u952E\u8BCD\u5217\u8868").setDesc("\u8F93\u5165\u5173\u952E\u8BCD\u6309\u56DE\u8F66\u6DFB\u52A0\uFF1B\u70B9\u51FB \xD7 \u5220\u9664");let et=O.createEl("div");if(et.style.cssText="padding:0 16px;",this.renderChips(et,this.plugin.settings.searchKeywords,async r=>{this.plugin.settings.searchKeywords=this.plugin.settings.searchKeywords.filter(p=>p!==r),await this.plugin.saveSettings(),this.display()},async r=>{this.plugin.settings.searchKeywords.includes(r)||(this.plugin.settings.searchKeywords.push(r),await this.plugin.saveSettings(),this.display())},"\u8F93\u5165\u5173\u952E\u8BCD\uFF0C\u6309\u56DE\u8F66\u6DFB\u52A0"),this.plugin.settings.searchKeywords.length>0){let r=O.createEl("div");r.style.cssText="display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:6px;margin:6px 0 4px 0;";for(let p of this.plugin.settings.searchKeywords){let y=this.plugin.settings.searchedNoteIds[p]?.length??0,x=this.plugin.settings.searchAllSynced[p],S=r.createEl("div");S.style.cssText="padding:8px 12px;border-radius:6px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);display:flex;align-items:center;justify-content:space-between;gap:6px;";let A=S.createEl("div");A.style.cssText="min-width:0;";let $=A.createEl("div",{text:`\u300C${p}\u300D`});$.style.cssText="font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";let P=A.createEl("div",{text:x?`${y} \u7BC7 \xB7 \u5DF2\u5168\u90E8\u540C\u6B65`:`${y} \u7BC7`});P.style.cssText=`font-size:11px;margin-top:2px;color:${x?"var(--color-green)":"var(--text-muted)"};`;let F=S.createEl("button",{text:"\u91CD\u7F6E"});F.style.cssText="flex-shrink:0;font-size:11px;padding:2px 8px;cursor:pointer;border-radius:4px;background:var(--background-modifier-border);border:none;color:var(--text-normal);",F.onclick=async()=>{this.plugin.settings.searchPages[p]=1,this.plugin.settings.searchedNoteIds[p]=[],this.plugin.settings.searchAllSynced[p]=!1,await this.plugin.saveSettings(),this.display()}}}let _=[{label:"\u6392\u5E8F\u4F9D\u636E",options:Object.keys(Nt),get:()=>this.plugin.settings.searchSort,set:async r=>{this.plugin.settings.searchSort=r,await this.plugin.saveSettings()}},{label:"\u7B14\u8BB0\u7C7B\u578B",options:["\u4E0D\u9650","\u89C6\u9891","\u56FE\u6587"],get:()=>this.plugin.settings.searchNoteType,set:async r=>{this.plugin.settings.searchNoteType=r,await this.plugin.saveSettings()}},{label:"\u53D1\u5E03\u65F6\u95F4",options:["\u4E0D\u9650","\u4E00\u5929\u5185","\u4E00\u5468\u5185","\u534A\u5E74\u5185"],get:()=>this.plugin.settings.searchTimeFilter,set:async r=>{this.plugin.settings.searchTimeFilter=r,await this.plugin.saveSettings()}},{label:"\u641C\u7D22\u8303\u56F4",options:["\u4E0D\u9650","\u5DF2\u770B\u8FC7","\u672A\u770B\u8FC7","\u5DF2\u5173\u6CE8"],get:()=>this.plugin.settings.searchRangeFilter,set:async r=>{this.plugin.settings.searchRangeFilter=r,await this.plugin.saveSettings()}},{label:"\u4F4D\u7F6E\u8DDD\u79BB",options:["\u4E0D\u9650","\u540C\u57CE","\u9644\u8FD1"],get:()=>this.plugin.settings.searchPosFilter,set:async r=>{this.plugin.settings.searchPosFilter=r,await this.plugin.saveSettings()}}],D=O.createEl("div");D.style.cssText="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:8px 0;";for(let r of _){let p=D.createEl("div");p.style.cssText="padding:10px 12px;border-radius:8px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);",p.createEl("div",{text:r.label}).style.cssText="font-size:11px;color:var(--text-muted);margin-bottom:5px;";let y=p.createEl("select");y.style.cssText="width:100%;background:var(--background-primary);color:var(--text-normal);border:1px solid var(--background-modifier-border);border-radius:4px;padding:3px 6px;font-size:13px;cursor:pointer;";for(let x of r.options){let S=r.label==="\u6392\u5E8F\u4F9D\u636E"?Nt[x]??x:x,A=y.createEl("option",{text:S,value:x});x===r.get()&&(A.selected=!0)}y.addEventListener("change",()=>r.set(y.value))}let I=D.createEl("div");I.style.cssText="padding:10px 12px;border-radius:8px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);",I.createEl("div",{text:"\u6BCF\u6B21\u6761\u6570"}).style.cssText="font-size:11px;color:var(--text-muted);margin-bottom:5px;",I.createEl("div",{text:"API \u6BCF\u9875\u56FA\u5B9A 20 \u6761"}).style.cssText="font-size:10px;color:var(--text-faint);margin-bottom:5px;";let L=I.createEl("input");L.type="number",L.min="1",L.max="100",L.value=String(this.plugin.settings.searchBatchSize),L.style.cssText="width:72px;padding:3px 6px;border-radius:4px;font-size:13px;border:1px solid var(--background-modifier-border);background:var(--background-primary);color:var(--text-normal);",L.addEventListener("change",async()=>{let r=parseInt(L.value);!isNaN(r)&&r>=1&&r<=100&&(this.plugin.settings.searchBatchSize=r,await this.plugin.saveSettings())}),a(O,this.plugin.settings.enableSearchCommentSync,async r=>{this.plugin.settings.enableSearchCommentSync=r,await this.plugin.saveSettings()},this.plugin.settings.searchCommentMaxCount,async r=>{this.plugin.settings.searchCommentMaxCount=r,await this.plugin.saveSettings()}),new f.Setting(O).setName("\u5B9A\u65F6\u81EA\u52A8\u641C\u7D22").setDesc("\u6309\u8BBE\u5B9A\u95F4\u9694\u81EA\u52A8\u6267\u884C\u5173\u952E\u8BCD\u641C\u7D22\u540C\u6B65").addToggle(r=>r.setValue(this.plugin.settings.autoSearchEnabled).onChange(async p=>{this.plugin.settings.autoSearchEnabled=p,await this.plugin.saveSettings(),p?this.plugin.startAutoSearch():this.plugin.stopAutoSearch(),this.display()})),this.plugin.settings.autoSearchEnabled&&new f.Setting(O).setName("\u641C\u7D22\u95F4\u9694\uFF08\u5206\u949F\uFF09").setDesc("\u6700\u5C0F 30 \u5206\u949F\uFF0C\u907F\u514D\u89E6\u53D1\u5C0F\u7EA2\u4E66\u5C01\u63A7").addText(r=>{r.inputEl.style.width="64px",r.setValue(String(this.plugin.settings.searchIntervalMinutes)).onChange(async p=>{let y=parseInt(p);!isNaN(y)&&y>=30&&(this.plugin.settings.searchIntervalMinutes=y,await this.plugin.saveSettings(),this.plugin.startAutoSearch())})}),new f.Setting(O).setName("\u7ACB\u5373\u6267\u884C\u641C\u7D22\u540C\u6B65").setDesc("\u91CD\u7F6E\u5404\u5173\u952E\u8BCD\u540C\u6B65\u72B6\u6001\u540E\u7ACB\u5373\u62C9\u53D6\uFF0C\u5DF2\u4E0B\u8F7D\u5185\u5BB9\u4E0D\u4F1A\u91CD\u590D\u540C\u6B65").addButton(r=>r.setButtonText("\u7ACB\u5373\u641C\u7D22").setCta().onClick(async()=>{for(let p of this.plugin.settings.searchKeywords)this.plugin.settings.searchAllSynced[p]=!1,this.plugin.settings.searchPages[p]=1;await this.plugin.saveSettings(),this.plugin.engine.syncSearch()}));let H=c("\u8D26\u53F7\u8BA2\u9605","\u8BA2\u9605\u6307\u5B9A\u5C0F\u7EA2\u4E66\u8D26\u53F7\uFF0C\u81EA\u52A8\u4E0B\u8F7D\u5176\u5E16\u5B50\u5230 Users \u76EE\u5F55");if(new f.Setting(H).setName("\u6DFB\u52A0\u8BA2\u9605\u8D26\u53F7").setDesc("\u8F93\u5165\u5C0F\u7EA2\u4E66 UID\uFF08\u4E3B\u9875 URL \u4E2D /user/profile/ \u540E\u7684\u5B57\u7B26\u4E32\uFF09\uFF0C\u6309\u56DE\u8F66\u6DFB\u52A0").addText(r=>{r.setPlaceholder("5f3a...\uFF08\u7528\u6237 ID\uFF09"),r.inputEl.style.width="220px",r.inputEl.addEventListener("keydown",async p=>{if(p.key!=="Enter")return;let y=r.getValue().trim(),x=y.match(/\/user\/profile\/([a-zA-Z0-9]+)/),S=x?x[1]:y;if(!S)return;if(this.plugin.settings.followedAccounts.some($=>$.userId===S)){new f.Notice("RedLink\uFF1A\u8BE5\u8D26\u53F7\u5DF2\u5728\u8BA2\u9605\u5217\u8868\u4E2D");return}let A={userId:S,nickname:"",lastFetchedAt:null,fetchedNoteIds:[],cursor:null,allFetched:!1};this.plugin.settings.followedAccounts.push(A),await this.plugin.saveSettings(),r.setValue(""),this.display()})}),this.plugin.settings.followedAccounts.length>0){let r=H.createEl("div");r.style.cssText="display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:8px;margin:4px 0 4px 0;";for(let p of this.plugin.settings.followedAccounts){let y=r.createEl("div");y.style.cssText="padding:10px 12px;border-radius:8px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);";let x=y.createEl("div");x.style.cssText="display:flex;align-items:flex-start;justify-content:space-between;gap:4px;";let S=x.createEl("div");S.style.cssText="min-width:0;";let A=S.createEl("div",{text:p.nickname||p.userId.slice(0,12)+"\u2026"});A.style.cssText="font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";let $=S.createEl("div",{text:p.userId.slice(0,16)+(p.userId.length>16?"\u2026":"")});$.style.cssText="font-size:10px;color:var(--text-faint);margin-top:1px;";let P=x.createEl("button",{text:"\xD7"});P.style.cssText="flex-shrink:0;background:none;border:none;cursor:pointer;color:var(--text-muted);font-size:16px;line-height:1;padding:0;",P.onclick=async()=>{this.plugin.settings.followedAccounts=this.plugin.settings.followedAccounts.filter(gt=>gt.userId!==p.userId),await this.plugin.saveSettings(),this.display()};let F=p.fetchedNoteIds.length,nt=p.lastFetchedAt?new Date(p.lastFetchedAt).toLocaleDateString("zh-CN"):"\u672A\u540C\u6B65",dt=y.createEl("div",{text:`${F} \u7BC7 \xB7 ${nt}`+(p.allFetched?" \xB7 \u5DF2\u5168\u90E8\u83B7\u53D6":"")});dt.style.cssText=`font-size:11px;margin-top:4px;color:${p.allFetched?"var(--color-green)":"var(--text-muted)"};`;let N=y.createEl("button",{text:"\u91CD\u7F6E"});N.style.cssText="margin-top:6px;font-size:11px;padding:2px 8px;cursor:pointer;border-radius:4px;background:var(--background-modifier-border);border:none;color:var(--text-normal);",N.onclick=async()=>{p.fetchedNoteIds=[],p.cursor=null,p.allFetched=!1,p.lastFetchedAt=null,await this.plugin.saveSettings(),this.display()}}}let W=H.createEl("div");W.style.cssText="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:8px 0;";let lt=(r,p)=>{let y=W.createEl("div");return y.style.cssText="padding:10px 12px;border-radius:8px;background:var(--background-secondary);border:1px solid var(--background-modifier-border);",y.createEl("div",{text:r}).style.cssText="font-size:11px;color:var(--text-muted);margin-bottom:3px;",p&&(y.createEl("div",{text:p}).style.cssText="font-size:10px;color:var(--text-faint);margin-bottom:4px;"),y},Ie=lt("\u6BCF\u6B21\u62C9\u53D6\u6761\u6570","").createEl("div",{text:"\u56FA\u5B9A 30 \u6761\u6700\u65B0\u5E16\u5B50"});Ie.style.cssText="font-size:13px;font-weight:500;color:var(--text-normal);";let J=lt("\u8D26\u53F7\u95F4\u6700\u5C0F\u5EF6\u8FDF\uFF08\u5206\u949F\uFF09","").createEl("input");J.type="number",J.min="1",J.max="60",J.value=String(this.plugin.settings.followMinDelayMin),J.style.cssText="width:72px;padding:3px 6px;border-radius:4px;font-size:13px;border:1px solid var(--background-modifier-border);background:var(--background-primary);color:var(--text-normal);",J.addEventListener("change",async()=>{let r=parseInt(J.value);!isNaN(r)&&r>=1&&(this.plugin.settings.followMinDelayMin=r,await this.plugin.saveSettings())});let q=lt("\u8D26\u53F7\u95F4\u6700\u5927\u5EF6\u8FDF\uFF08\u5206\u949F\uFF09","").createEl("input");q.type="number",q.min="1",q.max="120",q.value=String(this.plugin.settings.followMaxDelayMin),q.style.cssText="width:72px;padding:3px 6px;border-radius:4px;font-size:13px;border:1px solid var(--background-modifier-border);background:var(--background-primary);color:var(--text-normal);",q.addEventListener("change",async()=>{let r=parseInt(q.value);!isNaN(r)&&r>=1&&(this.plugin.settings.followMaxDelayMin=r,await this.plugin.saveSettings())}),a(H,this.plugin.settings.enableFollowCommentSync,async r=>{this.plugin.settings.enableFollowCommentSync=r,await this.plugin.saveSettings()},this.plugin.settings.followCommentMaxCount,async r=>{this.plugin.settings.followCommentMaxCount=r,await this.plugin.saveSettings()}),new f.Setting(H).setName("\u5B9A\u65F6\u81EA\u52A8\u540C\u6B65\u8BA2\u9605").setDesc("\u6309\u8BBE\u5B9A\u95F4\u9694\u81EA\u52A8\u540C\u6B65\u5168\u90E8\u8BA2\u9605\u8D26\u53F7").addToggle(r=>r.setValue(this.plugin.settings.autoFollowEnabled).onChange(async p=>{this.plugin.settings.autoFollowEnabled=p,await this.plugin.saveSettings(),p?this.plugin.startAutoFollow():this.plugin.stopAutoFollow(),this.display()})),this.plugin.settings.autoFollowEnabled&&new f.Setting(H).setName("\u540C\u6B65\u95F4\u9694\uFF08\u5206\u949F\uFF09").setDesc("\u6700\u5C0F 30 \u5206\u949F").addText(r=>{r.inputEl.style.width="64px",r.setValue(String(this.plugin.settings.followIntervalMinutes)).onChange(async p=>{let y=parseInt(p);!isNaN(y)&&y>=30&&(this.plugin.settings.followIntervalMinutes=y,await this.plugin.saveSettings(),this.plugin.startAutoFollow())})}),new f.Setting(H).setName("\u7ACB\u5373\u540C\u6B65\u8BA2\u9605\u8D26\u53F7").setDesc("\u62C9\u53D6\u6240\u6709\u8BA2\u9605\u8D26\u53F7\u7684\u6700\u65B0\u5E16\u5B50\uFF0C\u5DF2\u4E0B\u8F7D\u5185\u5BB9\u4E0D\u4F1A\u91CD\u590D\u540C\u6B65").addButton(r=>r.setButtonText("\u7ACB\u5373\u540C\u6B65").setCta().onClick(()=>this.plugin.engine.syncFollowedAccounts()));let ut=c("\u70ED\u70B9\u7BA1\u7406","\u6309\u5206\u7C7B\u7BA1\u7406\u5173\u952E\u8BCD\uFF0C\u641C\u7D22\u300C\u6700\u591A\u70B9\u8D5E\u300D\u524D 30 \u6761\uFF0C\u5BF9\u524D 15 \u6761\u8FDB\u884C AI \u6DF1\u5EA6\u5206\u6790\u5E76\u4FDD\u5B58\u65E5\u62A5"),_e=[{label:"\u6570\u5B66",name:"\u6570\u5B66\u7C7B",keywords:["\u5C0F\u5B66\u6570\u5B66","\u4E09\u5E74\u7EA7\u6570\u5B66","\u6570\u5B66\u601D\u7EF4","\u6570\u5B66\u542F\u8499","\u5C0F\u5B66\u6570\u5B66\u5B66\u4E60\u65B9\u6CD5","\u56DB\u5E74\u7EA7\u6570\u5B66","\u6570\u5B66\u5E94\u7528\u9898","\u5C0F\u5B66\u5965\u6570"]},{label:"\u82F1\u8BED",name:"\u82F1\u8BED\u7C7B",keywords:["\u82F1\u8BED\u542F\u8499","\u81EA\u7136\u62FC\u8BFB","\u5C0F\u5B66\u82F1\u8BED","\u82F1\u8BED\u5B66\u4E60\u65B9\u6CD5","\u5C11\u513F\u82F1\u8BED","\u82F1\u8BED\u9605\u8BFB","\u82F1\u8BED\u542C\u529B","\u82F1\u8BED\u5355\u8BCD"]},{label:"\u8BED\u6587",name:"\u8BED\u6587\u7C7B",keywords:["\u5927\u8BED\u6587","\u9605\u8BFB\u7406\u89E3","\u4F5C\u6587\u65B9\u6CD5","\u5C0F\u5B66\u8BED\u6587","\u8BED\u6587\u5B66\u4E60","\u53E4\u8BD7\u8BCD","\u5199\u4F5C\u6280\u5DE7","\u8BED\u6587\u542F\u8499"]}],It=ut.createEl("div");It.style.cssText="padding:4px 16px 8px 16px;",It.createEl("div",{text:"\u5FEB\u901F\u6DFB\u52A0\u9884\u8BBE\u5206\u7C7B"}).style.cssText="font-size:11px;color:var(--text-muted);margin-bottom:6px;";let Gt=It.createEl("div");Gt.style.cssText="display:flex;flex-wrap:wrap;gap:6px;";for(let r of _e){let p=this.plugin.settings.hotspotCategories.some(x=>x.name===r.name),y=Gt.createEl("button",{text:p?`${r.label} \u2713`:r.label});y.style.cssText="font-size:12px;padding:3px 10px;cursor:pointer;border-radius:4px;background:transparent;border:1px solid var(--background-modifier-border);"+(p?"color:var(--text-faint);border-color:var(--background-modifier-border);":"color:var(--text-normal);"),y.disabled=p,y.onclick=async()=>{this.plugin.settings.hotspotCategories.some(x=>x.name===r.name)||(this.plugin.settings.hotspotCategories.push({name:r.name,keywords:[...r.keywords],lastAnalyzedAt:null}),await this.plugin.saveSettings(),this.display())}}let Kt=ut.createEl("div");Kt.style.cssText="padding:0 16px 4px 16px;display:flex;gap:8px;align-items:center;";let st=Kt.createEl("input");st.type="text",st.placeholder="\u81EA\u5B9A\u4E49\u5206\u7C7B\u540D\u79F0\uFF0C\u6309\u56DE\u8F66\u6DFB\u52A0",st.style.cssText="flex:1;padding:6px 10px;border-radius:4px;font-size:13px;border:1px solid var(--background-modifier-border);background:var(--background-primary);color:var(--text-normal);",st.addEventListener("keydown",async r=>{if(r.key!=="Enter")return;let p=st.value.trim();if(p){if(this.plugin.settings.hotspotCategories.some(y=>y.name===p)){new f.Notice("\u70ED\u70B9\u7BA1\u7406\uFF1A\u8BE5\u5206\u7C7B\u5DF2\u5B58\u5728");return}this.plugin.settings.hotspotCategories.push({name:p,keywords:[],lastAnalyzedAt:null}),await this.plugin.saveSettings(),st.value="",this.display()}});for(let r of this.plugin.settings.hotspotCategories){let p=ut.createEl("div");p.style.cssText="margin:6px 0;border-radius:8px;overflow:hidden;border:1px solid var(--background-modifier-border);";let y=p.createEl("div");y.style.cssText="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;background:var(--background-secondary);border-bottom:1px solid var(--background-modifier-border);";let x=y.createEl("div");x.style.cssText="flex:1;min-width:0;",x.createEl("span",{text:`\u{1F525} ${r.name}`}).style.cssText="font-size:14px;font-weight:600;",x.createEl("div",{text:r.lastAnalyzedAt?`\u4E0A\u6B21\u5206\u6790\uFF1A${new Date(r.lastAnalyzedAt).toLocaleDateString("zh-CN")} \xB7 ${r.keywords.length} \u4E2A\u5173\u952E\u8BCD`:`${r.keywords.length} \u4E2A\u5173\u952E\u8BCD \xB7 \u672A\u5206\u6790`}).style.cssText="font-size:11px;color:var(--text-muted);margin-top:2px;";let S=y.createEl("div");S.style.cssText="display:flex;align-items:center;gap:6px;flex-shrink:0;";let A=S.createEl("button",{text:"\u7ACB\u5373\u5206\u6790"});A.style.cssText="font-size:12px;padding:3px 12px;cursor:pointer;border-radius:4px;font-weight:400;background:transparent;border:1px solid #4caf82;color:#4caf82;",A.onclick=()=>this.plugin.hotspot.analyzeCategory(r);let $=this.plugin.settings.enableAiClassify&&!!this.plugin.settings.openaiApiKey,P=S.createEl("button",{text:"AI \u63A8\u8350\u8BCD"});P.style.cssText="font-size:12px;padding:3px 10px;cursor:pointer;border-radius:4px;background:transparent;border:1px solid var(--background-modifier-border);"+($?"color:var(--text-normal);":"color:var(--text-faint);cursor:not-allowed;"),P.title=$?"AI \u81EA\u52A8\u63A8\u8350\u5173\u952E\u8BCD\uFF08\u4F1A\u66FF\u6362\u73B0\u6709\u5173\u952E\u8BCD\uFF09":"\u8BF7\u5148\u5728\u300CAI \u5206\u7C7B\u300D\u533A\u5757\u914D\u7F6E\u5E76\u542F\u7528 AI",P.onclick=async()=>{if(!$){new f.Notice("\u70ED\u70B9\u7BA1\u7406\uFF1A\u8BF7\u5148\u914D\u7F6E\u5E76\u542F\u7528 AI \u5206\u7C7B");return}P.textContent="\u63A8\u8350\u4E2D\u2026",P.disabled=!0;try{let N=await be(r.name,this.plugin.settings.openaiApiKey,this.plugin.settings.openaiBaseUrl,this.plugin.settings.openaiModel);N.length?(r.keywords=N,await this.plugin.saveSettings(),this.display()):(new f.Notice("\u70ED\u70B9\u7BA1\u7406\uFF1AAI \u672A\u8FD4\u56DE\u5173\u952E\u8BCD\uFF0C\u8BF7\u68C0\u67E5 AI \u914D\u7F6E"),P.textContent="AI \u63A8\u8350\u8BCD",P.disabled=!1)}catch(N){new f.Notice(`\u70ED\u70B9\u7BA1\u7406\uFF1AAI \u63A8\u8350\u5931\u8D25 \u2014 ${N.message}`),P.textContent="AI \u63A8\u8350\u8BCD",P.disabled=!1}};let F=S.createEl("button",{text:"\u6E05\u7406\u6570\u636E"});F.style.cssText="font-size:12px;padding:4px 10px;cursor:pointer;border-radius:4px;border:none;background:var(--background-modifier-border);color:var(--text-muted);",F.title="\u5220\u9664\u6B64\u5206\u7C7B\u4E0B\u6240\u6709\u5DF2\u6293\u53D6\u7684\u5E16\u5B50\u548C\u62A5\u544A\uFF0C\u4EE5\u4FBF\u91CD\u65B0\u5206\u6790",F.onclick=async()=>{let N=this.plugin.settings.rootFolder,gt=(0,f.normalizePath)(`${N}/Hotspots/${r.name}`),_t=this.app.vault.getAbstractFileByPath(gt);if(_t instanceof f.TFolder){let Pe=(0,f.normalizePath)(`${N}/Media`);for(let Pt of _t.children)if(Pt instanceof f.TFile&&Pt.extension==="md"){let Wt=this.app.vault.getAbstractFileByPath((0,f.normalizePath)(`${Pe}/${Pt.basename}`));Wt instanceof f.TFolder&&await this.app.vault.trash(Wt,!1)}await this.app.vault.trash(_t,!1),new f.Notice(`\u70ED\u70B9\u7BA1\u7406\uFF1A\u5DF2\u6E05\u7406\u300C${r.name}\u300D\u6570\u636E\u53CA\u5A92\u4F53\u6587\u4EF6`)}else new f.Notice(`\u70ED\u70B9\u7BA1\u7406\uFF1A\u300C${r.name}\u300D\u6682\u65E0\u6570\u636E`);r.lastAnalyzedAt=null,await this.plugin.saveSettings(),this.display()};let nt=S.createEl("button",{text:"\xD7"});nt.style.cssText="background:none;border:none;cursor:pointer;color:var(--text-muted);font-size:18px;line-height:1;padding:0 2px;",nt.onclick=async()=>{this.plugin.settings.hotspotCategories=this.plugin.settings.hotspotCategories.filter(N=>N.name!==r.name),await this.plugin.saveSettings(),this.display()};let dt=p.createEl("div");dt.style.cssText="padding:8px 12px 10px 12px;",dt.createEl("div",{text:"\u5173\u952E\u8BCD\uFF084\u20138 \u4E2A\uFF0C\u6309\u56DE\u8F66\u6DFB\u52A0\uFF09"}).style.cssText="font-size:11px;color:var(--text-muted);margin-bottom:6px;",this.renderChips(dt,r.keywords,async N=>{r.keywords=r.keywords.filter(gt=>gt!==N),await this.plugin.saveSettings(),this.display()},async N=>{if(r.keywords.length>=8){new f.Notice("\u70ED\u70B9\u7BA1\u7406\uFF1A\u6BCF\u4E2A\u5206\u7C7B\u6700\u591A 8 \u4E2A\u5173\u952E\u8BCD");return}r.keywords.includes(N)||(r.keywords.push(N),await this.plugin.saveSettings(),this.display())},"\u8F93\u5165\u5173\u952E\u8BCD\uFF0C\u6309\u56DE\u8F66\u6DFB\u52A0")}this.plugin.settings.hotspotCategories.length===0&&(ut.createEl("div",{text:"\u6682\u65E0\u5206\u7C7B\uFF0C\u8BF7\u70B9\u51FB\u4E0A\u65B9\u9884\u8BBE\u6309\u94AE\u6216\u8F93\u5165\u81EA\u5B9A\u4E49\u5206\u7C7B\u540D\u79F0"}).style.cssText="padding:6px 16px 10px 16px;font-size:12px;color:var(--text-muted);"),new f.Setting(ut).setName("\u5206\u6790\u5168\u90E8\u5206\u7C7B").setDesc("\u4F9D\u6B21\u5206\u6790\u6240\u6709\u5206\u7C7B\uFF0C\u6BCF\u6B21\u641C\u7D22/\u83B7\u53D6\u8BE6\u60C5\u95F4\u9694 30 \u79D2\u20135 \u5206\u949F\u3002\u5E16\u5B50\u4FDD\u5B58\u81F3 Hotspots/{\u5206\u7C7B}/\uFF0C\u5206\u6790\u62A5\u544A\u4FDD\u5B58\u81F3 Hotspots/{\u5206\u7C7B}/\u62A5\u544A/{YYYY-MM-DD}.md\u3002").addButton(r=>r.setButtonText("\u5168\u90E8\u7ACB\u5373\u5206\u6790").setCta().onClick(()=>this.plugin.analyzeAllHotspots()));let __cfg={"\u91CD\u65B0\u767B\u5F55":"rlb-orange","\u6E05\u9664\u7F13\u5B58":"rlb-orange","\u7ACB\u5373\u540C\u6B65":"rlb-green","\u4ECE\u4E13\u8F91\u76EE\u5F55\u52A0\u8F7D":"rlb-green","\u7ACB\u5373\u641C\u7D22":"rlb-green","\u5168\u90E8\u7ACB\u5373\u5206\u6790":"rlb-green","\u6D4B\u8BD5":"rlb-orange"};e.querySelectorAll("button").forEach(function(__b){let __t=(__b.textContent||"").trim();__cfg[__t]&&__b.classList.add(__cfg[__t])})}renderChips(e,s,i,c,a){let o=e.createEl("div");o.style.cssText="display:flex;flex-wrap:wrap;gap:6px;padding:4px 0 6px 0;";for(let l of s){let d=o.createEl("span");d.style.cssText="display:inline-flex;align-items:center;gap:4px;padding:2px 8px 2px 0;font-size:13px;color:var(--text-normal);",d.createSpan({text:l});let h=d.createEl("button",{text:"\xD7"});h.style.cssText="background:none;border:none;cursor:pointer;padding:0 0 0 4px;color:var(--text-faint);font-size:15px;line-height:1;",h.onclick=()=>i(l)}let u=e.createEl("input");u.type="text",u.placeholder=a,u.style.cssText="width:100%;padding:6px 10px;margin-bottom:4px;box-sizing:border-box;border:1px solid var(--background-modifier-border);border-radius:4px;background:var(--background-primary);color:var(--text-normal);font-size:14px;",u.addEventListener("keydown",async l=>{if(l.key!=="Enter")return;let d=u.value.trim();d&&await c(d)})}async openLogin(){
  const { remote } = require("electron");
  const BrowserWindow = remote.BrowserWindow;
  const win = new BrowserWindow({
    width: 1000,
    height: 800,
    title: "登录小红书",
    webPreferences: {
      partition: "temp-login-" + Date.now(),
      nodeIntegration: false,
      contextIsolation: true
    }
  });
  win.loadURL("https://www.xiaohongshu.com/login");
  new ct.Notice("已打开小红书登录窗口，请扫码登录");
  
  // 立刻开始轮询，0.5秒检测一次，扫码后秒级反应
  const checkInterval = setInterval(async () => {
    if (win.isDestroyed()) {
      clearInterval(checkInterval);
      this.plugin._loginTimers = (this.plugin._loginTimers || []).filter(function(x){return x !== checkInterval});
      return;
    }
    try {
      const cookies = await win.webContents.session.cookies.get({url:"https://www.xiaohongshu.com"});
      const hasIdToken = cookies.find(c => c.name === "id_token" && c.value.length > 20);
      if (hasIdToken) {
        clearInterval(checkInterval);
        this.plugin._loginTimers = (this.plugin._loginTimers || []).filter(function(x){return x !== checkInterval});
        const cookieStr = cookies.map(c => c.name + "=" + c.value).join("; ");
        const a1Cookie = cookies.find(c => c.name === "a1")?.value || "";
        this.plugin.settings.cookies = cookieStr;
        this.plugin.settings.a1Cookie = a1Cookie;
        await this.plugin.saveSettings();
        // 把新cookie同步写进签名引擎的webview，清掉旧访客cookie
        try {
          const wv = this.plugin.sign.webview;
          if (wv) {
            const cookieArr = cookies.map(c => ({
              url: "https://www.xiaohongshu.com",
              name: c.name,
              value: c.value,
              domain: ".xiaohongshu.com",
              path: "/",
              expirationDate: c.expirationDate || (Date.now()/1000 + 86400*30)
            }));
            for (const ck of cookieArr) {
              await wv.executeJavaScript(`document.cookie="${ck.name}=${ck.value}; domain=.xiaohongshu.com; path=/"`);
            }
          }
        } catch(e) {}
        win.close();
        new ct.Notice("✅ 小红书登录成功");
        this.display();
        this.plugin.fetchUserInfo().then(() => this.display());
      }
    } catch(err) {}
  }, 500);
  (this.plugin._loginTimers = this.plugin._loginTimers || []).push(checkInterval);
}async loadAlbumFolders(){let e=(0,f.normalizePath)(`${this.plugin.settings.rootFolder}/Bookmarks`);try{return(await this.app.vault.adapter.list(e)).folders.map(i=>i.split("/").pop()).filter(Boolean)}catch{return[]}}};

// Public same-Vault media API; no UI, scheduling or cache cleanup.
// Media is refreshed through the active-note command.

ShiguangInbox.install($t,f,vt,mt,kt,jt,ShiguangAlbums);

// Inlined from album-api.cjs for Obsidian's loader.
var ShiguangAlbumApi = (() => {
const module = { exports: {} };
"use strict";

// Board endpoints and parameter names follow boaleiyt/redlink's fetchBoards/fetchBoardNotes.
function install(Api, normalizeNote) {
  async function request(api, route, parameters) {
    await api.throttle();
    const cookies = api.getCookies();
    if (!cookies) throw new Error("未登录");
    const query = Object.entries(parameters).map(([key, value]) =>
      encodeURIComponent(key) + "=" + encodeURIComponent(value)).join("&");
    const resource = route + "?" + query;
    const raw = await api.sign.request(resource, "https://edith.xiaohongshu.com" + resource, "GET", undefined, cookies);
    // SignManager already unwraps the transport. Prefer the payload carrying the actual list,
    // as the upstream implementation does, before considering a nested compatibility wrapper.
    const body = raw && (Array.isArray(raw.boards) || Array.isArray(raw.notes) || Array.isArray(raw.items))
      ? raw : raw?.data && typeof raw.data === "object" ? raw.data : raw;
    const more = body?.has_more ?? body?.hasMore ?? raw?.has_more ?? raw?.hasMore;
    if (!body || ![true, false, 0, 1].includes(more)) throw new Error("专辑分页响应无法确认完整性。");
    return { body, more: Boolean(more) };
  }

  Api.prototype.fetchAlbums = async function (page = 1, userId = this.getUserId()) {
    const { body, more } = await request(this, "/api/sns/web/v1/board/user",
      { user_id: userId, num: 30, page });
    if (!Array.isArray(body.boards)) throw new Error("专辑目录响应格式异常。");
    const items = body.boards.map(board => {
      const id = board?.id ?? board?.board_id;
      const name = board?.name ?? board?.title;
      if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) ||
          typeof name !== "string" || !name.trim()) throw new Error("专辑身份或名称缺失。");
      return { id, name, remoteTotal: null };
    });
    return { items, hasMore: more };
  };

  Api.prototype.fetchAlbumNotes = async function (albumId, cursor, num = 20) {
    const parameters = { board_id: albumId, num };
    if (cursor) parameters.cursor = cursor;
    else parameters.page = 1;
    const { body, more } = await request(this, "/api/sns/web/v1/board/note", parameters);
    const notes = body.notes ?? body.items;
    if (!Array.isArray(notes)) throw new Error("专辑成员响应格式异常。");
    const items = notes.map(entry => {
      const card = entry?.note_card ?? entry;
      const note = normalizeNote({ ...card, note_id: entry?.id ?? card?.note_id,
        xsec_token: entry?.xsec_token ?? card?.xsec_token ?? "" });
      if (!note || !/^[a-f0-9]{24}$/i.test(note.id)) throw new Error("专辑成员缺少原帖 ID。");
      return note;
    });
    return { items, cursor: body.cursor ?? null, hasMore: more };
  };
}

module.exports = { install };

return module.exports;
})();

ShiguangAlbumApi.install(mt, at);
