const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildInputPeerFromEntity(entity) {
  if (!entity) return { _: "inputPeerEmpty" };
  if (entity._ === "peerUser") {
    return { _: "inputPeerUser", user_id: entity.user_id, access_hash: 0 };
  }
  if (entity._ === "peerChat") {
    return { _: "inputPeerChat", chat_id: entity.chat_id };
  }
  if (entity._ === "peerChannel") {
    return { _: "inputPeerChannel", channel_id: entity.channel_id, access_hash: 0 };
  }
  return { _: "inputPeerEmpty" };
}

async function resolveInputPeer(peer) {
  const idStr = String(peer.id);
  if (peer.type === "channel") {
    const channelIdStr = idStr.replace(/^-(?:100)?/, "");
    const chatInfo = lux.chats.get(peer.id);

    if (chatInfo && chatInfo.username) {
      try {
        const resolved = await lux.api.call("contacts.resolveUsername", {
          username: chatInfo.username
        });
        const ch = (resolved.chats || []).find((c) => String(c.id) === channelIdStr && c.access_hash);
        if (ch) {
          return {
            inputChannel: { _: "inputChannel", channel_id: ch.id, access_hash: ch.access_hash },
            inputPeer: { _: "inputPeerChannel", channel_id: ch.id, access_hash: ch.access_hash }
          };
        }
      } catch (_) {}
    }

    for (const folderId of [0, 1]) {
      let offsetDate = 0;
      let offsetId = 0;
      let offsetPeer = { _: "inputPeerEmpty" };

      for (let page = 0; page < 15; page++) {
        const res = await lux.api.call("messages.getDialogs", {
          folder_id: folderId,
          offset_date: offsetDate,
          offset_id: offsetId,
          offset_peer: offsetPeer,
          limit: 100,
          hash: 0
        });

        const chats = res.chats || [];
        const ch = chats.find((c) => String(c.id) === channelIdStr && c.access_hash);
        if (ch) {
          return {
            inputChannel: { _: "inputChannel", channel_id: ch.id, access_hash: ch.access_hash },
            inputPeer: { _: "inputPeerChannel", channel_id: ch.id, access_hash: ch.access_hash }
          };
        }

        const dialogs = res.dialogs || [];
        const msgs = res.messages || [];
        if (dialogs.length === 0 || msgs.length === 0) break;

        const lastDialog = dialogs[dialogs.length - 1];
        const msgMap = new Map(msgs.map((m) => [String(m.id), m]));
        const topMsg = msgMap.get(String(lastDialog.top_message)) || msgs[msgs.length - 1];

        offsetDate = topMsg.date || 0;
        offsetId = topMsg.id || 0;
        const foundChat = chats.find((c) => lastDialog.peer && String(c.id) === String(lastDialog.peer.channel_id));
        if (foundChat && foundChat.access_hash) {
          offsetPeer = { _: "inputPeerChannel", channel_id: foundChat.id, access_hash: foundChat.access_hash };
        } else {
          offsetPeer = buildInputPeerFromEntity(lastDialog.peer);
        }
        await sleep(250);
      }
    }

    throw new Error(`Не найден access_hash для channel_id=${channelIdStr}`);
  }

  if (peer.type === "chat") {
    const chatId = Math.abs(Number(idStr));
    return {
      chatId,
      inputPeer: { _: "inputPeerChat", chat_id: chatId }
    };
  }

  throw new Error("Команда /all работает только в группах");
}

async function getChatUsers(peer, resolved) {
  const me = lux.account.me();
  const map = new Map();

  if (peer.type === "channel") {
    let offset = 0;
    while (true) {
      const res = await lux.api.call("channels.getParticipants", {
        channel: resolved.inputChannel,
        filter: { _: "channelParticipantsRecent" },
        offset,
        limit: 100,
        hash: 0
      });
      const users = res.users || [];
      for (const u of users) {
        if (!u.bot && !u.deleted && String(u.id) !== String(me.id)) {
          map.set(String(u.id), { id: u.id, access_hash: u.access_hash || 0 });
        }
      }
      if (users.length < 100) break;
      offset += users.length;
      await sleep(300);
    }
  } else if (peer.type === "chat") {
    const res = await lux.api.call("messages.getFullChat", { chat_id: resolved.chatId });
    for (const u of (res.users || [])) {
      if (!u.bot && !u.deleted && String(u.id) !== String(me.id)) {
        map.set(String(u.id), { id: u.id, access_hash: u.access_hash || 0 });
      }
    }
  }
  return [...map.values()];
}

async function purgePeerMessages(peerId, myId) {
  let offsetId = 0;
  let totalDeleted = 0;

  while (true) {
    const batch = await lux.messages.history(peerId, { limit: 100, offsetId });
    if (!batch || batch.length === 0) break;

    const myMsgIds = batch
      .filter((m) => m.out || (m.from && String(m.from.id) === String(myId)))
      .map((m) => m.id);

    if (myMsgIds.length > 0) {
      const deleted = lux.messages.remove(peerId, myMsgIds, { revoke: true });
      totalDeleted += deleted;
      await sleep(350);
    }

    offsetId = batch[batch.length - 1].id;
    if (batch.length < 100) break;
    await sleep(200);
  }
  return totalDeleted;
}

lux.ui.addCommand({
  name: "all",
  description: "Tag all members in current chat",
  async handler({ peer, args }) {
    if (!peer) return;
    try {
      const baseText = (args && args.trim()) || String(lux.settings.get("tagText") || "Общий сбор");
      const chunkSize = Number(lux.settings.get("chunkSize") || 5);

      const resolved = await resolveInputPeer(peer);
      const users = await getChatUsers(peer, resolved);
      if (users.length === 0) {
        lux.ui.toast("Участники не найдены");
        return;
      }

      for (let i = 0; i < users.length; i += chunkSize) {
        const slice = users.slice(i, i + chunkSize);
        const message = `${baseText}${"\u2060".repeat(slice.length)}`;
        const entities = slice.map((u, idx) => ({
          _: "inputMessageEntityMentionName",
          offset: baseText.length + idx,
          length: 1,
          user_id: { _: "inputUser", user_id: u.id, access_hash: u.access_hash }
        }));

        await lux.api.call("messages.sendMessage", {
          peer: resolved.inputPeer,
          message,
          entities,
          random_id: Math.floor(Math.random() * 2147483647) + 1
        });
        await sleep(400);
      }
    } catch (e) {
      console.error(e);
      lux.ui.toast(`Ошибка /all: ${e && e.message ? e.message : e}`);
    }
  }
});

lux.ui.addCommand({
  name: "purge",
  description: "Delete all your messages in current chat",
  async handler({ peer }) {
    if (!peer) return;
    try {
      const me = lux.account.me();
      lux.ui.toast("Чистка чата запущена...");
      const count = await purgePeerMessages(peer.id, me.id);
      await sleep(1100);
      lux.ui.toast(`Удалено сообщений: ${count}`);
    } catch (e) {
      console.error(e);
      await sleep(1100);
      lux.ui.toast(`Ошибка /purge: ${e && e.message ? e.message : e}`);
    }
  }
});

lux.ui.addCommand({
  name: "purgeall",
  description: "Delete all your messages across all chats",
  async handler() {
    try {
      const me = lux.account.me();
      const chats = lux.chats.list({ limit: 500 });
      lux.ui.toast(`Начинаю чистку ${chats.length} чатов...`);

      let total = 0;
      for (const chat of chats) {
        if (chat.type === "channel") continue;
        total += await purgePeerMessages(chat.id, me.id);
        await sleep(300);
      }

      await sleep(1100);
      lux.ui.toast(`Всего удалено: ${total}`);
    } catch (e) {
      console.error(e);
      await sleep(1100);
      lux.ui.toast(`Ошибка /purgeall: ${e && e.message ? e.message : e}`);
    }
  }
});
