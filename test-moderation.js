const assert = require("node:assert/strict");
const fs = require("node:fs");
const { IncomingMessage, ServerResponse } = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Duplex } = require("node:stream");
const { after, test } = require("node:test");

// Run from the repo root with `node test-moderation.js`, or pass the repo path.
const backend = path.resolve(process.argv[2] ?? __dirname, "backend");
const backendRequire = require("node:module").createRequire(path.join(backend, "package.json"));
const express = backendRequire("express");
const jwt = backendRequire("jsonwebtoken");
const isBlockedWord = backendRequire("./badwordsReviewer");
const blockedWord = fs.readFileSync(path.join(backend, "data", "badwords.txt"), "utf8")
  .split(/\r?\n/).map((word) => word.trim()).find((word) => /^[a-z]+$/i.test(word));
assert.ok(blockedWord, "The moderation dictionary must contain a word to test");

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "vol-dining-moderation-"));
const originalDirectory = process.cwd();
const originalSecret = process.env.JWT_SECRET;
const testSecret = "vol-dining-local-moderation-test";
const app = express();
app.use(express.json());

let db;
after(() => {
  db?.close();
  fs.rmSync(path.join(directory, "users.db"), { force: true });
  fs.rmdirSync(directory);
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
});

// The backend opens users.db relative to its working directory on import.
process.env.JWT_SECRET = testSecret;
try {
  process.chdir(directory);
  db = backendRequire("./db");
  app.use("/api", backendRequire("./routes/community"));
  app.use("/api", backendRequire("./routes/review"));
} finally {
  process.chdir(originalDirectory);
}

const minute = 60_000;
const day = 24 * 60 * minute;
const photo = Buffer.from([0xff, 0xd8, 0xff]).toString("base64");
let nextUserId = 0;
const account = () => jwt.sign({ userId: ++nextUserId }, testSecret);

// Pass real Node request/response objects through Express without a TCP port.
function request(method, route, { token, data } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const socket = new Duplex({
      read() {},
      write(chunk, encoding, done) { chunks.push(Buffer.from(chunk)); done(); },
    });
    const req = new IncomingMessage(socket);
    const res = new ServerResponse(req);
    req.method = method;
    req.url = `/api${route}`;
    req.httpVersion = "1.1";
    req.httpVersionMajor = 1;
    req.httpVersionMinor = 1;
    if (token) req.headers.authorization = `Bearer ${token}`;
    if (data !== undefined) {
      const isText = typeof data === "string";
      const body = Buffer.from(isText ? data : JSON.stringify(data));
      req.headers["content-type"] = isText ? "text/plain" : "application/json";
      req.headers["content-length"] = String(body.length);
      req.push(body);
    }
    req.push(null);
    res.assignSocket(socket);
    res.on("error", reject);
    res.on("finish", () => {
      const raw = Buffer.concat(chunks);
      const headers = res.getHeaders();
      const text = raw.subarray(raw.indexOf("\r\n\r\n") + 4).toString("utf8");
      socket.destroy();
      try {
        const body = String(headers["content-type"]).includes("application/json") ? JSON.parse(text) : text;
        resolve({ status: res.statusCode, headers, body });
      } catch (error) {
        reject(error);
      }
    });
    app(req, res);
  });
}

const send = (route, token, data) => request("POST", route, { token, data });
const get = (route, token) => request("GET", route, { token });

function expectStatus(response, status) {
  assert.equal(response.status, status, `Expected HTTP ${status}; got ${response.status} ${JSON.stringify(response.body)}`);
  return response.body;
}

async function createPost(token = account()) {
  return expectStatus(await send("/community/posts", token, { text: "Lunch update" }), 201);
}

async function createReply(post, token = account()) {
  const route = `/community/posts/${post.id}`;
  expectStatus(await send(`${route}/replies`, token, { text: "Thanks for sharing" }), 201);
  const thread = expectStatus(await get(route, token), 200);
  return thread.replies[0];
}

const submissionCases = [
  { name: "posts", perMinute: 3, perDay: 20, route: () => "/community/posts", data: { text: "Lunch update" } },
  { name: "replies", perMinute: 6, perDay: 50, route: (post) => `/community/posts/${post.id}/replies`, data: { text: "Thanks for sharing" } },
  { name: "photo uploads", perMinute: 8, perDay: 30, route: () => "/community/images", data: photo },
];

for (const { name, perMinute, perDay, route, data } of submissionCases) {
  test(`${name} enforce both limits per account and reopen as submissions expire`, async (t) => {
    const path = route(await createPost());
    const token = account();
    const start = Date.now();
    let now = start;
    t.mock.method(Date, "now", () => now);

    for (let count = 0; count < perDay; count++) {
      if (count === perMinute) {
        const blocked = await send(path, token, data);
        assert.match(expectStatus(blocked, 429).error, /Try again in 60 seconds/);
        assert.equal(blocked.headers["retry-after"], "60");
        expectStatus(await send(path, account(), data), 201);
      }
      now = start + Math.floor(count / perMinute) * minute;
      expectStatus(await send(path, token, data), 201);
    }

    now = start + day - 1;
    const blocked = await send(path, token, data);
    assert.match(expectStatus(blocked, 429).error, new RegExp(`Daily limit of ${perDay} ${name} reached`));
    assert.equal(blocked.headers["retry-after"], "1");
    expectStatus(await send(path, account(), data), 201);

    now++;
    for (let count = 0; count < perMinute; count++) {
      expectStatus(await send(path, token, data), 201);
    }
    assert.equal((await send(path, token, data)).status, 429);
  });
}

test("Community writes require authentication and posts omit author identifiers", async () => {
  expectStatus(await send("/community/posts", undefined, { text: "Lunch update" }), 401);
  expectStatus(await send("/community/posts", "invalid-token", { text: "Lunch update" }), 401);
  const post = await createPost();
  const visible = expectStatus(await get(`/community/posts/${post.id}`, account()), 200).post;
  assert.equal(visible.isMine, false);
  for (const key of ["user_id", "userId", "email"]) assert.equal(Object.hasOwn(visible, key), false);
});

test("the word filter covers posts, replies, poll options, dish names, and reviews", async () => {
  const text = `(${blockedWord.toUpperCase()}!)`;
  assert.ok(isBlockedWord(text));
  const post = await createPost();
  const cases = [
    ["/community/posts", { text }],
    [`/community/posts/${post.id}/replies`, { text }],
    ["/community/posts", { text: "Which side?", pollOptions: ["Fries", text] }],
    ["/community/posts", { text: "Lunch update", tag: "rocky-top", dish: { name: text, rating: "up" } }],
    ["/reviews", { review: text }],
  ];
  for (const [route, data] of cases) {
    assert.match(expectStatus(await send(route, account(), data), 400).error, /inappropriate language/i);
  }
  expectStatus(await send("/reviews", undefined, { review: "Good service" }), 201);
});

test("the word filter catches common obfuscation", () => {
  assert.equal(isBlockedWord("f u c k"), true);
  assert.equal(isBlockedWord("f.u.c.k"), true);
  assert.equal(isBlockedWord("f4ck"), true);
  assert.equal(isBlockedWord("fuuuck"), true);
  assert.equal(isBlockedWord("Lunch was pleasant"), false);
});

for (const type of ["post", "reply"]) {
  test(`${type} reports hide content from the reporter and require three unique reports to hide it from everyone`, async () => {
    const post = await createPost();
    const route = `/community/posts/${post.id}`;
    const target = type === "post" ? post : await createReply(post);
    const reporter = account();
    const observer = account();
    const report = async (token) => expectStatus(await send("/community/report", token, { type, id: target.id }), 201);
    const visible = async (token) => {
      const response = await get(route, token);
      if (type === "post" && response.status === 404) return false;
      const thread = expectStatus(response, 200);
      return type === "post" || thread.replies.some((reply) => reply.id === target.id);
    };

    await report(reporter);
    assert.equal(await visible(reporter), false);
    await report(reporter);
    await report(reporter);
    await report(account());
    assert.equal(await visible(observer), true);
    await report(account());
    assert.equal(await visible(observer), false);
    if (type === "post") {
      const feed = expectStatus(await get("/community/posts", observer), 200);
      assert.equal(feed.some((entry) => entry.id === target.id), false);
    }
  });
}

test("five distinct downvotes hide a post, and removing a vote makes it visible again", async () => {
  const post = await createPost();
  const observer = account();
  const firstVoter = account();
  const vote = async (token, value) => expectStatus(await send("/community/vote", token, { type: "post", id: post.id, value }), 200);
  for (let duplicate = 0; duplicate < 5; duplicate++) {
    assert.equal((await vote(firstVoter, -1)).score, -1);
  }
  for (let score = -2; score >= -4; score--) {
    assert.equal((await vote(account(), -1)).score, score);
  }
  const route = `/community/posts/${post.id}`;
  expectStatus(await get(route, observer), 200);
  const lastVoter = account();
  assert.equal((await vote(lastVoter, -1)).score, -5);
  expectStatus(await get(route, observer), 404);
  assert.equal((await vote(lastVoter, 0)).score, -4);
  expectStatus(await get(route, observer), 200);
});

test("uploads reject non-images, posts require owned images, and only authors can delete posts", async () => {
  const owner = account();
  const other = account();
  expectStatus(await send("/community/images", owner, Buffer.from("plain text").toString("base64")), 400);
  const upload = expectStatus(await send("/community/images", owner, photo), 201);
  expectStatus(await send("/community/posts", other, { image: upload.image }), 400);
  const post = expectStatus(await send("/community/posts", owner, { image: upload.image }), 201);
  const route = `/community/posts/${post.id}`;
  expectStatus(await request("DELETE", route, { token: other }), 403);
  expectStatus(await request("DELETE", route, { token: owner }), 200);
  expectStatus(await get(route, other), 404);
});