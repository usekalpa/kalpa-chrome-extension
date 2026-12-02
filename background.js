// All capture entry points share this session in the MV3 service worker.
const WEB = "https://usekalpa.com";
const API = "https://convex.usekalpa.com";
const retiredKeys = [
  "apiToken",
  "convexToken",
  "tokenExpiresAt",
  "userEmail",
  "userInitials",
  "universes",
];
const local = chrome.storage.local;
const temporary = chrome.storage.session;
let refreshing;
let pendingWork = Promise.resolve();

function serialized(fn) {
  const result = pendingWork.then(fn, fn);
  pendingWork = result.catch(() => {});
  return result;
}

async function origins() {
  const config = await local.get(["webAppUrl", "convexUrl"]);
  const trusted = (value, fallback) => {
    const url = new URL(value || fallback);
    if (
      url.protocol !== "https:" &&
      !["localhost", "127.0.0.1"].includes(url.hostname)
    )
      throw new Error("HTTPS required");
    return url.origin;
  };
  return {
    web: trusted(config.webAppUrl, WEB),
    api: trusted(config.convexUrl, API),
  };
}

function credential(token, user) {
  try {
    const payload = JSON.parse(
      atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")),
    );
    if (!payload.sub || !Number.isFinite(payload.exp)) return null;
    const email = user?.email || payload.email || "";
    return {
      token,
      subject: payload.sub,
      expires: payload.exp * 1000,
      email,
      initials: (
        (user?.firstName?.[0] || "") + (user?.lastName?.[0] || "") ||
        email.slice(0, 2) ||
        "?"
      ).toUpperCase(),
    };
  } catch {
    return null;
  }
}

async function priorSession() {
  const data = await local.get(["session", ...retiredKeys]);
  if (data.session) return data.session;
  // Prefer the popup credential if the older stores disagree about the owner.
  return (
    credential(data.convexToken, { email: data.userEmail }) ||
    credential(data.apiToken)
  );
}

async function fetchSession() {
  try {
    const { web } = await origins();
    const res = await fetch(web + "/api/clerk-token", {
      credentials: "include",
      cache: "no-store",
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) return { status: 200, ...(await res.json()) };
    if (res.status !== 401) return { status: res.status };
    const tabs = await chrome.tabs.query({ url: web + "/*" });
    let confirmed = 0;
    let transient = false;
    for (const tab of tabs) {
      try {
        const result = await chrome.tabs.sendMessage(
          tab.id,
          { action: "kalpaSession" },
          { frameId: 0 },
        );
        if (result?.status === 200) return result;
        if (result?.status === 401) confirmed++;
        else if (result?.status) transient = true;
      } catch {
        /* A pre-upgrade tab may not have the new content script. */
      }
    }
    return { status: transient ? 503 : confirmed === tabs.length ? 401 : 428 };
  } catch {
    return { status: 503 };
  }
}

async function session(force = false) {
  const previous = await priorSession();
  if (!force && previous?.expires > Date.now() + 10000)
    return { state: "ready", account: previous };
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const result = await fetchSession();
    if (result.status === 401)
      return { state: "signed-out", previousSubject: previous?.subject };
    if (result.status === 428)
      return { state: "check-tab", previousSubject: previous?.subject };
    const account =
      result.status === 200 ? credential(result.token, result.user) : null;
    if (!account || account.expires <= Date.now())
      return {
        state: "retry",
        message: "Kalpa could not check your session. Retry.",
      };
    await local.set({ session: account });
    await local.remove(retiredKeys);
    return { state: "ready", account };
  })().finally(() => {
    refreshing = undefined;
  });
  return refreshing;
}

async function authenticated(path, init, expectedSubject, origin = WEB) {
  const config = await origins();
  const target = origin === API ? config.api : config.web;
  let checked = await session(true);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (checked.state !== "ready") return checked;
    if (expectedSubject && expectedSubject !== checked.account.subject) {
      return {
        state: "account-changed",
        message: "Your Kalpa account changed. Review the draft before saving.",
      };
    }
    try {
      const res = await fetch(target + path, {
        ...init,
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(12000),
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + checked.account.token,
        },
      });
      if (res.ok)
        return {
          state: "ready",
          data: await res.json(),
          subject: checked.account.subject,
        };
      if (res.status !== 401 || attempt === 1) {
        return {
          state: res.status === 409 ? "refile" : "retry",
          message:
            res.status === 409
              ? "Choose an available universe and save again."
              : "Kalpa could not confirm the save. Retry.",
        };
      }
      checked = await session(true);
    } catch {
      return {
        state: "retry",
        message: "Kalpa could not confirm the request. Retry.",
      };
    }
  }
}

async function receipt(draft, message, success) {
  if (draft.tabId)
    await chrome.tabs
      .sendMessage(draft.tabId, { action: "captureReceipt", message, success })
      .catch(() => {});
  await chrome.action.setBadgeText({ text: success ? "✓" : "!" });
  chrome.alarms.create("clearBadge", { when: Date.now() + 3500 });
}

async function deliver(draft, openLogin) {
  const result = await authenticated(
    "/api/save",
    { method: "POST", body: JSON.stringify(draft.data) },
    draft.subject,
  );
  if (result.state === "ready" && result.data.linkId) {
    await temporary.remove("draft");
    await receipt(draft, "Saved to Kalpa", true);
    if (
      draft.tabId &&
      /https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/watch|youtu\.be\/)/i.test(
        draft.data.url,
      )
    ) {
      chrome.tabs
        .sendMessage(draft.tabId, {
          action: "extractTranscriptForLink",
          linkId: result.data.linkId,
        })
        .catch(() => {});
    }
    return { success: true, linkId: result.data.linkId };
  }
  if (["signed-out", "check-tab"].includes(result.state) && openLogin) {
    // Persist before opening a tab, which closes the popup.
    const saved = {
      ...draft,
      subject: draft.subject || result.previousSubject,
      waiting: true,
    };
    await temporary.set({ draft: saved });
    if (
      !saved.loginTabId ||
      !(await chrome.tabs.get(saved.loginTabId).catch(() => null))
    ) {
      const tab = await chrome.tabs.create({
        url:
          (await origins()).web +
          (result.state === "check-tab" ? "/all" : "/sign-in"),
      });
      await temporary.set({ draft: { ...saved, loginTabId: tab.id } });
    }
  } else if (!["signed-out", "check-tab"].includes(result.state)) {
    await temporary.set({ draft: { ...draft, waiting: false } });
  }
  const message =
    result.message ||
    (result.state === "signed-out"
      ? "Finish signing in to save this link."
      : "Save unconfirmed. Retry.");
  await receipt(draft, message, false);
  return { success: false, state: result.state, message };
}

async function capture(data, tabId, subject, reviewed) {
  const previous = (await temporary.get("draft")).draft;
  if (previous && previous.data.url !== data.url) {
    return {
      success: false,
      state: "pending",
      message: "Finish or discard the current draft in the Kalpa popup.",
    };
  }
  const prior = await priorSession();
  const draft = {
    data,
    tabId,
    subject: reviewed
      ? subject
      : previous?.subject || subject || prior?.subject,
    loginTabId: previous?.loginTabId,
  };
  await temporary.set({ draft });
  return deliver(draft, true);
}

async function resume() {
  const { draft } = await temporary.get("draft");
  if (!draft?.waiting) return;
  return deliver(draft, false);
}

async function message(msg, sender) {
  const trustedUI =
    !sender.tab || sender.url?.startsWith(chrome.runtime.getURL(""));
  if (msg.action === "pageReady" && sender.origin === (await origins()).web)
    return serialized(() => resume());
  if (msg.action === "captureState" && trustedUI) {
    const checked = await session(true);
    const { draft } = await temporary.get("draft");
    const account = checked.account;
    return {
      state: checked.state,
      email: account?.email,
      initials: account?.initials,
      subject: account?.subject,
      draft,
    };
  }
  if (msg.action === "universes" && trustedUI) {
    const result = await authenticated(
      "/api/universes-list",
      { method: "GET" },
      msg.subject,
    );
    return result.state === "ready" ? result.data : { error: true };
  }
  if (msg.action === "signIn" && trustedUI) {
    await chrome.tabs.create({ url: (await origins()).web + "/sign-in" });
    return { success: true };
  }
  if (msg.action === "forget" && trustedUI) {
    return serialized(async () => {
      await local.remove(["session", ...retiredKeys]);
      return { success: true };
    });
  }
  if (msg.action === "discard" && trustedUI) {
    return serialized(async () => {
      await temporary.remove("draft");
      return { success: true };
    });
  }
  if (msg.action === "save" || msg.action === "lashit") {
    if (
      !msg.data ||
      !/^https?:\/\//i.test(msg.data.url) ||
      typeof msg.data.title !== "string"
    )
      return { success: false, message: "Choose a web page to save." };
    return serialized(() =>
      capture(
        msg.data,
        trustedUI ? msg.tabId : sender.tab?.id,
        trustedUI ? msg.subject : undefined,
        trustedUI && msg.reviewed,
      ),
    );
  }
  if (msg.action === "updateTranscript") {
    const result = await authenticated(
      "/http/update-transcript",
      { method: "POST", body: JSON.stringify(msg.data) },
      undefined,
      API,
    );
    return { success: result.state === "ready" };
  }
}
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  message(msg, sender).then(respond, () =>
    respond({
      success: false,
      state: "retry",
      message: "Kalpa is temporarily unavailable. Retry.",
    }),
  );
  return true;
});
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (change.status === "complete" && tab.url)
    origins().then(({ web }) => {
      if (tab.url.startsWith(web + "/")) serialized(() => resume());
    });
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "clearBadge") chrome.action.setBadgeText({ text: "" });
  if (alarm.name === "pendingLogin") serialized(() => resume());
});
chrome.alarms.create("pendingLogin", { periodInMinutes: 1 });
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "lashit-shortcut") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !/^https?:\/\//i.test(tab.url || "")) return;
  const result = await serialized(() =>
    capture({ url: tab.url, title: tab.title || tab.url }, tab.id),
  );
  if (result?.state === "pending")
    await receipt({ tabId: tab.id }, result.message, false);
});
