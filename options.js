// Kalpa Extension Options
// Note: Using local storage for better security (not synced across devices)

const convexInput = document.getElementById("convexUrl");
const webAppInput = document.getElementById("webAppUrl");
const statusEl = document.getElementById("status");
const saveBtn = document.getElementById("saveBtn");
const clearTokenBtn = document.getElementById("clearTokenBtn");

// Load saved settings
chrome.storage.local.get(
  ["convexUrl", "webAppUrl", "session"],
  ({ convexUrl, webAppUrl, session }) => {
    if (convexUrl) convexInput.value = convexUrl;
    if (webAppUrl) webAppInput.value = webAppUrl;
    // Don't show token in options for security
    if (session) {
      statusEl.textContent = "Token is stored (hidden for security)";
    }
  },
);

// Save settings (URLs only, not token)
saveBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ action: "forget" });
  chrome.storage.local.set(
    {
      convexUrl: convexInput.value.trim(),
      webAppUrl: webAppInput.value.trim(),
    },
    () => {
      statusEl.textContent = "Saved.";
      setTimeout(() => (statusEl.textContent = ""), 1500);
    },
  );
});

// Clear stored token
if (clearTokenBtn) {
  clearTokenBtn.addEventListener("click", () => {
    chrome.runtime.sendMessage({ action: "forget" }, () => {
      statusEl.textContent = "Cleared the extension session.";
      setTimeout(() => (statusEl.textContent = ""), 3000);
    });
  });
}
