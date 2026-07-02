const app = document.querySelector("#app");
const toastNode = document.querySelector("#toast");

const state = {
  view: "home",
  user: null,
  admin: null,
  voter: null,
  adminTab: "overview",
  ballot: null,
  selectedResultsElectionId: "",
  editingElectionId: "",
  meta: null,
  loading: true
};

const escapeMap = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#039;"
};

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => escapeMap[char]);
}

function groupBy(items, key) {
  return items.reduce((groups, item) => {
    const group = item[key] || "Unassigned";
    groups[group] = groups[group] || [];
    groups[group].push(item);
    return groups;
  }, {});
}

function initials(name) {
  return String(name || "MV")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join("");
}

function formatDate(value) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return "Invalid date";
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(date);
}

function formatInputDate(date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

function parseIndexNumbersText(value) {
  return String(value || "")
    .split(/\s+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function formatDuration(seconds) {
  const value = Number(seconds || 0);
  const mins = Math.floor(value / 60);
  const secs = value % 60;
  if (mins >= 60) {
    const hours = Math.floor(mins / 60);
    return `${hours}h ${mins % 60}m`;
  }
  return `${mins}m ${secs}s`;
}

function showToast(message) {
  toastNode.textContent = message;
  toastNode.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toastNode.classList.remove("show"), 3200);
}

function getVoterUrl() {
  const urls = state.meta?.networkUrls || [];
  return (
    urls.find((url) => !/localhost|127\.0\.0\.1|\[::1\]/i.test(url)) ||
    urls[0] ||
    window.location.origin
  );
}

function qrMultiply(left, right) {
  let result = 0;
  for (let i = 0; i < 8; i += 1) {
    if (right & 1) result ^= left;
    const carry = left & 0x80;
    left = (left << 1) & 0xff;
    if (carry) left ^= 0x1d;
    right >>>= 1;
  }
  return result;
}

function qrReedSolomonDivisor(degree) {
  const result = Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < result.length; j += 1) {
      result[j] = qrMultiply(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = qrMultiply(root, 0x02);
  }
  return result;
}

function qrReedSolomonRemainder(data, divisor) {
  const result = Array(divisor.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ result.shift();
    result.push(0);
    for (let i = 0; i < result.length; i += 1) {
      result[i] ^= qrMultiply(divisor[i], factor);
    }
  }
  return result;
}

function qrBitsToCodewords(bits, dataCodewords) {
  const capacity = dataCodewords * 8;
  bits.push(...Array(Math.min(4, capacity - bits.length)).fill(0));
  while (bits.length % 8 !== 0) bits.push(0);
  const bytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    bytes.push(bits.slice(i, i + 8).reduce((value, bit) => (value << 1) | bit, 0));
  }
  for (let pad = 0xec; bytes.length < dataCodewords; pad ^= 0xec ^ 0x11) {
    bytes.push(pad);
  }
  return bytes;
}

function qrAppendBits(bits, value, length) {
  for (let i = length - 1; i >= 0; i -= 1) {
    bits.push((value >>> i) & 1);
  }
}

function qrFormatBits(mask) {
  let data = (0x01 << 3) | mask;
  let bits = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((bits >>> i) & 1) bits ^= 0x537 << (i - 10);
  }
  return ((data << 10) | bits) ^ 0x5412;
}

function qrMaskApplies(mask, row, col) {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function qrPenaltyScore(modules) {
  const size = modules.length;
  let score = 0;
  let dark = 0;

  function scoreRun(length) {
    if (length >= 5) score += 3 + length - 5;
  }

  for (let row = 0; row < size; row += 1) {
    let runColor = modules[row][0];
    let runLength = 1;
    for (let col = 1; col < size; col += 1) {
      if (modules[row][col] === runColor) {
        runLength += 1;
      } else {
        scoreRun(runLength);
        runColor = modules[row][col];
        runLength = 1;
      }
    }
    scoreRun(runLength);
  }

  for (let col = 0; col < size; col += 1) {
    let runColor = modules[0][col];
    let runLength = 1;
    for (let row = 1; row < size; row += 1) {
      if (modules[row][col] === runColor) {
        runLength += 1;
      } else {
        scoreRun(runLength);
        runColor = modules[row][col];
        runLength = 1;
      }
    }
    scoreRun(runLength);
  }

  for (let row = 0; row < size - 1; row += 1) {
    for (let col = 0; col < size - 1; col += 1) {
      const color = modules[row][col];
      if (color === modules[row][col + 1] && color === modules[row + 1][col] && color === modules[row + 1][col + 1]) {
        score += 3;
      }
    }
  }

  function hasFinderPattern(line, index) {
    const pattern =
      line[index] &&
      !line[index + 1] &&
      line[index + 2] &&
      line[index + 3] &&
      line[index + 4] &&
      !line[index + 5] &&
      line[index + 6];
    const before = index >= 4 && !line[index - 1] && !line[index - 2] && !line[index - 3] && !line[index - 4];
    const after =
      index + 10 < line.length &&
      !line[index + 7] &&
      !line[index + 8] &&
      !line[index + 9] &&
      !line[index + 10];
    return pattern && (before || after);
  }

  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col <= size - 7; col += 1) {
      if (hasFinderPattern(modules[row], col)) score += 40;
    }
  }

  for (let col = 0; col < size; col += 1) {
    const column = modules.map((row) => row[col]);
    for (let row = 0; row <= size - 7; row += 1) {
      if (hasFinderPattern(column, row)) score += 40;
    }
  }

  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (modules[row][col]) dark += 1;
    }
  }
  const total = size * size;
  const balance = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  return score + Math.max(0, balance) * 10;
}

function makeQrSvg(text) {
  const bytes = [...new TextEncoder().encode(text)];
  const version = bytes.length <= 32 ? 2 : 5;
  const size = 17 + version * 4;
  const dataCodewords = version === 2 ? 34 : 108;
  const errorCodewords = version === 2 ? 10 : 26;
  const alignmentPosition = version === 2 ? 18 : 30;
  const maxBytes = version === 2 ? 32 : 106;
  const modules = Array.from({ length: size }, () => Array(size).fill(false));
  const reserved = Array.from({ length: size }, () => Array(size).fill(false));

  if (bytes.length > maxBytes) {
    throw new Error("The network address is too long for the front-page QR code.");
  }

  function setFunction(row, col, dark) {
    if (row < 0 || row >= size || col < 0 || col >= size) return;
    modules[row][col] = dark;
    reserved[row][col] = true;
  }

  function drawFinder(row, col) {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) {
        const rr = row + dy;
        const cc = col + dx;
        const dark =
          dx >= 0 &&
          dx <= 6 &&
          dy >= 0 &&
          dy <= 6 &&
          (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4));
        setFunction(rr, cc, dark);
      }
    }
  }

  function drawAlignment(row, col) {
    for (let dy = -2; dy <= 2; dy += 1) {
      for (let dx = -2; dx <= 2; dx += 1) {
        setFunction(row + dy, col + dx, Math.max(Math.abs(dx), Math.abs(dy)) === 2 || (dx === 0 && dy === 0));
      }
    }
  }

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);
  drawAlignment(alignmentPosition, alignmentPosition);

  for (let i = 8; i < size - 8; i += 1) {
    setFunction(6, i, i % 2 === 0);
    setFunction(i, 6, i % 2 === 0);
  }

  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      setFunction(8, i, false);
      setFunction(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFunction(size - 1 - i, 8, false);
    setFunction(8, size - 1 - i, false);
  }
  setFunction(size - 8, 8, true);

  const baseModules = modules.map((row) => row.slice());
  const baseReserved = reserved.map((row) => row.slice());
  const bits = [];
  qrAppendBits(bits, 0x4, 4);
  qrAppendBits(bits, bytes.length, 8);
  for (const byte of bytes) qrAppendBits(bits, byte, 8);
  const data = qrBitsToCodewords(bits, dataCodewords);
  const ecc = qrReedSolomonRemainder(data, qrReedSolomonDivisor(errorCodewords));
  const codewords = [...data, ...ecc];
  const codewordBits = [];
  for (const byte of codewords) qrAppendBits(codewordBits, byte, 8);
  codewordBits.push(...Array(7).fill(0));

  function drawFormat(target, mask) {
    const format = qrFormatBits(mask);
    for (let i = 0; i <= 5; i += 1) target[8][i] = Boolean((format >>> i) & 1);
    target[8][7] = Boolean((format >>> 6) & 1);
    target[8][8] = Boolean((format >>> 7) & 1);
    target[7][8] = Boolean((format >>> 8) & 1);
    for (let i = 9; i < 15; i += 1) target[14 - i][8] = Boolean((format >>> i) & 1);
    for (let i = 0; i < 8; i += 1) target[size - 1 - i][8] = Boolean((format >>> i) & 1);
    for (let i = 8; i < 15; i += 1) target[8][size - 15 + i] = Boolean((format >>> i) & 1);
    target[size - 8][8] = true;
  }

  function makeMaskedModules(mask) {
    const target = baseModules.map((row) => row.slice());
    let bitIndex = 0;
    let upward = true;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert += 1) {
        const row = upward ? size - 1 - vert : vert;
        for (let j = 0; j < 2; j += 1) {
          const col = right - j;
          if (!baseReserved[row][col]) {
            target[row][col] = Boolean(codewordBits[bitIndex] || 0) !== qrMaskApplies(mask, row, col);
            bitIndex += 1;
          }
        }
      }
      upward = !upward;
    }
    drawFormat(target, mask);
    return target;
  }

  let bestModules = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = makeMaskedModules(mask);
    const score = qrPenaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestModules = candidate;
    }
  }

  const quiet = 4;
  const viewBox = size + quiet * 2;
  let path = "";
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (bestModules[row][col]) path += `M${col + quiet} ${row + quiet}h1v1h-1z`;
    }
  }
  return `
    <svg class="qr-svg" viewBox="0 0 ${viewBox} ${viewBox}" role="img" aria-label="QR code for ${escapeHtml(text)}" shape-rendering="crispEdges">
      <rect width="${viewBox}" height="${viewBox}" fill="#fff"></rect>
      <path fill="#1d2522" d="${path}"></path>
    </svg>
  `;
}

async function api(path, options = {}) {
  const fetchOptions = {
    method: options.method || "GET",
    credentials: "same-origin",
    headers: options.body === undefined ? {} : { "Content-Type": "application/json" }
  };
  if (options.body !== undefined) {
    fetchOptions.body = JSON.stringify(options.body);
  }
  const response = await fetch(path, fetchOptions);
  const type = response.headers.get("content-type") || "";
  const payload = type.includes("application/json") ? await response.json() : await response.text();
  if (!response.ok) {
    throw new Error(payload.error || `Request failed with status ${response.status}.`);
  }
  return payload;
}

async function readFileAsDataUrl(file) {
  if (!file || !file.size) return "";
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Unable to read selected image."));
    reader.readAsDataURL(file);
  });
}

function setLoading(isLoading) {
  state.loading = isLoading;
  render();
}

async function refreshAdmin() {
  state.admin = await api("/api/admin/dashboard");
  if (!state.selectedResultsElectionId && state.admin.elections.length) {
    state.selectedResultsElectionId = state.admin.elections[0].id;
  }
}

async function refreshVoter() {
  state.voter = await api("/api/voter/elections");
}

async function loadSession() {
  setLoading(true);
  try {
    state.meta = await api("/api/meta");
    const session = await api("/api/session");
    state.user = session.user;
    if (state.user?.role === "admin") await refreshAdmin();
    if (state.user?.role === "voter") await refreshVoter();
  } catch (error) {
    showToast(error.message);
  } finally {
    setLoading(false);
  }
}

function render() {
  if (state.loading) {
    app.innerHTML = `<section class="panel"><div class="panel-body"><p class="empty-state">Loading MyVote...</p></div></section>`;
    return;
  }

  if (state.user?.role === "admin") {
    renderAdmin();
    return;
  }

  if (state.user?.role === "voter") {
    renderVoter();
    return;
  }

  if (state.view === "voter") {
    renderVoterAuth();
    return;
  }

  if (state.view === "admin") {
    renderAdminAuth();
    return;
  }

  renderHome();
}

function renderHome() {
  const voterUrl = getVoterUrl();
  app.innerHTML = `
    <section class="hero">
      <div class="scan-panel">
        <div class="qr-frame">${makeQrSvg(voterUrl)}</div>
        <div class="scan-copy">
          <span class="kicker">Scan to open</span>
          <a href="${escapeHtml(voterUrl)}">${escapeHtml(voterUrl)}</a>
          <button class="btn secondary small" type="button" data-action="refresh-qr">Refresh QR</button>
        </div>
      </div>
      <div class="front-actions" aria-label="Portal choices">
        <button class="btn" type="button" data-action="open-voter">Vote Here</button>
        <button class="btn secondary" type="button" data-action="open-admin">E.C.</button>
      </div>
    </section>
  `;
}

function renderVoterAuth() {
  app.innerHTML = `
    <section>
      <div class="screen-head">
        <div>
          <span class="kicker">Voter portal</span>
          <h1>Vote Here</h1>
        </div>
        <button class="btn secondary" type="button" data-action="go-home">Back</button>
      </div>
      <div class="auth-grid">
        <section class="panel">
          <div class="panel-body">
            <h2>Login</h2>
            <p>Accepted voters use their index number and password.</p>
            <form id="voter-login-form" class="form-grid">
              <label class="field">
                <span>Index number</span>
                <input name="indexNumber" autocomplete="username" required />
              </label>
              <label class="field">
                <span>Password</span>
                <input name="password" type="password" autocomplete="current-password" required />
              </label>
              <button class="btn" type="submit">Login</button>
            </form>
          </div>
        </section>
        <section class="panel">
          <div class="panel-body">
            <h2>Register</h2>
            <p>New voter registrations wait for E.C. acceptance.</p>
            <form id="voter-register-form" class="form-grid">
              <label class="field">
                <span>Full name</span>
                <input name="fullName" autocomplete="name" required />
              </label>
              <label class="field">
                <span>Index number</span>
                <input name="indexNumber" autocomplete="username" required />
              </label>
              <label class="field">
                <span>Password</span>
                <input name="password" type="password" autocomplete="new-password" minlength="6" required />
              </label>
              <button class="btn secondary" type="submit">Register</button>
            </form>
          </div>
        </section>
      </div>
    </section>
  `;
}

function renderAdminAuth() {
  app.innerHTML = `
    <section>
      <div class="screen-head">
        <div>
          <span class="kicker">Election commission</span>
          <h1>E.C.</h1>
        </div>
        <button class="btn secondary" type="button" data-action="go-home">Back</button>
      </div>
      <section class="panel">
        <div class="panel-body">
          <form id="admin-login-form" class="form-grid">
            <label class="field">
              <span>Admin ID</span>
              <input name="indexNumber" autocomplete="username" required />
            </label>
            <label class="field">
              <span>Password</span>
              <input name="password" type="password" autocomplete="current-password" required />
            </label>
            <button class="btn" type="submit">Login</button>
          </form>
        </div>
      </section>
    </section>
  `;
}

function renderAdmin() {
  const tabs = [
    ["overview", "Overview"],
    ["voters", "Voters"],
    ["elections", "Elections"],
    ["candidates", "Candidates"],
    ["results", "Results"],
    ["audit", "Audit"],
    ["database", "Database"],
    ["settings", "Settings"]
  ];
  const content = {
    overview: renderAdminOverview,
    voters: renderAdminVoters,
    elections: renderAdminElections,
    candidates: renderAdminCandidates,
    results: renderAdminResults,
    audit: renderAdminAudit,
    database: renderAdminDatabase,
    settings: renderAdminSettings
  }[state.adminTab]();

  app.innerHTML = `
    <section class="dashboard">
      <div class="screen-head">
        <div>
          <span class="kicker">E.C. dashboard</span>
          <h1>${escapeHtml(state.user.fullName)}</h1>
        </div>
        <div class="btn-row">
          <button class="btn secondary" type="button" data-action="refresh-admin">Refresh</button>
          <button class="btn danger" type="button" data-action="logout">Logout</button>
        </div>
      </div>
      <div class="admin-shell">
        <nav class="admin-nav" aria-label="E.C. sections">
          ${tabs
            .map(
              ([id, label]) => `
                <button class="btn ${state.adminTab === id ? "" : "secondary"}" type="button" data-action="admin-tab" data-tab="${id}">
                  ${label}
                </button>
              `
            )
            .join("")}
        </nav>
        <div>${content}</div>
      </div>
    </section>
  `;
}

function renderAdminOverview() {
  const voters = state.admin.voters;
  const accepted = voters.filter((voter) => voter.status === "accepted").length;
  const pending = voters.filter((voter) => voter.status === "pending").length;
  const votes = state.admin.elections.reduce((sum, election) => sum + election.voteCount, 0);
  return `
    <div class="stats-grid">
      ${statCard(accepted, "Accepted voters")}
      ${statCard(pending, "Pending voters")}
      ${statCard(state.admin.elections.length, "Elections")}
      ${statCard(votes, "Ballot selections")}
    </div>
    <section class="panel" style="margin-top: 18px;">
      <div class="panel-body">
        <div class="toolbar">
          <h2 class="section-title">Recent Elections</h2>
          <button class="btn secondary small" type="button" data-action="admin-tab" data-tab="elections">Manage</button>
        </div>
        ${renderElectionsTable(state.admin.elections.slice(0, 6))}
      </div>
    </section>
  `;
}

function statCard(value, label) {
  return `
    <div class="stat">
      <strong>${escapeHtml(value)}</strong>
      <span>${escapeHtml(label)}</span>
    </div>
  `;
}

function renderAdminVoters() {
  const voters = [...state.admin.voters].sort((a, b) => a.fullName.localeCompare(b.fullName));
  return `
    <div class="split-section">
      <section class="panel">
        <div class="panel-body">
          <h2>Create Voter</h2>
          <form id="create-voter-form" class="form-grid">
            <label class="field">
              <span>Full name</span>
              <input name="fullName" required />
            </label>
            <label class="field">
              <span>Index number</span>
              <input name="indexNumber" required />
            </label>
            <label class="field">
              <span>Password</span>
              <input name="password" type="password" minlength="6" required />
            </label>
            <label class="field">
              <span>Status</span>
              <select name="status">
                <option value="accepted">Accepted</option>
                <option value="pending">Pending</option>
                <option value="suspended">Suspended</option>
              </select>
            </label>
            <button class="btn" type="submit">Create Voter</button>
          </form>
        </div>
      </section>
      <section class="panel">
        <div class="panel-body">
          <div class="toolbar">
            <h2 class="section-title">Voters</h2>
            <span class="badge">${voters.length} total</span>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Full name</th>
                  <th>Index number</th>
                  <th>Status</th>
                  <th>Created</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                ${
                  voters.length
                    ? voters.map(renderVoterRow).join("")
                    : `<tr><td colspan="5" class="empty-state">No voters yet.</td></tr>`
                }
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  `;
}

function renderVoterRow(voter) {
  return `
    <tr>
      <td>${escapeHtml(voter.fullName)}</td>
      <td>${escapeHtml(voter.indexNumber)}</td>
      <td><span class="badge ${escapeHtml(voter.status)}">${escapeHtml(voter.status)}</span></td>
      <td>${formatDate(voter.createdAt)}</td>
      <td>
        <div class="btn-row">
          ${
            voter.status !== "accepted"
              ? `<button class="btn small" type="button" data-action="update-voter" data-voter-id="${escapeHtml(voter.id)}" data-status="accepted">Accept</button>`
              : ""
          }
          ${
            voter.status !== "suspended"
              ? `<button class="btn warning small" type="button" data-action="update-voter" data-voter-id="${escapeHtml(voter.id)}" data-status="suspended">Suspend</button>`
              : ""
          }
          <button class="btn danger small" type="button" data-action="delete-voter" data-voter-id="${escapeHtml(voter.id)}">Delete</button>
        </div>
      </td>
    </tr>
  `;
}

function renderAdminElections() {
  const editingElection = state.admin.elections.find((election) => election.id === state.editingElectionId);
  const openAt = editingElection
    ? formatInputDate(new Date(editingElection.startAt))
    : formatInputDate(new Date(Date.now() + 5 * 60000));
  const closeAt = editingElection
    ? formatInputDate(new Date(editingElection.endAt))
    : formatInputDate(new Date(Date.now() + 2 * 60 * 60000));
  const eligibleText = editingElection ? editingElection.eligibleIndexNumbers.join("\n") : "";
  return `
    <div class="split-section">
      <section class="panel">
        <div class="panel-body">
          <div class="toolbar">
            <h2 class="section-title">${editingElection ? "Edit Election" : "Create Election"}</h2>
            ${editingElection ? `<button class="btn secondary small" type="button" data-action="cancel-edit-election">Cancel</button>` : ""}
          </div>
          <form id="create-election-form" class="form-grid" data-election-id="${escapeHtml(editingElection?.id || "")}">
            <label class="field">
              <span>Election title</span>
              <input name="title" value="${escapeHtml(editingElection?.title || "")}" required />
            </label>
            <label class="field">
              <span>Due date and time</span>
              <input name="startAt" type="datetime-local" value="${openAt}" required />
            </label>
            <label class="field">
              <span>Expiring date and time</span>
              <input name="endAt" type="datetime-local" value="${closeAt}" required />
            </label>
            <label class="field">
              <span>Index numbers</span>
              <textarea name="eligibleText" placeholder="Paste eligible index numbers here, one per line or separated by spaces" required>${escapeHtml(eligibleText)}</textarea>
            </label>
            <button class="btn" type="submit">${editingElection ? "Save Election" : "Create Election"}</button>
          </form>
        </div>
      </section>
      <section class="panel">
        <div class="panel-body">
          <div class="toolbar">
            <h2 class="section-title">Elections</h2>
            <span class="badge">${state.admin.elections.length} total</span>
          </div>
          ${renderElectionsTable(state.admin.elections, true)}
        </div>
      </section>
    </div>
  `;
}

function renderElectionsTable(elections, withActions = false) {
  return `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Title</th>
            <th>Window</th>
            <th>Status</th>
            <th>Eligible</th>
            <th>Candidates</th>
            <th>Votes</th>
            ${withActions ? "<th>Actions</th>" : ""}
          </tr>
        </thead>
        <tbody>
          ${
            elections.length
              ? elections
                  .map(
                    (election) => `
                      <tr>
                        <td>${escapeHtml(election.title)}</td>
                        <td>${formatDate(election.startAt)}<br /><span class="muted">${formatDate(election.endAt)}</span></td>
                        <td><span class="badge ${escapeHtml(election.status)}">${escapeHtml(election.status)}</span></td>
                        <td>${election.eligibleIndexNumbers.length}</td>
                        <td>${election.candidateCount}</td>
                        <td>${election.voteCount}</td>
                        ${
                          withActions
                            ? `<td>
                                <div class="btn-row">
                                  <button class="btn secondary small" type="button" data-action="edit-election" data-election-id="${escapeHtml(election.id)}">Edit</button>
                                  <button class="btn danger small" type="button" data-action="delete-election" data-election-id="${escapeHtml(election.id)}">Delete</button>
                                </div>
                              </td>`
                            : ""
                        }
                      </tr>
                    `
                  )
                  .join("")
              : `<tr><td colspan="${withActions ? 7 : 6}" class="empty-state">No elections yet.</td></tr>`
          }
        </tbody>
      </table>
    </div>
  `;
}

function renderAdminCandidates() {
  const elections = state.admin.elections;
  const candidates = [...state.admin.candidates].sort(
    (a, b) => a.position.localeCompare(b.position) || a.fullName.localeCompare(b.fullName)
  );
  return `
    <div class="split-section">
      <section class="panel">
        <div class="panel-body">
          <h2>Create Candidate</h2>
          <form id="create-candidate-form" class="form-grid">
            <label class="field">
              <span>Election</span>
              <select name="electionId" required>
                <option value="">Select election</option>
                ${elections.map((election) => `<option value="${escapeHtml(election.id)}">${escapeHtml(election.title)}</option>`).join("")}
              </select>
            </label>
            <label class="field">
              <span>Full name</span>
              <input name="fullName" required />
            </label>
            <label class="field">
              <span>Position vying for</span>
              <input name="position" required />
            </label>
            <label class="field">
              <span>Photo</span>
              <input name="photo" type="file" accept="image/*" required />
            </label>
            <button class="btn" type="submit">Create Candidate</button>
          </form>
        </div>
      </section>
      <section class="panel">
        <div class="panel-body">
          <div class="toolbar">
            <h2 class="section-title">Candidates</h2>
            <span class="badge">${candidates.length} total</span>
          </div>
          <div class="cards-grid">
            ${
              candidates.length
                ? candidates.map(renderCandidateCard).join("")
                : `<p class="empty-state">No candidates yet.</p>`
            }
          </div>
        </div>
      </section>
    </div>
  `;
}

function renderCandidateCard(candidate) {
  const election = state.admin.elections.find((item) => item.id === candidate.electionId);
  return `
    <article class="item-card">
      ${candidate.photoDataUrl ? `<img class="candidate-photo" src="${candidate.photoDataUrl}" alt="${escapeHtml(candidate.fullName)}" />` : `<div class="candidate-placeholder">${escapeHtml(initials(candidate.fullName))}</div>`}
      <div>
        <strong>${escapeHtml(candidate.fullName)}</strong>
        <div class="meta-line">
          <span>${escapeHtml(candidate.position)}</span>
          <span>${escapeHtml(election?.title || "Election removed")}</span>
        </div>
      </div>
      <button class="btn danger small" type="button" data-action="delete-candidate" data-candidate-id="${escapeHtml(candidate.id)}">Delete</button>
    </article>
  `;
}

function renderAdminResults() {
  const elections = state.admin.elections;
  if (!elections.length) {
    return `<section class="panel"><div class="panel-body"><p class="empty-state">No elections yet.</p></div></section>`;
  }
  const selectedId = state.selectedResultsElectionId || elections[0].id;
  const result = state.admin.results.find((item) => item?.election?.id === selectedId);
  return `
    <section class="panel">
      <div class="panel-body">
        <div class="toolbar">
          <h2 class="section-title">Results</h2>
          <label class="field" style="min-width: min(100%, 360px);">
            <span>Election</span>
            <select data-action="results-election">
              ${elections.map((election) => `<option value="${escapeHtml(election.id)}" ${election.id === selectedId ? "selected" : ""}>${escapeHtml(election.title)}</option>`).join("")}
            </select>
          </label>
        </div>
        ${result ? renderResultsTable(result) : `<p class="empty-state">Results unavailable.</p>`}
      </div>
    </section>
  `;
}

function renderResultsTable(result) {
  return `
    <div class="meta-line" style="margin-bottom: 14px;">
      <span>${result.eligibleVoters} eligible voters</span>
      <span>${result.votersWhoSubmitted} voters submitted</span>
      <span>${escapeHtml(result.election.status)} election</span>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Full name</th>
            <th>Position</th>
            <th>Number of votes</th>
            <th>Percentage</th>
            <th>Share</th>
          </tr>
        </thead>
        <tbody>
          ${
            result.rows.length
              ? result.rows
                  .map(
                    (row) => `
                      <tr>
                        <td>${escapeHtml(row.fullName)}</td>
                        <td>${escapeHtml(row.position)}</td>
                        <td>${row.votes}</td>
                        <td>${row.percentage}%</td>
                        <td><div class="result-bar"><span style="width: ${Math.min(100, Math.max(0, row.percentage))}%"></span></div></td>
                      </tr>
                    `
                  )
                  .join("")
              : `<tr><td colspan="5" class="empty-state">No candidates for this election.</td></tr>`
          }
        </tbody>
      </table>
    </div>
  `;
}

function renderAdminAudit() {
  const sessions = state.admin.sessions;
  const audit = state.admin.audit;
  return `
    <div class="dashboard">
      <section class="panel">
        <div class="panel-body">
          <div class="toolbar">
            <h2 class="section-title">Sessions</h2>
            <span class="badge">${sessions.length} latest</span>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>User</th>
                  <th>Role</th>
                  <th>IP address</th>
                  <th>Login</th>
                  <th>Last seen</th>
                  <th>Time spent</th>
                </tr>
              </thead>
              <tbody>
                ${
                  sessions.length
                    ? sessions
                        .map(
                          (session) => `
                            <tr>
                              <td>${escapeHtml(session.indexNumber)}</td>
                              <td>${escapeHtml(session.role)}</td>
                              <td>${escapeHtml(session.ipAddress)}</td>
                              <td>${formatDate(session.createdAt)}</td>
                              <td>${formatDate(session.lastSeenAt)}</td>
                              <td>${formatDuration(session.secondsSpent)}</td>
                            </tr>
                          `
                        )
                        .join("")
                    : `<tr><td colspan="6" class="empty-state">No sessions yet.</td></tr>`
                }
              </tbody>
            </table>
          </div>
        </div>
      </section>
      <section class="panel">
        <div class="panel-body">
          <div class="toolbar">
            <h2 class="section-title">Audit Trail</h2>
            <span class="badge">${audit.length} latest</span>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Event</th>
                  <th>Index number</th>
                  <th>Role</th>
                  <th>IP address</th>
                  <th>Date</th>
                </tr>
              </thead>
              <tbody>
                ${
                  audit.length
                    ? audit
                        .map(
                          (item) => `
                            <tr>
                              <td>${escapeHtml(item.type)}</td>
                              <td>${escapeHtml(item.indexNumber || "")}</td>
                              <td>${escapeHtml(item.role || "")}</td>
                              <td>${escapeHtml(item.ipAddress || "")}</td>
                              <td>${formatDate(item.createdAt)}</td>
                            </tr>
                          `
                        )
                        .join("")
                    : `<tr><td colspan="5" class="empty-state">No audit records yet.</td></tr>`
                }
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  `;
}

function renderAdminDatabase() {
  return `
    <section class="panel">
      <div class="panel-body">
        <div class="screen-head">
          <div>
            <h2>Database</h2>
            <p>Download the complete JSON database for future reference.</p>
          </div>
          <a class="btn" href="/api/admin/database/download">Download Database</a>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Storage</th>
                <th>Records</th>
              </tr>
            </thead>
            <tbody>
              <tr><td>Voters</td><td>${state.admin.voters.length}</td></tr>
              <tr><td>Elections</td><td>${state.admin.elections.length}</td></tr>
              <tr><td>Candidates</td><td>${state.admin.candidates.length}</td></tr>
              <tr><td>Audit records</td><td>${state.admin.audit.length}</td></tr>
              <tr><td>Sessions</td><td>${state.admin.sessions.length}</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>
  `;
}

function renderAdminSettings() {
  return `
    <section class="panel">
      <div class="panel-body">
        <div class="screen-head">
          <div>
            <h2>Settings</h2>
            <p>Change the E.C. administrator login ID and password.</p>
          </div>
        </div>
        <form id="admin-settings-form" class="form-grid">
          <label class="field">
            <span>Admin ID</span>
            <input name="adminId" autocomplete="username" value="${escapeHtml(state.user.indexNumber)}" required />
          </label>
          <label class="field">
            <span>Current password</span>
            <input name="currentPassword" type="password" autocomplete="current-password" required />
          </label>
          <label class="field">
            <span>New password</span>
            <input name="newPassword" type="password" autocomplete="new-password" minlength="6" placeholder="Leave blank to keep current password" />
          </label>
          <label class="field">
            <span>Confirm new password</span>
            <input name="confirmPassword" type="password" autocomplete="new-password" minlength="6" />
          </label>
          <button class="btn" type="submit">Save Settings</button>
        </form>
      </div>
    </section>
  `;
}

function renderVoter() {
  if (state.ballot) {
    renderBallot();
    return;
  }

  const elections = state.voter?.elections || [];
  app.innerHTML = `
    <section class="dashboard">
      <div class="screen-head">
        <div>
          <span class="kicker">Voter dashboard</span>
          <h1>${escapeHtml(state.user.fullName)}</h1>
        </div>
        <div class="btn-row">
          <button class="btn secondary" type="button" data-action="refresh-voter">Refresh</button>
          <button class="btn danger" type="button" data-action="logout">Logout</button>
        </div>
      </div>
      <section class="panel">
        <div class="panel-body">
          <h2 class="section-title">Eligible Elections</h2>
          <div class="election-list" style="margin-top: 14px;">
            ${
              elections.length
                ? elections.map(renderVoterElection).join("")
                : `<p class="empty-state">Your index number has not been added to an election.</p>`
            }
          </div>
        </div>
      </section>
    </section>
  `;
}

function renderVoterElection(election) {
  const canVote = election.status === "active" && !election.voterHasVoted && election.candidateCount > 0;
  return `
    <article class="election-row">
      <div>
        <strong>${escapeHtml(election.title)}</strong>
        <div class="meta-line">
          <span>${formatDate(election.startAt)}</span>
          <span>${formatDate(election.endAt)}</span>
          <span>${election.candidateCount} candidates</span>
          ${election.voterHasVoted ? "<span>Vote submitted</span>" : ""}
        </div>
      </div>
      <div class="btn-row">
        <span class="badge ${escapeHtml(election.status)}">${escapeHtml(election.status)}</span>
        <button class="btn small" type="button" data-action="load-ballot" data-election-id="${escapeHtml(election.id)}" ${canVote ? "" : "disabled"}>Vote</button>
      </div>
    </article>
  `;
}

function renderBallot() {
  const { election, candidates } = state.ballot;
  const grouped = groupBy(candidates, "position");
  const positions = Object.keys(grouped);
  app.innerHTML = `
    <section class="ballot">
      <div class="screen-head">
        <div>
          <span class="kicker">Ballot</span>
          <h1>${escapeHtml(election.title)}</h1>
        </div>
        <button class="btn secondary" type="button" data-action="cancel-ballot">Back</button>
      </div>
      <form id="ballot-form" class="ballot" data-election-id="${escapeHtml(election.id)}">
        ${
          positions.length
            ? positions
                .map(
                  (position, index) => `
                    <section class="position-group">
                      <h3>${escapeHtml(position)}</h3>
                      <div class="cards-grid">
                        ${grouped[position]
                          .map(
                            (candidate) => `
                              <label class="candidate-option">
                                <input type="radio" name="position-${index}" value="${escapeHtml(candidate.id)}" data-position="${escapeHtml(position)}" required />
                                <span class="candidate-option-inner">
                                  ${candidate.photoDataUrl ? `<img class="candidate-photo" src="${candidate.photoDataUrl}" alt="${escapeHtml(candidate.fullName)}" />` : `<span class="candidate-placeholder">${escapeHtml(initials(candidate.fullName))}</span>`}
                                  <strong>${escapeHtml(candidate.fullName)}</strong>
                                  <span class="candidate-radio-line">
                                    <span class="radio-dot" aria-hidden="true"></span>
                                    <span>Select ${escapeHtml(candidate.position)}</span>
                                  </span>
                                </span>
                              </label>
                            `
                          )
                          .join("")}
                      </div>
                    </section>
                  `
                )
                .join("")
            : `<p class="empty-state">No candidates are available for this election.</p>`
        }
        <div class="btn-row">
          <button class="btn" type="submit" ${positions.length ? "" : "disabled"}>Submit Vote</button>
          <button class="btn secondary" type="button" data-action="cancel-ballot">Cancel</button>
        </div>
      </form>
    </section>
  `;
}

async function handleSubmit(event) {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();

  try {
    const formData = new FormData(form);
    if (form.id === "voter-login-form") {
      await login("voter", formData);
      return;
    }
    if (form.id === "admin-login-form") {
      await login("admin", formData);
      return;
    }
    if (form.id === "voter-register-form") {
      await api("/api/register", {
        method: "POST",
        body: {
          fullName: formData.get("fullName"),
          indexNumber: formData.get("indexNumber"),
          password: formData.get("password")
        }
      });
      form.reset();
      showToast("Registration submitted for E.C. acceptance.");
      return;
    }
    if (form.id === "create-voter-form") {
      await api("/api/admin/voters", {
        method: "POST",
        body: {
          fullName: formData.get("fullName"),
          indexNumber: formData.get("indexNumber"),
          password: formData.get("password"),
          status: formData.get("status")
        }
      });
      await refreshAdmin();
      render();
      showToast("Voter created.");
      return;
    }
    if (form.id === "create-election-form") {
      const electionId = form.dataset.electionId;
      await api(electionId ? `/api/admin/elections/${encodeURIComponent(electionId)}` : "/api/admin/elections", {
        method: electionId ? "PATCH" : "POST",
        body: {
          title: formData.get("title"),
          startAt: formData.get("startAt"),
          endAt: formData.get("endAt"),
          eligibleIndexNumbers: parseIndexNumbersText(formData.get("eligibleText"))
        }
      });
      state.editingElectionId = "";
      await refreshAdmin();
      render();
      showToast(electionId ? "Election updated." : "Election created.");
      return;
    }
    if (form.id === "create-candidate-form") {
      const photo = form.querySelector('input[name="photo"]').files[0];
      const photoDataUrl = await readFileAsDataUrl(photo);
      await api("/api/admin/candidates", {
        method: "POST",
        body: {
          electionId: formData.get("electionId"),
          fullName: formData.get("fullName"),
          position: formData.get("position"),
          photoDataUrl
        }
      });
      await refreshAdmin();
      render();
      showToast("Candidate created.");
      return;
    }
    if (form.id === "admin-settings-form") {
      const newPassword = String(formData.get("newPassword") || "");
      const confirmPassword = String(formData.get("confirmPassword") || "");
      if (newPassword !== confirmPassword) {
        showToast("New password and confirmation do not match.");
        return;
      }
      const response = await api("/api/admin/settings", {
        method: "PATCH",
        body: {
          adminId: formData.get("adminId"),
          currentPassword: formData.get("currentPassword"),
          newPassword
        }
      });
      state.user = response.user;
      form.reset();
      await refreshAdmin();
      render();
      showToast("Settings updated.");
      return;
    }
    if (form.id === "ballot-form") {
      const selections = {};
      for (const input of form.querySelectorAll("input[type='radio'][data-position]:checked")) {
        selections[input.dataset.position] = input.value;
      }
      await api("/api/voter/vote", {
        method: "POST",
        body: {
          electionId: form.dataset.electionId,
          selections
        }
      });
      state.ballot = null;
      await refreshVoter();
      render();
      showToast("Vote submitted successfully.");
    }
  } catch (error) {
    showToast(error.message);
  }
}

async function login(portal, formData) {
  const response = await api("/api/login", {
    method: "POST",
    body: {
      portal,
      indexNumber: formData.get("indexNumber"),
      password: formData.get("password")
    }
  });
  state.user = response.user;
  state.ballot = null;
  if (state.user.role === "admin") {
    await refreshAdmin();
  } else {
    await refreshVoter();
  }
  render();
  showToast("Login successful.");
}

async function handleClick(event) {
  const control = event.target.closest("[data-action]");
  if (!control) return;
  const action = control.dataset.action;

  try {
    if (action === "go-home") {
      state.view = "home";
      state.ballot = null;
      render();
      return;
    }
    if (action === "open-voter") {
      state.view = "voter";
      render();
      return;
    }
    if (action === "open-admin") {
      state.view = "admin";
      render();
      return;
    }
    if (action === "refresh-qr") {
      state.meta = await api("/api/meta");
      render();
      showToast("QR refreshed.");
      return;
    }
    if (action === "logout") {
      await api("/api/logout", { method: "POST" });
      state.user = null;
      state.admin = null;
      state.voter = null;
      state.ballot = null;
      state.view = "home";
      render();
      showToast("Logged out.");
      return;
    }
    if (action === "admin-tab") {
      state.adminTab = control.dataset.tab || "overview";
      render();
      return;
    }
    if (action === "refresh-admin") {
      await refreshAdmin();
      render();
      showToast("Dashboard refreshed.");
      return;
    }
    if (action === "edit-election") {
      state.editingElectionId = control.dataset.electionId || "";
      render();
      return;
    }
    if (action === "cancel-edit-election") {
      state.editingElectionId = "";
      render();
      return;
    }
    if (action === "refresh-voter") {
      await refreshVoter();
      render();
      showToast("Elections refreshed.");
      return;
    }
    if (action === "update-voter") {
      await api(`/api/admin/voters/${encodeURIComponent(control.dataset.voterId)}`, {
        method: "PATCH",
        body: { status: control.dataset.status }
      });
      await refreshAdmin();
      render();
      showToast("Voter updated.");
      return;
    }
    if (action === "delete-voter") {
      if (!window.confirm("Delete this voter?")) return;
      await api(`/api/admin/voters/${encodeURIComponent(control.dataset.voterId)}`, { method: "DELETE" });
      await refreshAdmin();
      render();
      showToast("Voter deleted.");
      return;
    }
    if (action === "delete-election") {
      if (!window.confirm("Delete this election, candidates, and votes?")) return;
      await api(`/api/admin/elections/${encodeURIComponent(control.dataset.electionId)}`, { method: "DELETE" });
      state.selectedResultsElectionId = "";
      if (state.editingElectionId === control.dataset.electionId) state.editingElectionId = "";
      await refreshAdmin();
      render();
      showToast("Election deleted.");
      return;
    }
    if (action === "delete-candidate") {
      if (!window.confirm("Delete this candidate?")) return;
      await api(`/api/admin/candidates/${encodeURIComponent(control.dataset.candidateId)}`, { method: "DELETE" });
      await refreshAdmin();
      render();
      showToast("Candidate deleted.");
      return;
    }
    if (action === "load-ballot") {
      state.ballot = await api(`/api/voter/ballot/${encodeURIComponent(control.dataset.electionId)}`);
      render();
      return;
    }
    if (action === "cancel-ballot") {
      state.ballot = null;
      render();
    }
  } catch (error) {
    showToast(error.message);
  }
}

function handleChange(event) {
  const control = event.target.closest("[data-action='results-election']");
  if (!control) return;
  state.selectedResultsElectionId = control.value;
  render();
}

document.addEventListener("submit", handleSubmit);
document.addEventListener("click", handleClick);
document.addEventListener("change", handleChange);

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/service-worker.js").catch(() => {});
  });
}

setInterval(() => {
  if (state.user) api("/api/heartbeat", { method: "POST" }).catch(() => {});
}, 60000);

document.addEventListener("visibilitychange", () => {
  if (state.user && document.visibilityState === "hidden") {
    api("/api/heartbeat", { method: "POST" }).catch(() => {});
  }
});

window.addEventListener("beforeunload", () => {
  if (state.user && navigator.sendBeacon) {
    navigator.sendBeacon("/api/heartbeat");
  }
});

loadSession();
