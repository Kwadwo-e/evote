const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const DATA_DIR = process.env.MYVOTE_DATA_DIR || path.join(ROOT_DIR, "data");
const DB_PATH = path.join(DATA_DIR, "myvote-database.json");
const PORT = Number(process.env.PORT || getArg("--port") || 4173);
const HOST = process.env.HOST || getArg("--host") || "0.0.0.0";
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const SESSION_COOKIE = "myvote_session";
const PASSWORD_ITERATIONS = 120000;

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8"
};

function getArg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : "";
}

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString("hex")}`;
}

function normalizeIndex(indexNumber) {
  return String(indexNumber || "").trim().replace(/\s+/g, "").toUpperCase();
}

function cleanName(value) {
  return String(value || "").trim().replace(/\s+/g, " ");
}

function createPasswordHash(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto
    .pbkdf2Sync(String(password), salt, PASSWORD_ITERATIONS, 64, "sha512")
    .toString("hex");
  return { salt, hash };
}

function verifyPassword(password, user) {
  if (!user || !user.passwordHash || !user.salt) return false;
  const candidate = createPasswordHash(password, user.salt).hash;
  const left = Buffer.from(candidate, "hex");
  const right = Buffer.from(user.passwordHash, "hex");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function ensureDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_PATH)) {
    const { salt, hash } = createPasswordHash("ChangeMe@2026");
    const createdAt = nowIso();
    const db = {
      meta: {
        app: "MyVote",
        createdAt,
        updatedAt: createdAt,
        schemaVersion: 1
      },
      users: [
        {
          id: "usr_admin",
          role: "admin",
          fullName: "Election Administrator",
          indexNumber: "EC-ADMIN",
          salt,
          passwordHash: hash,
          status: "accepted",
          createdAt,
          updatedAt: createdAt
        }
      ],
      elections: [],
      candidates: [],
      votes: [],
      audit: [],
      sessions: []
    };
    saveDb(db);
  }
}

function loadDb() {
  ensureDb();
  return JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
}

function saveDb(db) {
  db.meta.updatedAt = nowIso();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tempPath = `${DB_PATH}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(db, null, 2)}\n`);
  fs.renameSync(tempPath, DB_PATH);
}

function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return (raw || req.socket.remoteAddress || "").split(",")[0].trim();
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    role: user.role,
    fullName: user.fullName,
    indexNumber: user.indexNumber,
    status: user.status,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt
  };
}

function logAudit(db, req, type, details = {}, user = null, session = null) {
  db.audit.unshift({
    id: makeId("aud"),
    type,
    userId: user ? user.id : details.userId || null,
    role: user ? user.role : details.role || null,
    indexNumber: user ? user.indexNumber : normalizeIndex(details.indexNumber || ""),
    ipAddress: clientIp(req),
    userAgent: req.headers["user-agent"] || "",
    sessionId: session ? session.id : details.sessionId || null,
    details,
    createdAt: nowIso()
  });
  if (db.audit.length > 20000) {
    db.audit = db.audit.slice(0, 20000);
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || "";
  return Object.fromEntries(
    header
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const splitAt = part.indexOf("=");
        if (splitAt < 0) return [part, ""];
        return [
          decodeURIComponent(part.slice(0, splitAt)),
          decodeURIComponent(part.slice(splitAt + 1))
        ];
      })
  );
}

function setSessionCookie(res, sessionId) {
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE}=${encodeURIComponent(
      sessionId
    )}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 12}`
  );
}

function clearSessionCookie(res) {
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`
  );
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request is too large."), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(Object.assign(new Error("Invalid JSON request body."), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(payload));
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

function sendDownload(res, filename, payload) {
  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(payload, null, 2));
}

function currentSession(req, db) {
  const cookies = parseCookies(req);
  const sessionId = cookies[SESSION_COOKIE];
  if (!sessionId) return { session: null, user: null };
  const session = db.sessions.find((item) => item.id === sessionId && !item.logoutAt);
  if (!session) return { session: null, user: null };
  const user = db.users.find((item) => item.id === session.userId);
  if (!user) return { session: null, user: null };
  return { session, user };
}

function requireRole(req, res, db, role) {
  const auth = currentSession(req, db);
  if (!auth.user || auth.user.role !== role) {
    sendError(res, 401, "Please log in again.");
    return null;
  }
  if (role === "voter" && auth.user.status !== "accepted") {
    sendError(res, 403, "This voter account is not accepted for voting.");
    return null;
  }
  return auth;
}

function validatePassword(password) {
  return String(password || "").length >= 6;
}

function validatePhotoDataUrl(value) {
  if (!value) return "";
  const photo = String(value);
  if (photo.length > 6 * 1024 * 1024) {
    throw Object.assign(new Error("Candidate photo is too large."), { status: 400 });
  }
  if (!/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(photo)) {
    throw Object.assign(new Error("Candidate photo must be an image file."), { status: 400 });
  }
  return photo;
}

function electionStatus(election, date = new Date()) {
  const start = new Date(election.startAt);
  const end = new Date(election.endAt);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return "invalid";
  if (date < start) return "upcoming";
  if (date > end) return "closed";
  return "active";
}

function assertValidElectionWindow(startAt, endAt) {
  const start = new Date(startAt);
  const end = new Date(endAt);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw Object.assign(new Error("Enter valid opening and expiring date/time values."), {
      status: 400
    });
  }
  if (end <= start) {
    throw Object.assign(new Error("The expiring date/time must be after the opening date/time."), {
      status: 400
    });
  }
}

function eligibleIndexNumbersFromBody(db, body) {
  const accepted = new Set(
    db.users
      .filter((user) => user.role === "voter" && user.status === "accepted")
      .map((user) => user.indexNumber)
  );
  const incoming = Array.isArray(body.eligibleIndexNumbers)
    ? body.eligibleIndexNumbers
    : String(body.eligibleIndexNumbers || "")
        .split(/[\s,;]+/)
        .filter(Boolean);
  return [...new Set(incoming.map(normalizeIndex).filter((item) => accepted.has(item)))].sort();
}

function summarizeElection(db, election, voter = null) {
  const candidates = db.candidates.filter((candidate) => candidate.electionId === election.id);
  const votes = db.votes.filter((vote) => vote.electionId === election.id);
  const voterVotes = voter
    ? votes.filter((vote) => vote.voterUserId === voter.id || vote.voterIndexNumber === voter.indexNumber)
    : [];
  return {
    ...election,
    status: electionStatus(election),
    candidateCount: candidates.length,
    voteCount: votes.length,
    positionCount: new Set(candidates.map((candidate) => candidate.position)).size,
    voterHasVoted: voterVotes.length > 0
  };
}

function buildResults(db, electionId) {
  const election = db.elections.find((item) => item.id === electionId);
  if (!election) return null;
  const candidates = db.candidates.filter((candidate) => candidate.electionId === electionId);
  const votes = db.votes.filter((vote) => vote.electionId === electionId);
  const totalsByPosition = {};
  for (const vote of votes) {
    totalsByPosition[vote.position] = (totalsByPosition[vote.position] || 0) + 1;
  }
  const votedIndexes = new Set(votes.map((vote) => vote.voterIndexNumber));
  const rows = candidates
    .map((candidate) => {
      const voteCount = votes.filter((vote) => vote.candidateId === candidate.id).length;
      const totalForPosition = totalsByPosition[candidate.position] || 0;
      return {
        candidateId: candidate.id,
        fullName: candidate.fullName,
        position: candidate.position,
        votes: voteCount,
        percentage: totalForPosition ? Number(((voteCount / totalForPosition) * 100).toFixed(2)) : 0
      };
    })
    .sort((a, b) => a.position.localeCompare(b.position) || b.votes - a.votes || a.fullName.localeCompare(b.fullName));
  return {
    election: summarizeElection(db, election),
    eligibleVoters: election.eligibleIndexNumbers.length,
    votersWhoSubmitted: votedIndexes.size,
    rows
  };
}

async function handleApi(req, res, url) {
  const method = req.method || "GET";
  const pathname = url.pathname;
  const db = loadDb();

  try {
    if (method === "GET" && pathname === "/api/meta") {
      sendJson(res, 200, {
        app: "MyVote",
        serverTime: nowIso(),
        host: HOST,
        port: PORT,
        networkUrls: networkUrls()
      });
      return;
    }

    if (method === "GET" && pathname === "/api/session") {
      const auth = currentSession(req, db);
      if (auth.session && auth.user) {
        auth.session.lastSeenAt = nowIso();
        saveDb(db);
      }
      sendJson(res, 200, {
        user: publicUser(auth.user),
        session: auth.session
          ? {
              id: auth.session.id,
              createdAt: auth.session.createdAt,
              lastSeenAt: auth.session.lastSeenAt
            }
          : null
      });
      return;
    }

    if (method === "POST" && pathname === "/api/register") {
      const body = await parseJsonBody(req);
      const fullName = cleanName(body.fullName);
      const indexNumber = normalizeIndex(body.indexNumber);
      if (!fullName || !indexNumber || !validatePassword(body.password)) {
        sendError(res, 400, "Enter full name, index number, and a password of at least 6 characters.");
        return;
      }
      if (db.users.some((user) => user.indexNumber === indexNumber)) {
        sendError(res, 409, "This index number is already registered.");
        return;
      }
      const { salt, hash } = createPasswordHash(body.password);
      const createdAt = nowIso();
      const user = {
        id: makeId("usr"),
        role: "voter",
        fullName,
        indexNumber,
        salt,
        passwordHash: hash,
        status: "pending",
        createdAt,
        updatedAt: createdAt
      };
      db.users.push(user);
      logAudit(db, req, "voter_registered", { indexNumber }, user);
      saveDb(db);
      sendJson(res, 201, { voter: publicUser(user) });
      return;
    }

    if (method === "POST" && pathname === "/api/login") {
      const body = await parseJsonBody(req);
      const indexNumber = normalizeIndex(body.indexNumber);
      const portal = body.portal === "admin" ? "admin" : "voter";
      const user = db.users.find((item) => item.indexNumber === indexNumber);
      const passwordOk = verifyPassword(body.password, user);
      const roleOk = user && ((portal === "admin" && user.role === "admin") || (portal === "voter" && user.role === "voter"));
      const statusOk = user && (user.role === "admin" || user.status === "accepted");

      if (!user || !passwordOk || !roleOk || !statusOk) {
        logAudit(db, req, "login_failed", {
          indexNumber,
          portal,
          reason: !user || !passwordOk || !roleOk ? "invalid_credentials" : `account_${user.status}`
        });
        saveDb(db);
        sendError(
          res,
          401,
          user && user.role === "voter" && user.status !== "accepted"
            ? `This voter account is ${user.status}.`
            : "Invalid login details."
        );
        return;
      }

      const createdAt = nowIso();
      const session = {
        id: makeId("ses"),
        userId: user.id,
        role: user.role,
        indexNumber: user.indexNumber,
        createdAt,
        lastSeenAt: createdAt,
        logoutAt: null,
        secondsSpent: 0,
        ipAddress: clientIp(req),
        userAgent: req.headers["user-agent"] || ""
      };
      db.sessions.unshift(session);
      logAudit(db, req, "login_success", { indexNumber, portal }, user, session);
      saveDb(db);
      setSessionCookie(res, session.id);
      sendJson(res, 200, { user: publicUser(user) });
      return;
    }

    if (method === "POST" && pathname === "/api/logout") {
      const auth = currentSession(req, db);
      if (auth.session) {
        const end = Date.now();
        const start = new Date(auth.session.createdAt).getTime();
        auth.session.logoutAt = nowIso();
        auth.session.lastSeenAt = auth.session.logoutAt;
        auth.session.secondsSpent = Math.max(0, Math.round((end - start) / 1000));
        logAudit(db, req, "logout", { secondsSpent: auth.session.secondsSpent }, auth.user, auth.session);
        saveDb(db);
      }
      clearSessionCookie(res);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && pathname === "/api/heartbeat") {
      const auth = currentSession(req, db);
      if (auth.session) {
        const end = Date.now();
        const start = new Date(auth.session.createdAt).getTime();
        auth.session.lastSeenAt = nowIso();
        auth.session.secondsSpent = Math.max(0, Math.round((end - start) / 1000));
        saveDb(db);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname.startsWith("/api/admin/")) {
      await handleAdminApi(req, res, url, db);
      return;
    }

    if (pathname.startsWith("/api/voter/")) {
      await handleVoterApi(req, res, url, db);
      return;
    }

    sendError(res, 404, "API route not found.");
  } catch (error) {
    const status = error.status || 500;
    if (status >= 500) console.error(error);
    sendError(res, status, error.message || "Server error.");
  }
}

async function handleAdminApi(req, res, url, db) {
  const method = req.method || "GET";
  const pathname = url.pathname;
  const auth = requireRole(req, res, db, "admin");
  if (!auth) return;

  if (method === "GET" && pathname === "/api/admin/dashboard") {
    sendJson(res, 200, {
      voters: db.users.filter((user) => user.role === "voter").map(publicUser),
      elections: db.elections.map((election) => summarizeElection(db, election)),
      candidates: db.candidates,
      results: db.elections.map((election) => buildResults(db, election.id)),
      audit: db.audit.slice(0, 500),
      sessions: db.sessions.slice(0, 500)
    });
    return;
  }

  if (method === "PATCH" && pathname === "/api/admin/settings") {
    const body = await parseJsonBody(req);
    const nextAdminId = normalizeIndex(body.adminId || auth.user.indexNumber);
    if (!nextAdminId) {
      sendError(res, 400, "Admin ID is required.");
      return;
    }
    if (!verifyPassword(body.currentPassword, auth.user)) {
      sendError(res, 403, "Current password is incorrect.");
      return;
    }
    if (db.users.some((user) => user.id !== auth.user.id && user.indexNumber === nextAdminId)) {
      sendError(res, 409, "This Admin ID is already in use.");
      return;
    }
    const newPassword = String(body.newPassword || "");
    if (newPassword && !validatePassword(newPassword)) {
      sendError(res, 400, "New password must be at least 6 characters.");
      return;
    }

    const previousAdminId = auth.user.indexNumber;
    auth.user.indexNumber = nextAdminId;
    if (newPassword) {
      const { salt, hash } = createPasswordHash(newPassword);
      auth.user.salt = salt;
      auth.user.passwordHash = hash;
    }
    auth.user.updatedAt = nowIso();
    for (const session of db.sessions) {
      if (session.userId === auth.user.id) session.indexNumber = auth.user.indexNumber;
    }
    logAudit(
      db,
      req,
      "admin_updated_settings",
      {
        adminIdChanged: previousAdminId !== nextAdminId,
        passwordChanged: Boolean(newPassword)
      },
      auth.user,
      auth.session
    );
    saveDb(db);
    sendJson(res, 200, { user: publicUser(auth.user) });
    return;
  }

  if (method === "POST" && pathname === "/api/admin/voters") {
    const body = await parseJsonBody(req);
    const fullName = cleanName(body.fullName);
    const indexNumber = normalizeIndex(body.indexNumber);
    const status = ["accepted", "pending", "suspended"].includes(body.status) ? body.status : "accepted";
    if (!fullName || !indexNumber || !validatePassword(body.password)) {
      sendError(res, 400, "Enter full name, index number, and a password of at least 6 characters.");
      return;
    }
    if (db.users.some((user) => user.indexNumber === indexNumber)) {
      sendError(res, 409, "This index number is already registered.");
      return;
    }
    const { salt, hash } = createPasswordHash(body.password);
    const createdAt = nowIso();
    const voter = {
      id: makeId("usr"),
      role: "voter",
      fullName,
      indexNumber,
      salt,
      passwordHash: hash,
      status,
      createdAt,
      updatedAt: createdAt
    };
    db.users.push(voter);
    logAudit(db, req, "admin_created_voter", { voterId: voter.id, indexNumber }, auth.user, auth.session);
    saveDb(db);
    sendJson(res, 201, { voter: publicUser(voter) });
    return;
  }

  const voterMatch = pathname.match(/^\/api\/admin\/voters\/([^/]+)$/);
  if (voterMatch && method === "PATCH") {
    const body = await parseJsonBody(req);
    const voter = db.users.find((user) => user.id === voterMatch[1] && user.role === "voter");
    if (!voter) {
      sendError(res, 404, "Voter not found.");
      return;
    }
    if (body.fullName !== undefined) voter.fullName = cleanName(body.fullName);
    if (body.status !== undefined && ["accepted", "pending", "suspended"].includes(body.status)) {
      voter.status = body.status;
    }
    if (body.password) {
      if (!validatePassword(body.password)) {
        sendError(res, 400, "Password must be at least 6 characters.");
        return;
      }
      const { salt, hash } = createPasswordHash(body.password);
      voter.salt = salt;
      voter.passwordHash = hash;
    }
    voter.updatedAt = nowIso();
    logAudit(db, req, "admin_updated_voter", { voterId: voter.id, status: voter.status }, auth.user, auth.session);
    saveDb(db);
    sendJson(res, 200, { voter: publicUser(voter) });
    return;
  }

  if (voterMatch && method === "DELETE") {
    const voter = db.users.find((user) => user.id === voterMatch[1] && user.role === "voter");
    if (!voter) {
      sendError(res, 404, "Voter not found.");
      return;
    }
    db.users = db.users.filter((user) => user.id !== voter.id);
    for (const election of db.elections) {
      election.eligibleIndexNumbers = election.eligibleIndexNumbers.filter((item) => item !== voter.indexNumber);
    }
    logAudit(db, req, "admin_deleted_voter", { voterId: voter.id, indexNumber: voter.indexNumber }, auth.user, auth.session);
    saveDb(db);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === "POST" && pathname === "/api/admin/elections") {
    const body = await parseJsonBody(req);
    const title = cleanName(body.title);
    assertValidElectionWindow(body.startAt, body.endAt);
    if (!title) {
      sendError(res, 400, "Election title is required.");
      return;
    }
    const createdAt = nowIso();
    const election = {
      id: makeId("ele"),
      title,
      startAt: new Date(body.startAt).toISOString(),
      endAt: new Date(body.endAt).toISOString(),
      eligibleIndexNumbers: eligibleIndexNumbersFromBody(db, body),
      createdAt,
      updatedAt: createdAt
    };
    db.elections.unshift(election);
    logAudit(db, req, "admin_created_election", { electionId: election.id, title }, auth.user, auth.session);
    saveDb(db);
    sendJson(res, 201, { election: summarizeElection(db, election) });
    return;
  }

  const electionMatch = pathname.match(/^\/api\/admin\/elections\/([^/]+)$/);
  if (electionMatch && method === "PATCH") {
    const body = await parseJsonBody(req);
    const election = db.elections.find((item) => item.id === electionMatch[1]);
    if (!election) {
      sendError(res, 404, "Election not found.");
      return;
    }
    const nextStartAt = body.startAt ? new Date(body.startAt).toISOString() : election.startAt;
    const nextEndAt = body.endAt ? new Date(body.endAt).toISOString() : election.endAt;
    assertValidElectionWindow(nextStartAt, nextEndAt);
    if (body.title !== undefined) election.title = cleanName(body.title);
    election.startAt = nextStartAt;
    election.endAt = nextEndAt;
    if (body.eligibleIndexNumbers !== undefined) {
      election.eligibleIndexNumbers = eligibleIndexNumbersFromBody(db, body);
    }
    election.updatedAt = nowIso();
    logAudit(db, req, "admin_updated_election", { electionId: election.id }, auth.user, auth.session);
    saveDb(db);
    sendJson(res, 200, { election: summarizeElection(db, election) });
    return;
  }

  if (electionMatch && method === "DELETE") {
    const election = db.elections.find((item) => item.id === electionMatch[1]);
    if (!election) {
      sendError(res, 404, "Election not found.");
      return;
    }
    db.elections = db.elections.filter((item) => item.id !== election.id);
    db.candidates = db.candidates.filter((candidate) => candidate.electionId !== election.id);
    db.votes = db.votes.filter((vote) => vote.electionId !== election.id);
    logAudit(db, req, "admin_deleted_election", { electionId: election.id, title: election.title }, auth.user, auth.session);
    saveDb(db);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === "POST" && pathname === "/api/admin/candidates") {
    const body = await parseJsonBody(req);
    const election = db.elections.find((item) => item.id === body.electionId);
    const fullName = cleanName(body.fullName);
    const position = cleanName(body.position);
    if (!election || !fullName || !position) {
      sendError(res, 400, "Select an election and enter candidate full name and position.");
      return;
    }
    const photoDataUrl = validatePhotoDataUrl(body.photoDataUrl);
    if (!photoDataUrl) {
      sendError(res, 400, "Candidate photo is required.");
      return;
    }
    const createdAt = nowIso();
    const candidate = {
      id: makeId("can"),
      electionId: election.id,
      fullName,
      position,
      photoDataUrl,
      createdAt,
      updatedAt: createdAt
    };
    db.candidates.push(candidate);
    logAudit(db, req, "admin_created_candidate", { candidateId: candidate.id, electionId: election.id }, auth.user, auth.session);
    saveDb(db);
    sendJson(res, 201, { candidate });
    return;
  }

  const candidateMatch = pathname.match(/^\/api\/admin\/candidates\/([^/]+)$/);
  if (candidateMatch && method === "PATCH") {
    const body = await parseJsonBody(req);
    const candidate = db.candidates.find((item) => item.id === candidateMatch[1]);
    if (!candidate) {
      sendError(res, 404, "Candidate not found.");
      return;
    }
    if (body.fullName !== undefined) candidate.fullName = cleanName(body.fullName);
    if (body.position !== undefined) candidate.position = cleanName(body.position);
    if (body.electionId !== undefined && db.elections.some((item) => item.id === body.electionId)) {
      candidate.electionId = body.electionId;
    }
    if (body.photoDataUrl !== undefined) candidate.photoDataUrl = validatePhotoDataUrl(body.photoDataUrl);
    candidate.updatedAt = nowIso();
    logAudit(db, req, "admin_updated_candidate", { candidateId: candidate.id }, auth.user, auth.session);
    saveDb(db);
    sendJson(res, 200, { candidate });
    return;
  }

  if (candidateMatch && method === "DELETE") {
    const candidate = db.candidates.find((item) => item.id === candidateMatch[1]);
    if (!candidate) {
      sendError(res, 404, "Candidate not found.");
      return;
    }
    if (db.votes.some((vote) => vote.candidateId === candidate.id)) {
      sendError(res, 409, "This candidate already has votes and cannot be deleted.");
      return;
    }
    db.candidates = db.candidates.filter((item) => item.id !== candidate.id);
    logAudit(db, req, "admin_deleted_candidate", { candidateId: candidate.id }, auth.user, auth.session);
    saveDb(db);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === "GET" && pathname === "/api/admin/results") {
    const electionId = url.searchParams.get("electionId");
    const result = buildResults(db, electionId);
    if (!result) {
      sendError(res, 404, "Election not found.");
      return;
    }
    sendJson(res, 200, result);
    return;
  }

  if (method === "GET" && pathname === "/api/admin/audit") {
    sendJson(res, 200, {
      audit: db.audit.slice(0, 2000),
      sessions: db.sessions.slice(0, 2000)
    });
    return;
  }

  if (method === "GET" && pathname === "/api/admin/database/download") {
    logAudit(db, req, "admin_downloaded_database", {}, auth.user, auth.session);
    saveDb(db);
    sendDownload(res, `myvote-database-${new Date().toISOString().slice(0, 10)}.json`, loadDb());
    return;
  }

  sendError(res, 404, "Admin API route not found.");
}

async function handleVoterApi(req, res, url, db) {
  const method = req.method || "GET";
  const pathname = url.pathname;
  const auth = requireRole(req, res, db, "voter");
  if (!auth) return;

  if (method === "GET" && pathname === "/api/voter/elections") {
    const elections = db.elections
      .filter((election) => election.eligibleIndexNumbers.includes(auth.user.indexNumber))
      .map((election) => summarizeElection(db, election, auth.user));
    sendJson(res, 200, { elections });
    return;
  }

  const ballotMatch = pathname.match(/^\/api\/voter\/ballot\/([^/]+)$/);
  if (ballotMatch && method === "GET") {
    const election = db.elections.find((item) => item.id === ballotMatch[1]);
    if (!election || !election.eligibleIndexNumbers.includes(auth.user.indexNumber)) {
      sendError(res, 403, "You are not registered for this election.");
      return;
    }
    if (electionStatus(election) !== "active") {
      sendError(res, 403, "This election is not currently open.");
      return;
    }
    if (db.votes.some((vote) => vote.electionId === election.id && vote.voterUserId === auth.user.id)) {
      sendError(res, 409, "You have already submitted your vote for this election.");
      return;
    }
    const candidates = db.candidates.filter((candidate) => candidate.electionId === election.id);
    sendJson(res, 200, {
      election: summarizeElection(db, election, auth.user),
      candidates
    });
    return;
  }

  if (method === "POST" && pathname === "/api/voter/vote") {
    const body = await parseJsonBody(req);
    const election = db.elections.find((item) => item.id === body.electionId);
    if (!election || !election.eligibleIndexNumbers.includes(auth.user.indexNumber)) {
      sendError(res, 403, "You are not registered for this election.");
      return;
    }
    if (electionStatus(election) !== "active") {
      sendError(res, 403, "This election is not currently open.");
      return;
    }
    if (db.votes.some((vote) => vote.electionId === election.id && vote.voterUserId === auth.user.id)) {
      sendError(res, 409, "You have already submitted your vote for this election.");
      return;
    }

    const candidates = db.candidates.filter((candidate) => candidate.electionId === election.id);
    const positions = [...new Set(candidates.map((candidate) => candidate.position))];
    if (!positions.length) {
      sendError(res, 400, "This election has no candidates yet.");
      return;
    }

    const selections = body.selections || {};
    const createdAt = nowIso();
    const votes = [];
    for (const position of positions) {
      const candidateId = selections[position];
      const candidate = candidates.find((item) => item.id === candidateId && item.position === position);
      if (!candidate) {
        sendError(res, 400, `Select one candidate for ${position}.`);
        return;
      }
      votes.push({
        id: makeId("vot"),
        electionId: election.id,
        candidateId: candidate.id,
        position,
        voterUserId: auth.user.id,
        voterIndexNumber: auth.user.indexNumber,
        ipAddress: clientIp(req),
        createdAt
      });
    }
    db.votes.push(...votes);
    logAudit(
      db,
      req,
      "vote_submitted",
      { electionId: election.id, positions: positions.length },
      auth.user,
      auth.session
    );
    saveDb(db);
    sendJson(res, 201, { ok: true });
    return;
  }

  sendError(res, 404, "Voter API route not found.");
}

function safeStaticPath(urlPath) {
  const decoded = decodeURIComponent(urlPath.split("?")[0]);
  const normalized = path.normalize(decoded).replace(/^(\.\.[/\\])+/, "");
  const target = path.join(PUBLIC_DIR, normalized === "/" ? "index.html" : normalized);
  if (!target.startsWith(PUBLIC_DIR)) return null;
  return target;
}

function serveStatic(req, res, url) {
  let target = safeStaticPath(url.pathname);
  if (!target) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    target = path.join(target, "index.html");
  }
  if (!fs.existsSync(target)) {
    target = path.join(PUBLIC_DIR, "index.html");
  }
  const ext = path.extname(target);
  const cache = ext === ".html" ? "no-store" : "public, max-age=3600";
  res.writeHead(200, {
    "Content-Type": CONTENT_TYPES[ext] || "application/octet-stream",
    "Cache-Control": cache
  });
  fs.createReadStream(target).pipe(res);
}

function networkUrls() {
  const urls = [`http://localhost:${PORT}`];
  for (const net of Object.values(os.networkInterfaces())) {
    for (const item of net || []) {
      if (item.family === "IPv4" && !item.internal) {
        urls.push(`http://${item.address}:${PORT}`);
      }
    }
  }
  return [...new Set(urls)];
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  if (url.pathname.startsWith("/api/")) {
    handleApi(req, res, url);
    return;
  }
  serveStatic(req, res, url);
});

ensureDb();
server.listen(PORT, HOST, () => {
  console.log("MyVote is running.");
  for (const url of networkUrls()) console.log(`  ${url}`);
  console.log("Default E.C. login: EC-ADMIN / ChangeMe@2026");
});
