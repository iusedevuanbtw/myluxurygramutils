const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pendingTempMessages = new Map();
let outboxPollTimer = null;

function getMutedSet() {
  const raw = lux.storage.get("mutedUsers");
  return new Set(Array.isArray(raw) ? raw.map(String) : []);
}

function saveMutedSet(set) {
  lux.storage.set("mutedUsers", [...set]);
}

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

async function resolveInputUser(targetIdOrUsername, contextPeer = null) {
  const raw = String(targetIdOrUsername || "").trim();
  const cleanUsername = raw.replace(/^@/, "");

  if (cleanUsername && !/^\d+$/.test(cleanUsername)) {
    const res = await lux.api.call("contacts.resolveUsername", { username: cleanUsername });
    const u = (res.users || [])[0];
    if (u) return { _: "inputUser", user_id: u.id, access_hash: u.access_hash || 0 };
  }

  const targetId = /^\d+$/.test(raw) ? raw : null;
  if (!targetId) throw new Error("Ответь на сообщение юзера или укажи @username / ID");

  try {
    const chatInfo = lux.chats.get(targetId);
    if (chatInfo && chatInfo.username) {
      const res = await lux.api.call("contacts.resolveUsername", { username: chatInfo.username });
      const u = (res.users || []).find((x) => String(x.id) === targetId);
      if (u) return { _: "inputUser", user_id: u.id, access_hash: u.access_hash || 0 };
    }
  } catch (_) {}

  try {
    const contacts = await lux.api.call("contacts.getContacts", { hash: 0 });
    const u = (contacts.users || []).find((x) => String(x.id) === targetId);
    if (u && u.access_hash) return { _: "inputUser", user_id: u.id, access_hash: u.access_hash };
  } catch (_) {}

  if (contextPeer && (contextPeer.type === "channel" || contextPeer.type === "chat")) {
    try {
      const resolved = await resolveInputPeer(contextPeer);
      if (contextPeer.type === "channel") {
        const part = await lux.api.call("channels.getParticipant", {
          channel: resolved.inputChannel,
          participant: { _: "inputPeerUser", user_id: Number(targetId), access_hash: 0 }
        });
        const u = (part.users || []).find((x) => String(x.id) === targetId);
        if (u) return { _: "inputUser", user_id: u.id, access_hash: u.access_hash || 0 };
      } else {
        const full = await lux.api.call("messages.getFullChat", { chat_id: resolved.chatId });
        const u = (full.users || []).find((x) => String(x.id) === targetId);
        if (u) return { _: "inputUser", user_id: u.id, access_hash: u.access_hash || 0 };
      }
    } catch (_) {}
  }

  for (const folderId of [0, 1]) {
    const res = await lux.api.call("messages.getDialogs", {
      folder_id: folderId,
      offset_date: 0,
      offset_id: 0,
      offset_peer: { _: "inputPeerEmpty" },
      limit: 100,
      hash: 0
    });
    const u = (res.users || []).find((x) => String(x.id) === targetId);
    if (u) return { _: "inputUser", user_id: u.id, access_hash: u.access_hash || 0 };
  }

  return { _: "inputUser", user_id: Number(targetId), access_hash: 0 };
}

async function resolveInputPeer(peer) {
  const idStr = String(peer.id);

  if (peer.type === "user") {
    const u = await resolveInputUser(idStr);
    return {
      inputPeer: { _: "inputPeerUser", user_id: u.user_id, access_hash: u.access_hash }
    };
  }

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

  throw new Error("Неподдерживаемый тип чата");
}

function extractSentMsgId(res) {
  if (!res) return null;
  if (typeof res === "number" || typeof res === "string") return Number(res);
  if (res.id) return Number(res.id);
  if (Array.isArray(res.updates)) {
    for (const u of res.updates) {
      if (u && u.message && u.message.id) return Number(u.message.id);
      if (u && u.id) return Number(u.id);
    }
  }
  return null;
}

function scheduleDelete(peerId, msgId, seconds) {
  setTimeout(() => {
    try {
      lux.messages.remove(peerId, [msgId], { revoke: true });
    } catch (_) {}
  }, seconds * 1000);
}

function markOutboxReadUpTo(peerKey, maxId) {
  const entry = pendingTempMessages.get(peerKey);
  if (!entry || !entry.items.length) return;

  const readUpTo = Number(maxId);
  const remaining = [];

  for (const item of entry.items) {
    if (!item.started && readUpTo >= item.msgId) {
      item.started = true;
      scheduleDelete(peerKey, item.msgId, item.seconds);
    } else if (!item.started) {
      remaining.push(item);
    }
  }

  if (remaining.length > 0) {
    entry.items = remaining;
  } else {
    pendingTempMessages.delete(peerKey);
  }

  if (pendingTempMessages.size === 0 && outboxPollTimer) {
    clearInterval(outboxPollTimer);
    outboxPollTimer = null;
  }
}

function ensureOutboxPoller() {
  if (outboxPollTimer) return;
  outboxPollTimer = setInterval(async () => {
    if (pendingTempMessages.size === 0) {
      clearInterval(outboxPollTimer);
      outboxPollTimer = null;
      return;
    }

    for (const [peerKey, entry] of pendingTempMessages.entries()) {
      try {
        if (!entry.inputPeer) continue;
        const res = await lux.api.call("messages.getPeerDialogs", {
          peers: [{ _: "inputDialogPeer", peer: entry.inputPeer }]
        });
        const dlg = (res.dialogs || [])[0];
        if (dlg && dlg.read_outbox_max_id) {
          markOutboxReadUpTo(peerKey, dlg.read_outbox_max_id);
        }
      } catch (_) {}
    }
  }, 2500);
}

async function handleTempMessage(peer, rawArgs, replyTo) {
  if (!peer) return;
  try {
    const match = String(rawArgs || "").trim().match(/^(\d+)\s+([\s\S]+)$/);
    if (!match) {
      lux.ui.toast("Формат: /temp <секунды> <текст>");
      return;
    }

    const seconds = Math.max(1, Math.min(86400, parseInt(match[1], 10)));
    const secretText = match[2].trim();
    if (!secretText) return;

    const spoilerEntities = [
      { type: "spoiler", offset: 0, length: secretText.length }
    ];

    const sendOpts = {
      peer: peer.id,
      text: secretText,
      entities: spoilerEntities
    };
    if (replyTo) sendOpts.replyTo = Number(replyTo);

    const sentRes = await lux.messages.send(sendOpts);
    let msgId = extractSentMsgId(sentRes);

    if (!msgId) {
      await sleep(250);
      const recent = await lux.messages.history(peer.id, { limit: 5 });
      const mine = recent.find((m) => m.out && m.text === secretText);
      if (mine) msgId = Number(mine.id);
    }

    if (!msgId) {
      lux.ui.toast("Сообщение ушло, но ID не найден");
      return;
    }

    try {
      await lux.messages.edit(peer.id, msgId, {
        text: secretText,
        entities: spoilerEntities
      });
    } catch (_) {}

    if (peer.type === "user") {
      const peerKey = String(peer.id);
      let inputPeer = null;
      try {
        const resolved = await resolveInputPeer(peer);
        inputPeer = resolved.inputPeer;
      } catch (_) {}

      const entry = pendingTempMessages.get(peerKey) || { inputPeer, items: [] };
      if (inputPeer) entry.inputPeer = inputPeer;
      entry.items.push({ msgId, seconds, started: false });
      pendingTempMessages.set(peerKey, entry);
      if (inputPeer) ensureOutboxPoller();
      lux.ui.toast(`Спойлер ушёл: сгорит через ${seconds}с после прочтения`);
    } else {
      scheduleDelete(peer.id, msgId, seconds);
      lux.ui.toast(`Спойлер ушёл (таймер ${seconds}с)`);
    }
  } catch (e) {
    console.error("temp error:", e);
    lux.ui.toast(`Ошибка /temp: ${e && e.message ? e.message : e}`);
  }
}

async function showWhoisDialog(inputUser) {
  const res = await lux.api.call("users.getFullUser", { id: inputUser });
  const u = (res.users || [])[0];
  const full = res.full_user || {};
  if (!u) throw new Error("Пользователь не найден");

  const fullName = [u.first_name, u.last_name].filter(Boolean).join(" ") || "Без имени";
  const username = u.username ? `@${u.username}` : "нет";
  const dcId = u.photo && u.photo.dc_id ? `DC${u.photo.dc_id}` : "неизвестно";
  const flags = [
    u.premium ? "Premium" : null,
    u.bot ? "Bot" : null,
    u.verified ? "Verified" : null,
    u.scam ? "Scam" : null,
    u.fake ? "Fake" : null
  ].filter(Boolean).join(", ") || "обычный";

  const bio = full.about || "—";
  const commonChats = typeof full.common_chats_count === "number" ? full.common_chats_count : 0;

  const report =
    `Имя: ${fullName}\n` +
    `ID: ${u.id}\n` +
    `Username: ${username}\n` +
    `Дата-центр: ${dcId}\n` +
    `Статус: ${flags}\n` +
    `Общих чатов: ${commonChats}\n` +
    `Био: ${bio}`;

  if (typeof lux.ui.showResult === "function") {
    await lux.ui.showResult({
      title: `Whois: ${fullName}`,
      text: report,
      copies: [
        { title: "User ID", text: String(u.id) },
        { title: "Username", text: u.username ? `@${u.username}` : String(u.id) },
        { title: "Full Report", text: report }
      ]
    });
  } else {
    await lux.ui.alert({ title: `Whois: ${fullName}`, text: report });
  }
}

async function handleWhoisRequest(peer, args, replyTo) {
  try {
    let target = (args || "").trim();

    if (!target && replyTo && peer) {
      const replied = await lux.messages.get(peer.id, replyTo);
      if (replied && replied.from) {
        target = String(replied.from.id);
      } else if (peer.type === "user") {
        target = String(peer.id);
      }
    }

    if (!target && peer && peer.type === "user") {
      target = String(peer.id);
    }

    const inputUser = await resolveInputUser(target, peer);
    await showWhoisDialog(inputUser);
  } catch (e) {
    lux.ui.toast(`Ошибка /whois: ${e && e.message ? e.message : e}`);
  }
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
  } else {
    throw new Error("Команда работает только в группах");
  }
  return [...map.values()];
}

async function purgePeerMessages(peerId, myId, maxCount = Infinity) {
  let offsetId = 0;
  let totalDeleted = 0;

  while (totalDeleted < maxCount) {
    const batch = await lux.messages.history(peerId, { limit: 100, offsetId });
    if (!batch || batch.length === 0) break;

    let myMsgIds = batch
      .filter((m) => m.out || (m.from && String(m.from.id) === String(myId)))
      .map((m) => m.id);

    const remaining = maxCount - totalDeleted;
    if (myMsgIds.length > remaining) {
      myMsgIds = myMsgIds.slice(0, remaining);
    }

    if (myMsgIds.length > 0) {
      const deleted = lux.messages.remove(peerId, myMsgIds, { revoke: true });
      totalDeleted += deleted;
      await sleep(350);
    }

    offsetId = batch[batch.length - 1].id;
    if (batch.length < 100 || totalDeleted >= maxCount) break;
    await sleep(200);
  }
  return totalDeleted;
}

lux.on("beforeSend", ({ peer, text, replyTo }) => {
  const trimmed = (text || "").trim();

  if (trimmed === "/whois" || trimmed.startsWith("/whois ")) {
    handleWhoisRequest(peer, trimmed.slice(6).trim(), replyTo);
    return false;
  }

  if (trimmed === "/temp" || trimmed.startsWith("/temp ")) {
    handleTempMessage(peer, trimmed.slice(5).trim(), replyTo);
    return false;
  }
});

lux.on("update", ({ update }) => {
  if (!update || update._ !== "updateReadHistoryOutbox") return;
  const p = update.peer;
  if (p && p._ === "peerUser" && p.user_id) {
    markOutboxReadUpTo(String(p.user_id), update.max_id);
  }
});

lux.on("message", ({ message }) => {
  if (!message || message.out || !message.peer) return;
  if (message.peer.type === "user") {
    const muted = getMutedSet();
    if (muted.has(String(message.peer.id))) {
      try {
        lux.messages.remove(message.peer.id, [message.id], { revoke: true });
      } catch (_) {}
    }
  }
});

lux.ui.addCommand({
  name: "mute",
  description: "Toggle auto-delete of incoming messages in current DM",
  async handler({ peer, args }) {
    const targetId = (args || "").trim() || (peer && peer.type === "user" ? String(peer.id) : "");
    if (!targetId || !/^\d+$/.test(targetId)) {
      lux.ui.toast("Используй /mute в ЛС или /mute <user_id>");
      return;
    }
    const muted = getMutedSet();
    if (muted.has(targetId)) {
      muted.delete(targetId);
      saveMutedSet(muted);
      lux.ui.toast(`Мут в ЛС снят: ${targetId}`);
    } else {
      muted.add(targetId);
      saveMutedSet(muted);
      lux.ui.toast(`Включён авто-снос ЛС от: ${targetId}`);
    }
  }
});

lux.ui.addCommand({
  name: "mutelist",
  description: "Show muted DM user IDs",
  async handler() {
    const list = [...getMutedSet()];
    await lux.ui.alert({
      title: "Muted DM Users",
      text: list.length ? list.join("\n") : "Список пуст"
    });
  }
});

lux.ui.addCommand({
  name: "all",
  description: "Tag all members in one message",
  async handler({ peer, args }) {
    if (!peer) return;
    try {
      const baseText = (args && args.trim()) || String(lux.settings.get("tagText") || "Общий сбор");
      const resolved = await resolveInputPeer(peer);
      const users = await getChatUsers(peer, resolved);

      if (users.length === 0) {
        lux.ui.toast("Участники не найдены");
        return;
      }

      const prefix = `${baseText}\n`;
      const dots = users.map(() => "\u2022").join(" ");
      const message = `${prefix}${dots}`;
      const entities = users.map((u, idx) => ({
        _: "inputMessageEntityMentionName",
        offset: prefix.length + idx * 2,
        length: 1,
        user_id: { _: "inputUser", user_id: u.id, access_hash: u.access_hash }
      }));

      await lux.api.call("messages.sendMessage", {
        peer: resolved.inputPeer,
        message,
        entities,
        random_id: Math.floor(Math.random() * 2147483647) + 1
      });
    } catch (e) {
      console.error(e);
      lux.ui.toast(`Ошибка /all: ${e && e.message ? e.message : e}`);
    }
  }
});

lux.ui.addCommand({
  name: "allp",
  description: "Ghost ping all members in chunks of 5 and auto-delete",
  async handler({ peer, args }) {
    if (!peer) return;
    try {
      const baseText = (args && args.trim()) || String(lux.settings.get("tagText") || "Общий сбор");
      const resolved = await resolveInputPeer(peer);
      const users = await getChatUsers(peer, resolved);

      if (users.length === 0) {
        lux.ui.toast("Участники не найдены");
        return;
      }

      const chunkSize = 5;
      for (let i = 0; i < users.length; i += chunkSize) {
        const slice = users.slice(i, i + chunkSize);
        const prefix = `${baseText} `;
        const dots = slice.map(() => "\u2022").join(" ");
        const message = `${prefix}${dots}`;
        const entities = slice.map((u, idx) => ({
          _: "inputMessageEntityMentionName",
          offset: prefix.length + idx * 2,
          length: 1,
          user_id: { _: "inputUser", user_id: u.id, access_hash: u.access_hash }
        }));

        const res = await lux.api.call("messages.sendMessage", {
          peer: resolved.inputPeer,
          message,
          entities,
          random_id: Math.floor(Math.random() * 2147483647) + 1
        });

        await sleep(850);
        let msgId = extractSentMsgId(res);
        if (!msgId) {
          const recent = await lux.messages.history(peer.id, { limit: 3 });
          const mine = recent.find((m) => m.out);
          if (mine) msgId = mine.id;
        }
        if (msgId) {
          lux.messages.remove(peer.id, [msgId], { revoke: true });
        }
        await sleep(300);
      }
    } catch (e) {
      console.error(e);
      lux.ui.toast(`Ошибка /allp: ${e && e.message ? e.message : e}`);
    }
  }
});

lux.ui.addCommand({
  name: "purge",
  description: "Delete your messages in current chat (optional count: /purge 20)",
  async handler({ peer, args }) {
    if (!peer) return;
    try {
      const me = lux.account.me();
      const parsed = parseInt((args || "").trim(), 10);
      const limit = Number.isFinite(parsed) && parsed > 0 ? parsed : Infinity;

      lux.ui.toast(limit === Infinity ? "Чистка чата запущена..." : `Удаляю последние ${limit} сообщений...`);
      const count = await purgePeerMessages(peer.id, me.id, limit);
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
        total += await purgePeerMessages(chat.id, me.id, Infinity);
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

lux.ui.addCommand({
  name: "type",
  description: "Typewriter animation effect",
  async handler({ peer, args }) {
    if (!peer) return;
    const fullText = (args || "").trim();
    if (!fullText) return;

    try {
      const chars = Array.from(fullText);
      const step = Math.max(1, Math.ceil(chars.length / 18));
      const initial = chars.slice(0, step).join("") + (step < chars.length ? "\u258C" : "");

      await lux.messages.send({ peer: peer.id, text: initial });
      if (step >= chars.length) return;

      await sleep(250);
      const recent = await lux.messages.history(peer.id, { limit: 5 });
      const sent = recent.find((m) => m.out && m.text === initial);
      if (!sent) return;

      for (let i = step * 2; i < chars.length; i += step) {
        await sleep(260);
        await lux.messages.edit(peer.id, sent.id, {
          text: chars.slice(0, i).join("") + "\u258C"
        });
      }

      await sleep(260);
      await lux.messages.edit(peer.id, sent.id, { text: fullText });
    } catch (e) {
      console.error(e);
      lux.ui.toast(`Ошибка /type: ${e && e.message ? e.message : e}`);
    }
  }
});

lux.ui.addMessageMenuItem({
  title: "Whois User",
  async handler({ peer, message }) {
    try {
      const full = "from" in message ? message : await lux.messages.get(peer.id, message.id);
      const targetId = full && full.from ? full.from.id : (peer.type === "user" ? peer.id : null);
      if (!targetId) {
        lux.ui.toast("Не удалось определить автора сообщения");
        return;
      }
      const inputUser = await resolveInputUser(targetId, peer);
      await showWhoisDialog(inputUser);
    } catch (e) {
      lux.ui.toast(`Ошибка Whois: ${e && e.message ? e.message : e}`);
    }
  }
});

lux.ui.addMessageMenuItem({
  title: "Mute / Unmute in DM",
  async handler({ peer, message }) {
    try {
      const full = "from" in message ? message : await lux.messages.get(peer.id, message.id);
      const targetId = full && full.from ? String(full.from.id) : (peer.type === "user" ? String(peer.id) : null);
      if (!targetId) {
        lux.ui.toast("Не удалось определить ID пользователя");
        return;
      }
      const muted = getMutedSet();
      if (muted.has(targetId)) {
        muted.delete(targetId);
        saveMutedSet(muted);
        lux.ui.toast(`Мут в ЛС снят: ${targetId}`);
      } else {
        muted.add(targetId);
        saveMutedSet(muted);
        lux.ui.toast(`Включён авто-снос ЛС от: ${targetId}`);
      }
    } catch (e) {
      lux.ui.toast(`Ошибка Mute: ${e && e.message ? e.message : e}`);
    }
  }
});

lux.on("unload", () => {
  if (outboxPollTimer) {
    clearInterval(outboxPollTimer);
    outboxPollTimer = null;
  }
});
