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
        const message = String(error?.message || "");
        // Only engine-owned messages are shown. Raw transport failures may contain authenticated URLs.
        showAlbumStatus(/^(?:专辑|请先|已有|登录状态|平台限制|来源请求|请求超时|插件或|同步已|本地|账号|当前账号)/.test(message)
          ? message : "专辑操作未完成，请检查登录状态、网络和本地目录后手动重试。");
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
