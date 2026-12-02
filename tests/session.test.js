const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

function storage(data = {}) {
  return {
    data,
    async get(keys) {
      if (!keys) return { ...data };
      return Object.fromEntries([].concat(keys).map((key) => [key, data[key]]));
    },
    async set(values) {
      Object.assign(data, values);
    },
    async remove(keys) {
      for (const key of [].concat(keys)) delete data[key];
    },
  };
}
function jwt(subject, seconds) {
  return (
    "test." +
    Buffer.from(
      JSON.stringify({ sub: subject, exp: Date.now() / 1000 + seconds }),
    ).toString("base64url") +
    ".test"
  );
}
function worker(fetch, firstParty) {
  const local = storage({ apiToken: jwt("owner", -90) }),
    session = storage(),
    listener = { addListener() {} };
  const chrome = {
    storage: { local, session },
    runtime: {
      onMessage: listener,
      getURL: () => "chrome-extension://fixture/",
    },
    tabs: {
      query: async () => (firstParty ? [{ id: 1 }] : []),
      sendMessage: async () => firstParty,
      onUpdated: listener,
    },
    action: { setBadgeText: async () => {} },
    commands: { onCommand: listener },
    alarms: { onAlarm: listener, create() {} },
  };
  const context = vm.createContext({
    chrome,
    fetch,
    URL,
    AbortSignal,
    atob,
    Date,
    console,
  });
  vm.runInContext(
    readFileSync(require.resolve("../background.js"), "utf8"),
    context,
  );
  return { context, local, session };
}
test("refreshes an expired legacy token from a signed-in first-party tab", async () => {
  const fresh = jwt("owner", 90),
    { context, local } = worker(async () => new Response("", { status: 401 }), {
      status: 200,
      token: fresh,
    });
  assert.equal(
    (await vm.runInContext("session(true)", context)).state,
    "ready",
  );
  assert.equal(local.data.session.token, fresh);
  assert.equal(local.data.apiToken, undefined);
});
test("temporary errors keep the draft out of the sign-in flow", async () => {
  const { context } = worker(async () => new Response("", { status: 429 }));
  assert.equal(
    (await vm.runInContext("session(true)", context)).state,
    "retry",
  );
});
test("account change stops the pending request before the save endpoint", async () => {
  let saves = 0;
  const { context } = worker(async (url) => {
    if (url.endsWith("/api/save")) saves++;
    return Response.json({ token: jwt("new-owner", 90) });
  });
  const result = await vm.runInContext(
    'authenticated("/api/save",{method:"POST"},"old-owner")',
    context,
  );
  assert.equal(result.state, "account-changed");
  assert.equal(saves, 0);
});
