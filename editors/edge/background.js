/* Only this trusted extension context holds the pairing token. No page-origin relay. */
"use strict";
importScripts("connection.js");
const driverVersion = 5;
const connectAlarm = "pilotpatch-connect";
let running = false;
let wakeRequested = false;
let reconnectTimer;
let reconnectUntil = 0;
let reconnectDelay = 1000;

// A backend listens only while a command runs. Cover the short gap between
// choosing a tab, checking readiness and sending the next user-initiated task.
function expectBackend() {
  reconnectUntil = Date.now() + 25000;
  reconnectDelay = 1000;
}
let popupAction = Promise.resolve();
const ready = Promise.all([
  chrome.storage.local.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"}),
  chrome.storage.session.remove("connectedSelection")
]);

async function post(pair, auth, path, body) {
  const nonce = PilotPatchConnection.hex(crypto.getRandomValues(new Uint8Array(32)));
  let raw = JSON.stringify(body);
  if (path !== "/hello") raw = await PilotPatchConnection.encrypt(auth.encryptionKey, raw,
    `request\n${auth.session}\n${path}\n${nonce}`);
  const headers = {"Content-Type": "application/json", "X-PilotPatch-Nonce": nonce};
  if (path !== "/hello") headers["X-PilotPatch-Mac"] = await PilotPatchConnection.sign(
    auth.key, `request\n${auth.session}\n${path}\n${nonce}\n${raw}`);
  const response = await fetch(`http://127.0.0.1:${pair.port}${path}`, {
    method: "POST", headers,
    body: raw, credentials: "omit", cache: "no-store",
    redirect: "error", signal: AbortSignal.timeout(5000)
  });
  const text = await PilotPatchConnection.readBounded(response);
  if (!await PilotPatchConnection.verify(auth.key,
      `response\n${nonce}\n${response.status}\n${text}`, response.headers.get("X-PilotPatch-Mac"))) {
    throw new Error("listener_not_authenticated");
  }
  if (!response.ok) throw new Error("bridge_rejected");
  return JSON.parse(path === "/hello" ? text : await PilotPatchConnection.decrypt(auth.encryptionKey,
    text, `response\n${auth.session}\n${path}\n${nonce}`));
}

async function operate(tabId, command, selected, authorizeCommit) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error("selected_tab_closed");
  const surface = PilotPatchConnection.surface(tab.url);
  if (!surface || surface !== command.payload?.surface) {
    if (command.action === "status") return {
      authenticated: false, chat_ready: false,
      state: surface ? "wrong_copilot_surface" : "manual_authentication_required",
      composer_count: 0, account_control_count: 0, account: "unavailable"
    };
    throw new Error(surface ? "wrong_copilot_surface" : "selected_tab_left_copilot");
  }
  // Packaged code in an isolated world; never execute strings supplied by the CLI/page.
  const injected = await chrome.scripting.executeScript({
    target: {tabId}, files: ["mode.js", "content.js"], world: "ISOLATED"
  });
  const documentId = injected.find(frame => frame.frameId === 0)?.documentId;
  if (!documentId) throw new Error("selected_document_missing");
  const origin = new URL(tab.url).origin;
  const send = (phase, item = command) => chrome.tabs.sendMessage(tabId,
    {type: `pilotpatch-command-v${driverVersion}`, command: {...item, origin}, phase}, {documentId});
  await selected(); // Injection itself can outlive revocation; do not even prepare afterward.
  if (command.action === "submit") {
    // Mode selection can wait for the page to render. Recheck the tab lease before
    // putting source text in the composer, and keep the text out of the mode request.
    const {selectors, nonce, previous_nonce} = command.payload;
    const mode = await send("mode", {...command, payload: {selectors, nonce, surface, previous_nonce}});
    if (mode?.failure) throw new Error(mode.failure);
    await selected();
  }
  let result = await send(command.action === "submit" ? "prepare" : "read");
  if (command.action === "submit" && !result?.failure) {
    if (result?.prepared !== true) throw new Error("prepare_failed");
    // React can update asynchronously after input. There is no delayed click in the
    // content script: the worker revalidates authority before committing this document.
    await new Promise(resolve => setTimeout(resolve, 100));
    await selected();
    await authorizeCommit();
    await selected();
    result = await send("commit");
  }
  if (result?.failure) throw new Error(result.failure);
  if (command.action === "record_probe" && result?.recorded === true) {
    return {...result, pageKey: await PilotPatchConnection.pageKey(tab.url)};
  }
  return result;
}

async function pump() {
  if (running) return;
  clearTimeout(reconnectTimer);
  running = true;
  let connected = false;
  let selectedTab = false;
  try {
    await ready;
    const {pair, client} = await chrome.storage.local.get(["pair", "client"]);
    const {tabId, selection, selectedClient} = await chrome.storage.session.get(
      ["tabId", "selection", "selectedClient"]
    );
    if (!pair || !client || client !== selectedClient || !selection || !Number.isInteger(tabId)) return;
    if (!await chrome.tabs.get(tabId).catch(() => null)) return;
    selectedTab = true;
    const identity = {client: `${client}:${selection}`, tab: tabId, protocol: 2,
      driver: driverVersion, probe_receipts: true};
    const auth = {key: await PilotPatchConnection.key(pair.token)};
    const hello = await post(pair, auth, "/hello", {});
    if (hello.protocol !== 2 || hello.driver !== driverVersion) throw new Error("backend_upgrade_required");
    auth.session = hello.session;
    if (!/^[a-f0-9]{64}$/.test(auth.session)) throw new Error("invalid_session");
    auth.encryptionKey = await PilotPatchConnection.encryptionKey(auth.key, auth.session);
    const selected = async () => {
      const [current, authority] = await Promise.all([
        chrome.storage.session.get(["tabId", "selection", "selectedClient"]),
        chrome.storage.local.get(["pair", "client"])
      ]);
      if (current.tabId !== tabId || current.selection !== selection || current.selectedClient !== client
          || authority.client !== client || authority.pair?.token !== pair.token
          || authority.pair?.port !== pair.port || authority.pair?.extension_id !== pair.extension_id
          || authority.pair?.version !== pair.version) {
        throw new Error("selection_changed");
      }
    };
    for (;;) {
      await selected();
      const command = await post(pair, auth, "/next", identity);
      if (!connected) {
        await selected();
        await chrome.action.setBadgeText({text: "ON"});
        await chrome.storage.session.set({connectedSelection: selection});
        connected = true;
      }
      if (!command.id) {
        await new Promise(resolve => setTimeout(resolve, 750));
        continue;
      }
      let result;
      try {
        await selected();
        if (command.action === "record_probe") {
          const receipt = await operate(tabId, command, selected);
          if (receipt?.recorded !== true) throw new Error("turn_lost");
          await chrome.storage.session.set({verifiedProbe: {
            selection, pageKey: receipt.pageKey, at: Date.now()
          }});
          result = {result: {recorded: true}};
        } else {
          result = {result: await operate(tabId, command, selected, async () => {
            const grant = await post(pair, auth, "/commit", {...identity, id: command.id});
            if (grant.authorized !== true) throw new Error("commit_not_authorized");
          })};
        }
      } catch (error) {
        const codes = new Set(["composer_has_draft", "send_control_not_unique", "send_disabled",
          "unsent_draft_cleared",
          "turn_lost", "chat_changed", "wrong_copilot_surface", "not_ready",
          "selected_tab_left_copilot", "selected_tab_closed"]);
        result = {error: codes.has(error.message) ? error.message : "selected_tab_action_failed"};
      }
      // A failed result delivery is never retried, especially after submit.
      await selected();
      await post(pair, auth, "/result", {...identity, id: command.id, ...result});
    }
  } catch {
    // A listener only exists during a local PilotPatch command.
  } finally {
    if (connected) {
      expectBackend();
      await Promise.allSettled([
        chrome.action.setBadgeText({text: ""}),
        chrome.storage.session.remove("connectedSelection")
      ]);
    }
    running = false;
    if (wakeRequested) { wakeRequested = false; void pump(); }
    else if (selectedTab && Date.now() + reconnectDelay < reconnectUntil) {
      // Start a new authenticated handshake only. Never retry a result or submission.
      reconnectTimer = setTimeout(pump, reconnectDelay);
      reconnectDelay = Math.min(5000, reconnectDelay * 2);
    }
  }
}

chrome.runtime.onInstalled.addListener(() => void pump());
chrome.runtime.onStartup.addListener(() => void pump());
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === connectAlarm) void pump();
});
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  // A content script or website must never reconfigure pairing or select a tab.
  if (sender.id !== chrome.runtime.id || sender.tab
      || sender.url !== chrome.runtime.getURL("popup.html")) return false;
  popupAction = popupAction.then(async () => {
    await ready;
    if (message?.type === "pair") {
      const pair = PilotPatchConnection.validatePair(message.pair, chrome.runtime.id);
      await chrome.storage.session.clear();
      await chrome.storage.local.set({pair, client: crypto.randomUUID()});
    } else if (message?.type === "select") {
      const {pair, client} = await chrome.storage.local.get(["pair", "client"]);
      if (!pair) throw new Error("Choose your pairing file first.");
      const tab = await chrome.tabs.get(message.tabId).catch(() => null);
      if (!tab || !PilotPatchConnection.isCopilot(tab.url)) {
        throw new Error("That tab is no longer on Copilot. Choose an open Copilot tab.");
      }
      const selectedClient = client || crypto.randomUUID();
      expectBackend();
      if (!client) await chrome.storage.local.set({client: selectedClient});
      const previous = await chrome.storage.session.get(["tabId", "selectedClient"]);
      if (previous.tabId !== tab.id || previous.selectedClient !== selectedClient) {
        await chrome.storage.session.set({tabId: tab.id, selectedClient, selection: crypto.randomUUID()});
      }
      wakeRequested = running;
      void pump();
    } else if (message?.type === "disconnect") {
      reconnectUntil = 0;
      clearTimeout(reconnectTimer);
      await chrome.storage.session.clear();
      await chrome.storage.local.remove(["pair", "client", "tabId"]);
    } else if (message?.type === "wake") {
      void pump();
    } else {
      throw new Error("Unknown PilotPatch action.");
    }
  }).then(() => reply({ok: true}), error => reply({error: error.message}));
  return true;
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes.selection) { wakeRequested = running; void pump(); }
});
void chrome.action.setBadgeText({text: ""});
void chrome.alarms.get(connectAlarm).then(alarm => {
  if (!alarm) return chrome.alarms.create(connectAlarm, {periodInMinutes: 0.5});
});
void pump();
