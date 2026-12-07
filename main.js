const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pendingTempMessages = new Map();
const recentGroupMsgs = new Map();
const parsedRosters = new Map();
const activeParse = { running: false, abort: false };
const activeSpam = { running: false, abort: false };
const sentMessageCache = new Map();
const earlyDeletedIds = new Map();
const MAX_GROUP_CACHE = 1500;
let outboxPollTimer = null;

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

async function safeApiCall(method, params, retries = 3) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await lux.api.call(method, params);
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      const flood = msg.match(/FLOOD_WAIT_(\d+)/i);
      if (flood && attempt < retries) {
        const waitSec = parseInt(flood[1], 10);
        if (waitSec <= 60) {
          lux.ui.toast(`FloodWait ${waitSec}с (${method}), жду...`);
          await sleep((waitSec + 1) * 1000);
          continue;
        }
      }
      throw e;
    }
  }
}

function strToUtf8Bytes(str) {
  const raw = unescape(encodeURIComponent(String(str)));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function utf8BytesToStr(bytes) {
  let raw = "";
  for (let i = 0; i < bytes.length; i++) raw += String.fromCharCode(bytes[i]);
  return decodeURIComponent(escape(raw));
}

function bytesToBase64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b1 = bytes[i];
    const b2 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b3 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triplet = (b1 << 16) | (b2 << 8) | b3;
    out += B64_CHARS[(triplet >> 18) & 63];
    out += B64_CHARS[(triplet >> 12) & 63];
    out += i + 1 < bytes.length ? B64_CHARS[(triplet >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? B64_CHARS[triplet & 63] : "=";
  }
  return out;
}

function base64ToBytes(b64) {
  const clean = String(b64).replace(/[^A-Za-z0-9+/=]/g, "");
  const len = clean.length;
  let pad = 0;
  if (clean.endsWith("==")) pad = 2;
  else if (clean.endsWith("=")) pad = 1;
  const out = new Uint8Array((len * 3) / 4 - pad);
  let p = 0;
  for (let i = 0; i < len; i += 4) {
    const c1 = B64_CHARS.indexOf(clean[i]);
    const c2 = B64_CHARS.indexOf(clean[i + 1]);
    const c3 = clean[i + 2] === "=" ? 0 : B64_CHARS.indexOf(clean[i + 2]);
    const c4 = clean[i + 3] === "=" ? 0 : B64_CHARS.indexOf(clean[i + 3]);
    const triplet = (c1 << 18) | (c2 << 12) | (c3 << 6) | c4;
    if (p < out.length) out[p++] = (triplet >> 16) & 255;
    if (p < out.length) out[p++] = (triplet >> 8) & 255;
    if (p < out.length) out[p++] = triplet & 255;
  }
  return out;
}

function rc4Crypt(keyBytes, dataBytes) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i] + keyBytes[i % keyBytes.length]) & 255;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
  }
  const out = new Uint8Array(dataBytes.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < dataBytes.length; k++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
    out[k] = dataBytes[k] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

function e2eEncrypt(plainText, password) {
  const salt = new Uint8Array(4);
  for (let i = 0; i < 4; i++) salt[i] = Math.floor(Math.random() * 256);
  const passBytes = strToUtf8Bytes(password);
  const fullKey = new Uint8Array(passBytes.length + 4);
  fullKey.set(passBytes, 0);
  fullKey.set(salt, passBytes.length);

  const cipher = rc4Crypt(fullKey, strToUtf8Bytes(plainText));
  const payload = new Uint8Array(4 + cipher.length);
  payload.set(salt, 0);
  payload.set(cipher, 4);
  return `🔐:${bytesToBase64(payload)}`;
}

function e2eDecrypt(cipherText, password) {
  if (!cipherText || !cipherText.startsWith("🔐:")) return null;
  try {
    const payload = base64ToBytes(cipherText.slice(3));
    if (payload.length < 5) return null;
    const salt = payload.slice(0, 4);
    const cipher = payload.slice(4);
    const passBytes = strToUtf8Bytes(password);
    const fullKey = new Uint8Array(passBytes.length + 4);
    fullKey.set(passBytes, 0);
    fullKey.set(salt, passBytes.length);
    return utf8BytesToStr(rc4Crypt(fullKey, cipher));
  } catch (_) {
    return null;
  }
}

function getE2EKeys() {
  const raw = lux.storage.get("e2eKeys");
  return raw && typeof raw === "object" ? raw : {};
}

function setE2EKey(peerId, key) {
  const keys = getE2EKeys();
  if (key) keys[String(peerId)] = key;
  else delete keys[String(peerId)];
  lux.storage.set("e2eKeys", keys);
}

function encodeSteg(cover, secret) {
  const bytes = strToUtf8Bytes(secret);
  let zw = "\u200D";
  for (let i = 0; i < bytes.length; i++) {
    for (let bit = 7; bit >= 0; bit--) {
      zw += (bytes[i] >> bit) & 1 ? "\u200C" : "\u200B";
    }
  }
  zw += "\u200D";
  const chars = Array.from(cover);
  if (chars.length <= 1) return cover + zw;
  return chars[0] + zw + chars.slice(1).join("");
}

function decodeSteg(text) {
  const match = String(text || "").match(/\u200D([\u200B\u200C]+)\u200D/);
  if (!match) return null;
  const bits = match[1];
  const byteCount = Math.floor(bits.length / 8);
  if (byteCount === 0) return null;
  const bytes = new Uint8Array(byteCount);
  for (let i = 0; i < byteCount; i++) {
    let val = 0;
    for (let b = 0; b < 8; b++) {
      val = (val << 1) | (bits[i * 8 + b] === "\u200C" ? 1 : 0);
    }
    bytes[i] = val;
  }
  try {
    return utf8BytesToStr(bytes);
  } catch (_) {
    return null;
  }
}

function handleStegSend(peer, rawArgs, replyTo) {
  if (!peer) return;
  const arg = String(rawArgs || "");
  const sep = arg.indexOf("|");
  if (sep === -1) {
    lux.ui.toast("Формат: /steg обычный текст | скрытый текст");
    return;
  }
  const cover = arg.slice(0, sep).trim();
  const secret = arg.slice(sep + 1).trim();
  if (!cover || !secret) {
    lux.ui.toast("Укажи оба текста через |");
    return;
  }
  const packed = encodeSteg(cover, secret);
  const opts = { peer: peer.id, text: packed };
  if (replyTo) opts.replyTo = Number(replyTo);
  lux.messages.send(opts);
}

function getMutedSet() {
  const raw = lux.storage.get("mutedUsers");
  return new Set(Array.isArray(raw) ? raw.map(String) : []);
}

function saveMutedSet(set) {
  lux.storage.set("mutedUsers", [...set]);
}

function getAntiMuteMap() {
  const raw = lux.storage.get("antiMutePeers");
  if (!raw) return {};
  if (Array.isArray(raw)) {
    const migrated = {};
    for (const id of raw) migrated[String(id)] = "smart";
    lux.storage.set("antiMutePeers", migrated);
    return migrated;
  }
  return typeof raw === "object" ? raw : {};
}

function setAntiMuteMode(peerId, mode) {
  const map = getAntiMuteMap();
  if (mode) map[String(peerId)] = mode;
  else delete map[String(peerId)];
  lux.storage.set("antiMutePeers", map);
}

function mutateInvisible(text) {
  const zw = ["\u200B", "\u200C", "\u200D"];
  const chars = Array.from(String(text));
  if (chars.length === 0) return "\u200C";
  const out = chars
    .map((ch, idx) => {
      if (idx > 0 && idx % 2 === 1) {
        return ch + zw[Math.floor(Math.random() * zw.length)];
      }
      return ch;
    })
    .join("");
  const tail = zw[Math.floor(Math.random() * zw.length)] + zw[Math.floor(Math.random() * zw.length)];
  return out + tail;
}

function makeMsgTrackKey(peerId, msgId) {
  const pStr = String(peerId);
  if (pStr.startsWith("-100")) {
    return `ch:${pStr.slice(4)}:${msgId}`;
  }
  return `dm:${msgId}`;
}

async function sendWithEntitySwitch(peer, text, replyTo = null, forceEntity = true) {
  const resolved = await resolveInputPeer(peer);
  const msgText = forceEntity ? `${text}\u200B` : text;
  const params = {
    peer: resolved.inputPeer,
    message: msgText,
    random_id: Math.floor(Math.random() * 2147483647) + 1
  };
  if (forceEntity) {
    params.entities = [
      { _: "messageEntityBold", offset: text.length, length: 1 }
    ];
  }
  if (replyTo) {
    params.reply_to = { _: "inputReplyToMessage", reply_to_msg_id: Number(replyTo) };
  }

  const res = await safeApiCall("messages.sendMessage", params);
  let msgId = extractSentMsgId(res);

  if (!msgId) {
    await sleep(150);
    const recent = await lux.messages.history(peer.id, { limit: 5 });
    const mine = recent.find((m) => m.out && m.text && m.text.startsWith(text));
    if (mine) msgId = Number(mine.id);
  }

  return { msgId, inputPeer: resolved.inputPeer };
}

async function sendScheduledBypass(peer, text, replyTo = null) {
  const resolved = await resolveInputPeer(peer);
  const scheduleDate = Math.floor(Date.now() / 1000) + 10;
  const params = {
    peer: resolved.inputPeer,
    message: mutateInvisible(text),
    schedule_date: scheduleDate,
    random_id: Math.floor(Math.random() * 2147483647) + 1
  };
  if (replyTo) {
    params.reply_to = { _: "inputReplyToMessage", reply_to_msg_id: Number(replyTo) };
  }
  await safeApiCall("messages.sendMessage", params);
  lux.ui.toast("Anti-Mute [sched]: выброс сервером через 10с");
}

async function sendViaSurvivingEdit(peerId, inputPeer, text, appendMode = false) {
  try {
    const recent = await lux.messages.history(peerId, { limit: 45 });
    const survivor = recent.find(
      (m) => m && m.out && typeof m.text === "string" && m.text.trim().length > 0
    );
    if (survivor) {
      const nextText = appendMode
        ? `${survivor.text}\n${text}`.slice(-4000)
        : text;
      await safeApiCall("messages.editMessage", {
        peer: inputPeer,
        id: Number(survivor.id),
        message: nextText
      });
      return Number(survivor.id);
    }
  } catch (_) {}
  return null;
}

async function fireAntiMuteBurst(entry, burstCount = 10) {
  lux.ui.toast(`Anti-Mute: снос обнаружен — пробиваю (${burstCount}x)...`);
  for (let i = 0; i < burstCount; i++) {
    try {
      const params = {
        peer: entry.inputPeer,
        message: mutateInvisible(entry.text),
        silent: i > 0,
        random_id: Math.floor(Math.random() * 2147483647) + 1
      };
      if (entry.replyTo) {
        params.reply_to = { _: "inputReplyToMessage", reply_to_msg_id: Number(entry.replyTo) };
      }
      await lux.api.call("messages.sendMessage", params);
      if (i + 1 < burstCount) await sleep(95);
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      if (/FLOOD_WAIT/i.test(msg)) break;
    }
  }
}

function triggerAntiMuteRecovery(trackKey, entry) {
  if (!entry || entry.recovering) return;
  if (entry.retries >= 2 || Date.now() - entry.ts > 45000) {
    sentMessageCache.delete(trackKey);
    return;
  }

  entry.recovering = true;
  const attempt = entry.retries + 1;
  sentMessageCache.delete(trackKey);

  setTimeout(async () => {
    try {
      if (entry.mode === "burst") {
        await fireAntiMuteBurst(entry, 12);
        return;
      }

      // 1-й шаг smart: пробуем перенести текст в любое старое выжившее сообщение (не триггерит onNewMessage у врага)
      if (attempt === 1) {
        const editedId = await sendViaSurvivingEdit(entry.peerId, entry.inputPeer, entry.text, false);
        if (editedId) {
          lux.ui.toast(`Anti-Mute: доставлено через edit в #${editedId}`);
          return;
        }

        // Если выживших сообщений в чате нет — кидаем отложку + залп, чтобы выбить FloodWait на удаление у врага
        try {
          await safeApiCall("messages.sendMessage", {
            peer: entry.inputPeer,
            message: mutateInvisible(entry.text),
            schedule_date: Math.floor(Date.now() / 1000) + 10,
            random_id: Math.floor(Math.random() * 2147483647) + 1
          });
        } catch (_) {}

        await fireAntiMuteBurst(entry, 10);
      }
    } catch (_) {}
  }, 180);
}

function registerTrackedMessage(peerId, inputPeer, msgId, text, replyTo, mode) {
  if (!peerId || !msgId || !text) return;
  const key = makeMsgTrackKey(peerId, msgId);
  if (sentMessageCache.has(key)) return;

  if (sentMessageCache.size > 300) {
    const oldestKey = sentMessageCache.keys().next().value;
    sentMessageCache.delete(oldestKey);
  }

  const entry = {
    peerId: String(peerId),
    inputPeer,
    text: String(text),
    replyTo: replyTo ? Number(replyTo) : null,
    mode,
    retries: 0,
    ts: Date.now(),
    recovering: false
  };
  sentMessageCache.set(key, entry);

  const earlyTs = earlyDeletedIds.get(key);
  if (earlyTs && Date.now() - earlyTs < 5000) {
    earlyDeletedIds.delete(key);
    triggerAntiMuteRecovery(key, entry);
  }
}

async function handleAntiMuteSend(peer, text, replyTo, mode) {
  if (mode === "sched") {
    await sendScheduledBypass(peer, text, replyTo);
    return;
  }

  if (mode === "edit" || mode === "append") {
    const resolved = await resolveInputPeer(peer);
    const editedId = await sendViaSurvivingEdit(peer.id, resolved.inputPeer, text, mode === "append");
    if (editedId) {
      lux.ui.toast(`Anti-Mute [${mode}]: обновлено #${editedId}`);
      return;
    }
    lux.ui.toast("Нет старого соо для edit — шлю через smart");
  }

  // Отправляем с невидимой entity (обход плагинов, слушающих только updateShortMessage)
  const { msgId, inputPeer } = await sendWithEntitySwitch(peer, text, replyTo, true);
  if (msgId) {
    registerTrackedMessage(peer.id, inputPeer, msgId, text, replyTo, mode);
  }
}

async function handleAntiMuteCommand(peer, rawArgs) {
  const parts = String(rawArgs || "").trim().split(/\s+/).filter(Boolean);
  const map = getAntiMuteMap();

  if (parts[0] && parts[0].toLowerCase() === "list") {
    const entries = Object.entries(map);
    await lux.ui.alert({
      title: "Anti-Mute Active Chats",
      text: entries.length
        ? entries.map(([id, mode]) => `${id} [${mode}]`).join("\n")
        : "Список пуст"
    });
    return;
  }

  let targetId = peer ? String(peer.id) : "";
  let explicitMode = null;
  const validModes = new Set(["off", "smart", "edit", "append", "sched", "burst", "on"]);

  for (const p of parts) {
    const low = p.toLowerCase();
    if (validModes.has(low)) {
      explicitMode = low === "on" ? "smart" : low;
    } else if (/^-?\d+$/.test(p)) {
      targetId = p;
    }
  }

  if (!targetId) {
    lux.ui.toast("Формат: /antimute [smart|edit|append|sched|burst|off|list]");
    return;
  }

  const currentMode = map[targetId];

  if (explicitMode === "off") {
    setAntiMuteMode(targetId, null);
    lux.ui.toast(`Антимут выключен: ${targetId}`);
    return;
  }

  if (explicitMode) {
    setAntiMuteMode(targetId, explicitMode);
    lux.ui.toast(`Антимут [${explicitMode}] включён: ${targetId}`);
    return;
  }

  if (currentMode) {
    setAntiMuteMode(targetId, null);
    lux.ui.toast(`Антимут выключен: ${targetId}`);
  } else {
    setAntiMuteMode(targetId, "smart");
    lux.ui.toast(`Антимут [smart] включён: ${targetId}`);
  }
}

async function runBatchForwardSpam(peer, resolved, count, text, antiMuteMode) {
  const me = lux.account.me();
  const packSize = Math.min(10, count);
  const seedIds = [];

  for (let i = 0; i < packSize; i++) {
    if (activeSpam.abort) break;
    const payload = antiMuteMode ? mutateInvisible(text) : text;
    const res = await safeApiCall("messages.sendMessage", {
      peer: { _: "inputPeerSelf" },
      message: payload,
      random_id: Math.floor(Math.random() * 2147483647) + 1
    });
    const id = extractSentMsgId(res);
    if (id) seedIds.push(id);
    await sleep(180);
  }

  if (seedIds.length === 0 && !activeSpam.abort) {
    const recent = await lux.messages.history(me.id, { limit: packSize });
    for (const m of recent) {
      if (m && m.out) seedIds.push(Number(m.id));
    }
  }

  if (seedIds.length === 0) {
    throw new Error("Не удалось создать заготовки в Избранном");
  }

  let sentCount = 0;
  try {
    while (sentCount < count && !activeSpam.abort) {
      const take = Math.min(seedIds.length, count - sentCount);
      const chunkIds = seedIds.slice(0, take);
      const randomIds = chunkIds.map(() => Math.floor(Math.random() * 2147483647) + 1);

      try {
        await lux.api.call("messages.forwardMessages", {
          from_peer: { _: "inputPeerSelf" },
          to_peer: resolved.inputPeer,
          id: chunkIds,
          random_id: randomIds
        });
        sentCount += take;
      } catch (e) {
        const msg = String(e && e.message ? e.message : e);
        const flood = msg.match(/FLOOD_WAIT_(\d+)/i);
        if (flood) {
          const waitSec = parseInt(flood[1], 10);
          if (waitSec <= 120 && !activeSpam.abort) {
            lux.ui.toast(`FloodWait ${waitSec}с, жду...`);
            await sleep((waitSec + 1) * 1000);
            continue;
          }
        }
        throw e;
      }

      if (sentCount < count && !activeSpam.abort) {
        await sleep(1200 + Math.floor(Math.random() * 300));
      }
    }
  } finally {
    try {
      await lux.api.call("messages.deleteMessages", { id: seedIds, revoke: true });
    } catch (_) {}
  }

  return sentCount;
}

async function handleSpamCommand(peer, rawArgs, replyTo = null) {
  if (!peer) return;
  let raw = String(rawArgs || "").trim();

  if (raw.toLowerCase() === "stop") {
    if (activeSpam.running) {
      activeSpam.abort = true;
      lux.ui.toast("Останавливаю спам...");
    } else {
      lux.ui.toast("Спам не запущен");
    }
    return;
  }

  if (activeSpam.running) {
    lux.ui.toast("Спам уже идёт. Остановка: /spam stop");
    return;
  }

  let batchMode = false;
  if (/^batch\s+/i.test(raw)) {
    batchMode = true;
    raw = raw.replace(/^batch\s+/i, "").trim();
  }

  let count = 0;
  let delayMs = peer.type === "user" ? 900 : 1300;
  let text = "";

  const fullMatch = raw.match(/^(\d+)\s+(\d+)\s+([\s\S]+)$/);
  const shortMatch = raw.match(/^(\d+)\s+([\s\S]+)$/);

  if (fullMatch && !batchMode) {
    count = Math.min(300, Math.max(1, parseInt(fullMatch[1], 10)));
    delayMs = Math.max(100, parseInt(fullMatch[2], 10));
    text = fullMatch[3].trim();
  } else if (shortMatch) {
    count = Math.min(300, Math.max(1, parseInt(shortMatch[1], 10)));
    text = shortMatch[2].trim();
  } else {
    lux.ui.toast("Формат: /spam [batch] <кол-во> [мс] <текст> | /spam stop");
    return;
  }

  if (!text) return;

  activeSpam.running = true;
  activeSpam.abort = false;

  let sentCount = 0;
  try {
    const resolved = await resolveInputPeer(peer);
    const antiMuteMode = getAntiMuteMap()[String(peer.id)];

    if (batchMode) {
      try {
        lux.ui.toast(`Batch-спам: ${count} соо...`);
        sentCount = await runBatchForwardSpam(peer, resolved, count, text, antiMuteMode);
        lux.ui.toast(activeSpam.abort ? `Остановлено (${sentCount}/${count})` : `Готово: ${sentCount} соо`);
        return;
      } catch (_) {
        if (activeSpam.abort) return;
      }
    }

    lux.ui.toast(`Спам: ${count} соо (${delayMs} мс). Стоп: /spam stop`);

    for (let i = sentCount; i < count; i++) {
      if (activeSpam.abort) break;

      const payload = antiMuteMode ? mutateInvisible(text) : text;
      const params = {
        peer: resolved.inputPeer,
        message: payload,
        silent: true,
        random_id: Math.floor(Math.random() * 2147483647) + 1
      };
      if (replyTo) {
        params.reply_to = { _: "inputReplyToMessage", reply_to_msg_id: Number(replyTo) };
      }

      try {
        await lux.api.call("messages.sendMessage", params);
        sentCount++;
      } catch (e) {
        const msg = String(e && e.message ? e.message : e);
        const flood = msg.match(/FLOOD_WAIT_(\d+)/i);
        if (flood) {
          const waitSec = parseInt(flood[1], 10);
          if (waitSec <= 120 && !activeSpam.abort) {
            delayMs = Math.min(4000, Math.round(delayMs * 1.35) + 250);
            lux.ui.toast(`FloodWait ${waitSec}с → жду, шаг ${delayMs} мс`);
            await sleep((waitSec + 1) * 1000);
            i--;
            continue;
          }
        }
        throw e;
      }

      if (i + 1 < count && !activeSpam.abort) {
        await sleep(delayMs);
      }
    }

    lux.ui.toast(activeSpam.abort ? `Спам остановлен (${sentCount}/${count})` : `Готово: ${sentCount} соо`);
  } catch (e) {
    lux.ui.toast(`Ошибка /spam (${sentCount}/${count}): ${e && e.message ? e.message : e}`);
  } finally {
    activeSpam.running = false;
    activeSpam.abort = false;
  }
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
    const res = await safeApiCall("contacts.resolveUsername", { username: cleanUsername });
    const u = (res.users || [])[0];
    if (u) return { _: "inputUser", user_id: u.id, access_hash: u.access_hash || 0 };
  }

  const targetId = /^\d+$/.test(raw) ? raw : null;
  if (!targetId) throw new Error("Ответь на сообщение юзера или укажи @username / ID");

  try {
    const chatInfo = lux.chats.get(targetId);
    if (chatInfo && chatInfo.username) {
      const res = await safeApiCall("contacts.resolveUsername", { username: chatInfo.username });
      const u = (res.users || []).find((x) => String(x.id) === targetId);
      if (u) return { _: "inputUser", user_id: u.id, access_hash: u.access_hash || 0 };
    }
  } catch (_) {}

  try {
    const contacts = await safeApiCall("contacts.getContacts", { hash: 0 });
    const u = (contacts.users || []).find((x) => String(x.id) === targetId);
    if (u && u.access_hash) return { _: "inputUser", user_id: u.id, access_hash: u.access_hash };
  } catch (_) {}

  if (contextPeer && (contextPeer.type === "channel" || contextPeer.type === "chat")) {
    try {
      const resolved = await resolveInputPeer(contextPeer);
      if (contextPeer.type === "channel") {
        const part = await safeApiCall("channels.getParticipant", {
          channel: resolved.inputChannel,
          participant: { _: "inputPeerUser", user_id: Number(targetId), access_hash: 0 }
        });
        const u = (part.users || []).find((x) => String(x.id) === targetId);
        if (u) return { _: "inputUser", user_id: u.id, access_hash: u.access_hash || 0 };
      } else {
        const full = await safeApiCall("messages.getFullChat", { chat_id: resolved.chatId });
        const u = (full.users || []).find((x) => String(x.id) === targetId);
        if (u) return { _: "inputUser", user_id: u.id, access_hash: u.access_hash || 0 };
      }
    } catch (_) {}
  }

  for (const folderId of [0, 1]) {
    const res = await safeApiCall("messages.getDialogs", {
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

async function resolveInputChannelByTarget(target) {
  const raw = String(target || "").trim();
  const cleanUsername = raw.replace(/^@/, "");

  if (cleanUsername && !/^-?\d+$/.test(cleanUsername)) {
    const res = await safeApiCall("contacts.resolveUsername", { username: cleanUsername });
    const ch = (res.chats || []).find((c) => c.access_hash);
    if (ch) {
      return {
        inputChannel: { _: "inputChannel", channel_id: ch.id, access_hash: ch.access_hash },
        inputPeer: { _: "inputPeerChannel", channel_id: ch.id, access_hash: ch.access_hash }
      };
    }
  }

  const channelIdStr = raw.replace(/^-(?:100)?/, "");
  for (const folderId of [0, 1]) {
    let offsetDate = 0;
    let offsetId = 0;
    let offsetPeer = { _: "inputPeerEmpty" };

    for (let page = 0; page < 15; page++) {
      const res = await safeApiCall("messages.getDialogs", {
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
      await sleep(200);
    }
  }

  throw new Error(`Канал не найден или нет access_hash: ${raw}`);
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
    const chatInfo = lux.chats.get(peer.id);
    if (chatInfo && chatInfo.username) {
      try {
        return await resolveInputChannelByTarget(chatInfo.username);
      } catch (_) {}
    }
    return await resolveInputChannelByTarget(idStr);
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

function registerParsedUser(map, stats, u, sourceTag, myId) {
  if (!u || !u.id) return;
  const uid = String(u.id);
  if (u.deleted) {
    stats.deleted.add(uid);
    return;
  }
  if (u.bot) {
    stats.bots.add(uid);
    return;
  }
  if (uid === String(myId)) return;

  const existing = map.get(uid);
  const fullName = [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || "Без имени";

  if (!existing) {
    map.set(uid, {
      id: u.id,
      access_hash: u.access_hash || 0,
      isMin: Boolean(u.min),
      username: u.username || "",
      name: fullName,
      premium: Boolean(u.premium),
      status: u.status ? u.status._ : "",
      sources: new Set([sourceTag])
    });
  } else {
    existing.sources.add(sourceTag);
    if (u.access_hash && (existing.isMin || !existing.access_hash)) {
      existing.access_hash = u.access_hash;
      existing.isMin = Boolean(u.min);
    }
    if (!existing.username && u.username) existing.username = u.username;
    if (existing.name === "Без имени" && fullName !== "Без имени") existing.name = fullName;
    if (u.premium) existing.premium = true;
    if (u.status && u.status._) existing.status = u.status._;
  }
}

async function parseHiddenMembers(peer, msgLimit = 1500, opts = {}) {
  const silent = Boolean(opts.silent);
  if (!peer || (peer.type !== "channel" && peer.type !== "chat")) {
    throw new Error("Парсер работает в группах, супергруппах и каналах с комментариями");
  }
  if (activeParse.running) {
    throw new Error("Парсер уже работает. Для остановки введи /parse stop");
  }

  activeParse.running = true;
  activeParse.abort = false;

  const me = lux.account.me();
  const usersMap = new Map();
  const stats = {
    bots: new Set(),
    deleted: new Set(),
    scannedMsgs: 0,
    reactMsgsChecked: 0,
    pollsChecked: 0,
    linkedSwitched: false,
    participantsCount: null,
    isHidden: false
  };

  try {
    const resolved = await resolveInputPeer(peer);
    let targetPeer = resolved.inputPeer;
    let targetChannel = resolved.inputChannel || null;

    if (peer.type === "channel" && targetChannel) {
      try {
        const fullRes = await safeApiCall("channels.getFullChannel", { channel: targetChannel });
        const fullChat = fullRes.full_chat || {};
        const chats = fullRes.chats || [];
        const currentChat = chats.find((c) => String(c.id) === String(targetChannel.channel_id));
        const isBroadcast = Boolean(currentChat && currentChat.broadcast && !currentChat.megagroup);

        stats.participantsCount = typeof fullChat.participants_count === "number" ? fullChat.participants_count : null;
        stats.isHidden = Boolean(fullChat.participants_hidden);

        if (isBroadcast && fullChat.linked_chat_id) {
          const linked = chats.find((c) => String(c.id) === String(fullChat.linked_chat_id) && c.access_hash);
          if (linked) {
            targetChannel = { _: "inputChannel", channel_id: linked.id, access_hash: linked.access_hash };
            targetPeer = { _: "inputPeerChannel", channel_id: linked.id, access_hash: linked.access_hash };
            stats.linkedSwitched = true;
            if (!silent) lux.ui.toast("Канал: переключился на чат комментариев");
          }
        }

        if (fullChat.call && fullChat.call.id && !activeParse.abort) {
          try {
            let callOffset = "";
            for (let p = 0; p < 10 && !activeParse.abort; p++) {
              const callRes = await safeApiCall("phone.getGroupParticipants", {
                call: {
                  _: "inputGroupCall",
                  id: fullChat.call.id,
                  access_hash: fullChat.call.access_hash || 0
                },
                ids: [],
                sources: [],
                offset: callOffset,
                limit: 100
              });
              for (const u of (callRes.users || [])) {
                registerParsedUser(usersMap, stats, u, "call", me.id);
              }
              if (!callRes.next_offset || callRes.next_offset === callOffset) break;
              callOffset = callRes.next_offset;
              await sleep(220);
            }
          } catch (_) {}
        }
      } catch (_) {}

      try {
        let offset = 0;
        for (let p = 0; p < 5 && !activeParse.abort; p++) {
          const admRes = await safeApiCall("channels.getParticipants", {
            channel: targetChannel,
            filter: { _: "channelParticipantsAdmins" },
            offset,
            limit: 100,
            hash: 0
          });
          const list = admRes.users || [];
          for (const u of list) registerParsedUser(usersMap, stats, u, "admin", me.id);
          if (list.length < 100) break;
          offset += list.length;
          await sleep(200);
        }
      } catch (_) {}
    } else if (peer.type === "chat") {
      try {
        const full = await safeApiCall("messages.getFullChat", { chat_id: resolved.chatId });
        for (const u of (full.users || [])) registerParsedUser(usersMap, stats, u, "list", me.id);
      } catch (_) {}
    }

    if (!silent) {
      lux.ui.toast(`Парсинг истории (до ${msgLimit} соо)... Стоп: /parse stop`);
    }

    const reactQueue = [];
    const pollQueue = [];
    let offsetId = 0;
    const maxPages = Math.ceil(msgLimit / 100);

    for (let page = 0; page < maxPages && !activeParse.abort; page++) {
      const histRes = await safeApiCall("messages.getHistory", {
        peer: targetPeer,
        offset_id: offsetId,
        offset_date: 0,
        add_offset: 0,
        limit: 100,
        max_id: 0,
        min_id: 0,
        hash: 0
      });

      const msgs = histRes.messages || [];
      const pageUsers = histRes.users || [];
      const pageUsersById = new Map(pageUsers.map((u) => [String(u.id), u]));

      for (const u of pageUsers) {
        registerParsedUser(usersMap, stats, u, "hist", me.id);
      }

      for (const m of msgs) {
        if (!m || !m.id) continue;

        if (m.from_id && m.from_id._ === "peerUser" && m.from_id.user_id) {
          const u = pageUsersById.get(String(m.from_id.user_id));
          if (u) registerParsedUser(usersMap, stats, u, "msg", me.id);
        }

        if (m.reactions) {
          const recent = m.reactions.recent_reactions || [];
          for (const rr of recent) {
            if (rr && rr.peer_id && rr.peer_id._ === "peerUser" && rr.peer_id.user_id) {
              const u = pageUsersById.get(String(rr.peer_id.user_id));
              if (u) registerParsedUser(usersMap, stats, u, "react", me.id);
            }
          }
          if (m.reactions.can_see_list) {
            const totalReacts = (m.reactions.results || []).reduce((acc, r) => acc + (Number(r.count) || 0), 0);
            if (totalReacts > recent.length) {
              reactQueue.push({ id: m.id, total: totalReacts });
            }
          }
        }

        if (m.media && m.media._ === "messageMediaPoll" && m.media.poll && m.media.poll.public_voters) {
          pollQueue.push(m.id);
        }
      }

      stats.scannedMsgs += msgs.length;
      if (msgs.length < 100) break;
      offsetId = msgs[msgs.length - 1].id;

      if (!silent && stats.scannedMsgs % 500 === 0) {
        lux.ui.toast(`История: ${stats.scannedMsgs}/${msgLimit} | Найдено: ${usersMap.size}`);
      }
      await sleep(220);
    }

    if (reactQueue.length > 0 && !activeParse.abort) {
      reactQueue.sort((a, b) => b.total - a.total);
      const topReacts = reactQueue.slice(0, 60);
      if (!silent) {
        lux.ui.toast(`Реакции: проверяю ${topReacts.length} сообщений...`);
      }

      for (const item of topReacts) {
        if (activeParse.abort) break;
        try {
          let rOffset = "";
          for (let p = 0; p < 3 && !activeParse.abort; p++) {
            const params = { peer: targetPeer, id: item.id, limit: 100 };
            if (rOffset) params.offset = rOffset;
            const rRes = await safeApiCall("messages.getMessageReactionsList", params);
            for (const u of (rRes.users || [])) {
              registerParsedUser(usersMap, stats, u, "react", me.id);
            }
            if (!rRes.next_offset || rRes.next_offset === rOffset) break;
            rOffset = rRes.next_offset;
            await sleep(230);
          }
          stats.reactMsgsChecked++;
          await sleep(180);
        } catch (e) {
          if (String(e && e.message ? e.message : e).includes("BROADCAST_FORBIDDEN")) break;
        }
      }
    }

    if (pollQueue.length > 0 && !activeParse.abort) {
      const topPolls = pollQueue.slice(0, 25);
      if (!silent) {
        lux.ui.toast(`Опросы: проверяю ${topPolls.length} шт...`);
      }

      for (const pollMsgId of topPolls) {
        if (activeParse.abort) break;
        try {
          let pOffset = "";
          for (let p = 0; p < 5 && !activeParse.abort; p++) {
            const params = { peer: targetPeer, id: pollMsgId, limit: 100 };
            if (pOffset) params.offset = pOffset;
            const pRes = await safeApiCall("messages.getPollVotes", params);
            for (const u of (pRes.users || [])) {
              registerParsedUser(usersMap, stats, u, "poll", me.id);
            }
            if (!pRes.next_offset || pRes.next_offset === pOffset) break;
            pOffset = pRes.next_offset;
            await sleep(230);
          }
          stats.pollsChecked++;
          await sleep(180);
        } catch (e) {
          if (String(e && e.message ? e.message : e).includes("BROADCAST_FORBIDDEN")) break;
        }
      }
    }

    const list = [...usersMap.values()].sort((a, b) => {
      const aAdm = a.sources.has("admin") ? 1 : 0;
      const bAdm = b.sources.has("admin") ? 1 : 0;
      if (aAdm !== bAdm) return bAdm - aAdm;
      const aU = a.username ? 1 : 0;
      const bU = b.username ? 1 : 0;
      if (aU !== bU) return bU - aU;
      return a.name.localeCompare(b.name);
    });

    parsedRosters.set(String(peer.id), list);
    return { users: list, stats, aborted: activeParse.abort };
  } finally {
    activeParse.running = false;
    activeParse.abort = false;
  }
}

async function handleParseCommand(peer, rawArgs) {
  const arg = String(rawArgs || "").trim().toLowerCase();
  if (arg === "stop") {
    if (activeParse.running) {
      activeParse.abort = true;
      lux.ui.toast("Останавливаю парсер, собираю отчёт...");
    } else {
      lux.ui.toast("Парсер сейчас не запущен");
    }
    return;
  }

  try {
    const parsedLimit = parseInt(arg, 10);
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(20000, Math.max(100, parsedLimit))
      : 1500;

    const { users, stats, aborted } = await parseHiddenMembers(peer, limit, { silent: false });

    const withUsername = users.filter((u) => u.username);
    const premiumCount = users.filter((u) => u.premium).length;
    const bySource = {
      admin: users.filter((u) => u.sources.has("admin")).length,
      msg: users.filter((u) => u.sources.has("msg")).length,
      react: users.filter((u) => u.sources.has("react")).length,
      poll: users.filter((u) => u.sources.has("poll")).length,
      call: users.filter((u) => u.sources.has("call")).length
    };

    const header =
      `Чат: ${peer.title || peer.id}${stats.linkedSwitched ? " (чат комментов)" : ""}\n` +
      `Статус: ${aborted ? "остановлен вручную" : "завершён"} | Скрытые участники: ${stats.isHidden ? "да" : "нет"}\n` +
      `Пройдено сообщений: ${stats.scannedMsgs} | Реакций: ${stats.reactMsgsChecked} | Опросов: ${stats.pollsChecked}\n` +
      `Найдено живых: ${users.length}${stats.participantsCount ? ` (из ~${stats.participantsCount})` : ""}\n` +
      `С @username: ${withUsername.length} | Premium: ${premiumCount} | Отсеяно ботов/удалённых: ${stats.bots.size}/${stats.deleted.size}\n` +
      `Источники → msg: ${bySource.msg}, react: ${bySource.react}, poll: ${bySource.poll}, call: ${bySource.call}, admin: ${bySource.admin}\n` +
      `Кеш сохранён — теперь можно тегнуть через /allh\n` +
      `────────────────────────\n`;

    const fullLines = users.map((u) => {
      const tag = u.username ? `@${u.username}` : "—";
      const prem = u.premium ? " ★" : "";
      const src = [...u.sources].join(",");
      return `${u.id} | ${tag} | ${u.name}${prem} [${src}]`;
    });

    const preview = fullLines.slice(0, 120).join("\n") + (fullLines.length > 120 ? `\n... ещё ${fullLines.length - 120} (жми кнопки копирования ниже)` : "");
    const usernamesText = withUsername.map((u) => `@${u.username}`).join("\n") || "Нет юзернеймов";
    const idsText = users.map((u) => String(u.id)).join("\n") || "Пусто";
    const csvText = "id,username,name,premium,sources\n" + users.map((u) => {
      const safeName = String(u.name).replace(/"/g, '""');
      return `${u.id},${u.username},"${safeName}",${u.premium ? 1 : 0},"${[...u.sources].join("|")}"`;
    }).join("\n");

    if (typeof lux.ui.showResult === "function") {
      await lux.ui.showResult({
        title: `Parser: ${users.length} users`,
        text: header + preview,
        copies: [
          { title: `@usernames (${withUsername.length})`, text: usernamesText },
          { title: `IDs (${users.length})`, text: idsText },
          { title: "Full Dump", text: header + fullLines.join("\n") },
          { title: "CSV", text: csvText }
        ]
      });
    } else {
      await lux.ui.alert({ title: `Parser: ${users.length} users`, text: header + preview });
    }
  } catch (e) {
    lux.ui.toast(`Ошибка /parse: ${e && e.message ? e.message : e}`);
  }
}

async function downloadAndReuploadAvatar(targetInputPeer, photoId) {
  if (!photoId) return null;
  try {
    const fileRes = await safeApiCall("upload.getFile", {
      location: {
        _: "inputPeerPhotoFileLocation",
        big: true,
        peer: targetInputPeer,
        photo_id: photoId
      },
      offset: 0,
      limit: 1048576
    });
    if (!fileRes || !fileRes.bytes) return null;

    const fileId = Math.floor(Math.random() * 900000000) + 100000000;
    await safeApiCall("upload.saveFilePart", {
      file_id: fileId,
      file_part: 0,
      bytes: fileRes.bytes
    });

    return {
      _: "inputFile",
      id: fileId,
      parts: 1,
      name: "avatar.jpg",
      md5_checksum: ""
    };
  } catch (_) {
    return null;
  }
}

async function handleCloneProfile(peer, rawArgs, replyTo) {
  try {
    let target = (rawArgs || "").trim();
    if (!target && replyTo && peer) {
      const replied = await lux.messages.get(peer.id, replyTo);
      if (replied && replied.from) target = String(replied.from.id);
    }
    if (!target && peer && peer.type === "user") target = String(peer.id);

    const inputUser = await resolveInputUser(target, peer);
    const res = await safeApiCall("users.getFullUser", { id: inputUser });
    const u = (res.users || [])[0];
    const full = res.full_user || {};
    if (!u) throw new Error("Пользователь не найден");

    if (!lux.storage.get("profileBackup")) {
      const meRes = await safeApiCall("users.getFullUser", { id: { _: "inputUserSelf" } });
      const meUser = (meRes.users || [])[0] || {};
      const meFull = meRes.full_user || {};
      lux.storage.set("profileBackup", {
        first_name: meUser.first_name || "User",
        last_name: meUser.last_name || "",
        about: meFull.about || ""
      });
    }

    const firstName = u.first_name || "Deleted";
    const lastName = u.last_name || "";
    const about = (full.about || "").slice(0, 70);

    await safeApiCall("account.updateProfile", {
      first_name: firstName,
      last_name: lastName,
      about
    });

    let photoStatus = "без аватарки";
    if (u.photo && u.photo.photo_id) {
      const targetPeer = {
        _: "inputPeerUser",
        user_id: u.id,
        access_hash: u.access_hash || inputUser.access_hash || 0
      };
      const uploaded = await downloadAndReuploadAvatar(targetPeer, u.photo.photo_id);
      if (uploaded) {
        await safeApiCall("photos.uploadProfilePhoto", { file: uploaded });
        photoStatus = "с аватаркой";
      } else {
        photoStatus = "аватар на другом DC (пропущен)";
      }
    }

    lux.ui.toast(`Профиль клонирован (${photoStatus}). Откат: /restore`);
  } catch (e) {
    lux.ui.toast(`Ошибка /clone: ${e && e.message ? e.message : e}`);
  }
}

async function handleRestoreProfile() {
  try {
    const backup = lux.storage.get("profileBackup");
    if (!backup) {
      lux.ui.toast("Бэкап профиля не найден");
      return;
    }
    await safeApiCall("account.updateProfile", {
      first_name: backup.first_name || "User",
      last_name: backup.last_name || "",
      about: backup.about || ""
    });
    try {
      const photos = await safeApiCall("photos.getUserPhotos", {
        user_id: { _: "inputUserSelf" },
        offset: 0,
        max_id: 0,
        limit: 1
      });
      const latest = (photos.photos || [])[0];
      if (latest) {
        await safeApiCall("photos.deletePhotos", {
          id: [{ _: "inputPhoto", id: latest.id, access_hash: latest.access_hash, file_reference: latest.file_reference }]
        });
      }
    } catch (_) {}

    lux.storage.delete("profileBackup");
    lux.ui.toast("Твой профиль восстановлен");
  } catch (e) {
    lux.ui.toast(`Ошибка /restore: ${e && e.message ? e.message : e}`);
  }
}

async function handleCloneToChannel(peer, rawArgs, replyTo) {
  try {
    const parts = String(rawArgs || "").trim().split(/\s+/).filter(Boolean);
    let channelTarget = null;
    let userTarget = null;

    if (parts.length >= 2) {
      channelTarget = parts[0];
      userTarget = parts[1];
    } else if (peer && peer.type === "channel") {
      channelTarget = String(peer.id);
      if (parts.length === 1) {
        userTarget = parts[0];
      } else if (replyTo) {
        const replied = await lux.messages.get(peer.id, replyTo);
        if (replied && replied.from) userTarget = String(replied.from.id);
      }
    }

    if (!channelTarget || !userTarget) {
      lux.ui.toast("В канале: /clonech @юзер (или реплаем) | Вне: /clonech @канал @юзер");
      return;
    }

    const resolvedChannel = await resolveInputChannelByTarget(channelTarget);
    const inputUser = await resolveInputUser(userTarget, peer);
    const res = await safeApiCall("users.getFullUser", { id: inputUser });
    const u = (res.users || [])[0];
    const full = res.full_user || {};
    if (!u) throw new Error("Целевой пользователь не найден");

    const fullName = [u.first_name, u.last_name].filter(Boolean).join(" ") || "Channel";
    const about = (full.about || "").slice(0, 255);

    await safeApiCall("channels.editTitle", {
      channel: resolvedChannel.inputChannel,
      title: fullName
    });

    await safeApiCall("messages.editChatAbout", {
      peer: resolvedChannel.inputPeer,
      about
    });

    let photoStatus = "без фото";
    if (u.photo && u.photo.photo_id) {
      const targetPeer = {
        _: "inputPeerUser",
        user_id: u.id,
        access_hash: u.access_hash || inputUser.access_hash || 0
      };
      const uploaded = await downloadAndReuploadAvatar(targetPeer, u.photo.photo_id);
      if (uploaded) {
        await safeApiCall("channels.editPhoto", {
          channel: resolvedChannel.inputChannel,
          photo: { _: "inputChatUploadedPhoto", file: uploaded }
        });
        photoStatus = "с аватаркой";
      } else {
        photoStatus = "фото на другом DC (пропущено)";
      }
    }

    lux.ui.toast(`Канал обновлён под «${fullName}» (${photoStatus})`);
  } catch (e) {
    lux.ui.toast(`Ошибка /clonech: ${e && e.message ? e.message : e}`);
  }
}

function extractSentMsgId(res) {
  if (!res) return null;
  if (typeof res === "number" || typeof res === "string") {
    const n = Number(res);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  if (res.id) return Number(res.id);
  if (res.msg_id) return Number(res.msg_id);
  if (res.message && res.message.id) return Number(res.message.id);
  if (Array.isArray(res.updates)) {
    for (const u of res.updates) {
      if (!u) continue;
      if (u.message && u.message.id) return Number(u.message.id);
      if (u.id) return Number(u.id);
      if (u.msg_id) return Number(u.msg_id);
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
    lux.ui.toast(`Ошибка /temp: ${e && e.message ? e.message : e}`);
  }
}

async function showWhoisDialog(inputUser) {
  const res = await safeApiCall("users.getFullUser", { id: inputUser });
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
      if (replied && replied.from) target = String(replied.from.id);
      else if (peer.type === "user") target = String(peer.id);
    }
    if (!target && peer && peer.type === "user") target = String(peer.id);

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
    let hiddenFallback = false;
    while (true) {
      try {
        const res = await safeApiCall("channels.getParticipants", {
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
      } catch (e) {
        if (offset === 0) {
          hiddenFallback = true;
          break;
        }
        break;
      }
    }

    if (hiddenFallback || map.size <= 3) {
      const cached = parsedRosters.get(String(peer.id));
      if (cached && cached.length > map.size) {
        return cached;
      }
      if (hiddenFallback) {
        lux.ui.toast("Участники скрыты — запускаю быстрый парсер...");
        const { users } = await parseHiddenMembers(peer, 1000, { silent: true });
        return users;
      }
    }
  } else if (peer.type === "chat") {
    const res = await safeApiCall("messages.getFullChat", { chat_id: resolved.chatId });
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
    if (myMsgIds.length > remaining) myMsgIds = myMsgIds.slice(0, remaining);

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

  if (trimmed === "/clone" || trimmed.startsWith("/clone ")) {
    handleCloneProfile(peer, trimmed.slice(6).trim(), replyTo);
    return false;
  }

  if (trimmed === "/clonech" || trimmed.startsWith("/clonech ")) {
    handleCloneToChannel(peer, trimmed.slice(8).trim(), replyTo);
    return false;
  }

  if (trimmed === "/restore") {
    handleRestoreProfile();
    return false;
  }

  if (trimmed === "/steg" || trimmed.startsWith("/steg ")) {
    handleStegSend(peer, trimmed.slice(5), replyTo);
    return false;
  }

  if (trimmed === "/antimute" || trimmed.startsWith("/antimute ")) {
    handleAntiMuteCommand(peer, trimmed.slice(9).trim());
    return false;
  }

  if (trimmed === "/spam" || trimmed.startsWith("/spam ")) {
    handleSpamCommand(peer, trimmed.slice(5).trim(), replyTo);
    return false;
  }

  if (peer && !trimmed.startsWith("/") && !trimmed.startsWith("🔐:")) {
    const keys = getE2EKeys();
    const pass = keys[String(peer.id)];
    const antiMuteMode = getAntiMuteMap()[String(peer.id)];

    if (pass) {
      const cipher = e2eEncrypt(text, pass);
      const opts = { peer: peer.id, text: cipher };
      if (replyTo) opts.replyTo = Number(replyTo);
      lux.messages.send(opts);
      return false;
    }

    if (antiMuteMode) {
      handleAntiMuteSend(peer, text, replyTo, antiMuteMode).catch((e) => {
        lux.ui.toast(`Ошибка Anti-Mute: ${e && e.message ? e.message : e}`);
      });
      return false;
    }
  }
});

lux.on("update", ({ update }) => {
  if (!update) return;

  if (update._ === "updateReadHistoryOutbox") {
    const p = update.peer;
    if (p && p._ === "peerUser" && p.user_id) {
      markOutboxReadUpTo(String(p.user_id), update.max_id);
    }
    return;
  }

  if (update._ === "updateDeleteChannelMessages" || update._ === "updateDeleteMessages") {
    const ids = update.messages || [];
    const antiMuteMap = getAntiMuteMap();

    for (const id of ids) {
      const key = update.channel_id ? `-100${update.channel_id}:${id}` : `any:${id}`;
      const hit = recentGroupMsgs.get(key);
      if (hit && hit.isMention) {
        recentGroupMsgs.delete(key);
        lux.ui.toast(`Ghost-Ping от ${hit.sender} в «${hit.chat}»: ${hit.text}`);
      }

      const trackKey = update.channel_id ? `ch:${update.channel_id}:${id}` : `dm:${id}`;
      const tracked = sentMessageCache.get(trackKey);
      if (tracked && antiMuteMap[tracked.peerId]) {
        triggerAntiMuteRecovery(trackKey, tracked);
      } else {
        if (earlyDeletedIds.size > 200) {
          const oldest = earlyDeletedIds.keys().next().value;
          earlyDeletedIds.delete(oldest);
        }
        earlyDeletedIds.set(trackKey, Date.now());
      }
    }
  }
});

lux.on("message", ({ message }) => {
  if (!message || !message.peer) return;

  if (!message.out && message.peer.type === "user") {
    const muted = getMutedSet();
    if (muted.has(String(message.peer.id))) {
      try {
        lux.messages.remove(message.peer.id, [message.id], { revoke: true });
      } catch (_) {}
      return;
    }
  }

  if (message.text && message.text.startsWith("🔐:")) {
    const keys = getE2EKeys();
    const pass = keys[String(message.peer.id)];
    if (pass) {
      const plain = e2eDecrypt(message.text, pass);
      if (plain !== null) {
        try {
          lux.ui.decorateMessage({
            peer: message.peer.id,
            id: message.id,
            text: `🔓 ${plain}`
          });
        } catch (_) {}
      }
    }
  }

  if (!message.out && (message.peer.type === "channel" || message.peer.type === "chat")) {
    const me = lux.account.me();
    const txt = message.text || "";
    const isMention = Boolean(
      message.mentioned ||
      (me.username && txt.toLowerCase().includes(`@${me.username.toLowerCase()}`)) ||
      txt.includes("\u2022")
    );
    if (isMention) {
      if (recentGroupMsgs.size >= MAX_GROUP_CACHE) {
        const first = recentGroupMsgs.keys().next().value;
        recentGroupMsgs.delete(first);
      }
      const key = message.peer.type === "channel"
        ? `${message.peer.id}:${message.id}`
        : `any:${message.id}`;
      recentGroupMsgs.set(key, {
        isMention: true,
        sender: message.from ? message.from.title : "Unknown",
        chat: message.peer.title || String(message.peer.id),
        text: txt.slice(0, 120) || "<медиа>"
      });
    }
  }
});

lux.ui.addCommand({
  name: "parse",
  description: "Parse hidden members via history, reactions, polls & voice (/parse [msgs|stop])",
  async handler({ peer, args }) {
    await handleParseCommand(peer, args);
  }
});

lux.ui.addCommand({
  name: "allh",
  description: "Tag hidden members from parsed cache or quick scan (/allh [text])",
  async handler({ peer, args }) {
    if (!peer) return;
    try {
      const baseText = (args && args.trim()) || String(lux.settings.get("tagText") || "Общий сбор");
      const resolved = await resolveInputPeer(peer);
      let users = parsedRosters.get(String(peer.id));

      if (!users || users.length === 0) {
        lux.ui.toast("Кеш пуст — собираю скрытых участников (1000 соо)...");
        const res = await parseHiddenMembers(peer, 1000, { silent: true });
        users = res.users;
      }

      if (!users || users.length === 0) {
        lux.ui.toast("Участники не найдены");
        return;
      }

      const chunkSize = 80;
      for (let i = 0; i < users.length; i += chunkSize) {
        const slice = users.slice(i, i + chunkSize);
        const prefix = `${baseText}\n`;
        const dots = slice.map(() => "\u2022").join(" ");
        const message = `${prefix}${dots}`;
        const entities = slice.map((u, idx) => ({
          _: "inputMessageEntityMentionName",
          offset: prefix.length + idx * 2,
          length: 1,
          user_id: { _: "inputUser", user_id: u.id, access_hash: u.access_hash || 0 }
        }));

        await safeApiCall("messages.sendMessage", {
          peer: resolved.inputPeer,
          message,
          entities,
          random_id: Math.floor(Math.random() * 2147483647) + 1
        });
        if (i + chunkSize < users.length) await sleep(600);
      }
    } catch (e) {
      lux.ui.toast(`Ошибка /allh: ${e && e.message ? e.message : e}`);
    }
  }
});

lux.ui.addCommand({
  name: "whois",
  description: "User info by reply, @username or ID (/whois @user)",
  async handler({ peer, args }) {
    await handleWhoisRequest(peer, args, null);
  }
});

lux.ui.addCommand({
  name: "temp",
  description: "Self-destructing spoiler message (/temp <sec> <text>)",
  async handler({ peer, args }) {
    await handleTempMessage(peer, args, null);
  }
});

lux.ui.addCommand({
  name: "clone",
  description: "Clone user profile to yourself (/clone @user or reply)",
  async handler({ peer, args }) {
    await handleCloneProfile(peer, args, null);
  }
});

lux.ui.addCommand({
  name: "clonech",
  description: "Clone user profile to channel (/clonech @channel @user)",
  async handler({ peer, args }) {
    await handleCloneToChannel(peer, args, null);
  }
});

lux.ui.addCommand({
  name: "restore",
  description: "Restore your original profile after /clone",
  async handler() {
    await handleRestoreProfile();
  }
});

lux.ui.addCommand({
  name: "steg",
  description: "Hide secret text inside cover (/steg cover | secret)",
  async handler({ peer, args }) {
    handleStegSend(peer, args, null);
  }
});

lux.ui.addCommand({
  name: "key",
  description: "Set E2E encryption key for chat (/key <pass> | off)",
  async handler({ peer, args }) {
    if (!peer) return;
    const pass = (args || "").trim();
    if (!pass) {
      const current = getE2EKeys()[String(peer.id)];
      lux.ui.toast(current ? "E2E ключ активен для этого чата" : "Формат: /key <пароль> или /key off");
      return;
    }
    if (pass.toLowerCase() === "off") {
      setE2EKey(peer.id, null);
      lux.ui.toast("E2E шифрование отключено в этом чате");
    } else {
      setE2EKey(peer.id, pass);
      lux.ui.toast("E2E ключ установлен для этого чата");
    }
  }
});

lux.ui.addCommand({
  name: "eval",
  description: "Execute raw JS / MTProto call (/eval <code>)",
  async handler({ peer, args }) {
    const code = (args || "").trim();
    if (!code) return;
    try {
      const fn = new Function("lux", "peer", `return (async () => { ${code.includes("return") ? code : `return (${code})`} })();`);
      const out = await fn(lux, peer);
      const formatted = typeof out === "string" ? out : JSON.stringify(out, null, 2);
      if (typeof lux.ui.showResult === "function") {
        await lux.ui.showResult({
          title: "Eval Result",
          text: String(formatted),
          copies: [{ title: "Output", text: String(formatted) }]
        });
      } else {
        await lux.ui.alert({ title: "Eval Result", text: String(formatted) });
      }
    } catch (e) {
      await lux.ui.alert({ title: "Eval Error", text: String(e && e.stack ? e.stack : e) });
    }
  }
});

lux.ui.addCommand({
  name: "mute",
  description: "Toggle auto-delete of incoming DM messages (/mute [id])",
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
  name: "antimute",
  description: "Bypass plugin mutes (/antimute [smart|edit|append|sched|burst|off|list])",
  async handler({ peer, args }) {
    await handleAntiMuteCommand(peer, args);
  }
});

lux.ui.addCommand({
  name: "spam",
  description: "Send messages (/spam [batch] <count> [delay_ms] <text> | stop)",
  async handler({ peer, args }) {
    await handleSpamCommand(peer, args, null);
  }
});

lux.ui.addCommand({
  name: "all",
  description: "Tag all group members (auto-fallback for hidden lists)",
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

      const chunkSize = 80;
      for (let i = 0; i < users.length; i += chunkSize) {
        const slice = users.slice(i, i + chunkSize);
        const prefix = `${baseText}\n`;
        const dots = slice.map(() => "\u2022").join(" ");
        const message = `${prefix}${dots}`;
        const entities = slice.map((u, idx) => ({
          _: "inputMessageEntityMentionName",
          offset: prefix.length + idx * 2,
          length: 1,
          user_id: { _: "inputUser", user_id: u.id, access_hash: u.access_hash || 0 }
        }));

        await safeApiCall("messages.sendMessage", {
          peer: resolved.inputPeer,
          message,
          entities,
          random_id: Math.floor(Math.random() * 2147483647) + 1
        });
        if (i + chunkSize < users.length) await sleep(600);
      }
    } catch (e) {
      lux.ui.toast(`Ошибка /all: ${e && e.message ? e.message : e}`);
    }
  }
});

lux.ui.addCommand({
  name: "allp",
  description: "Ghost ping all members in chunks of 5 (/allp [text])",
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
          user_id: { _: "inputUser", user_id: u.id, access_hash: u.access_hash || 0 }
        }));

        const res = await safeApiCall("messages.sendMessage", {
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
      lux.ui.toast(`Ошибка /allp: ${e && e.message ? e.message : e}`);
    }
  }
});

lux.ui.addCommand({
  name: "purge",
  description: "Delete your messages in current chat (/purge [N])",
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
      await sleep(1100);
      lux.ui.toast(`Ошибка /purgeall: ${e && e.message ? e.message : e}`);
    }
  }
});

lux.ui.addCommand({
  name: "type",
  description: "Typewriter animation effect (/type <text>)",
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
  title: "Clone User Profile",
  async handler({ peer, message }) {
    try {
      const full = "from" in message ? message : await lux.messages.get(peer.id, message.id);
      const targetId = full && full.from ? String(full.from.id) : (peer.type === "user" ? String(peer.id) : null);
      if (!targetId) {
        lux.ui.toast("Не удалось определить пользователя");
        return;
      }
      await handleCloneProfile(peer, targetId, null);
    } catch (e) {
      lux.ui.toast(`Ошибка Clone: ${e && e.message ? e.message : e}`);
    }
  }
});

lux.ui.addMessageMenuItem({
  title: "Decode Hidden Text",
  async handler({ peer, message }) {
    const full = "text" in message ? message : await lux.messages.get(peer.id, message.id);
    const text = full ? full.text : "";
    const hidden = decodeSteg(text);
    if (!hidden) {
      const keys = getE2EKeys();
      const pass = peer ? keys[String(peer.id)] : null;
      const dec = pass ? e2eDecrypt(text, pass) : null;
      if (dec) {
        await lux.ui.alert({ title: "Decrypted Message", text: dec });
        return;
      }
      lux.ui.toast("Скрытый текст не найден");
      return;
    }
    if (typeof lux.ui.showResult === "function") {
      await lux.ui.showResult({
        title: "Hidden Steg Text",
        text: hidden,
        copies: [{ title: "Secret", text: hidden }]
      });
    } else {
      await lux.ui.alert({ title: "Hidden Steg Text", text: hidden });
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

lux.ui.addMessageMenuItem({
  title: "Toggle Anti-Mute",
  async handler({ peer }) {
    if (!peer) return;
    await handleAntiMuteCommand(peer, "");
  }
});

lux.on("unload", () => {
  activeParse.abort = true;
  activeSpam.abort = true;
  if (outboxPollTimer) {
    clearInterval(outboxPollTimer);
    outboxPollTimer = null;
  }
});
