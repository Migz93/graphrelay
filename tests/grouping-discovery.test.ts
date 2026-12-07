import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { GroupingStore, type Profile } from "../src/server/grouping-store.js";
import { discoverProfileItems, profileMatcher } from "../src/server/profile-matcher.js";
import { groupingDraft, moveMatch } from "../src/client/lib/groupingDraft.js";

test("sync discovers editable shared entries, protects stale drafts and remembers moved matches", { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "graphrelay-discovery-"));
  const store = new GroupingStore(join(dir, "todo", "groupings"));
  store.save({ id: "sample", name: "Sample", grocery: false, ignoreQuantities: true, groups: [
    { name: "Produce", matches: [], matchPlurals: true }, { name: "Other", matches: [] },
  ] });
  store.save({ id: "unrelated", name: "Unrelated", grocery: false, groups: [{ name: "Other", matches: [] }] });
  store.save(discoverProfileItems({ id: "collision", name: "Collision", grocery: false, ignoreQuantities: true, groups: [
    { name: "Produce", matches: ["apple"] }, { name: "Frozen", matches: [] }, { name: "Other", matches: [], matchPlurals: true },
  ] }, ["apples", "500g"]));
  store.save(discoverProfileItems({ id: "large", name: "Large 🥝", grocery: false,
    groups: [{ name: "Other", matches: [] }] }, Array.from({ length: 3000 }, (_, i) => '未知 "é" \\ ' + i)));
  const server = fork(fileURLToPath(new URL("./fixtures/grouping-discovery-server.mjs", import.meta.url)), {
    execArgv: ["--import", "tsx"],
    env: { ...process.env, DATA_DIR: dir, PORT: "0", PUBLIC_URL: "http://localhost:9304", APP_SECRET: "fixture", ADMIN_PASSWORD: "fixture", MICROSOFT_CLIENT_ID: "fixture", MICROSOFT_CLIENT_SECRET: "fixture" },
  });
  const exit = once(server, "exit");
  t.after(async () => { server.kill(); await exit; await rm(dir, { recursive: true, force: true }); });
  const [{ port }] = await Promise.race([
    once(server, "message", { signal: AbortSignal.timeout(5_000) }),
    exit.then(() => { throw new Error("Fixture exited before listening"); }),
  ]);
  const base = "http://127.0.0.1:" + port;
  const headers = { "Content-Type": "application/json", "X-GraphRelay": "1", cookie: "" };
  const login = await fetch(base + "/api/login", { method: "POST", headers, body: JSON.stringify({ username: "admin", password: "fixture" }) });
  assert.equal(login.status, 204);
  headers.cookie = login.headers.get("set-cookie")!.split(";")[0];
  async function get<T>(path: string): Promise<T> {
    const response = await fetch(base + "/api/" + path, { headers });
    assert.equal(response.status, 200);
    return response.json();
  }
  async function sync(id: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await fetch(base + "/api/lists/" + id + "/sync", { method: "POST", headers });
      if (response.status === 409) { await delay(50); continue; }
      assert.equal(response.status, 204, await response.text());
      return;
    }
    assert.fail("List remained busy");
  }
  type ApiProfile = Profile & { revision: string };
  const profiles = () => get<ApiProfile[]>("grouping-profiles");
  for (const id of ["first", "second", "disabled", "unenrolled"]) await sync(id);
  assert.equal((await get<{ keepCompletedPrefixes: boolean }>("lists/first")).keepCompletedPrefixes, false);
  const completed = async (id: string) =>
    (await get<{ completed: { id: string; title: string }[] }>("lists/" + id + "/items")).completed;
  assert.deepEqual(Object.fromEntries((await completed("first")).map(item => [item.id, item.title])), {
    done: "Edited completed item", untracked: "02 Other · Personal title", restored: "Already restored",
  });
  const db = new Database(join(dir, "graphrelay.db"), { readonly: true });
  try {
    for (const table of ["titles", "pending_titles"]) {
      assert.deepEqual(db.prepare(`SELECT task_id FROM ${table} WHERE list_id = ? AND task_id IN ('done', 'restored')`).all("first"), []);
    }
  } finally {
    db.close();
  }
  const initial = (await profiles()).find(profile => profile.id === "sample")!;
  assert.deepEqual(initial.groups[1].defaultMatches, ["star fruit"]);
  await Promise.all([sync("first"), sync("second")]);
  assert.equal((await profiles()).find(profile => profile.id === "sample")!.revision, initial.revision);
  const added = once(server, "message", { signal: AbortSignal.timeout(5_000) });
  server.send("add");
  assert.deepEqual(await added, ["added", undefined]);
  await sync("first");
  let current = (await profiles()).find(profile => profile.id === "sample")!;
  assert.deepEqual(current.groups[1].defaultMatches, ["star fruit", "dragon fruit"]);
  const stale = await fetch(base + "/api/grouping-profiles/sample", { method: "PUT", headers, body: JSON.stringify(initial) });
  assert.equal(stale.status, 409);
  const draft = groupingDraft(current.groups);
  const moved = moveMatch(draft, "star fruit", draft[0].id);
  const save = await fetch(base + "/api/grouping-profiles/sample", {
    method: "PUT", headers, body: JSON.stringify({ name: current.name, revision: current.revision, allMatches: true, groups: moved }),
  });
  assert.equal(save.status, 200, await save.text());
  for (const id of ["first", "second"]) {
    await sync(id);
    const snapshot = await get<{ items: { id: string; title: string; aisle: string }[] }>("lists/" + id + "/items");
    const item = snapshot.items.find(item => item.id === "open")!;
    assert.equal(item.aisle, "Produce");
    assert.equal(item.title, id === "first" ? "01 Produce · Star fruit 500g" : "01 · Star fruit 500g");
  }
  async function setKeepPrefixes(value: unknown, expected: number) {
    const response = await fetch(base + "/api/lists/second", { method: "PUT", headers,
      body: JSON.stringify({ mode: "number-2", profileId: "sample", autoCleanup: false, syncMinutes: null, keepCompletedPrefixes: value }) });
    assert.equal(response.status, expected);
  }
  async function setTaskStatus(list: string, status: "completed" | "notStarted") {
    const updated = once(server, "message", { signal: AbortSignal.timeout(5_000) });
    server.send({ action: "status", list, status });
    assert.deepEqual(await updated, ["status-updated", undefined]);
    await sync(list);
  }
  await setKeepPrefixes("false", 400);
  await setKeepPrefixes(true, 204);
  assert.equal((await get<{ keepCompletedPrefixes: boolean }>("lists/second")).keepCompletedPrefixes, true);
  await setTaskStatus("second", "completed");
  assert.equal((await completed("second")).find(item => item.id === "open")?.title, "01 · Star fruit 500g");
  await setTaskStatus("first", "completed");
  assert.equal((await completed("first")).find(item => item.id === "open")?.title, "Star fruit 500g");
  await setKeepPrefixes(false, 204);
  await sync("second");
  assert.equal((await completed("second")).find(item => item.id === "open")?.title, "Star fruit 500g");
  await setTaskStatus("second", "notStarted");
  const reopened = await get<{ items: { id: string; title: string }[] }>("lists/second/items");
  assert.equal(reopened.items.find(item => item.id === "open")?.title, "01 · Star fruit 500g");
  current = (await profiles()).find(profile => profile.id === "sample")!;
  assert.deepEqual(current.groups[0].matches, ["star fruit"]);
  assert.deepEqual(current.groups[1].matches, ["dragon fruit"]);
  assert.deepEqual(store.read().find(profile => profile.id === "sample")!.groups, current.groups);
  assert.deepEqual(store.read().find(profile => profile.id === "unrelated")!.groups[0].matches, []);
  let collision = (await profiles()).find(profile => profile.id === "collision")!;
  let collisionDraft = groupingDraft(collision.groups);
  assert.deepEqual(collisionDraft[2].matches, ["apples", "500g"]);
  async function saveCollision() {
    const result = await fetch(base + "/api/grouping-profiles/collision", {
      method: "PUT", headers, body: JSON.stringify({ name: collision.name, revision: collision.revision, allMatches: true, groups: collisionDraft }),
    });
    assert.equal(result.status, 200, await result.text());
    collision = (await profiles()).find(profile => profile.id === "collision")!;
    const persisted = store.read().find(profile => profile.id === "collision")!;
    assert.equal(profileMatcher(persisted)("apple"), "Produce");
    assert.equal(discoverProfileItems(persisted, ["apples", "500g"]), persisted);
  }
  await saveCollision();
  assert.equal(profileMatcher(collision)("apples"), "Other");
  collisionDraft = moveMatch(groupingDraft(collision.groups), "apples", collisionDraft[1].id);
  await saveCollision();
  assert.equal(profileMatcher(collision)("apples"), "Frozen");
  const large = (await profiles()).find(profile => profile.id === "large")!;
  const largeBody = { name: large.name, revision: large.revision, allMatches: true,
    groups: groupingDraft(large.groups).map(({name, matches, prefixes, matchPlurals}) => ({name, matches, prefixes, matchPlurals})) };
  assert.ok(Buffer.byteLength(JSON.stringify(largeBody)) > 16 * 1024);
  const largeSave = await fetch(base + "/api/grouping-profiles/large/", { method: "PUT", headers, body: JSON.stringify(largeBody) });
  assert.equal(largeSave.status, 200, await largeSave.text());
  assert.equal(store.read().find(profile => profile.id === "large")!.groups[0].matches.length, 3000);
  const excessive = await fetch(base + "/api/grouping-profiles/large", { method: "PUT", headers,
    body: JSON.stringify({ ...largeBody, padding: "x".repeat(16 * 1024 + 1) }) });
  assert.equal(excessive.status, 413);
  const newProfile = await fetch(base + "/api/grouping-profiles/new", { method: "PUT", headers, body: JSON.stringify(largeBody) });
  assert.equal(newProfile.status, 413);
  const otherRoute = await fetch(base + "/api/network", { method: "PUT", headers, body: JSON.stringify(largeBody) });
  assert.equal(otherRoute.status, 413);
  const unauthenticated = await fetch(base + "/api/grouping-profiles/large", { method: "PUT",
    headers: { "Content-Type": "application/json", "X-GraphRelay": "1" }, body: JSON.stringify(largeBody) });
  assert.equal(unauthenticated.status, 401);
  const missingHeader = await fetch(base + "/api/grouping-profiles/large", { method: "PUT",
    headers: { "Content-Type": "application/json", cookie: headers.cookie }, body: JSON.stringify(largeBody) });
  assert.equal(missingHeader.status, 403);
  const staleLarge = await fetch(base + "/api/grouping-profiles/large", { method: "PUT", headers, body: JSON.stringify(largeBody) });
  assert.equal(staleLarge.status, 409);
  const settings = await fetch(base + "/api/lists/second", { method: "PUT", headers,
    body: JSON.stringify({ mode: "number-2", profileId: "collision", autoCleanup: false, syncMinutes: null }) });
  assert.equal(settings.status, 204);
  const shortAdded = once(server, "message", { signal: AbortSignal.timeout(5_000) });
  server.send("short-name");
  await shortAdded;
  await sync("second");
  const shortProfile = (await profiles()).find(profile => profile.id === "collision")!;
  assert.ok(shortProfile.groups[2].defaultMatches?.includes("s"));
  const shortDraft = groupingDraft(shortProfile.groups);
  assert.ok(shortDraft[2].matches.includes("s"));
  const saveShort = await fetch(base + "/api/grouping-profiles/collision", { method: "PUT", headers,
    body: JSON.stringify({ name: shortProfile.name, revision: shortProfile.revision, allMatches: true, groups: shortDraft }) });
  assert.equal(saveShort.status, 200, await saveShort.text());
  await sync("second");
  assert.ok(store.read().find(profile => profile.id === "collision")!.groups[2].matches.includes("s"));



});
