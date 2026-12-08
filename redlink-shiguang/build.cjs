"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const here = __dirname;
const baseline = fs.readFileSync(path.join(here, "../redlink/main.js"));
const hash = crypto.createHash("sha256").update(baseline).digest("hex");
if (hash !== "6b9ba441e4682fd6a2824aed9a536ea85163bd2543a4366528fcc4ea1c736722") {
  throw new Error("Expected the reviewed RedLink 1.5.0 selective-dev.1 baseline");
}
let main = baseline.toString("utf8").replace(/\r\n/g, "\n");
function replace(from, to) {
  const offset = main.indexOf(from);
  if (offset < 0 || main.indexOf(from, offset + from.length) >= 0) throw new Error("Unexpected baseline near " + from.slice(0, 70));
  main = main.slice(0, offset) + to + main.slice(offset + from.length);
}

function inline(filename, name) {
  const source = fs.readFileSync(path.join(here, filename), "utf8").replace(/\r\n/g, "\n");
  return "// Inlined from " + filename + " for Obsidian's loader.\nvar " + name +
    " = (() => {\nconst module = { exports: {} };\n" + source + "\nreturn module.exports;\n})();\n";
}
replace(main.slice(0, main.indexOf("// REDLINK_SELECTOR_END") + "// REDLINK_SELECTOR_END".length),
  inline("media-stage2.cjs", "ShiguangMedia") + inline("albums.cjs", "ShiguangAlbums") + inline("inbox.cjs", "ShiguangInbox"));
replace("RedLinkSelector.install($t,f.Modal);", "ShiguangInbox.install($t,f,vt,mt,kt,jt,ShiguangAlbums);");
const startup = main.indexOf("async onload(){this._loginTimers=[]");
const unload = main.indexOf("onunload(){this._loginTimers", startup);
replace(main.slice(startup, unload), "async onload(){}");
replace("const wv = this.plugin.engine.signManager.webview;", "const wv = this.plugin.sign.webview;");

// Keep upstream throttle, signing, and endpoint. Reject responses that do not establish pagination.
replace('return{items:(s?.notes??s?.items??[]).map(at).filter(a=>a!==null&&!!a.id),cursor:s?.cursor??null,hasMore:!!(s?.has_more??s?.hasMore)}}async fetchLikes',
  'const items=s?.notes??s?.items,more=s?.has_more??s?.hasMore;if(!Array.isArray(items)||![true,false,1,0].includes(more)){const error=new Error("Invalid collection response");error.name="InvalidCollectionPage";throw error}return{items:items.map(at),cursor:s?.cursor??null,hasMore:Boolean(more)}}async fetchLikes');

// Keep the existing exclusive title writer. Generate only the media properties and section.
replace('h=options.fileName||Bt(d),g=', 'h=options.inboxPath?options.inboxPath.split("/").at(-1).slice(0,-3):options.fileName||Bt(d),g=');
replace('if(options.noOverwrite&&await this.vault.adapter.exists', 'if(options.inboxPath){if(!options.canWrite())return false;d=t.title||t.id;ShiguangInbox.assertNoCredentials([t.title,t.desc,t.author.nickname,...t.tagList.map(tag=>tag.name)].join("\\n"));}if(options.noOverwrite&&await this.vault.adapter.exists');
replace('coverResult=await RedLinkMedia.saveCover(this,t,g,previousText)', 'coverResult=options.inboxPath?await ShiguangMedia.prepare(this,t):await RedLinkMedia.saveCover(this,t,g,previousText)');
replace('`syncTarget: ${B(e==="收藏"?"bookmark":e==="点赞"?"like":"post")}`', '`syncTarget: ${B(options.inboxPath||e==="收藏"?"bookmark":e==="点赞"?"like":"post")}`');
replace('`url: ${B(`https://www.xiaohongshu.com/explore/${t.id}?xsec_token=${encodeURIComponent(t.xsecToken)}&xsec_source=pc_feed`)}`',
  '`url: ${B(`https://www.xiaohongshu.com/explore/${t.id}`+(options.inboxPath?"":`?xsec_token=${encodeURIComponent(t.xsecToken)}&xsec_source=pc_feed`))}`');
replace('`media: ${JSON.stringify(media)}`', '`media: ${JSON.stringify(options.inboxPath?coverResult.media:media)}`,...(options.inboxPath?[`mediaType: ${B(coverResult.mediaType??coverResult.type)}`]:[])');
replace('yt=[...T,vb].filter(Boolean).join(', 'yt=options.inboxPath?ShiguangInbox.mediaBody(coverResult.media,coverResult):[...T,vb].filter(Boolean).join(');
replace('if(options.noOverwrite){if(await this.vault.adapter.exists(M))return false;await this.vault.create(M,et)}', 'if(options.inboxPath)ShiguangInbox.assertNoCredentials(et);if(options.noOverwrite){if(await this.vault.adapter.exists(M)||options.canWrite&&!options.canWrite())return false;await this.vault.create(M,et)}');
replace('a=n.type==="video"?XhsVideoUrl(n):"";', 'a=n.type==="video"||n.video?XhsVideoUrl(n):"";');
replace('xsecToken:n.xsec_token??"",videoUrl:a', 'xsecToken:n.xsec_token??"",videoUrl:a,videoDeclared:n.type==="video"||!!n.video,videoResourceId:n.video?.video_id??n.video?.videoId??n.video?.id??n.video?.consumer?.origin_video_key??n.video_id??null,videoCover:RedLinkMedia.coverFromRaw({cover:n.video?.cover??n.video?.image??n.video?.poster},[])');
replace('RedLinkMedia.install($t);', '// Media is refreshed through the active-note command.');
main += "\n" + inline("album-api.cjs", "ShiguangAlbumApi") + "\nShiguangAlbumApi.install(mt, at);\n";
fs.writeFileSync(path.join(here, "main.js"), main);
