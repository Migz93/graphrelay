import { compactMatchGroups, editableMatchGroups } from "./grouping-normalization.js";
import { assignProfileItem, discoverProfileItems, profileMatcher } from "./profile-matcher.js";
import express from "express";
import { createGlobalRateLimiter, createSignInRateLimiter } from "./rate-limit.js";
import session from "express-session";
import { SqliteSessionStore } from "./session-store.js";
import Database from "better-sqlite3";
import { ConfidentialClientApplication, CryptoProvider, InteractionRequiredAuthError } from "@azure/msal-node";
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCalendarFeeds, isCalendarGraphRead } from "./calendar-feeds.js";
import { groceryItems } from "./groceries.js";
import { GroupingStore, type Profile } from "./grouping-store.js";
import { duplicateGroups } from "./duplicates.js";
import { aisles, capitalizeWords, itemKey, modes, planTitles, type Mode } from "./ordering.js";

declare module "express-session" {
  interface SessionData {
    admin?: boolean;
    sessionVersion?: string;
    oauth?: { state: string; verifier: string; issued: number; calendars: boolean; redirectUri: string };
  }
}

const app = express();
app.disable("x-powered-by");
const env = process.env;
const dataDir = env.DATA_DIR ?? "/config";
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const keyFile = resolve(dataDir, "setup.key");
function loadKey() {
  if (env.APP_SECRET) return createHash("sha256").update(env.APP_SECRET).digest();
  try {
    return readFileSync(keyFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const generated = randomBytes(32);
    writeFileSync(keyFile, generated, { mode: 0o600, flag: "wx" });
    return generated;
  }
}
const key = loadKey();
const db = new Database(resolve(dataDir, "graphrelay.db"));
db.pragma("journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS lists (id TEXT PRIMARY KEY, name TEXT, mode TEXT, aisle_order TEXT);
  CREATE TABLE IF NOT EXISTS titles (list_id TEXT, task_id TEXT, base TEXT, applied TEXT, PRIMARY KEY(list_id, task_id));
  CREATE TABLE IF NOT EXISTS pending_titles (list_id TEXT, task_id TEXT, base TEXT, applied TEXT, PRIMARY KEY(list_id, task_id));
  CREATE TABLE IF NOT EXISTS activity (id INTEGER PRIMARY KEY, list_id TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP, message TEXT);
`);
if (!(db.pragma("table_info(lists)") as { name: string }[]).some(column => column.name === "auto_cleanup")) {
  db.exec("ALTER TABLE lists ADD COLUMN auto_cleanup INTEGER NOT NULL DEFAULT 0");
}
function read(key: string) {
  return (db.prepare("SELECT value FROM state WHERE key = ?").get(key) as { value: string } | undefined)?.value;
}
function write(key: string, value: string) {
  db.prepare("INSERT OR REPLACE INTO state VALUES (?, ?)").run(key, value);
}
type NetworkSettings = { publicUrl: string; trustProxy: boolean };
const savedNetwork = read("network-settings");
let network: NetworkSettings = savedNetwork ? JSON.parse(savedNetwork) : {
  publicUrl: new URL(env.PUBLIC_URL ?? "http://localhost:9304").origin,
  trustProxy: env.TRUST_PROXY === "1",
};
const microsoftRedirectUri = () => network.publicUrl + "/api/microsoft/callback";

function normalizePublicUrl(input: unknown) {
  if (typeof input !== "string" || !/^https?:\/\//i.test(input.trim())) return;
  try {
    const url = new URL(input.trim());
    if (url.pathname !== "/" || url.username || url.password || url.search || url.hash) return;
    if (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost")) return url.origin;
  } catch {
    return;
  }
}

function encrypt(value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}
function decrypt(value: string) {
  const raw = Buffer.from(value, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}
function microsoftClient(clientId: string, clientSecret: string) {
  return new ConfidentialClientApplication({
    auth: {
      clientId,
      clientSecret,
      authority: "https://login.microsoftonline.com/common",
    },
    cache: { cachePlugin: {
      async beforeCacheAccess(context) {
        const cache = read("cache");
        if (cache) context.tokenCache.deserialize(decrypt(cache));
      },
      async afterCacheAccess(context) {
        if (context.cacheHasChanged) write("cache", encrypt(context.tokenCache.serialize()));
      },
    } },
  });
}
type Setup = { sessionVersion?: string; adminUsername?: string; clientId?: string; clientSecret?: string; salt: string; passwordHash: string };
const savedSetup = read("setup");
let setup = savedSetup ? JSON.parse(decrypt(savedSetup)) as Setup : undefined;
const legacySetup = Boolean(env.APP_SECRET && env.ADMIN_PASSWORD && env.MICROSOFT_CLIENT_ID && env.MICROSOFT_CLIENT_SECRET);
const adminUsername = () => setup?.adminUsername ?? "admin";
const adminConfigured = () => !!setup || legacySetup;
const isAdmin = (data: session.SessionData) => data.admin === true && data.sessionVersion === setup?.sessionVersion;
let msal = setup?.clientId && setup.clientSecret
  ? microsoftClient(setup.clientId, setup.clientSecret)
  : legacySetup ? microsoftClient(env.MICROSOFT_CLIENT_ID!, env.MICROSOFT_CLIENT_SECRET!) : undefined;
const scopes = ["openid", "profile", "offline_access", "Tasks.ReadWrite"];

const calendarScope = "Calendars.Read";
const signInScopes = [...scopes, calendarScope];
function calendarAccount() {
  const account = read("account");
  return msal && read("username") && account && read("calendar-consent") === account ? account : undefined;
}

const tokenRequests = new Map<string, Promise<string>>();
const reconnectScopes = new Set<string>();
let microsoftRevision = 0;
function needsMicrosoftReconnect() {
  return !!read("username") && reconnectScopes.size > 0;
}
function accessToken(scope: string) {
  const client = msal;
  const accountId = read("account");
  if (!client || !accountId || !read("username")) throw new Error("Connect Microsoft in Settings.");
  const existing = tokenRequests.get(scope);
  if (existing) return existing;
  const pending = (async () => {
    const account = await client.getTokenCache().getAccountByHomeId(accountId);
    if (!account) throw new InteractionRequiredAuthError("no_account_in_silent_request", "Connect Microsoft in Settings.");
    return (await client.acquireTokenSilent({ account, scopes: [scope] })).accessToken;
  })().finally(() => {
    if (tokenRequests.get(scope) === pending) tokenRequests.delete(scope);
  });
  tokenRequests.set(scope, pending);
  return pending;
}
async function graph<T = void>(path: string, body?: object, method = body ? "PATCH" : "GET"): Promise<T> {
  const url = new URL(path, "https://graph.microsoft.com/v1.0/");
  const todo = url.pathname.startsWith("/v1.0/me/todo/");
  const calendar = isCalendarGraphRead(url, method);
  if (url.origin !== "https://graph.microsoft.com" || (!todo && !calendar)) throw new Error("Invalid Graph URL.");
  const scope = calendar ? calendarScope : "Tasks.ReadWrite";
  const revision = microsoftRevision;
  const request = async () => fetch(url, {
    method,
    headers: {
      Authorization: "Bearer " + await accessToken(scope).catch(error => {
        if (revision === microsoftRevision && (error instanceof InteractionRequiredAuthError
          || ["invalid_grant", "invalid_client"].includes(error?.errorCode))) reconnectScopes.add(scope);
        throw error;
      }),
      "Content-Type": "application/json",
      ...(calendar ? { Prefer: 'outlook.timezone="UTC", IdType="ImmutableId"' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const account = read("account");
  const client = msal;
  let response = await request();
  for (let attempt = 0; response.status === 429 && attempt < 2; attempt++) {
    const retryAfter = Number(response.headers.get("Retry-After") ?? NaN);
    const seconds = Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : 2 ** attempt;
    if (seconds > 30) break;
    await response.body?.cancel();
    await delay(seconds * 1000);
    if (client !== msal || account !== read("account")) throw new Error("Microsoft connection changed.");
    response = await request();
  }
  if (revision === microsoftRevision) {
    if (response.status === 401) reconnectScopes.add(scope);
    if (response.ok) reconnectScopes.delete(scope);
  }
  if (!response.ok) throw new Error("Microsoft Graph returned " + response.status + ".");
  return response.status === 204 ? undefined as T : await response.json() as T;
}
async function collection<T>(path: string) {
  const values: T[] = [];
  let next: string | undefined = path;
  while (next) {
    const page: { value: T[]; "@odata.nextLink"?: string } = await graph(next);
    values.push(...page.value);
    next = page["@odata.nextLink"];
  }
  return values;
}
const calendarFeeds = createCalendarFeeds(db, { account: calendarAccount, collection });

type GraphList = { id: string; displayName: string; isShared: boolean; isOwner: boolean };
type Enrolled = { id: string; name: string; mode: Mode; aisle_order: string; auto_cleanup: number };
type Task = {
  id: string;
  title: string;
  status: string;
  createdDateTime?: string;
  completedDateTime?: { dateTime: string };
  body?: { content?: string };
  hasAttachments?: boolean;
  lastModifiedDateTime?: string;
};
const getLists = () => collection<GraphList>("me/todo/lists");
const directoryKey = "todo-directory";
function localDirectory(): GraphList[] {
  return JSON.parse(read(directoryKey) ?? "[]");
}
let directoryError = "";
let directorySync: Promise<void> | undefined;
function syncDirectory() {
  directorySync ??= refreshDirectory().finally(() => { directorySync = undefined; });
  return directorySync;
}
async function refreshDirectory() {
  const account = read("account");
  const client = msal;
  try {
    const lists = await getLists();
    if (client !== msal || account !== read("account")) return;
    db.transaction(() => {
      write(directoryKey, JSON.stringify(lists));
      const rename = db.prepare("UPDATE lists SET name = ? WHERE id = ?");
      for (const list of lists) rename.run(list.displayName, list.id);
    })();
    directoryError = "";
  } catch {
    if (client === msal && account === read("account")) directoryError = "Microsoft lists could not be refreshed. Showing the last synced data.";
  }
}
const active = new Set<string>();
const snapshotRefreshes = new Map<string, Promise<void>>();
const settingsSyncKey = (id: string) => "list-settings-sync:" + id;
const unenrollKey = (id: string) => "unenroll:" + id;
function log(listId: string, message: string) {
  db.prepare("INSERT INTO activity (list_id, message) VALUES (?, ?)").run(listId, message);
  db.prepare("DELETE FROM activity WHERE list_id = ? AND id NOT IN (SELECT id FROM activity WHERE list_id = ? ORDER BY id DESC LIMIT 200)").run(listId, listId);
}
function taskPath(listId: string) {
  return "me/todo/lists/" + encodeURIComponent(listId) + "/tasks";
}
const profileKey = (id: string) => "list-profile:" + id;
const capitalizeItemsKey = (id: string) => "capitalize-items:" + id;
const capitalizeItems = (id: string) => read(capitalizeItemsKey(id)) === "1";
const keepCompletedPrefixesKey = (id: string) => "keep-completed-prefixes:" + id;
const keepCompletedPrefixes = (id: string) => read(keepCompletedPrefixesKey(id)) === "1";
const intervalKey = (id: string) => "list-interval:" + id;
const builtInProfile: Profile = { id: "groceries", name: "Groceries", grocery: true, groups: aisles.map(name => ({ name, matches: [] })) };
const groupingStore = new GroupingStore(resolve(dataDir, "todo", "groupings"));
function profiles(): Profile[] {
  return groupingStore.read();
}
function listProfile(list: Enrolled): Profile {
  const id = read(profileKey(list.id)) ?? "groceries";
  const profile = profiles().find(profile => profile.id === id);
  if (!profile) throw new Error("Grouping profiles: the profile selected for this list is missing.");
  return profile;
}
function migrateProfiles() {
  if (read("grouping-profiles")) return;
  db.transaction(() => {
    const values = [builtInProfile];
    for (const list of db.prepare("SELECT * FROM lists").all() as Enrolled[]) {
      const order = JSON.parse(list.aisle_order) as string[];
      if (order.join() === aisles.join()) continue;
      const profile = { ...builtInProfile, id: randomBytes(12).toString("hex"), name: list.name + " groceries", groups: order.map(name => ({ name, matches: [] })) };
      values.push(profile);
      write(profileKey(list.id), profile.id);
    }
    write("grouping-profiles", JSON.stringify(values));
  })();
}
migrateProfiles();
if (!read("grouping-files-migrated")) {
  const existing = new Set(groupingStore.read().map(profile => profile.id));
  const legacy = JSON.parse(read("grouping-profiles")!) as Profile[];
  for (const profile of legacy) {
    if (existing.has(profile.id)) continue;
    groupingStore.save({
      ...profile,
      ignoreQuantities: profile.grocery,
      groups: profile.groups.map(group => ({
        ...group,
        defaultMatches: profile.grocery ? groceryItems[group.name] ?? [] : undefined,
        prefixes: profile.grocery ? group.name === "Frozen" ? ["frozen"] : group.name === "Pantry" ? ["tinned", "canned"] : [] : undefined,
      })),
    });
  }
  write("grouping-files-migrated", "1");
}

const settleTitleWrite = db.transaction((listId: string, taskId: string, base: string, applied: string) => {
  if (base === applied) {
    db.prepare("DELETE FROM titles WHERE list_id = ? AND task_id = ?").run(listId, taskId);
  } else {
    db.prepare("INSERT OR REPLACE INTO titles VALUES (?, ?, ?, ?)").run(listId, taskId, base, applied);
  }
  db.prepare("DELETE FROM pending_titles WHERE list_id = ? AND task_id = ?").run(listId, taskId);
});

function planList(list: Enrolled, tasks: Task[], recoverTitles = false) {
  if (!enrolledList(list.id)) return tasks.map(task => ({
    ...task, base: task.title, aisle: "Other", rank: 0, next: task.title,
  })).sort((a, b) => a.base.localeCompare(b.base) || a.id.localeCompare(b.id));
  const stored = db.prepare("SELECT task_id, base, applied FROM titles WHERE list_id = ?").all(list.id) as { task_id: string; base: string; applied: string }[];
  const originals = Object.fromEntries(stored.map(row => [row.task_id, row]));
  const pending = db.prepare("SELECT task_id, base, applied FROM pending_titles WHERE list_id = ?").all(list.id) as typeof stored;
  const recover = new Map(pending.map(row => [row.task_id, row]));
  for (const task of tasks) {
    const interrupted = recover.get(task.id);
    if (interrupted?.applied !== task.title) continue;
    originals[task.id] = interrupted;
    if (!recoverTitles) continue;
    settleTitleWrite(list.id, task.id, interrupted.base, interrupted.applied);
  }
  const profile = listProfile(list);
  return planTitles(tasks, list.mode, profile.groups.map(group => group.name), originals, profileMatcher(profile));
}
async function run(list: Enrolled, fullSync: boolean) {
  if (active.has(list.id) || read(unenrollKey(list.id))) return;
  const key = settingsSyncKey(list.id);
  const pending = read(key);
  const superseded = () => read(key) !== pending;
  active.add(list.id);
  try {
    const path = taskPath(list.id);
    const tasks = await collection<Task>(path);
    if (superseded()) return;
    let changed = 0;
    const capitalize = capitalizeItems(list.id);
    const keepPrefixes = keepCompletedPrefixes(list.id);
    for (const task of planList(list, tasks, true)) {
      const completed = task.status === "completed";
      if (completed && keepPrefixes) continue;
      const base = !completed && capitalize ? capitalizeWords(task.base) : task.base;
      // Completed tasks get only their base title. Open tasks keep the planned prefix.
      const next = completed ? base : task.next.slice(0, task.next.length - task.base.length) + base;
      if (task.title === next) continue;
      const taskPath = path + "/" + encodeURIComponent(task.id);
      const current = await graph<Task>(taskPath);
      if (superseded()) return;
      if (current.title !== task.title || (current.status === "completed") !== completed) continue;
      db.prepare("INSERT OR REPLACE INTO pending_titles VALUES (?, ?, ?, ?)").run(list.id, task.id, base, next);
      await graph(taskPath, { title: next });
      settleTitleWrite(list.id, task.id, base, next);
      log(list.id, task.title + " → " + next);
      changed++;
    }
    if (superseded()) return;
    const cleanup = fullSync && enrolledList(list.id)?.auto_cleanup ? await removeDuplicates(list) : undefined;
    await syncSnapshot(list, changed || cleanup?.removed || cleanup?.failed ? undefined : tasks);
    if (cleanup?.failed) throw new Error("Run failed. Automatic duplicate cleanup could not remove " + cleanup.failed + " copies.");
    write("last:" + list.id, new Date().toISOString());
    write("error:" + list.id, "");
    return changed;
  } catch (error) {
    const message = error instanceof Error && (error.message.startsWith("Microsoft Graph returned") || error.message.startsWith("Run failed")) ? error.message : "Run failed. Check the Microsoft connection.";
    if (read("error:" + list.id) !== message) log(list.id, message);
    write("error:" + list.id, message);
    throw new Error(message);
  } finally {
    active.delete(list.id);
    // Keep a newer save queued if it arrived while this run was active.
    if (pending && !superseded()) db.prepare("DELETE FROM state WHERE key = ?").run(key);
    if (fullSync) lastAttempts.set(list.id, Date.now());
    schedulePoll();
  }
}
const pollingOptions = [1, 2, 5, 10, 30, 60];
const pollingKey = "polling-minutes";
function pollingMinutes() {
  return Number(read(pollingKey) ?? 1);
}
const lastAttempts = new Map<string, number>();
let lastDirectoryPoll = 0;
let sweeping = false;
let pollTimer: NodeJS.Timeout | undefined;
function intervalMinutes(id: string) {
  return Number(read(intervalKey(id)) || pollingMinutes());
}
function pollableLists() {
  return [...new Set([...localDirectory().map(list => list.id), ...(db.prepare("SELECT id FROM lists").all() as { id: string }[]).map(list => list.id)])];
}
function scheduledInterval(id: string) {
  return enrolledList(id) ? intervalMinutes(id) : pollingMinutes();
}
function listPollDue(id: string) {
  return (lastAttempts.get(id) ?? 0) + scheduledInterval(id) * 60_000;
}
function schedulePoll(delay?: number) {
  clearTimeout(pollTimer);
  if (sweeping) return;
  if (delay === undefined) {
    const now = Date.now();
    const directoryDue = lastDirectoryPoll + pollingMinutes() * 60_000;
    const next = pollableLists().reduce((due, id) => (active.has(id) || read(unenrollKey(id))) ? due : Math.min(due, read(settingsSyncKey(id)) ? now : listPollDue(id)), directoryDue);
    delay = msal && read("username") ? Math.max(0, next - now) : pollingMinutes() * 60_000;
  }
  pollTimer = setTimeout(pollLists, delay).unref();
}
async function pollLists() {
  sweeping = true;
  try {
    if (!msal || !read("account") || !read("username")) return;
    if (Date.now() >= lastDirectoryPoll + pollingMinutes() * 60_000) {
      lastDirectoryPoll = Date.now();
      await syncDirectory();
    }
    for (const id of pollableLists()) {
      if (active.has(id) || read(unenrollKey(id))) continue;
      const due = Date.now() >= listPollDue(id);
      if (!due && !read(settingsSyncKey(id))) continue;
      const enrolled = enrolledList(id);
      const list = enrolled ?? knownList(id);
      if (list) await (enrolled ? run(enrolled, due) : refreshListSnapshot(list)).catch(() => undefined);
    }
  } finally {
    sweeping = false;
    schedulePoll();
  }
}
schedulePoll(0);

app.set("trust proxy", network.trustProxy ? 1 : false);
// Cover subscriptions, API routes and the SPA before parsing bodies or sessions.
app.use(createGlobalRateLimiter(console));
const signInRateLimiter = createSignInRateLimiter(console);
const duplicateRemovalPath = "/api/lists/:id/duplicates/remove";
app.post(duplicateRemovalPath, express.json({ limit: "512kb" }));
const groupingProfilePath = "/api/grouping-profiles/:id";
// Defer this route's parsing until after session and mutation-header checks.
app.put(groupingProfilePath, (_req, res, next) => { res.locals.groupingProfileWrite = true; next(); });
const generalJson = express.json({ limit: "16kb" });
app.use((req, res, next) => res.locals.groupingProfileWrite ? next() : generalJson(req, res, next));
app.use("/calendar-feeds", calendarFeeds.subscription);
app.use(session({
  store: new SqliteSessionStore(db, { encrypt, decrypt }),
  secret: createHash("sha256").update(key).update("session").digest("hex"),
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", secure: "auto" },
}));
app.get("/api/health", (_req, res) => { res.json({ ok: true }); });
app.use("/api", (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
const build = {
  version: (JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version: string }).version,
  channel: env.BUILD_CHANNEL ?? "custom",
  revision: env.COMMIT_SHA ?? "local",
};
app.get("/api/session", (req, res) => {
  const signedIn = isAdmin(req.session);
  res.json({ configured: adminConfigured(), signedIn, ...(signedIn ? {
    build, username: adminUsername(), microsoftAccount: read("username") ?? null, passwordEditable: !!setup,
  } : {}) });
});
app.use("/api", (req, res, next) => {
  if (req.method !== "GET" && req.get("X-GraphRelay") !== "1") {
    res.sendStatus(403);
    return;
  }
  next();
});
app.post("/api/setup", (req, res) => {
  if (adminConfigured()) { res.sendStatus(409); return; }
  const origin = req.get("Origin");
  const fetchSite = req.get("Sec-Fetch-Site");
  if (!origin || (fetchSite !== "same-origin" && origin !== network.publicUrl && origin !== req.protocol + "://" + req.get("Host"))) {
    res.status(403).json({ error: "Open GraphRelay directly in your browser and try creating the account again." });
    return;
  }
  const { username, password } = req.body ?? {};
  const name = typeof username === "string" ? username.trim() : "";
  if (!/^[a-z0-9][a-z0-9_.@-]{0,63}$/i.test(name)) {
    res.status(400).json({ error: "Enter a username starting with a letter or number, up to 64 characters. You can also use dots, underscores, hyphens and @." });
    return;
  }
  if (typeof password !== "string" || !password.trim() || password.length > 256) {
    res.status(400).json({ error: "Enter an admin password of up to 256 characters." });
    return;
  }
  const salt = randomBytes(16).toString("hex");
  const configuration = { adminUsername: name, salt, passwordHash: scryptSync(password, salt, 32).toString("hex") };
  write("setup", encrypt(JSON.stringify(configuration)));
  setup = configuration;
  res.sendStatus(204);
});
function validPassword(password: unknown) {
  if (typeof password !== "string" || password.length > 1024) return false;
  if (setup) return timingSafeEqual(scryptSync(password, setup.salt, 32), Buffer.from(setup.passwordHash, "hex"));
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(password), digest(env.ADMIN_PASSWORD!));
}
app.post("/api/login", signInRateLimiter, (req, res, next) => {
  if (!adminConfigured()) { res.sendStatus(503); return; }
  const { username, password } = req.body ?? {};
  if (!validPassword(password) || typeof username !== "string" || username.trim().toLowerCase() !== adminUsername().toLowerCase()) {
    res.sendStatus(401);
    return;
  }
  const sessionVersion = setup?.sessionVersion;
  req.session.regenerate(error => {
    if (error) { next(error); return; }
    if (sessionVersion !== setup?.sessionVersion) { res.sendStatus(401); return; }
    req.session.admin = true;
    req.session.sessionVersion = sessionVersion;
    res.sendStatus(204);
  });
});
app.use("/api", (req, res, next) => {
  if (!isAdmin(req.session)) { res.sendStatus(401); return; }
  next();
});
app.post("/api/change-password", signInRateLimiter, (req, res) => {
  if (!setup) { res.status(409).json({ error: "This installation manages its admin password through the environment." }); return; }
  const { currentPassword, newPassword, confirmPassword } = req.body ?? {};
  if (typeof newPassword !== "string" || !newPassword.trim() || newPassword.length > 256) {
    res.status(400).json({ error: "Enter a new password of up to 256 characters." });
    return;
  }
  if (newPassword !== confirmPassword) {
    res.status(400).json({ error: "Passwords do not match." });
    return;
  }
  if (!validPassword(currentPassword)) {
    res.status(400).json({ error: "Current password is incorrect." });
    return;
  }
  const salt = randomBytes(16).toString("hex");
  const replacement = {
    ...setup, salt, passwordHash: scryptSync(newPassword, salt, 32).toString("hex"),
    sessionVersion: randomBytes(16).toString("hex"),
  };
  db.transaction(() => {
    write("setup", encrypt(JSON.stringify(replacement)));
    db.prepare("DELETE FROM web_sessions").run();
  })();
  setup = replacement;
  req.session.destroy(() => {
    res.clearCookie("connect.sid");
    res.sendStatus(204);
  });
});
app.post("/api/logout", (req, res, next) => {
  req.session.destroy(error => {
    if (error) { next(error); return; }
    res.sendStatus(204);
  });
});
const networkResponse = () => ({ ...network, redirectUri: microsoftRedirectUri() });
app.get("/api/network", (_req, res) => { res.json(networkResponse()); });
app.put("/api/network", (req, res) => {
  const publicUrl = normalizePublicUrl(req.body?.publicUrl);
  const trustProxy = req.body?.trustProxy;
  if (!publicUrl || typeof trustProxy !== "boolean") {
    res.status(400).json({ error: "Enter an HTTPS address such as https://graphrelay.example.com, or an HTTP localhost address. Use the base address only." });
    return;
  }
  const settings = { publicUrl, trustProxy };
  write("network-settings", JSON.stringify(settings));
  network = settings;
  app.set("trust proxy", trustProxy ? 1 : false);
  res.json(networkResponse());
});

app.get("/api/dashboard", (_req, res) => {
  const enrolled = db.prepare("SELECT id, name FROM lists ORDER BY name COLLATE NOCASE").all() as { id: string; name: string }[];
  res.json({
    connected: !!read("username"),
    microsoftReconnect: needsMicrosoftReconnect(),
    listCount: new Set([...localDirectory(), ...enrolled].map(list => list.id)).size,
    lists: enrolled.map(list => ({
      ...list,
      openItems: readSnapshot(list.id)?.items.length ?? null,
      error: !!read("error:" + list.id) || !!read(unenrollKey(list.id)),
    })),
    calendar: calendarFeeds.dashboard(),
  });
});
app.use("/api/calendar-feeds", calendarFeeds.admin);
app.get("/api/microsoft", (_req, res) => { res.json({ account: read("username") ?? null, needsReconnect: needsMicrosoftReconnect(), calendarAccess: !!calendarAccount(), hasClientSecret: !!(setup?.clientSecret || (legacySetup && env.MICROSOFT_CLIENT_SECRET)), redirectUri: microsoftRedirectUri(), trustProxy: network.trustProxy, clientId: setup?.clientId ?? (legacySetup ? env.MICROSOFT_CLIENT_ID : null), editable: !!setup }); });
app.put("/api/microsoft", (req, res) => {
  if (req.get("Origin") !== network.publicUrl) { res.sendStatus(403); return; }
  if (!setup) { res.sendStatus(409); return; }
  const clientId = typeof req.body?.clientId === "string" ? req.body.clientId.trim().toLowerCase() : "";
  const clientSecret = typeof req.body?.clientSecret === "string" ? req.body.clientSecret.trim() : "";
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(clientId) || !clientSecret || clientSecret.length > 1024) {
    res.status(400).json({ error: "Enter the Application (client) ID and client secret value from Microsoft Entra." });
    return;
  }
  const configuration = { ...setup, clientId, clientSecret };
  const client = microsoftClient(clientId, clientSecret);
  db.transaction(() => {
    write("setup", encrypt(JSON.stringify(configuration)));
    if (setup?.clientId?.toLowerCase() !== clientId) {
      db.prepare("DELETE FROM state WHERE key IN ('cache', 'username', 'todo-directory', 'calendar-consent')").run();
    }
  })();
  setup = configuration;
  msal = client;
  microsoftRevision++;
  if (!read("username")) reconnectScopes.clear();
  tokenRequests.clear();
  delete req.session.oauth;
  res.sendStatus(204);
});
app.post("/api/microsoft/test", async (_req, res) => {
  const account = read("account");
  const client = msal;
  if (!client || !account || !read("username")) {
    res.status(409).json({ error: "Connect Microsoft before testing access." });
    return;
  }
  const [todo, calendar] = await Promise.all([
    graph("me/todo/lists").then(() => true, () => false),
    calendarAccount() ? graph("me/calendars?$select=id,name").then(() => true, () => false) : null,
  ]);
  if (client !== msal || account !== read("account")) {
    res.status(409).json({ error: "The Microsoft connection changed. Try testing again." });
    return;
  }
  res.json({ todo, calendar, needsReconnect: needsMicrosoftReconnect() });
});
app.post("/api/microsoft/connect", async (req, res) => {
  if (!msal) { res.status(409).json({ error: "Save your Microsoft app credentials first." }); return; }
  const requestOrigin = req.get("Origin");
  if (requestOrigin && requestOrigin !== network.publicUrl) {
    res.status(409).json({ error: "Open GraphRelay at " + network.publicUrl + " and sign in there before connecting Microsoft." });
    return;
  }
  const redirectUri = microsoftRedirectUri();
  const state = randomBytes(32).toString("hex");
  const pkce = await new CryptoProvider().generatePkceCodes();
  req.session.oauth = { state, verifier: pkce.verifier, issued: Date.now(), calendars: true, redirectUri };
  const url = await msal!.getAuthCodeUrl({ scopes: signInScopes, redirectUri, state, codeChallenge: pkce.challenge, codeChallengeMethod: "S256", prompt: "select_account" });
  res.json({ url });
});
app.get("/api/microsoft/callback", async (req, res) => {
  const pending = req.session.oauth;
  delete req.session.oauth;
  if (typeof req.query.error === "string" && pending && req.query.state === pending.state) {
    const code = /^[a-z_]{1,50}$/.test(req.query.error) ? req.query.error : "unknown";
    const detail = typeof req.query.error_description === "string" ? req.query.error_description.match(/AADSTS[0-9]{4,10}/)?.[0] : undefined;
    console.warn("Microsoft authorization rejected", detail ?? code);
    res.redirect("/settings?tab=microsoft&connection=failed&reason=" + (detail ?? code));
    return;
  }
  if (!pending || pending.redirectUri !== microsoftRedirectUri() || Date.now() - pending.issued > 600_000 || req.query.state !== pending.state || typeof req.query.code !== "string") {
    res.redirect("/settings?tab=microsoft&connection=failed&reason=session");
    return;
  }
  try {
    const result = await msal!.acquireTokenByCode({ code: req.query.code, scopes: pending.calendars ? signInScopes : scopes, redirectUri: pending.redirectUri, codeVerifier: pending.verifier });
    if (!result.account) throw new Error("Missing Microsoft account.");
    const current = read("account");
    if (current && current !== result.account.homeAccountId && (db.prepare("SELECT 1 FROM lists LIMIT 1").get() || db.prepare("SELECT 1 FROM calendar_feeds WHERE account = ? LIMIT 1").get(current))) {
      res.redirect("/settings?tab=microsoft&connection=wrong-account");
      return;
    }
    write("account", result.account.homeAccountId);
    write("username", result.account.username || "Microsoft account");
    write("calendar-consent", pending.calendars && result.scopes.some(scope => scope.split("/").at(-1)?.toLowerCase() === calendarScope.toLowerCase())
      ? result.account.homeAccountId : "");
    microsoftRevision++;
    reconnectScopes.clear();
    tokenRequests.clear();
    void calendarFeeds.refresh();
    lastDirectoryPoll = 0;
    schedulePoll(0);
    res.redirect("/settings?tab=microsoft&connection=connected");
  } catch (error) {
    const detail = error instanceof Error ? error.message.match(/AADSTS[0-9]{4,10}/)?.[0] : undefined;
    const reason = detail ?? "token-exchange";
    console.warn("Microsoft token exchange failed", reason);
    res.redirect("/settings?tab=microsoft&connection=failed&reason=" + reason);
  }
});
app.get("/api/polling", (_req, res) => {
  res.json({ minutes: pollingMinutes(), options: pollingOptions });
});
app.put("/api/polling", (req, res) => {
  const { minutes } = req.body ?? {};
  if (!pollingOptions.includes(minutes)) {
    res.status(400).json({ error: "Choose a supported polling interval." });
    return;
  }
  if (minutes !== pollingMinutes()) {
    write(pollingKey, String(minutes));
    schedulePoll();
  }
  res.sendStatus(204);
});
app.get("/api/lists", (_req, res) => {
  const enrolled = db.prepare("SELECT * FROM lists").all() as Enrolled[];
  const directory = new Map(localDirectory().map(list => [list.id, list]));
  const lists = enrolled.map(list => ({
    id: list.id, displayName: list.name, isShared: directory.get(list.id)?.isShared,
    enrolled: true, mode: list.mode, order: listProfile(list).groups.map(group => group.name), profileId: listProfile(list).id, syncMinutes: Number(read(intervalKey(list.id))) || null, autoCleanup: !!list.auto_cleanup, capitalizeItems: capitalizeItems(list.id),
    keepCompletedPrefixes: keepCompletedPrefixes(list.id),
    unenrollPending: !!read(unenrollKey(list.id)), lastRun: read("last:" + list.id), error: read("error:" + list.id),
  }));
  res.json(lists);
});
app.get("/api/list-directory", (_req, res) => {
  const enrolled = new Set((db.prepare("SELECT id FROM lists").all() as { id: string }[]).map(list => list.id));
  const lists = localDirectory().filter(list => !enrolled.has(list.id)).map(list => ({
    ...list, enrolled: false, mode: "off", order: [], autoCleanup: false, capitalizeItems: false, keepCompletedPrefixes: false,
  }));
  res.json({ lists, directoryReady: read(directoryKey) !== undefined, directoryError, syncing: !!directorySync, connected: !!read("username") });
});
app.post("/api/list-directory/refresh", (_req, res) => {
  if (!msal || !read("username")) { res.sendStatus(409); return; }
  void syncDirectory();
  res.sendStatus(204);
});
function profileRevision(profile: Profile) {
  return createHash("sha256").update(JSON.stringify(profile)).digest("hex");
}
app.get("/api/grouping-profiles", (_req, res) => {
  const lists = db.prepare("SELECT * FROM lists").all() as Enrolled[];
  res.json(profiles().map(profile => ({
    ...profile, revision: profileRevision(profile), usedBy: lists.filter(list => list.mode !== "off" && listProfile(list).id === profile.id).length,
  })));
});
app.put(groupingProfilePath, (req, res, next) => {
  const existing = profiles().find(profile => profile.id === req.params.id);
  const groups = existing && editableMatchGroups(existing.groups).map(({ name, matches, prefixes, matchPlurals }) => ({ name, matches, prefixes, matchPlurals }));
  const storedBytes = existing ? Buffer.byteLength(JSON.stringify({
    name: existing.name, revision: profileRevision(existing), allMatches: true, groups,
  })) : 0;
  // Accept the complete current editor payload plus 16 KiB for edits. New
  // profiles retain the general limit; no expanded parser runs before auth.
  express.json({ limit: storedBytes + 16 * 1024 })(req, res, next);
}, (req, res) => {
  const values = profiles();
  const existing = values.find(profile => profile.id === req.params.id);
  if (!existing && req.params.id !== "new") { res.sendStatus(404); return; }
  const { name, groups, allMatches, revision } = req.body ?? {};
  if (existing && revision !== undefined && revision !== profileRevision(existing)) {
    res.status(409).json({ error: "This grouping profile changed. Reopen Groupings to load the latest version before editing." });
    return;
  }
  if (typeof name !== "string" || !name.trim() || name.trim().length > 80
    || !Array.isArray(groups) || groups.length < 1 || groups.length > 30
    || !groups.every(group => typeof group?.name === "string" && !!group.name.trim() && group.name.trim().length <= 40
      && Array.isArray(group.matches) && group.matches.every((match: unknown) => typeof match === "string")
      && (group.matchPlurals === undefined || typeof group.matchPlurals === "boolean")
      && (allMatches !== true || Array.isArray(group.prefixes) && group.prefixes.every((prefix: unknown) => typeof prefix === "string")))) {
    res.status(400).json({ error: "Enter a profile name and between 1 and 30 named groups." });
    return;
  }
  const normalized = compactMatchGroups((groups as Profile["groups"]).map(group => {
    const matchPlurals = group.matchPlurals ?? existing?.groups.find(value => value.name === group.name)?.matchPlurals ?? false;
    const matches = group.matches.map(itemKey).filter(Boolean);
    return {
      name: group.name.trim(),
      matches,
      prefixes: group.prefixes?.map(itemKey).filter(Boolean), matchPlurals,
    };
  }));
  const names = normalized.map(group => itemKey(group.name));
  const matches = normalized.flatMap(group => group.matches);
  if (!normalized.some(group => group.name === "Other") || new Set(names).size !== names.length || new Set(matches).size !== matches.length) {
    res.status(400).json({ error: "Keep the Other group and use each group name and item match only once." });
    return;
  }
  const profile: Profile = {
    id: existing?.id ?? randomBytes(12).toString("hex"),
    grocery: existing?.grocery ?? false, ignoreQuantities: existing?.ignoreQuantities ?? false,
    name: name.trim(),
    groups: normalized.map(group => {
      const previous = existing?.groups.find(value => value.name === group.name);
      return { ...group, defaultMatches: allMatches === true ? [] : previous?.defaultMatches, prefixes: allMatches === true ? group.prefixes : previous?.prefixes };
    }),
  };
  groupingStore.save(profile);
  res.json(profile);
});
app.post("/api/lists/:id/enroll", async (req, res) => {
  const id = req.params.id;
  if (enrolledList(id)) { res.sendStatus(204); return; }
  if (!localDirectory().some(list => list.id === id)) { res.sendStatus(404); return; }
  const list = await graph<GraphList>("me/todo/lists/" + encodeURIComponent(id));
  db.prepare("INSERT OR IGNORE INTO lists (id, name, mode, aisle_order, auto_cleanup) VALUES (?, ?, 'off', ?, 0)").run(id, list.displayName, JSON.stringify(aisles));
  schedulePoll(0);
  res.sendStatus(204);
});
app.post("/api/lists/:id/unenroll", async (req, res) => {
  const list = enrolledList(req.params.id);
  if (!list) { res.sendStatus(204); return; }
  if (active.has(list.id)) {
    res.status(409).json({ error: "Wait for the current list run to finish, then try again." });
    return;
  }
  active.add(list.id);
  try {
    write(unenrollKey(list.id), "pending");
    const tracked = db.prepare("SELECT 1 FROM titles WHERE list_id = ? UNION ALL SELECT 1 FROM pending_titles WHERE list_id = ? LIMIT 1").get(list.id, list.id);
    if (tracked) {
      const path = taskPath(list.id);
      const tasks = await collection<Task>(path);
      const restored = planList({ ...list, mode: "off" }, tasks);
      for (const task of restored) {
        if (task.title === task.next) continue;
        const taskUrl = path + "/" + encodeURIComponent(task.id);
        const current = await graph<Task>(taskUrl);
        if (current.title !== task.title) continue;
        await graph(taskUrl, { title: task.next });
        db.transaction(() => {
          db.prepare("DELETE FROM titles WHERE list_id = ? AND task_id = ?").run(list.id, task.id);
          db.prepare("DELETE FROM pending_titles WHERE list_id = ? AND task_id = ?").run(list.id, task.id);
        })();
      }
    }
    db.transaction(() => {
      db.prepare("DELETE FROM lists WHERE id = ?").run(list.id);
      for (const table of ["titles", "pending_titles", "activity"]) {
        db.prepare("DELETE FROM " + table + " WHERE list_id = ?").run(list.id);
      }
      for (const key of [unenrollKey(list.id), settingsSyncKey(list.id), profileKey(list.id), intervalKey(list.id), capitalizeItemsKey(list.id), keepCompletedPrefixesKey(list.id), "snapshot:" + list.id, "last:" + list.id, "error:" + list.id]) {
        db.prepare("DELETE FROM state WHERE key = ?").run(key);
      }
    })();
    lastAttempts.delete(list.id);
    res.sendStatus(204);
  } catch {
    res.status(502).json({ error: "Unenrollment could not finish. Automatic runs are paused for this list. Retry unenrolling to finish restoring the item names." });
  } finally {
    active.delete(list.id);
    schedulePoll();
  }
});
app.put("/api/lists/:id", (req, res) => {
  const list = enrolledList(req.params.id);
  if (!list) { res.sendStatus(404); return; }
  const { mode, profileId, autoCleanup, syncMinutes, capitalizeItems: capitalize, keepCompletedPrefixes: keepPrefixes } = req.body ?? {};
  if (!modes.includes(mode) || !profiles().some(profile => profile.id === profileId)
    || typeof autoCleanup !== "boolean" || (syncMinutes !== null && !pollingOptions.includes(syncMinutes))) {
    res.status(400).json({ error: "Choose a valid grouping profile, prefix style and sync interval." });
    return;
  }
  if (capitalize !== undefined && typeof capitalize !== "boolean") {
    res.status(400).json({ error: "Choose whether to capitalize item names." });
    return;
  }
  if (keepPrefixes !== undefined && typeof keepPrefixes !== "boolean") {
    res.status(400).json({ error: "Choose whether to keep prefixes on completed items." });
    return;
  }
  if (read(unenrollKey(list.id))) { res.status(409).json({ error: "Finish unenrolling this list before changing its settings." }); return; }
  const updateTitles = mode !== list.mode
    || (mode !== "off" && profileId !== (read(profileKey(list.id)) ?? "groceries"))
    || (capitalize !== undefined && capitalize !== capitalizeItems(list.id))
    || (keepPrefixes !== undefined && keepPrefixes !== keepCompletedPrefixes(list.id));
  db.transaction(() => {
    db.prepare("UPDATE lists SET mode = ?, auto_cleanup = ? WHERE id = ?").run(mode, Number(autoCleanup), list.id);
    write(profileKey(list.id), profileId);
    if (capitalize !== undefined) write(capitalizeItemsKey(list.id), capitalize ? "1" : "0");
    if (keepPrefixes !== undefined) write(keepCompletedPrefixesKey(list.id), keepPrefixes ? "1" : "0");
    write(intervalKey(list.id), syncMinutes === null ? "" : String(syncMinutes));
    if (updateTitles) write(settingsSyncKey(list.id), randomBytes(16).toString("hex"));
  })();
  schedulePoll();
  res.sendStatus(204);
});
function enrolledList(id: string) {
  return db.prepare("SELECT * FROM lists WHERE id = ?").get(id) as Enrolled | undefined;
}
function knownList(id: string): Enrolled | undefined {
  const enrolled = enrolledList(id);
  if (enrolled) return enrolled;
  const entry = localDirectory().find(list => list.id === id);
  return entry ? { id, name: entry.displayName, mode: "off", aisle_order: "[]", auto_cleanup: 0 } : undefined;
}
app.get("/api/lists/:id", (req, res) => {
  const list = knownList(req.params.id);
  if (!list) { res.sendStatus(404); return; }
  const enrolled = !!enrolledList(list.id);
  res.json({
    id: list.id, displayName: list.name, isShared: localDirectory().find(value => value.id === list.id)?.isShared,
    enrolled, mode: list.mode, order: enrolled ? listProfile(list).groups.map(group => group.name) : [],
    profileId: enrolled ? listProfile(list).id : "groceries", syncMinutes: Number(read(intervalKey(list.id))) || null,
    autoCleanup: !!list.auto_cleanup, capitalizeItems: capitalizeItems(list.id), keepCompletedPrefixes: keepCompletedPrefixes(list.id), unenrollPending: !!read(unenrollKey(list.id)),
    lastRun: enrolled ? read("last:" + list.id) : readSnapshot(list.id)?.syncedAt, error: read("error:" + list.id),
  });
});
function refreshListSnapshot(list: Enrolled) {
  let refresh = snapshotRefreshes.get(list.id);
  if (!refresh) {
    refresh = performSnapshotRefresh(list).finally(() => { snapshotRefreshes.delete(list.id); });
    snapshotRefreshes.set(list.id, refresh);
  }
  return refresh;
}
async function performSnapshotRefresh(list: Enrolled) {
  active.add(list.id);
  try {
    await syncSnapshot(list);
    write("error:" + list.id, "");
  } catch {
    write("error:" + list.id, "Microsoft list could not be refreshed. Showing the last synced data.");
    throw new Error("Run failed. Microsoft list could not be refreshed. Try again.");
  } finally {
    active.delete(list.id);
    lastAttempts.set(list.id, Date.now());
    schedulePoll();
  }
}
app.post("/api/lists/:id/refresh", async (req, res) => {
  const list = knownList(req.params.id);
  if (!list) { res.sendStatus(404); return; }
  if ((active.has(list.id) && !snapshotRefreshes.has(list.id)) || read(unenrollKey(list.id))) {
    res.status(409).json({ error: "This list is busy. Try again when the current action finishes." });
    return;
  }
  await refreshListSnapshot(list);
  res.sendStatus(204);
});
app.post("/api/lists/:id/sync", async (req, res) => {
  const list = knownList(req.params.id);
  if (!list) { res.sendStatus(404); return; }
  if ((active.has(list.id) && !snapshotRefreshes.has(list.id)) || read(unenrollKey(list.id))) {
    res.status(409).json({ error: "This list is busy. Wait for the current run or finish unenrolling it." });
    return;
  }
  if (enrolledList(list.id)) {
    await snapshotRefreshes.get(list.id);
    if (active.has(list.id)) { res.status(409).json({ error: "This list is already syncing." }); return; }
    await run(enrolledList(list.id)!, true);
  }
  else await refreshListSnapshot(list);
  res.sendStatus(204);
});
app.get("/api/lists/:id/items", (req, res) => {
  if (!knownList(req.params.id)) { res.sendStatus(404); return; }
  const snapshot = readSnapshot(req.params.id);
  res.json({ items: snapshot?.items ?? [], completed: snapshot?.completed ?? [], syncedAt: snapshot?.syncedAt ?? null });
});
app.route("/api/lists/:id/items/:taskId/group").all((req, res, next) => {
  const list = enrolledList(req.params.id);
  const item = list && readSnapshot(list.id)?.items.find(value => value.id === req.params.taskId);
  if (!list || list.mode === "off" || !item || read(unenrollKey(list.id)) || !itemKey(item.name)) {
    res.status(409).json({ error: "This item is no longer available for grouping. Refresh the list and try again." });
    return;
  }
  const profile = listProfile(list);
  res.locals.itemGroup = { name: itemKey(item.name), profile };
  next();
}).get((_req, res) => {
  const { name, profile } = res.locals.itemGroup as { name: string; profile: Profile };
  res.json({
    name, profileId: profile.id, profileName: profile.name, revision: profileRevision(profile),
    group: profileMatcher(profile)(name), groups: profile.groups.map(group => group.name),
  });
}).put((req, res) => {
  const { name, profile } = res.locals.itemGroup as { name: string; profile: Profile };
  const { name: expectedName, profileId, revision, group } = req.body ?? {};
  if (expectedName !== name || profileId !== profile.id || revision !== profileRevision(profile)) {
    res.status(409).json({ error: "This item or grouping profile changed. Reopen the item to load the latest version." });
    return;
  }
  if (!profile.groups.some(value => value.name === group)) {
    res.status(400).json({ error: "Choose a group from the current profile." });
    return;
  }
  const updated = assignProfileItem(profile, name, group);
  groupingStore.save(updated);
  res.json({ revision: profileRevision(updated) });
});
async function checklistFlags(path: string) {
  try {
    const steps = await graph<{ value: unknown[] }>(path + "/checklistItems");
    return steps.value.length ? ["Checklist steps"] : [];
  } catch {
    return ["Checklist could not be checked"];
  }
}
function detailFlags(task: Task) {
  const flags: string[] = [];
  if (task.body?.content?.trim()) flags.push("Notes");
  if (task.hasAttachments) flags.push("Attachments");
  return flags;
}
type Check = { flags: string[]; modified?: string; expires: number };
type DuplicateCopy = ReturnType<typeof previewCopy>;
type Snapshot = {
  syncedAt: string;
  items: { id: string; name: string; title?: string; aisle: string }[];
  completed?: { id: string; name: string; title?: string }[];
  duplicates: { key: string; name: string; keep: DuplicateCopy; copies: DuplicateCopy[] }[];
  checks: Record<string, Check>;
};
function readSnapshot(listId: string): Snapshot | undefined {
  const stored = read("snapshot:" + listId);
  return stored ? JSON.parse(stored) as Snapshot : undefined;
}
function previewCopy(task: Task, flags: string[] = []) {
  return {
    id: task.id, title: task.title, completed: task.status === "completed",
    date: task.status === "completed" ? task.completedDateTime?.dateTime ?? task.createdDateTime : task.createdDateTime,
    flags,
  };
}
async function syncSnapshot(list: Enrolled, tasks?: Task[]) {
  const client = msal;
  const account = read("account");
  const path = taskPath(list.id);
  const planned = planList(list, tasks ?? await collection<Task>(path));
  // Read and save the current shared profile without an await between them. Another
  // list sync or settings edit must not be overwritten by an older profile snapshot.
  const enrolled = enrolledList(list.id);
  if (client === msal && account === read("account") && enrolled && enrolled.mode !== "off" && !read(unenrollKey(list.id))) {
    const profile = listProfile(enrolled);
    const updated = discoverProfileItems(profile, planned.filter(task => task.status !== "completed").map(task => task.base));
    if (updated !== profile) groupingStore.save(updated);
  }
  const groups = duplicateGroups(planned);
  const previous = readSnapshot(list.id);
  const checks = new Map<string, Check>();
  const copies = groups.flatMap(group => group.copies);
  for (let index = 0; index < copies.length; index += 5) {
    await Promise.all(copies.slice(index, index + 5).map(async task => {
      const cached = previous?.checks[task.id];
      if (cached && cached.modified === task.lastModifiedDateTime && cached.expires > Date.now()) {
        checks.set(task.id, cached);
        return;
      }
      const flags = await checklistFlags(path + "/" + encodeURIComponent(task.id));
      checks.set(task.id, { flags, modified: task.lastModifiedDateTime, expires: Date.now() + (flags.includes("Checklist could not be checked") ? 0 : 10 * 60_000) });
    }));
  }
  if (client !== msal || account !== read("account")) return;
  const snapshot: Snapshot = {
    syncedAt: new Date().toISOString(),
    items: planned.filter(task => task.status !== "completed").map(({ id, base, title, aisle }) => ({ id, name: base, title, aisle })),
    completed: planned.filter(task => task.status === "completed").map(({ id, base, title }) => ({ id, name: base, title })),
    duplicates: groups.map(({ key, keep, copies }) => ({
      key, name: keep.base, keep: previewCopy(keep),
      copies: copies.map(task => previewCopy(task, [...detailFlags(task), ...(checks.get(task.id)?.flags ?? [])])),
    })),
    checks: Object.fromEntries(checks),
  };
  write("snapshot:" + list.id, JSON.stringify(snapshot));
}
app.get("/api/lists/:id/duplicates", (req, res) => {
  if (!knownList(req.params.id)) { res.sendStatus(404); return; }
  const snapshot = readSnapshot(req.params.id);
  res.json({ groups: snapshot?.duplicates ?? [], syncedAt: snapshot?.syncedAt ?? null });
});

type ProposedDuplicate = { id: string; keepId: string; key: string; completed: boolean; keepCompleted: boolean };

type DuplicateRemovalProgress = { status: "running"; operationId?: string; processed: number; total: number };
type DuplicateRemovalRun = DuplicateRemovalProgress
  | { status: "finished"; removed: number; skipped: number; failed: number }
  | { status: "failed"; error: string };
const duplicateRemovalRuns = new Map<string, DuplicateRemovalRun>();

async function removeDuplicates(list: Enrolled, proposed?: ProposedDuplicate[], progress?: DuplicateRemovalProgress) {
  const path = taskPath(list.id);
  const groups = new Map(duplicateGroups(planList(list, await collection<Task>(path))).map(group => [group.key, group]));
  const proposals = proposed ?? [...groups.values()].flatMap(group => group.copies.map(copy => ({
    id: copy.id, key: group.key, keepId: group.keep.id,
    completed: copy.status === "completed", keepCompleted: group.keep.status === "completed",
  })));
  const requests = new Map(proposals.map(copy => [copy.id, copy]));
  let removed = 0;
  let skipped = 0;
  let failed = 0;
  for (const request of requests.values()) {
    if (!proposed && !enrolledList(list.id)?.auto_cleanup) break;
    try {
      const group = groups.get(request.key);
      const copy = group?.copies.find(task => task.id === request.id);
      if (!group || !copy || group.keep.id !== request.keepId
        || (group.keep.status === "completed") !== request.keepCompleted
        || (copy.status === "completed") !== request.completed) {
        skipped++;
        continue;
      }
      const copyPath = path + "/" + encodeURIComponent(copy.id);
      const keepPath = path + "/" + encodeURIComponent(group.keep.id);
      if (detailFlags(copy).length || (await checklistFlags(copyPath)).length) {
        skipped++;
        continue;
      }
      const [latestCopy, latestKeep] = await Promise.all([graph<Task>(copyPath), graph<Task>(keepPath)]);
      const latest = planList(list, [latestCopy, latestKeep]);
      if (latestCopy.status !== copy.status || latestKeep.status !== group.keep.status
        || latest.some(task => itemKey(task.base) !== group.key) || detailFlags(latestCopy).length) {
        skipped++;
        continue;
      }
      if (!proposed && !enrolledList(list.id)?.auto_cleanup) break;
      await graph(copyPath, undefined, "DELETE");
      removed++;
      log(list.id, (proposed ? "Removed duplicate: " : "Automatically removed duplicate: ") + latestCopy.title);
    } catch {
      failed++;
    } finally {
      if (progress) progress.processed++;
    }
  }
  return { removed, skipped, failed };
}

app.get("/api/lists/:id/duplicates/progress", (req, res) => {
  if (!knownList(req.params.id)) { res.sendStatus(404); return; }
  const run = duplicateRemovalRuns.get(req.params.id);
  if (req.query.operationId !== undefined) {
    // Support progress polling from clients already open during an update.
    res.json(run?.status === "running" && run.operationId === req.query.operationId
      ? { processed: run.processed, total: run.total }
      : null);
    return;
  }
  res.json(run ?? null);
});

app.post(duplicateRemovalPath, async (req, res) => {
  const list = knownList(req.params.id);
  if (!list) { res.sendStatus(404); return; }
  const proposed = req.body?.proposed;
  if (!Array.isArray(proposed) || !proposed.length || !proposed.every(copy =>
    typeof copy?.id === "string" && typeof copy.keepId === "string" && typeof copy.key === "string"
    && typeof copy.completed === "boolean" && typeof copy.keepCompleted === "boolean")) {
    res.status(400).json({ error: "Refresh the duplicate preview before removing copies." });
    return;
  }
  if (active.has(list.id) || read(unenrollKey(list.id))) {
    res.status(409).json({ error: "Wait for the current list run or finish unenrolling it, then try again." });
    return;
  }
  const copies = proposed as ProposedDuplicate[];
  const progress: DuplicateRemovalProgress = {
    status: "running",
    operationId: typeof req.body.operationId === "string" ? req.body.operationId : undefined,
    processed: 0,
    total: new Set(copies.map(copy => copy.id)).size,
  };
  active.add(list.id);
  duplicateRemovalRuns.set(list.id, progress);
  const job = finishDuplicateRemoval(list, copies, progress);
  if (req.body.background === true) {
    void job.catch(() => undefined);
    res.status(202).json(progress);
  } else {
    res.json(await job);
  }
});
async function finishDuplicateRemoval(list: Enrolled, copies: ProposedDuplicate[], progress: DuplicateRemovalProgress) {
  try {
    const result = await removeDuplicates(list, copies, progress);
    if (result.removed) await syncSnapshot(list).catch(() => undefined);
    duplicateRemovalRuns.set(list.id, { status: "finished", ...result });
    return result;
  } catch (error) {
    duplicateRemovalRuns.set(list.id, { status: "failed", error: requestErrorMessage(error) });
    throw error;
  } finally {
    active.delete(list.id);
    schedulePoll();
  }
}

app.get("/api/lists/:id/activity", (req, res) => {
  if (!knownList(req.params.id)) { res.sendStatus(404); return; }
  res.json(db.prepare("SELECT created, message FROM activity WHERE list_id = ? ORDER BY id DESC LIMIT 100").all(req.params.id));
});
app.use("/api", (_req, res) => { res.sendStatus(404); });
app.use("/calendar-feeds", (_req, res) => { res.sendStatus(404); });
const client = resolve("dist/client");
app.use(express.static(client));
app.get(/.*/, (_req, res) => { res.sendFile(resolve(client, "index.html")); });
function requestErrorMessage(error: unknown) {
  return error instanceof Error && (error.message.startsWith("Microsoft Graph returned") || error.message.startsWith("Run failed") || error.message.startsWith("Grouping profiles:"))
    ? error.message : "Request failed. Check your Microsoft connection and try again.";
}
const handleError: express.ErrorRequestHandler = (error: Error & { type?: string }, _req, res, _next) => {
  if (error.type === "entity.too.large") {
    res.status(413).json({ error: "This request exceeds GraphRelay’s size limit." });
    return;
  }
  res.status(502).json({ error: requestErrorMessage(error) });
};
app.use(handleError);
app.listen(Number(env.PORT ?? 9304));
