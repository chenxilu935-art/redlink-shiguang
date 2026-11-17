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
