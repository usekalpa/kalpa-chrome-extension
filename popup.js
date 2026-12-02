document.addEventListener("DOMContentLoaded", async () => {
  const byId = (id) => document.getElementById(id);
  const send = (action, data = {}) =>
    chrome.runtime.sendMessage({ action, ...data });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const save = byId("lashButton"),
    title = byId("titleInput"),
    url = byId("url"),
    list = byId("loopSelect");
  const notice = byId("message");
  url.textContent = tab?.url || "";
  title.value = tab?.title || "";
  let subject,
    draft,
    restored = false;
  async function load() {
    const info = await send("captureState");
    subject = info.subject;
    draft = info.draft;
    for (const [id, visible] of [
      ["authSignedIn", info.state === "ready"],
      ["authSignedOut", info.state === "signed-out"],
      ["authLoading", info.state === "retry"],
    ]) {
      byId(id).classList.toggle("hidden", !visible);
    }
    if (info.state === "check-tab") {
      byId("authLoading").classList.remove("hidden");
      byId("authLoading").querySelector("span").textContent =
        "Save to confirm your existing Kalpa session.";
    } else
      byId("authLoading").querySelector("span").textContent =
        "Could not check your session.";
    byId("authEmail").textContent = info.email || "Kalpa account";
    byId("authAvatar").textContent = info.initials || "?";
    byId("discardDraft").hidden = !draft;
    if (draft && !restored) {
      url.textContent = draft.data.url;
      title.value = draft.data.title;
      byId("includeSelection").checked = Boolean(draft.data.selection);
      byId("includeScreenshot").checked = Boolean(draft.data.screenshot);
      if (
        draft.data.universeId &&
        (!draft.subject || !subject || subject === draft.subject)
      ) {
        list.add(
          new Option("Previously selected universe", draft.data.universeId),
        );
        list.value = draft.data.universeId;
      }
      restored = true;
      notice.textContent =
        draft.subject && subject && draft.subject !== subject
          ? "Account changed. Review this draft and choose its universe before saving."
          : "Your previous save is waiting for confirmation.";
    }
    save.disabled = false;
    if (info.state !== "ready") {
      byId("loopsNote").textContent = "Universes are available when connected.";
      return;
    }
    const result = await send("universes", { subject });
    if (!result.universes) {
      byId("loopsNote").textContent = "Could not load universes. Retry.";
      return;
    }
    list.replaceChildren(new Option("No universe", ""));
    for (const universe of result.universes)
      list.add(new Option(universe.name, universe._id));
    if (
      draft?.data.universeId &&
      (!draft.subject || draft.subject === subject)
    ) {
      if (!result.universes.some((u) => u._id === draft.data.universeId))
        list.add(
          new Option(
            "Unavailable universe — choose another",
            draft.data.universeId,
          ),
        );
      list.value = draft.data.universeId;
    }
    list.disabled = false;
    byId("loopsNote").textContent = "";
  }
  async function saveCurrent() {
    save.disabled = true;
    save.textContent = "Saving…";
    try {
      const urlValue = url.textContent;
      const canReadTab = tab?.url === urlValue;
      const selection = byId("includeSelection").checked
        ? draft?.data.selection || (canReadTab && (await getSelectedText()))
        : undefined;
      const screenshot = byId("includeScreenshot").checked
        ? draft?.data.screenshot || (canReadTab && (await captureScreenshot()))
        : undefined;
      const data = {
        url: urlValue,
        title: title.value || urlValue,
        universeId: list.value || undefined,
        selection: selection || undefined,
        screenshot: screenshot || undefined,
      };
      const result = await send("save", {
        data,
        tabId: draft?.tabId || tab?.id,
        subject,
        reviewed: Boolean(draft && subject),
      });
      notice.textContent = result.success ? "Saved to Kalpa" : result.message;
      notice.className = result.success ? "msg success" : "msg error";
      if (result.success) {
        save.textContent = "Saved";
        setTimeout(() => window.close(), 1000);
        return;
      }
      save.disabled = false;
      save.textContent = "Retry save";
      if (result.state === "account-changed" || result.state === "refile")
        await load();
    } catch {
      notice.textContent = "Kalpa could not confirm this save. Retry.";
      save.textContent = "Retry save";
      save.disabled = false;
    }
  }
  save.addEventListener("click", saveCurrent);
  byId("signInBtn").addEventListener("click", () => send("signIn"));
  byId("signOutBtn").addEventListener("click", async () => {
    await send("forget");
    window.close();
  });
  byId("retrySession").addEventListener("click", load);
  byId("discardDraft").addEventListener("click", async () => {
    await send("discard");
    location.reload();
  });
  save.disabled = true;
  try {
    await load();
  } finally {
    save.disabled = false;
  }
});

async function getSelectedText() {
  // Get selected text from the page
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id || !tab.url) return "";

  // Content scripts can't run on chrome://, about://, edge://, or extension pages
  const restrictedProtocols = [
    "chrome:",
    "chrome-extension:",
    "about:",
    "edge:",
    "moz-extension:",
  ];
  try {
    const url = new URL(tab.url);
    if (restrictedProtocols.includes(url.protocol)) {
      // Silently skip - content script not available on these pages
      return "";
    }
  } catch (e) {
    return "";
  }

  try {
    const response = await chrome.tabs.sendMessage(tab.id, {
      action: "getSelectionText",
    });
    return response?.selection || "";
  } catch (error) {
    // Content script may not be loaded yet (e.g., page just loaded)
    // This is expected behavior, not an error
    console.log("[Kalpa] Selection not available (content script not ready)");
    return "";
  }
}

async function captureScreenshot() {
  // Capture screenshot of the current tab
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab();
    return dataUrl;
  } catch (error) {
    console.error("Failed to capture screenshot:", error);
    return null;
  }
}
