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
    if (!body || (more != null && ![true, false, 0, 1].includes(more))) {
      throw new Error("专辑分页响应无法确认完整性。");
    }
    return { body, more: more == null ? null : Boolean(more) };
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
    if (more === null) throw new Error("专辑分页响应无法确认完整性。");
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
