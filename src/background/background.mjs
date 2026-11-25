// TriCast Danmaku MV3 Service Worker Hub:
// Manages Bilibili + Kick + Douyin WS streams, global deduplication, self-echo tracking, and 3-platform sending.

import { createBiliClient } from './bili-client.mjs';
import { createKickClient } from './kick-client.mjs';
import { createDouyinClient } from './douyin-client.mjs';
import { createTabSender } from './tab-sender.mjs';
import { extractDouyinWebRid } from '../protocols/douyin-protocol.mjs';
import { checkForUpdate, dismissUpdateVersion } from './update-checker.mjs';

const ROOMS_STORAGE_KEY = 'tcd_rooms_v1';
const SETTINGS_STORAGE_KEY = 'tcd_settings_v1';

const DEFAULT_ROOMS = {
  presetId: '',
  bilibili: { enabled: true, room: '' },
  kick: { enabled: true, room: '' },
  douyin: { enabled: true, room: '' },
  sendPlatform: 'auto',
  presets: [],
};

const bili = createBiliClient();
const kick = createKickClient();
const douyin = createDouyinClient();
const tabSender = createTabSender();

const ports = new Set();
const seenIds = new Map(); // global LRU deduplication across reconnects
const recentSelfSent = []; // { platform, normText, at }
const recentSelfShown = []; // { platform, normText, at, ttlMs } — prevents duplicate self-echo + WS echo
let currentRooms = structuredClone(DEFAULT_ROOMS);
let extensionEnabled = true;
let lastUpdateState = null;
let idleStopTimer = 0;

function getCurrentVersion() {
  try {
    return chrome.runtime.getManifest()?.version || '1.2.0';
  } catch {
    return '1.2.0';
  }
}

function refreshActionBadge() {
  if (!chrome?.action?.setBadgeText) return;
  try {
    if (!extensionEnabled) {
      chrome.action.setBadgeText({ text: 'OFF' }).catch(() => {});
      chrome.action.setBadgeBackgroundColor({ color: '#525866' }).catch(() => {});
      return;
    }
    if (lastUpdateState?.shouldNotify) {
      chrome.action.setBadgeText({ text: 'NEW' }).catch(() => {});
      chrome.action.setBadgeBackgroundColor({ color: '#16a34a' }).catch(() => {});
      return;
    }
    chrome.action.setBadgeText({ text: '' }).catch(() => {});
  } catch {}
}

async function runUpdateCheck(force = false) {
  lastUpdateState = await checkForUpdate({
    currentVersion: getCurrentVersion(),
    force,
  });
  refreshActionBadge();
  if (extensionEnabled && lastUpdateState?.shouldNotify) {
    broadcast({ type: 'tcd:update-available', update: lastUpdateState });
  }
  return lastUpdateState;
}

const streamState = {
  bilibili: { sig: '', runner: null, status: { platform: 'bilibili', room: '', state: 'idle', text: '未启用' } },
  kick: { sig: '', runner: null, status: { platform: 'kick', room: '', state: 'idle', text: '未启用' } },
  douyin: { sig: '', runner: null, status: { platform: 'douyin', room: '', state: 'idle', text: '未启用' } },
};
const biliRunners = new Map(); // roomId -> { runner, label, status }

function extractSingleBiliRoomId(raw) {
  const str = String(raw || '').trim();
  if (!str) return '';
  if (/^\d+$/.test(str)) {
    const n = Number(str);
    return Number.isSafeInteger(n) && n > 0 ? String(n) : '';
  }
  try {
    const u = new URL(/^https?:\/\//i.test(str) ? str : 'https://' + str);
    if (!/(^|\.)bilibili\.com$/i.test(u.hostname)) return '';
    const parts = u.pathname.split('/').filter(Boolean);
    const seg = (parts[0] === 'blanc' ? parts[1] : parts[0]) || '';
    return /^\d+$/.test(seg) && Number(seg) > 0 ? String(Number(seg)) : '';
  } catch {
    return '';
  }
}

function parseBiliRoomEntries(raw) {
  const str = String(raw || '').trim();
  if (!str) return [];
  const tokens = str
    .split(/[,，;；\r\n]+|\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const tok of tokens) {
    let roomPart = tok;
    let label = '';
    const schemeIdx = /^https?:\/\//i.test(tok) ? tok.indexOf('://') + 3 : 0;
    const tail = tok.slice(schemeIdx);
    const sepRe = tail.includes('?') ? /[:：]([^:：/?&=]+)$/ : /[:：=]([^:：=/]+)$/;
    const sepMatch = sepRe.exec(tail);
    if (sepMatch) {
      const candRoom = extractSingleBiliRoomId(tok.slice(0, schemeIdx + sepMatch.index));
      if (candRoom) {
        roomPart = candRoom;
        label = sepMatch[1].trim().slice(0, 10);
      }
    }
    const room = extractSingleBiliRoomId(roomPart);
    if (!room || seen.has(room)) continue;
    seen.add(room);
    out.push({ room, label });
    if (out.length >= 5) break;
  }
  return out;
}

function updateAggregatedBiliStatus() {
  const entries = Array.from(biliRunners.values());
  if (!entries.length) return;
  if (entries.length === 1) {
    handleStreamStatus(entries[0].status);
    return;
  }
  const connected = entries.filter((e) => e.status?.state === 'connected').length;
  const connecting = entries.filter((e) => ['connecting', 'reconnecting'].includes(e.status?.state)).length;
  const state = connected > 0 ? 'connected' : connecting > 0 ? 'connecting' : 'error';
  handleStreamStatus({
    platform: 'bilibili',
    room: Array.from(biliRunners.keys()).join(','),
    state,
    text: `已连接 ${connected}/${entries.length} 个 B站房间`,
  });
}

const normSendText = (s) =>
  String(s || '')
    .replace(/\u200B/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

function rememberSelfSent(platform, text) {
  const normText = normSendText(text);
  if (!normText) return;
  const now = Date.now();
  recentSelfSent.push({ platform, normText, at: now });
  while (recentSelfSent.length > 25 || (recentSelfSent.length && now - recentSelfSent[0].at > 20000)) {
    recentSelfSent.shift();
  }
}

function consumeSelfSent(platform, msg) {
  const now = Date.now();
  const cand = normSendText(msg.sendText || msg.text || '');
  if (!cand) return false;
  const idx = recentSelfSent.findIndex(
    (x) => x.platform === platform && now - x.at <= 15000 && x.normText === cand,
  );
  if (idx >= 0) {
    recentSelfSent.splice(idx, 1);
    return true;
  }
  return false;
}

function rememberSelfShown(platform, text, ttlMs = 3500) {
  const normText = normSendText(text);
  if (!normText) return;
  const now = Date.now();
  recentSelfShown.push({ platform, normText, at: now, ttlMs });
  while (recentSelfShown.length > 30 || (recentSelfShown.length && now - recentSelfShown[0].at > 15000)) {
    recentSelfShown.shift();
  }
}

function consumeSelfShownDuplicate(platform, msg) {
  const now = Date.now();
  const cand = normSendText(msg.sendText || msg.text || '');
  if (!cand) return false;
  const idx = recentSelfShown.findIndex(
    (x) => x.platform === platform && now - x.at <= x.ttlMs && x.normText === cand,
  );
  if (idx >= 0) {
    recentSelfShown.splice(idx, 1);
    return true;
  }
  return false;
}

function getStatusSnapshot() {
  return {
    bilibili: { ...streamState.bilibili.status },
    kick: { ...streamState.kick.status },
    douyin: { ...streamState.douyin.status },
  };
}

function broadcast(payload) {
  for (const port of Array.from(ports)) {
    try {
      port.postMessage(payload);
    } catch {
      ports.delete(port);
    }
  }
}

function handleStreamEvent(ev) {
  if (!ev || typeof ev !== 'object') return;
  if (ev.kind === 'danmaku' && ev.message) {
    const m = ev.message;
    const dedupKey = m.id ? `${m.platform}:${m.id}` : '';
    if (dedupKey) {
      if (seenIds.has(dedupKey)) return;
      seenIds.set(dedupKey, Date.now());
      while (seenIds.size > 5000) {
        seenIds.delete(seenIds.keys().next().value);
      }
    }
    const enriched = {
      ...m,
      isSelf: Boolean(m.isSelf || consumeSelfSent(m.platform, m)),
    };
    if (enriched.isSelf) {
      if (consumeSelfShownDuplicate(enriched.platform, enriched)) return;
      rememberSelfShown(enriched.platform, enriched.sendText || enriched.text, 3000);
    }
    broadcast({ type: 'tcd:danmaku', message: enriched });
  } else if (ev.kind === 'superchat' && ev.superchat) {
    const sc = ev.superchat;
    const dedupKey = sc.id ? `sc:${sc.platform}:${sc.id}` : '';
    if (dedupKey) {
      if (seenIds.has(dedupKey)) return;
      seenIds.set(dedupKey, Date.now());
      while (seenIds.size > 5000) {
        seenIds.delete(seenIds.keys().next().value);
      }
    }
    broadcast({ type: 'tcd:superchat', superchat: sc });
  } else if (ev.kind === 'delete' && Array.isArray(ev.ids)) {
    broadcast({ type: 'tcd:delete', ids: ev.ids });
  } else if (ev.kind === 'clear') {
    broadcast({ type: 'tcd:clear', platform: ev.platform || '' });
  }
}

function handleStreamStatus(st) {
  if (!st?.platform || !streamState[st.platform]) return;
  streamState[st.platform].status = { ...st };
  broadcast({ type: 'tcd:status', statuses: getStatusSnapshot() });
}

function syncStreams(forceRestart = false) {
  const hasClients = ports.size > 0;

  // 1. Bilibili supports 1..5 concurrent rooms with optional per-room badge labels (e.g. 545318:主台, 21452505:解说)
  {
    const cfg = currentRooms.bilibili || { enabled: false, room: '' };
    const entries = parseBiliRoomEntries(cfg.room);
    const active = extensionEnabled && hasClients && Boolean(cfg.enabled) && entries.length > 0;
    const nextSig = active ? entries.map((e) => `${e.room}:${e.label}`).join('|') : '';

    if (forceRestart || streamState.bilibili.sig !== nextSig) {
      const targetMap = new Map(active ? entries.map((e) => [e.room, e.label]) : []);
      for (const [rid, item] of Array.from(biliRunners.entries())) {
        if (forceRestart || !targetMap.has(rid)) {
          item.runner?.stop();
          biliRunners.delete(rid);
        } else {
          item.label = targetMap.get(rid) || '';
        }
      }
      streamState.bilibili.sig = nextSig;

      if (!active) {
        handleStreamStatus({
          platform: 'bilibili',
          room: cfg.room || '',
          state: 'idle',
          text: !extensionEnabled ? '插件已关闭' : entries.length ? '已暂停' : '未配置',
        });
      } else {
        for (const { room: rid, label } of entries) {
          if (biliRunners.has(rid)) continue;
          const slot = {
            runner: null,
            label,
            status: { platform: 'bilibili', room: rid, state: 'connecting', text: '正在连接 B 站弹幕…' },
          };
          slot.runner = bili.createStream({
            roomInput: rid,
            onEvent: (ev) => {
              if (ev?.kind === 'danmaku' && ev.message) {
                ev.message.roomId = rid;
                if (slot.label) ev.message.roomLabel = slot.label;
              } else if (ev?.kind === 'superchat' && ev.superchat) {
                ev.superchat.roomId = rid;
                if (slot.label) ev.superchat.roomLabel = slot.label;
              }
              handleStreamEvent(ev);
            },
            onStatus: (st) => {
              slot.status = { ...st, room: rid };
              updateAggregatedBiliStatus();
            },
          });
          biliRunners.set(rid, slot);
          slot.runner.start();
        }
        updateAggregatedBiliStatus();
      }
    }
  }

  // 2. Kick & Douyin single-room streams
  for (const platform of ['kick', 'douyin']) {
    const entry = streamState[platform];
    const cfg = currentRooms[platform] || { enabled: false, room: '' };
    const active = extensionEnabled && hasClients && Boolean(cfg.enabled) && Boolean(cfg.room);
    const nextSig = active ? `${platform}:${cfg.room}` : '';

    if (forceRestart || entry.sig !== nextSig) {
      if (entry.runner) {
        entry.runner.stop();
        entry.runner = null;
      }
      entry.sig = nextSig;
      if (!active) {
        handleStreamStatus({
          platform,
          room: cfg.room || '',
          state: 'idle',
          text: !extensionEnabled ? '插件已关闭' : cfg.room ? '已暂停' : '未配置',
        });
        continue;
      }
      if (platform === 'kick') {
        entry.runner = kick.createStream({
          slug: cfg.room,
          onEvent: handleStreamEvent,
          onStatus: handleStreamStatus,
        });
      } else {
        entry.runner = douyin.createStream({
          webRid: cfg.room,
          onEvent: handleStreamEvent,
          onStatus: handleStreamStatus,
        });
      }
      entry.runner.start();
    }
  }
}

async function loadRooms() {
  try {
    const res = await chrome.storage.local.get(ROOMS_STORAGE_KEY);
    if (res && res[ROOMS_STORAGE_KEY]) {
      const merged = { ...structuredClone(DEFAULT_ROOMS), ...res[ROOMS_STORAGE_KEY] };
      const rawDy = merged.douyin?.room || '';
      const fixedDy = extractDouyinWebRid(rawDy);
      if (rawDy !== fixedDy) {
        merged.douyin = { ...merged.douyin, room: fixedDy };
        chrome.storage.local.set({ [ROOMS_STORAGE_KEY]: merged }).catch(() => {});
      }
      currentRooms = merged;
    }
  } catch {}
}

async function setupHeaderRules() {
  const domains = [
    ['bilibili.com', 'https://live.bilibili.com/', ['xmlhttprequest', 'websocket']],
    ['douyin.com', 'https://live.douyin.com/', ['xmlhttprequest', 'websocket']],
    ['kick.com', 'https://kick.com/', ['xmlhttprequest', 'websocket']],
  ];
  const makeRules = (withWs) =>
    domains.map(([domain, referer, types], idx) => ({
      id: 100 + idx,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Referer', operation: 'set', value: referer },
          { header: 'Origin', operation: 'set', value: new URL(referer).origin },
        ],
      },
      condition: {
        initiatorDomains: [chrome.runtime.id],
        requestDomains: [domain],
        resourceTypes: withWs ? types : types.filter((t) => t !== 'websocket'),
      },
    }));

  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [100, 101, 102],
      addRules: makeRules(true),
    });
  } catch {
    try {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [100, 101, 102],
        addRules: makeRules(false),
      });
    } catch {}
  }
}

async function loadExtensionEnabled() {
  try {
    const res = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
    const s = res?.[SETTINGS_STORAGE_KEY];
    extensionEnabled = typeof s?.extensionEnabled === 'boolean' ? s.extensionEnabled : true;
  } catch {
    extensionEnabled = true;
  }
  refreshActionBadge();
}

const initPromise = Promise.all([loadRooms(), loadExtensionEnabled(), setupHeaderRules()]).then(() => {
  syncStreams();
  runUpdateCheck(false).catch(() => {});
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (Object.prototype.hasOwnProperty.call(changes, ROOMS_STORAGE_KEY)) {
    currentRooms = {
      ...structuredClone(DEFAULT_ROOMS),
      ...(changes[ROOMS_STORAGE_KEY].newValue || {}),
    };
    syncStreams(false);
  }
  if (Object.prototype.hasOwnProperty.call(changes, SETTINGS_STORAGE_KEY)) {
    const nextSettings = changes[SETTINGS_STORAGE_KEY].newValue;
    const nextEnabled =
      typeof nextSettings?.extensionEnabled === 'boolean' ? nextSettings.extensionEnabled : true;
    if (nextEnabled !== extensionEnabled) {
      extensionEnabled = nextEnabled;
      refreshActionBadge();
      syncStreams(false);
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabSender.cleanupOwner(tabId).catch(() => {});
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'tcd-player') return;
  clearTimeout(idleStopTimer);
  ports.add(port);

  initPromise.then(() => {
    syncStreams(false);
    try {
      port.postMessage({ type: 'tcd:status', statuses: getStatusSnapshot(), rooms: currentRooms });
    } catch {}
    runUpdateCheck(false)
      .then((upd) => {
        if (extensionEnabled && upd?.shouldNotify) {
          try {
            port.postMessage({ type: 'tcd:update-available', update: upd });
          } catch {}
        }
      })
      .catch(() => {});
  });

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'tcd:get-state') {
      port.postMessage({ type: 'tcd:status', statuses: getStatusSnapshot(), rooms: currentRooms });
    } else if (msg.type === 'tcd:reconnect') {
      initPromise.then(() => syncStreams(true));
    }
  });

  port.onDisconnect.addListener(() => {
    ports.delete(port);
    if (ports.size === 0) {
      clearTimeout(idleStopTimer);
      // Short grace period during same-tab navigation / fullscreen reloads
      idleStopTimer = setTimeout(() => {
        if (ports.size === 0) syncStreams(false);
      }, 15000);
    }
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !msg || typeof msg !== 'object') return false;

  (async () => {
    await initPromise;

    switch (msg.type) {
      case 'tcd:get-hub-status':
        return {
          ok: true,
          enabled: extensionEnabled,
          statuses: getStatusSnapshot(),
          rooms: currentRooms,
          update: lastUpdateState,
        };

      case 'tcd:get-update-info': {
        const update = await runUpdateCheck(Boolean(msg.force));
        return { ok: true, update };
      }

      case 'tcd:dismiss-update': {
        lastUpdateState = await dismissUpdateVersion(msg.version, getCurrentVersion());
        refreshActionBadge();
        return { ok: true, update: lastUpdateState };
      }

      case 'tcd:reconnect':
        syncStreams(true);
        return { ok: true, statuses: getStatusSnapshot() };

      case 'tcd:kick-meta': {
        const slug = String(msg.slug || '').trim().toLowerCase();
        const chatroomId = String(msg.chatroomId || '').trim();
        const userId = String(msg.userId || '').trim();
        if (slug && chatroomId) {
          await kick.writeCachedChannel(slug, { chatroomId, userId });
          if (currentRooms.kick?.enabled && currentRooms.kick?.room === slug && streamState.kick.status.state !== 'connected') {
            syncStreams(true);
          }
        }
        return { ok: true };
      }

      case 'tcd:kick-live-frame': {
        const slug = String(msg.slug || '').trim().toLowerCase();
        if (slug && currentRooms.kick?.enabled && currentRooms.kick?.room === slug) {
          const ok = kick.ingestLiveFrame(slug, msg.raw, handleStreamEvent);
          if (ok && streamState.kick.status.state !== 'connected') {
            handleStreamStatus({
              platform: 'kick',
              room: slug,
              state: 'connected',
              text: '已连接 Kick (页面桥接)',
            });
          }
        }
        return { ok: true };
      }

      case 'tcd:remember-self':
        rememberSelfSent(msg.platform, msg.text);
        return { ok: true };

      case 'tcd:send-chat': {
        const platform = msg.platform;
        const text = String(msg.text || '').trim();
        const defaultBiliRoom = parseBiliRoomEntries(currentRooms.bilibili?.room)[0]?.room || '';
        const room =
          platform === 'bilibili'
            ? extractSingleBiliRoomId(msg.room) || defaultBiliRoom
            : msg.room || currentRooms[platform]?.room || '';
        if (!room) return { ok: false, error: `尚未配置 ${platform} 直播间号` };
        rememberSelfSent(platform, text);

        if (platform === 'bilibili') {
          const res = await bili.sendDanmaku(room, text);
          if (res.ok) {
            const selfId = res.receipt || 'self-bili-' + Date.now();
            if (res.receipt) seenIds.set(`bilibili:${res.receipt}`, Date.now());
            rememberSelfShown('bilibili', text, 8000);
            broadcast({
              type: 'tcd:self-echo',
              message: {
                platform: 'bilibili',
                id: selfId,
                uid: '',
                user: '我',
                color: '',
                text,
                sendText: text,
                hasMedia: false,
                hasGif: false,
                isSelf: true,
                segments: [{ type: 'text', text }],
                receivedAt: Date.now(),
              },
            });
          }
          return res;
        }

        if (platform === 'douyin' || platform === 'kick') {
          return tabSender.send({
            platform,
            room,
            text,
            ownerTabId: sender.tab?.id,
          });
        }

        return { ok: false, error: '未知发送目标平台' };
      }

      case 'tcd:reveal-tab':
        await tabSender.revealTab(Number(msg.tabId));
        return { ok: true };

      case 'tcd:debug-inject':
        // Allows automated E2E harness to push realistic decoded messages through the Service Worker hub
        if (msg.event) {
          handleStreamEvent(msg.event);
          return { ok: true };
        }
        return { ok: false };

      default:
        return { ok: false };
    }
  })().then(sendResponse, (err) => sendResponse({ ok: false, error: err?.message || '请求失败' }));

  return true;
});
