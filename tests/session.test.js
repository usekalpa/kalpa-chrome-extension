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
    crypto,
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

test("a plain shortcut cannot overwrite an unacknowledged note, even after session storage is cleared", async () => {
  let acknowledge = false;
  const sent = [];
  const { context, local, session } = worker(async (url, init) => {
    if (url.endsWith("/api/clerk-token"))
      return Response.json({ token: jwt("owner", 90) });
    const data = JSON.parse(init.body);
    sent.push(data);
    return !data.note || acknowledge
      ? Response.json({ linkId: "saved" })
      : Response.json({}, { status: 503 });
  });
  const data = {
    url: "https://example.org/notes",
    title: "Notes",
    selection: "Source text",
    note: "My words",
  };
  context.captureInput = data;
  await vm.runInContext('capture(captureInput,1,"owner","note-op")', context);
  assert.equal(local.data.pendingCaptures[0].subject, "owner");
  await session.remove("draft");
  await vm.runInContext(
    'capture({url:captureInput.url,title:"Shortcut"},1,"owner","shortcut-op")',
    context,
  );
  assert.equal(
    Array.from(local.data.pendingCaptures, (row) => row.id).join(","),
    "note-op",
  );
  acknowledge = true;
  await vm.runInContext(
    'capture({url:captureInput.url,title:"Retry"},1,"owner","note-op")',
    context,
  );
  assert.deepEqual(sent[2], sent[0]);
  assert.equal(local.data.pendingCaptures.length, 0);
});
