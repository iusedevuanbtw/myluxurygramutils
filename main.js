/// <reference path="./lux.d.ts" />

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getChatUserIds(peer) {
  const me = await lux.account.me();
  const ids = new Set();

  if (peer.type === "channel" || peer.type === "supergroup") {
    let offset = 0;
    while (true) {
      const res = await lux.api.call("channels.getParticipants", {
        channel: { _: "inputChannel", channel_id: peer.rawId, access_hash: peer.accessHash },
        filter: { _: "channelParticipantsRecent" },
        offset,
        limit: 100,
        hash: 0
      });
      const users = res.users || [];
      for (const u of users) {
        if (!u.bot && !u.deleted && String(u.id) !== String(me.id)) {
          ids.add(String(u.id));
        }
      }
      if (users.length < 100) break;
      offset += users.length;
      await sleep(300);
    }
  } else if (peer.type === "chat") {
    const res = await lux.api.call("messages.getFullChat", { chat_id: peer.rawId });
    for (const u of (res.users || [])) {
      if (!u.bot && !u.deleted && String(u.id) !== String(me.id)) {
        ids.add(String(u.id));
      }
    }
  }
  return [...ids];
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
      await lux.messages.remove(peerId, myMsgIds, { revoke: true });
      totalDeleted += myMsgIds.length;
      await sleep(350);
    }

    offsetId = batch[batch.length - 1].id;
    if (batch.length < 100) break;
    await sleep(200);
  }
  return totalDeleted;
}

lux.ui.registerCommand("all", {
  description: "Tag all members in current chat",
  async handler({ peer, args }) {
    if (!peer) return;
    const baseText = (args && args.trim()) || lux.settings.get("tagText") || "Общий сбор";
    const chunkSize = lux.settings.get("chunkSize") || 5;

    const userIds = await getChatUserIds(peer);
    if (userIds.length === 0) {
      lux.ui.toast("Участники не найдены");
      return;
    }

    for (let i = 0; i < userIds.length; i += chunkSize) {
      const slice = userIds.slice(i, i + chunkSize);
      const invisibles = "\u2060".repeat(slice.length);
      const text = `${baseText}${invisibles}`;
      const entities = slice.map((uid, idx) => ({
        type: "textMention",
        offset: baseText.length + idx,
        length: 1,
        userId: uid
      }));

      await lux.messages.send(peer.id, { text, entities });
      await sleep(400);
    }
  }
});

lux.ui.registerCommand("purge", {
  description: "Delete all your messages in current chat",
  async handler({ peer }) {
    if (!peer) return;
    const me = await lux.account.me();
    lux.ui.toast("Чистка чата запущена...");
    const count = await purgePeerMessages(peer.id, me.id);
    await sleep(1100);
    lux.ui.toast(`Удалено сообщений: ${count}`);
  }
});

lux.ui.registerCommand("purgeall", {
  description: "Delete all your messages across all chats",
  async handler() {
    const me = await lux.account.me();
    const chats = await lux.chats.list({ limit: 500 });
    lux.ui.toast(`Начинаю чистку ${chats.length} чатов...`);

    let total = 0;
    for (const chat of chats) {
      if (chat.type === "channel") continue;
      total += await purgePeerMessages(chat.id, me.id);
      await sleep(300);
    }

    await sleep(1100);
    lux.ui.toast(`Всего удалено: ${total}`);
  }
});
