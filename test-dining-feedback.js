const assert = require("node:assert/strict");
const fs = require("node:fs");
const { IncomingMessage, ServerResponse } = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { Duplex } = require("node:stream");
const { after, beforeEach, test } = require("node:test");

// Run from the repo root with `node test-dining-feedback.js`, or pass the repo path.
const backend = path.resolve(process.argv[2] ?? __dirname, "backend");
const backendRequire = require("node:module").createRequire(path.join(backend, "package.json"));
const express = backendRequire("express");
const jwt = backendRequire("jsonwebtoken");
const {
  getMostRecentResetKey,
  getNextResetTimestamp,
  isCrowdReportingAllowed,
  reconcileCrowdReportReset,
} = backendRequire("./crowdSchedule");

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "vol-dining-feedback-"));
const originalDirectory = process.cwd();
const originalSecret = process.env.JWT_SECRET;
const testSecret = "vol-dining-local-feedback-test";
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
  app.use("/api", backendRequire("./routes/crowd"));
  app.use("/api", backendRequire("./routes/review"));
} finally {
  process.chdir(originalDirectory);
}

let nextUserId = 0;
const account = () => {
  const id = ++nextUserId;
  return { id, token: jwt.sign({ userId: id }, testSecret) };
};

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

const rockyCrowd = "/crowd/rocky-top";
const stokelyCrowd = "/crowd/stokely";
const rockyReviews = "/reviews/rocky-top";
const stokelyReviews = "/reviews/stokely";
const emptyCrowd = { level: null, reportCount: 0, myLevel: null, updatedAt: null };
const emptyReviews = { averageCleanliness: null, averageService: null, reviewCount: 0, myReview: null };

beforeEach((t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 8, 17) });
  db.exec("DELETE FROM crowd_reports; DELETE FROM dining_hall_reviews;");
  db.prepare("DELETE FROM crowd_reset_state").run();
});

test("crowd reports average across accounts and editing a report keeps the count", async () => {
  const first = account().token;
  const second = account().token;
  const observer = account().token;
  assert.deepEqual(expectStatus(await get(rockyCrowd, observer), 200), emptyCrowd);

  expectStatus(await send(rockyCrowd, first, { level: "low" }), 201);
  expectStatus(await send(rockyCrowd, second, { level: "high" }), 201);
  const original = expectStatus(await get(rockyCrowd, first), 200);
  assert.equal(original.level, "medium");
  assert.equal(original.reportCount, 2);
  assert.equal(original.myLevel, "low");
  assert.ok(Number.isFinite(Date.parse(original.updatedAt)));

  expectStatus(await send(rockyCrowd, first, { level: "very-high" }), 201);
  const updated = expectStatus(await get(rockyCrowd, first), 200);
  assert.equal(updated.level, "very-high", "The average of 4 and 3 should round to 4");
  assert.equal(updated.reportCount, 2);
  assert.equal(updated.myLevel, "very-high");
  assert.equal(expectStatus(await get(rockyCrowd, second), 200).myLevel, "high");
  assert.equal(expectStatus(await get(rockyCrowd, observer), 200).myLevel, null);

  assert.deepEqual(expectStatus(await get(stokelyCrowd, first), 200), emptyCrowd);
  expectStatus(await send(stokelyCrowd, first, { level: "low" }), 201);
  assert.equal(expectStatus(await get(stokelyCrowd, first), 200).reportCount, 1);
  assert.deepEqual(expectStatus(await get(rockyCrowd, first), 200), updated);
});

test("crowd reports older than two hours expire and resubmitting makes one current report", async () => {
  const stale = account();
  const recent = account();
  expectStatus(await send(rockyCrowd, stale.token, { level: "very-high" }), 201);
  expectStatus(await send(rockyCrowd, recent.token, { level: "low" }), 201);

  // Use SQLite's clock because the production query calculates age in SQLite.
  const setAge = db.prepare(`
    UPDATE crowd_reports SET reported_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)
    WHERE location_id = 'rocky-top' AND user_id = ?
    RETURNING reported_at
  `);
  setAge.get("-121 minutes", stale.id);
  const insideWindow = setAge.get("-119 minutes", recent.id).reported_at;
  assert.deepEqual(expectStatus(await get(rockyCrowd, stale.token), 200), {
    level: "low", reportCount: 1, myLevel: null, updatedAt: insideWindow,
  });
  assert.equal(expectStatus(await get(rockyCrowd, recent.token), 200).myLevel, "low");

  setAge.get("-121 minutes", recent.id);
  assert.deepEqual(expectStatus(await get(rockyCrowd, stale.token), 200), emptyCrowd);
  expectStatus(await send(rockyCrowd, stale.token, { level: "medium" }), 201);
  const refreshed = expectStatus(await get(rockyCrowd, stale.token), 200);
  assert.equal(refreshed.level, "medium");
  assert.equal(refreshed.reportCount, 1);
  assert.equal(refreshed.myLevel, "medium");
  assert.ok(Date.parse(refreshed.updatedAt) > Date.parse(insideWindow));
});

test("crowd reports reject unknown halls and invalid levels", async () => {
  const { token } = account();
  expectStatus(await get("/crowd/unknown", token), 404);
  expectStatus(await send("/crowd/unknown", token, { level: "low" }), 404);
  for (const data of [{}, { level: 2 }, { level: "busy" }]) {
    expectStatus(await send(rockyCrowd, token, data), 400);
  }
  assert.deepEqual(expectStatus(await get(rockyCrowd, token), 200), emptyCrowd);
});

test("crowd reporting closes at 10:30 PM and reopens at 7:00 AM Eastern", async (t) => {
  const { token } = account();
  t.mock.timers.setTime(Date.UTC(2026, 11, 8, 12, 0));
  expectStatus(await send(rockyCrowd, token, { level: "low" }), 201);

  t.mock.timers.setTime(Date.UTC(2026, 11, 9, 3, 29));
  assert.equal(isCrowdReportingAllowed(new Date()), true);
  expectStatus(await send(rockyCrowd, token, { level: "high" }), 201);

  t.mock.timers.setTime(Date.UTC(2026, 11, 9, 3, 30));
  assert.equal(isCrowdReportingAllowed(new Date()), false);
  expectStatus(await send(rockyCrowd, token, { level: "very-high" }), 403);

  t.mock.timers.setTime(Date.UTC(2026, 11, 9, 12, 0));
  assert.equal(isCrowdReportingAllowed(new Date()), true);

  assert.equal(isCrowdReportingAllowed(new Date("2026-07-08T10:59:00.000Z")), false);
  assert.equal(isCrowdReportingAllowed(new Date("2026-07-08T11:00:00.000Z")), true);
  assert.equal(isCrowdReportingAllowed(new Date("2026-07-09T02:29:00.000Z")), true);
  assert.equal(isCrowdReportingAllowed(new Date("2026-07-09T02:30:00.000Z")), false);
});

test("crowd reports are cleared at the reset and on startup after a missed reset", async (t) => {
  const { token } = account();
  expectStatus(await send(rockyCrowd, token, { level: "medium" }), 201);
  assert.equal(getMostRecentResetKey(new Date("2026-12-09T03:29:59.000Z")), "2026-12-07");
  assert.equal(getMostRecentResetKey(new Date("2026-12-09T03:30:00.000Z")), "2026-12-08");

  const resetTime = new Date("2026-12-09T03:30:00.000Z");
  assert.equal(getNextResetTimestamp(new Date("2026-12-08T17:00:00.000Z")), resetTime.getTime());
  assert.equal(reconcileCrowdReportReset(db, resetTime), true);
  assert.deepEqual(expectStatus(await get(rockyCrowd, token), 200), emptyCrowd);

  expectStatus(await send(rockyCrowd, token, { level: "high" }), 201);
  const nextDay = new Date("2026-12-10T12:00:00.000Z");
  assert.equal(reconcileCrowdReportReset(db, nextDay), true);
  assert.deepEqual(expectStatus(await get(rockyCrowd, token), 200), emptyCrowd);
});

test("rating averages are independent, edits replace prior ratings, and halls stay separate", async () => {
  const first = account().token;
  const second = account().token;
  const observer = account().token;
  assert.deepEqual(expectStatus(await get(rockyReviews, observer), 200), emptyReviews);

  const firstRating = { cleanliness: 1, service: 5 };
  const secondRating = { cleanliness: 4, service: 2 };
  expectStatus(await send(rockyReviews, first, firstRating), 201);
  const created = expectStatus(await send(rockyReviews, second, secondRating), 201);
  assert.equal(created.averageCleanliness, 2.5);
  assert.equal(created.averageService, 3.5);
  assert.equal(created.reviewCount, 2);
  assert.deepEqual(created.myReview, secondRating);

  const edit = { cleanliness: 3, service: 1 };
  expectStatus(await send(rockyReviews, first, edit), 201);
  const updated = expectStatus(await get(rockyReviews, first), 200);
  assert.deepEqual(updated, {
    averageCleanliness: 3.5, averageService: 1.5, reviewCount: 2, myReview: edit,
  });
  assert.deepEqual(expectStatus(await get(rockyReviews, second), 200).myReview, secondRating);
  assert.equal(expectStatus(await get(rockyReviews, observer), 200).myReview, null);

  assert.deepEqual(expectStatus(await get(stokelyReviews, first), 200), emptyReviews);
  expectStatus(await send(stokelyReviews, first, { cleanliness: 5, service: 4 }), 201);
  assert.equal(expectStatus(await get(stokelyReviews, first), 200).reviewCount, 1);
  assert.deepEqual(expectStatus(await get(rockyReviews, first), 200), updated);
});

test("dining hall ratings expire 48 hours after their most recent submission", async () => {
  const expired = account();
  const recent = account();
  expectStatus(await send(rockyReviews, expired.token, { cleanliness: 5, service: 5 }), 201);
  expectStatus(await send(rockyReviews, recent.token, { cleanliness: 3, service: 4 }), 201);

  const ageReview = db.prepare(`
    UPDATE dining_hall_reviews
    SET submitted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)
    WHERE location_id = 'rocky-top' AND user_id = ?
  `);
  ageReview.run("-49 hours", expired.id);
  ageReview.run("-47 hours", recent.id);

  assert.deepEqual(expectStatus(await get(rockyReviews, expired.token), 200), {
    averageCleanliness: 3,
    averageService: 4,
    reviewCount: 1,
    myReview: null,
  });
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM dining_hall_reviews WHERE user_id = ?").get(expired.id).count,
    0
  );
});

test("ratings reject unknown halls, missing scores, and values outside the integer 1–5 range", async () => {
  const { token } = account();
  expectStatus(await get("/reviews/unknown", token), 404);
  expectStatus(await send("/reviews/unknown", token, { cleanliness: 3, service: 3 }), 404);

  const valid = { cleanliness: 3, service: 4 };
  expectStatus(await send(rockyReviews, token, valid), 201);
  for (const field of ["cleanliness", "service"]) {
    for (const invalid of [undefined, 0, 6, 2.5, "3"]) {
      expectStatus(await send(rockyReviews, token, { ...valid, [field]: invalid }), 400);
    }
  }
  assert.deepEqual(expectStatus(await get(rockyReviews, token), 200), {
    averageCleanliness: 3, averageService: 4, reviewCount: 1, myReview: valid,
  });
});

test("crowd and ratings routes require authentication for reads and writes", async () => {
  for (const [route, data] of [
    [rockyCrowd, { level: "low" }],
    [rockyReviews, { cleanliness: 3, service: 3 }],
  ]) {
    expectStatus(await get(route), 401);
    expectStatus(await send(route, undefined, data), 401);
    expectStatus(await get(route, "invalid-token"), 401);
    expectStatus(await send(route, "invalid-token", data), 401);
  }
  const { token } = account();
  assert.deepEqual(expectStatus(await get(rockyCrowd, token), 200), emptyCrowd);
  assert.deepEqual(expectStatus(await get(rockyReviews, token), 200), emptyReviews);
});