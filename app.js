(function () {
  const DB = window.DiemDanhDB;
  const ADMIN_USER = "admin";
  const DEFAULT_ADMIN_PASS = "Admin@20267890";
  const SESSION_STORAGE_KEY = "diemdanh_session_user_v1";
  const THEME_KEY = "diemdanh_theme_v1";
  const RAIL_KEY = "diemdanh_rail_v1";

  const state = {
    view: "reports", // classes | students | sessions | reports | accounts
    theme: localStorage.getItem(THEME_KEY) || "light",
    railCollapsed: localStorage.getItem(RAIL_KEY) === "1",
    auth: null, // null (viewer) | { username, fullName, role: 'admin'|'staff' }
    selectedClassId: "",
    selectedSessionId: "",
    studentSearch: "",
    reportSearch: "",
    manualSearch: "",
    selectedStudents: {},
    scanStatusMode: "present", // present | late
    scannerActive: false,
    cameraFacing: "environment", // environment | user
    cameraZoom: 1,
    cameraZoomMin: 1,
    cameraZoomMax: 4,
    cameraZoomStep: 0.2,
    cameraHardwareZoom: false,
    scheduleOpen: false,
    sessionListOpen: false,
    db: {
      classes: {},
      students: {},
      sessions: {},
      attendance: {},
      staff_accounts: {},
      admin_meta: {}
    }
  };

  let html5QrInstance = null;
  let pollTimer = null;
  let lastScanToken = "";
  let lastScanAt = 0;

  // =========================================================
  // UTILITIES
  // =========================================================
  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function uid(prefix = "id") {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function generateQrToken(studentCode = "") {
    const clean = String(studentCode).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8) || "HS";
    const rand = Math.random().toString(36).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6).padEnd(6, "X");
    return `DD-${clean}-${rand}`;
  }

  function sanitizeUsername(raw) {
    return String(raw || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  }

  function formatTime(ts) {
    if (!ts) return "—";
    const d = new Date(ts);
    return d.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  function formatDateVN(dateStr) {
    if (!dateStr) return "";
    const parts = String(dateStr).split("-");
    if (parts.length === 3) return `${parts[2]}/${parts[1]}/${parts[0]}`;
    return dateStr;
  }

  function playBeep(ok = true) {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = ok ? "sine" : "triangle";
      osc.frequency.setValueAtTime(ok ? 880 : 280, ctx.currentTime);
      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + (ok ? 0.16 : 0.28));
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + (ok ? 0.18 : 0.3));
    } catch {
      // ignore audio context errors
    }
  }

  function showToast(message, type = "success") {
    const container = document.getElementById("toastContainer");
    if (!container) return;
    const el = document.createElement("div");
    el.className = `toast is-${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3600);
  }

  function setSyncStatus(status, text) {
    const dot = document.getElementById("syncDot");
    const label = document.getElementById("syncStatusText");
    if (dot) {
      dot.classList.remove("is-syncing", "is-offline");
      if (status === "syncing") dot.classList.add("is-syncing");
      if (status === "offline") dot.classList.add("is-offline");
    }
    if (label) label.textContent = text;
  }

  // =========================================================
  // DATA HELPERS
  // =========================================================
  function getClassesList() {
    return Object.values(state.db.classes || {}).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  function ensureSelectedClass() {
    const list = getClassesList();
    if (!list.length) {
      state.selectedClassId = "";
      return null;
    }
    if (!state.selectedClassId || !state.db.classes[state.selectedClassId]) {
      state.selectedClassId = list[0].id;
    }
    return state.db.classes[state.selectedClassId];
  }

  function getStudentsForClass(classId) {
    const map = (state.db.students && state.db.students[classId]) || {};
    return Object.values(map).sort((a, b) => String(a.studentCode).localeCompare(String(b.studentCode)));
  }

  function getSessionsForClass(classId) {
    const map = (state.db.sessions && state.db.sessions[classId]) || {};
    return Object.values(map).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  function ensureSelectedSession(classId) {
    const list = getSessionsForClass(classId);
    if (!list.length) {
      state.selectedSessionId = "";
      return null;
    }
    if (!state.selectedSessionId || !state.db.sessions[classId]?.[state.selectedSessionId]) {
      // Prefer latest open session, otherwise latest session
      const openOne = [...list].reverse().find(s => s.status === "open");
      state.selectedSessionId = (openOne || list[list.length - 1]).id;
    }
    return state.db.sessions[classId][state.selectedSessionId];
  }

  function getAttendanceMap(classId, sessionId) {
    return (state.db.attendance && state.db.attendance[classId] && state.db.attendance[classId][sessionId]) || {};
  }

  function isAdmin() {
    return state.auth && state.auth.role === "admin";
  }

  function canManageStaff() {
    return isLoggedIn();
  }

  function isLoggedIn() {
    return Boolean(state.auth);
  }

  function normalizeName(name) {
    return String(name || "").trim().replace(/\s+/g, " ").toLowerCase();
  }

  function generateStudentCode(classId, fullName = "", extraUsedCodes = null) {
    const existingCodes = new Set(
      getStudentsForClass(classId).map(s => String(s.studentCode || "").toUpperCase())
    );
    if (extraUsedCodes) {
      extraUsedCodes.forEach(c => existingCodes.add(c));
    }
    const words = String(fullName || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/gi, "d")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const initials = words.slice(-2).map(w => w.charAt(0).toUpperCase()).join("") || "HS";
    let seq = getStudentsForClass(classId).length + 1;
    let candidate = `HS${initials}${String(seq).padStart(3, "0")}`;
    while (existingCodes.has(candidate)) {
      seq++;
      candidate = `HS${initials}${String(seq).padStart(3, "0")}`;
    }
    if (extraUsedCodes) {
      extraUsedCodes.add(candidate);
    }
    return candidate;
  }

  // =========================================================
  // SYNC & AUTHENTICATION
  // =========================================================
  async function syncFromFirebase(silent = true) {
    if (!silent) setSyncStatus("syncing", "Đang đồng bộ...");
    try {
      const prevSig = JSON.stringify(state.db);
      const data = await DB.loadAll();
      const nextSig = JSON.stringify(data);
      state.db = data;
      // Validate active staff session if still active
      if (state.auth && state.auth.role === "staff") {
        const acc = state.db.staff_accounts[state.auth.username];
        if (!acc || acc.active === false) {
          logout(false);
          showToast("Tài khoản phụ trách đã bị khóa hoặc xóa.", "error");
        } else {
          state.auth.canManageStaff = Boolean(acc.canManageStaff);
        }
      }
      setSyncStatus("online", "Đã đồng bộ");
      if (!silent || prevSig !== nextSig) {
        render();
      }
    } catch (err) {
      const cached = DB.readCache();
      if (cached) state.db = cached;
      setSyncStatus("offline", "Ngoại tuyến (dữ liệu đệm)");
      if (!silent) showToast("Không kết nối được Firebase, đang dùng dữ liệu đệm.", "warning");
      render();
    }
  }

  function restoreSession() {
    try {
      const raw = localStorage.getItem(SESSION_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.username && parsed.role) {
          state.auth = parsed;
          if (state.view === "reports") {
            state.view = "sessions";
          }
        }
      }
    } catch {
      state.auth = null;
    }
  }

  function saveSession(authObj) {
    state.auth = authObj;
    if (authObj) {
      localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(authObj));
    } else {
      localStorage.removeItem(SESSION_STORAGE_KEY);
    }
  }

  function logout(notify = true) {
    stopQrScanner();
    saveSession(null);
    state.view = "reports";
    updateChrome();
    render();
    if (notify) showToast("Đã đăng xuất. Đang ở chế độ chỉ xem.", "success");
  }

  async function handleLoginSubmit(usernameRaw, passwordRaw) {
    const username = sanitizeUsername(usernameRaw);
    const password = String(passwordRaw || "");
    if (!username || !password) {
      return "Vui lòng nhập đầy đủ tên đăng nhập và mật khẩu.";
    }
    const passHash = await DB.hashPassword(password);

    if (username === ADMIN_USER) {
      const storedAdminHash = state.db.admin_meta && state.db.admin_meta.adminPasswordHash;
      const defaultHash = await DB.hashPassword(DEFAULT_ADMIN_PASS);
      const expectedHash = storedAdminHash || defaultHash;
      if (passHash !== expectedHash) {
        return "Mật khẩu Admin không chính xác.";
      }
      saveSession({ username: ADMIN_USER, fullName: "Quản trị viên (Admin)", role: "admin" });
      state.view = "classes";
      closeModal();
      updateChrome();
      render();
      showToast("Đăng nhập Admin thành công.", "success");
      return null;
    }

    const staff = state.db.staff_accounts && state.db.staff_accounts[username];
    if (!staff) {
      return "Tài khoản không tồn tại.";
    }
    if (staff.active === false) {
      return "Tài khoản phụ trách này đang bị khóa.";
    }
    if (staff.passwordHash !== passHash) {
      return "Mật khẩu không chính xác.";
    }

    saveSession({
      username: staff.username,
      fullName: staff.fullName || staff.username,
      role: "staff",
      canManageStaff: Boolean(staff.canManageStaff)
    });
    state.view = "sessions";
    closeModal();
    updateChrome();
    render();
    showToast(`Xin chào ${staff.fullName || staff.username}!`, "success");
    return null;
  }

  // =========================================================
  // CHROME, THEME & NAVIGATION
  // =========================================================
  function applyTheme() {
    document.body.setAttribute("data-theme", state.theme);
    localStorage.setItem(THEME_KEY, state.theme);
  }

  function applyRail() {
    document.body.classList.toggle("rail-collapsed", state.railCollapsed);
    localStorage.setItem(RAIL_KEY, state.railCollapsed ? "1" : "0");
  }

  function updateChrome() {
    const logged = isLoggedIn();
    const admin = isAdmin();
    const manageStaff = canManageStaff();

    document.querySelectorAll(".auth-only-nav").forEach(el => {
      el.style.display = logged ? "" : "none";
    });
    document.querySelectorAll(".admin-only-nav").forEach(el => {
      el.style.display = admin ? "" : "none";
    });
    document.querySelectorAll(".staff-manage-nav").forEach(el => {
      el.style.display = manageStaff ? "" : "none";
    });

    if (!logged && state.view !== "reports") state.view = "reports";
    if (!manageStaff && state.view === "accounts") state.view = "reports";

    document.querySelectorAll("[data-nav]").forEach(btn => {
      btn.classList.toggle("active", btn.dataset.nav === state.view);
    });

    const roleBadge = document.getElementById("roleBadge");
    const userChip = document.getElementById("userChip");
    const btnOpenLogin = document.getElementById("btnOpenLogin");
    const userChipName = document.getElementById("userChipName");
    const userChipAvatar = document.getElementById("userChipAvatar");

    if (logged) {
      roleBadge.textContent = admin ? "Quản trị viên (Admin)" : "Phụ trách điểm danh";
      userChip.style.display = "inline-flex";
      btnOpenLogin.style.display = "none";
      userChipName.textContent = state.auth.fullName || state.auth.username;
      userChipAvatar.textContent = (state.auth.fullName || state.auth.username || "U").charAt(0).toUpperCase();
    } else {
      roleBadge.textContent = "Chỉ xem (Không cần đăng nhập)";
      userChip.style.display = "none";
      btnOpenLogin.style.display = "inline-flex";
    }
  }

  function setView(viewName) {
    if (viewName !== state.view) {
      stopQrScanner();
    }
    if (!isLoggedIn() && viewName !== "reports") {
      openLoginModal();
      return;
    }
    if (!canManageStaff() && viewName === "accounts") {
      showToast("Bạn không có quyền quản lý tài khoản.", "error");
      return;
    }
    state.view = viewName;
    updateChrome();
    render();
  }

  // =========================================================
  // MODALS
  // =========================================================
  function openModal(html, large = false) {
    const root = document.getElementById("modalRoot");
    root.innerHTML = `
      <div class="modal-backdrop" id="modalBackdrop">
        <div class="modal-card ${large ? "modal-lg" : ""}" role="dialog" aria-modal="true">
          ${html}
        </div>
      </div>
    `;
    document.getElementById("modalBackdrop").addEventListener("click", (e) => {
      if (e.target.id === "modalBackdrop") closeModal();
    });
  }

  function closeModal() {
    const root = document.getElementById("modalRoot");
    if (root) root.innerHTML = "";
  }

  function openLoginModal() {
    openModal(`
      <div class="modal-head">
        <h3 class="modal-title">Đăng nhập hệ thống</h3>
        <button class="btn btn-outline btn-xs" id="btnCloseModal" type="button">Đóng</button>
      </div>
      <p style="margin:0 0 14px;font-size:13px;color:var(--on-surface-muted);">
        Dành cho <strong>Admin</strong> và <strong>Phụ trách</strong> đi quét QR điểm danh. Người xem báo cáo không cần đăng nhập.
      </p>
      <div id="loginError" class="form-error" style="display:none;"></div>
      <form id="loginForm">
        <div class="form-group">
          <label class="form-label" for="loginUsername">Tên đăng nhập</label>
          <input class="input-control" id="loginUsername" type="text" placeholder="Ví dụ: admin hoặc phutrach01" autocomplete="username" required />
        </div>
        <div class="form-group">
          <label class="form-label" for="loginPassword">Mật khẩu</label>
          <input class="input-control" id="loginPassword" type="password" placeholder="Nhập mật khẩu" autocomplete="current-password" required />
        </div>
        <div class="modal-footer">
          <button class="btn btn-outline" id="btnCancelLogin" type="button">Hủy</button>
          <button class="btn btn-primary" type="submit">Đăng nhập</button>
        </div>
      </form>
    `);
    document.getElementById("btnCloseModal").onclick = closeModal;
    document.getElementById("btnCancelLogin").onclick = closeModal;
    document.getElementById("loginUsername").focus();
    document.getElementById("loginForm").onsubmit = async (e) => {
      e.preventDefault();
      const errEl = document.getElementById("loginError");
      const err = await handleLoginSubmit(
        document.getElementById("loginUsername").value,
        document.getElementById("loginPassword").value
      );
      if (err) {
        errEl.textContent = err;
        errEl.style.display = "block";
      }
    };
  }

  // =========================================================
  // CLASS SELECTOR COMPONENT
  // =========================================================
  function renderClassSelectorCard() {
    const classes = getClassesList();
    const current = ensureSelectedClass();
    if (!classes.length) {
      return `
        <section class="card">
          <span class="selector-label">LỚP HỌC</span>
          <div style="color:var(--on-surface-muted);font-size:13.5px;">Chưa có lớp nào. ${isLoggedIn() ? "Hãy bấm <strong>+ Tạo lớp</strong> hoặc <strong>Tạo lớp mẫu</strong>." : ""}</div>
        </section>
      `;
    }
    const opts = classes.map(c => {
      const label = `${c.courseCode ? c.courseCode + " · " : ""}${c.code} · ${c.name} · ${c.year || ""} · ${c.semester || ""}`.replace(/( · )+/g, " · ").replace(/ · $/, "");
      return `<option value="${esc(c.id)}" ${c.id === current.id ? "selected" : ""}>${esc(label)}</option>`;
    }).join("");
    return `
      <section class="card">
        <label class="selector-label" for="globalClassSelect">LỚP HỌC</label>
        <select class="select-control" id="globalClassSelect">${opts}</select>
      </section>
    `;
  }

  function bindClassSelector() {
    const sel = document.getElementById("globalClassSelect");
    if (sel) {
      sel.onchange = () => {
        stopQrScanner();
        state.selectedClassId = sel.value;
        state.selectedSessionId = "";
        render();
      };
    }
  }

  // =========================================================
  // VIEW 1: LỚP (CLASSES)
  // =========================================================
  function renderClassesView() {
    const cls = ensureSelectedClass();
    const students = cls ? getStudentsForClass(cls.id) : [];
    const sessions = cls ? getSessionsForClass(cls.id) : [];

    return `
      <div class="page-header">
        <div>
          <h1 class="page-title">Lớp học</h1>
          <p class="page-subtitle">Quản lý danh sách lớp, thời khóa biểu và khởi tạo dữ liệu điểm danh.</p>
        </div>
        <div class="page-actions">
          ${isLoggedIn() ? `<button class="btn btn-primary" id="btnCreateClass" type="button">+ Tạo lớp</button>` : ""}
          ${isLoggedIn() ? `<button class="btn btn-outline" id="btnSeedDemo" type="button">Tạo lớp mẫu</button>` : ""}
        </div>
      </div>

      ${renderClassSelectorCard()}

      ${cls ? `
        <section class="card">
          <h2 class="class-card-title">${esc(cls.name)}</h2>
          <div class="class-meta-list">
            <div>${esc(cls.year || "2026-2027")} · ${esc(cls.semester || "Kỳ 1")}</div>
            <div>Phụ trách: <strong>${esc(cls.courseCode || "—")}</strong> · Mã lớp: <strong>${esc(cls.code || "—")}</strong></div>
            <div>
              <button class="collapse-toggle" id="btnToggleSchedule" type="button">
                <span>${state.scheduleOpen ? "▼" : "▶"} Thời khóa biểu</span>
              </button>
              ${state.scheduleOpen ? `<div class="collapse-body">${esc(cls.schedule || "Chưa cập nhật thời khóa biểu.")}</div>` : ""}
            </div>
            <div><strong>${students.length}</strong> học sinh · <strong>${sessions.length}</strong> buổi điểm danh</div>
          </div>

          <div class="class-actions-row">
            <button class="btn btn-primary" id="btnGoStudents" type="button">Xem lớp và học sinh</button>
            <button class="btn btn-outline" id="btnGoSessions" type="button">Mở phiên điểm danh</button>
            <button class="btn btn-outline" id="btnGoReports" type="button">Xem báo cáo</button>
            ${isLoggedIn() ? `<button class="btn btn-outline" id="btnEditClass" type="button">Sửa lớp</button>` : ""}
            ${isLoggedIn() ? `<button class="btn btn-danger-outline" id="btnDeleteClass" type="button">Xóa lớp</button>` : ""}
          </div>
        </section>
      ` : ""}
    `;
  }

  function bindClassesView() {
    bindClassSelector();
    const btnCreate = document.getElementById("btnCreateClass");
    if (btnCreate) btnCreate.onclick = () => openClassModal();

    const btnSeed = document.getElementById("btnSeedDemo");
    if (btnSeed) btnSeed.onclick = seedDemoClass;

    const btnToggleSchedule = document.getElementById("btnToggleSchedule");
    if (btnToggleSchedule) {
      btnToggleSchedule.onclick = () => {
        state.scheduleOpen = !state.scheduleOpen;
        render();
      };
    }

    const btnGoStudents = document.getElementById("btnGoStudents");
    if (btnGoStudents) btnGoStudents.onclick = () => setView("students");

    const btnGoSessions = document.getElementById("btnGoSessions");
    if (btnGoSessions) btnGoSessions.onclick = () => setView("sessions");

    const btnGoReports = document.getElementById("btnGoReports");
    if (btnGoReports) btnGoReports.onclick = () => setView("reports");

    const btnEdit = document.getElementById("btnEditClass");
    if (btnEdit) btnEdit.onclick = () => openClassModal(ensureSelectedClass());

    const btnDel = document.getElementById("btnDeleteClass");
    if (btnDel) {
      btnDel.onclick = async () => {
        const cls = ensureSelectedClass();
        if (!cls) return;
        if (!confirm(`Xóa lớp "${cls.name}" và toàn bộ học sinh, phiên điểm danh của lớp này?`)) return;
        try {
          await DB.deleteClass(cls.id);
          delete state.db.classes[cls.id];
          delete state.db.students[cls.id];
          delete state.db.sessions[cls.id];
          delete state.db.attendance[cls.id];
          state.selectedClassId = "";
          DB.writeCache(state.db);
          showToast("Đã xóa lớp.", "success");
          render();
        } catch (err) {
          showToast("Lỗi xóa lớp: " + err.message, "error");
        }
      };
    }
  }

  function openClassModal(existing = null) {
    openModal(`
      <div class="modal-head">
        <h3 class="modal-title">${existing ? "Cập nhật lớp học" : "Tạo lớp học mới"}</h3>
        <button class="btn btn-outline btn-xs" id="btnCloseModal" type="button">Đóng</button>
      </div>
      <form id="classForm">
        <div class="form-group">
          <label class="form-label" for="clsName">Tên lớp / Môn học *</label>
          <input class="input-control" id="clsName" type="text" value="${esc(existing?.name || "")}" placeholder="Ví dụ: 10A1 · Tin học ứng dụng" required />
        </div>
        <div class="form-grid-2">
          <div class="form-group">
            <label class="form-label" for="clsCode">Mã lớp</label>
            <input class="input-control" id="clsCode" type="text" value="${esc(existing?.code || "")}" placeholder="Ví dụ: 10A1-01 (không bắt buộc)" />
          </div>
          <div class="form-group">
            <label class="form-label" for="clsCourse">Phụ trách</label>
            <input class="input-control" id="clsCourse" type="text" value="${esc(existing?.courseCode || "")}" placeholder="Ví dụ: Thầy Nguyễn Văn A" />
          </div>
        </div>
        <div class="form-grid-2">
          <div class="form-group">
            <label class="form-label" for="clsYear">Năm học</label>
            <input class="input-control" id="clsYear" type="text" value="${esc(existing?.year || "2026-2027")}" />
          </div>
          <div class="form-group">
            <label class="form-label" for="clsSemester">Học kỳ</label>
            <input class="input-control" id="clsSemester" type="text" value="${esc(existing?.semester || "Kỳ 1")}" />
          </div>
        </div>
        <div class="form-group">
          <label class="form-label" for="clsSchedule">Thời khóa biểu</label>
          <input class="input-control" id="clsSchedule" type="text" value="${esc(existing?.schedule || "")}" placeholder="Ví dụ: Thứ 2, Thứ 5 · Tiết 1-2 · Phòng A201" />
        </div>
        <div class="modal-footer">
          <button class="btn btn-outline" id="btnCancelModal" type="button">Hủy</button>
          <button class="btn btn-primary" type="submit">${existing ? "Lưu thay đổi" : "Tạo lớp"}</button>
        </div>
      </form>
    `);
    document.getElementById("btnCloseModal").onclick = closeModal;
    document.getElementById("btnCancelModal").onclick = closeModal;
    document.getElementById("classForm").onsubmit = async (e) => {
      e.preventDefault();
      const id = existing ? existing.id : uid("cls");
      const payload = {
        id,
        name: document.getElementById("clsName").value.trim(),
        code: document.getElementById("clsCode").value.trim(),
        courseCode: document.getElementById("clsCourse").value.trim(),
        year: document.getElementById("clsYear").value.trim(),
        semester: document.getElementById("clsSemester").value.trim(),
        schedule: document.getElementById("clsSchedule").value.trim(),
        createdAt: existing?.createdAt || Date.now()
      };
      try {
        await DB.saveClass(id, payload);
        state.db.classes[id] = payload;
        state.selectedClassId = id;
        DB.writeCache(state.db);
        closeModal();
        showToast(existing ? "Đã cập nhật lớp." : "Đã tạo lớp mới.", "success");
        render();
      } catch (err) {
        showToast("Lỗi lưu lớp: " + err.message, "error");
      }
    };
  }

  async function seedDemoClass() {
    const classId = uid("cls");
    const cls = {
      id: classId,
      courseCode: "DEMO-LMS",
      code: "DEMO-LMS-01",
      name: "01. Demo · Kỹ năng số và ứng dụng AI",
      year: "2026-2027",
      semester: "Kỳ 1",
      schedule: "Thứ 2, Thứ 4, Thứ 6 · Sáng 07:30 – 09:30 · Phòng B102",
      createdAt: Date.now()
    };
    const sampleNames = [
      ["HS2026001", "Nguyễn Minh Anh", "10A1", "0901234501"],
      ["HS2026002", "Trần Quốc Bảo", "10A1", "0901234502"],
      ["HS2026003", "Lê Hoàng Châu", "10A1", "0901234503"],
      ["HS2026004", "Phạm Gia Huy", "10A2", "0901234504"],
      ["HS2026005", "Võ Thảo Linh", "10A2", "0901234505"],
      ["HS2026006", "Đặng Đức Nam", "10A2", "0901234506"]
    ];
    const studentsMap = {};
    const studentIds = [];
    sampleNames.forEach(([code, fullName, sClass, phone]) => {
      const sid = uid("stu");
      studentIds.push(sid);
      studentsMap[sid] = {
        id: sid,
        studentCode: code,
        fullName,
        studentClass: sClass,
        phone,
        qrToken: generateQrToken(code),
        qrIssuedAt: Date.now()
      };
    });

    const ses1 = { id: uid("ses"), title: "Buổi 1", date: "2026-12-11", shift: "Sáng", round: "Lần 1", status: "closed", createdAt: Date.now() - 86400000 * 3, createdBy: "admin" };
    const ses2 = { id: uid("ses"), title: "Buổi 2", date: "2026-12-18", shift: "Chiều", round: "Lần 1", status: "closed", createdAt: Date.now() - 86400000 * 2, createdBy: "admin" };
    const ses3 = { id: uid("ses"), title: "Buổi 3", date: "2026-12-25", shift: "Sáng", round: "Lần 1", status: "open", createdAt: Date.now(), createdBy: "admin" };

    const att = {
      [ses1.id]: {},
      [ses2.id]: {}
    };
    studentIds.forEach((sid, idx) => {
      att[ses1.id][sid] = {
        status: idx === 2 ? "absent" : "present",
        scannedAt: Date.now() - 86400000 * 3,
        scannedBy: "admin",
        scannedByName: "Quản trị viên (Admin)",
        method: "qr"
      };
      att[ses2.id][sid] = {
        status: idx === 3 ? "absent" : "present",
        scannedAt: Date.now() - 86400000 * 2,
        scannedBy: "admin",
        scannedByName: "Quản trị viên (Admin)",
        method: "qr"
      };
    });

    try {
      setSyncStatus("syncing", "Đang tạo lớp mẫu...");
      await DB.saveClass(classId, cls);
      await DB.saveStudentsMap(classId, studentsMap);
      await DB.saveSession(classId, ses1.id, ses1);
      await DB.saveSession(classId, ses2.id, ses2);
      await DB.saveSession(classId, ses3.id, ses3);
      for (const sid of studentIds) {
        await DB.saveAttendance(classId, ses1.id, sid, att[ses1.id][sid]);
        await DB.saveAttendance(classId, ses2.id, sid, att[ses2.id][sid]);
      }
      state.db.classes[classId] = cls;
      state.db.students[classId] = studentsMap;
      state.db.sessions[classId] = { [ses1.id]: ses1, [ses2.id]: ses2, [ses3.id]: ses3 };
      state.db.attendance[classId] = att;
      state.selectedClassId = classId;
      state.selectedSessionId = ses3.id;
      DB.writeCache(state.db);
      setSyncStatus("online", "Đã đồng bộ");
      showToast("Đã tạo lớp mẫu với 6 học sinh và 3 buổi điểm danh.", "success");
      render();
    } catch (err) {
      setSyncStatus("offline", "Lỗi đồng bộ");
      showToast("Lỗi tạo lớp mẫu: " + err.message, "error");
    }
  }

  // =========================================================
  // VIEW 2: HỌC SINH & MÃ QR CỐ ĐỊNH
  // =========================================================
  function renderStudentsView() {
    const cls = ensureSelectedClass();
    const allStudents = cls ? getStudentsForClass(cls.id) : [];
    const q = state.studentSearch.trim().toLowerCase();
    const filtered = q
      ? allStudents.filter(s =>
          String(s.studentCode).toLowerCase().includes(q) ||
          String(s.fullName).toLowerCase().includes(q) ||
          String(s.qrToken).toLowerCase().includes(q)
        )
      : allStudents;

    return `
      <div class="page-header">
        <div>
          <h1 class="page-title">Học sinh</h1>
          <p class="page-subtitle">Quản lý danh sách và mã QR cố định duy nhất của từng học sinh (dùng để phụ trách quét điểm danh).</p>
        </div>
        <div class="page-actions">
          ${cls && allStudents.length ? `
            <div class="dropdown-wrap" id="qrClassDropdown">
              <button class="btn btn-outline" id="btnQrClassToggle" type="button">QR cả lớp ▾</button>
              <div class="dropdown-menu" id="qrClassMenu">
                <button class="dropdown-item" id="btnDownloadQrPdf" type="button">↓ Tải thẻ QR cả lớp (.pdf)</button>
                <button class="dropdown-item" id="btnDownloadQrImage" type="button">↓ Tải thẻ QR cả lớp (Ảnh)</button>
                <button class="dropdown-item" id="btnPrintAllQr" type="button">🖨 In thẻ QR cả lớp</button>
              </div>
            </div>
          ` : ""}
          ${cls && isLoggedIn() ? `
            <div class="dropdown-wrap" id="importExportDropdown">
              <button class="btn btn-outline" id="btnImportExportToggle" type="button">Nhập và xuất danh sách ▾</button>
              <div class="dropdown-menu" id="importExportMenu">
                <button class="dropdown-item" id="btnDownloadTemplate" type="button">↓ Mẫu danh sách</button>
                <label class="dropdown-item" style="cursor:pointer;">
                  ↑ Tải Excel
                  <input id="excelFileInput" type="file" accept=".xlsx,.xls,.csv" hidden />
                </label>
                <button class="dropdown-item" id="btnImportCsv" type="button">Dán danh sách</button>
              </div>
            </div>
          ` : ""}
          ${cls && isLoggedIn() ? `<button class="btn btn-primary" id="btnAddStudent" type="button">+ Thêm học sinh</button>` : ""}
        </div>
      </div>

      ${renderClassSelectorCard()}

      ${cls ? `
        <section class="card">
          <div class="card-header-row">
            <div class="card-title-group">
              <h2 class="card-title">Danh sách học sinh</h2>
              <span class="pill pill-green">${allStudents.length}</span>
            </div>
            <span style="font-size:12.5px;color:var(--on-surface-muted);">Mã học sinh &amp; mã QR là cố định trong lớp</span>
          </div>

          <div class="search-row">
            <div class="search-box">
              <input class="input-control" id="studentSearchInput" type="search" value="${esc(state.studentSearch)}" placeholder="Tìm theo mã học sinh, họ tên hoặc mã QR..." />
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              ${(() => {
                const selectedIds = Object.keys(state.selectedStudents).filter(id => state.selectedStudents[id] && state.db.students[cls.id]?.[id]);
                if (!isLoggedIn() || !selectedIds.length) return "";
                return `
                  <button class="btn btn-danger-outline btn-sm" id="btnDeleteSelectedStudents" type="button">Xóa đã chọn (${selectedIds.length})</button>
                  <button class="btn btn-outline btn-sm" id="btnClearSelectedStudents" type="button">Bỏ chọn</button>
                `;
              })()}
              <span style="font-size:13px;color:var(--on-surface-muted);">${filtered.length}/${allStudents.length} học sinh</span>
            </div>
          </div>

          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  ${isLoggedIn() ? `<th style="width:40px;text-align:center;"><input id="chkAllStudents" type="checkbox" ${filtered.length && filtered.every(s => state.selectedStudents[s.id]) ? "checked" : ""} title="Chọn tất cả" /></th>` : ""}
                  <th>STT</th>
                  <th>MÃ HỌC SINH</th>
                  <th>HỌ VÀ TÊN</th>
                  <th>LỚP / TỔ</th>
                  <th>ĐIỆN THOẠI</th>
                  <th>MÃ QR CỐ ĐỊNH</th>
                  ${isLoggedIn() ? `<th>THAO TÁC</th>` : ""}
                </tr>
              </thead>
              <tbody>
                ${filtered.length ? filtered.map((s, idx) => `
                  <tr>
                    ${isLoggedIn() ? `<td style="text-align:center;"><input class="chk-student" data-sid="${esc(s.id)}" type="checkbox" ${state.selectedStudents[s.id] ? "checked" : ""} /></td>` : ""}
                    <td>${idx + 1}</td>
                    <td class="mono"><strong>${esc(s.studentCode)}</strong></td>
                    <td><strong>${esc(s.fullName)}</strong></td>
                    <td>${esc(s.studentClass || "—")}</td>
                    <td>${esc(s.phone || "—")}</td>
                    <td>
                      <button class="btn btn-outline btn-xs btn-view-qr" data-sid="${esc(s.id)}" type="button">
                        QR: <span class="mono">${esc(s.qrToken)}</span>
                      </button>
                    </td>
                    ${isLoggedIn() ? `
                      <td>
                        <div style="display:flex;gap:6px;flex-wrap:wrap;">
                          <button class="btn btn-outline btn-xs btn-edit-stu" data-sid="${esc(s.id)}" type="button">Sửa</button>
                          <button class="btn btn-outline btn-xs btn-reissue-qr" data-sid="${esc(s.id)}" type="button">Cấp lại QR</button>
                          <button class="btn btn-danger-outline btn-xs btn-del-stu" data-sid="${esc(s.id)}" type="button">Xóa</button>
                        </div>
                      </td>
                    ` : ""}
                  </tr>
                `).join("") : `
                  <tr>
                    <td colspan="${isLoggedIn() ? 8 : 6}" style="text-align:center;padding:28px;color:var(--on-surface-muted);">
                      Chưa có học sinh nào phù hợp.
                    </td>
                  </tr>
                `}
              </tbody>
            </table>
          </div>
        </section>
      ` : ""}
    `;
  }

  function bindStudentsView() {
    bindClassSelector();
    const cls = ensureSelectedClass();
    if (!cls) return;

    const searchInput = document.getElementById("studentSearchInput");
    if (searchInput) {
      searchInput.oninput = () => {
        state.studentSearch = searchInput.value;
        const pos = searchInput.selectionStart;
        render();
        const el = document.getElementById("studentSearchInput");
        if (el) {
          el.focus();
          el.setSelectionRange(pos, pos);
        }
      };
    }

    const btnAdd = document.getElementById("btnAddStudent");
    if (btnAdd) btnAdd.onclick = () => openStudentModal(cls.id);

    const chkAll = document.getElementById("chkAllStudents");
    if (chkAll) {
      chkAll.onchange = () => {
        const q = state.studentSearch.trim().toLowerCase();
        const list = getStudentsForClass(cls.id);
        const filteredList = q
          ? list.filter(s =>
              String(s.studentCode).toLowerCase().includes(q) ||
              String(s.fullName).toLowerCase().includes(q) ||
              String(s.qrToken).toLowerCase().includes(q)
            )
          : list;
        filteredList.forEach(s => {
          if (chkAll.checked) {
            state.selectedStudents[s.id] = true;
          } else {
            delete state.selectedStudents[s.id];
          }
        });
        render();
      };
    }

    document.querySelectorAll(".chk-student").forEach(chk => {
      chk.onchange = () => {
        if (chk.checked) {
          state.selectedStudents[chk.dataset.sid] = true;
        } else {
          delete state.selectedStudents[chk.dataset.sid];
        }
        render();
      };
    });

    const btnClearSel = document.getElementById("btnClearSelectedStudents");
    if (btnClearSel) {
      btnClearSel.onclick = () => {
        state.selectedStudents = {};
        render();
      };
    }

    const btnDelSel = document.getElementById("btnDeleteSelectedStudents");
    if (btnDelSel) {
      btnDelSel.onclick = async () => {
        const ids = Object.keys(state.selectedStudents).filter(id => state.selectedStudents[id] && state.db.students[cls.id]?.[id]);
        if (!ids.length) return;
        if (!confirm(`Xóa ${ids.length} học sinh đã chọn khỏi lớp "${cls.name}"?`)) return;
        try {
          setSyncStatus("syncing", "Đang xóa học sinh...");
          await Promise.all(ids.map(id => DB.deleteStudent(cls.id, id)));
          ids.forEach(id => {
            delete state.db.students[cls.id][id];
            delete state.selectedStudents[id];
          });
          DB.writeCache(state.db);
          setSyncStatus("online", "Đã đồng bộ");
          showToast(`Đã xóa ${ids.length} học sinh đã chọn.`, "success");
          render();
        } catch (err) {
          setSyncStatus("offline", "Lỗi đồng bộ");
          showToast("Lỗi xóa hàng loạt: " + err.message, "error");
        }
      };
    }

    const btnDropToggle = document.getElementById("btnImportExportToggle");
    const dropMenu = document.getElementById("importExportMenu");
    if (btnDropToggle && dropMenu) {
      btnDropToggle.onclick = (e) => {
        e.stopPropagation();
        dropMenu.classList.toggle("open");
      };
      document.addEventListener("click", () => dropMenu.classList.remove("open"), { once: true });
    }

    const btnTemplate = document.getElementById("btnDownloadTemplate");
    if (btnTemplate) {
      btnTemplate.onclick = () => {
        dropMenu?.classList.remove("open");
        downloadStudentTemplate();
      };
    }

    const excelInput = document.getElementById("excelFileInput");
    if (excelInput) {
      excelInput.onchange = async (e) => {
        dropMenu?.classList.remove("open");
        const file = e.target.files && e.target.files[0];
        if (file) await importStudentsFromExcel(cls.id, file);
        excelInput.value = "";
      };
    }

    const btnImport = document.getElementById("btnImportCsv");
    if (btnImport) {
      btnImport.onclick = () => {
        dropMenu?.classList.remove("open");
        openImportCsvModal(cls.id);
      };
    }

    const btnQrToggle = document.getElementById("btnQrClassToggle");
    const qrMenu = document.getElementById("qrClassMenu");
    if (btnQrToggle && qrMenu) {
      btnQrToggle.onclick = (e) => {
        e.stopPropagation();
        qrMenu.classList.toggle("open");
      };
      document.addEventListener("click", () => qrMenu.classList.remove("open"), { once: true });
    }

    const btnQrPdf = document.getElementById("btnDownloadQrPdf");
    if (btnQrPdf) {
      btnQrPdf.onclick = () => {
        qrMenu?.classList.remove("open");
        downloadAllQrPdf(cls);
      };
    }

    const btnQrImg = document.getElementById("btnDownloadQrImage");
    if (btnQrImg) {
      btnQrImg.onclick = () => {
        qrMenu?.classList.remove("open");
        downloadAllQrImage(cls);
      };
    }

    const btnPrintAll = document.getElementById("btnPrintAllQr");
    if (btnPrintAll) {
      btnPrintAll.onclick = () => {
        qrMenu?.classList.remove("open");
        printAllQrCards(cls);
      };
    }

    document.querySelectorAll(".btn-view-qr").forEach(btn => {
      btn.onclick = () => {
        const s = state.db.students[cls.id]?.[btn.dataset.sid];
        if (s) openQrCardModal(cls, s);
      };
    });

    document.querySelectorAll(".btn-edit-stu").forEach(btn => {
      btn.onclick = () => {
        const s = state.db.students[cls.id]?.[btn.dataset.sid];
        if (s) openStudentModal(cls.id, s);
      };
    });

    document.querySelectorAll(".btn-reissue-qr").forEach(btn => {
      btn.onclick = async () => {
        const s = state.db.students[cls.id]?.[btn.dataset.sid];
        if (!s) return;
        if (!confirm(`Cấp lại mã QR mới cho học sinh "${s.fullName}"? Mã QR cũ sẽ không còn hiệu lực.`)) return;
        const updated = { ...s, qrToken: generateQrToken(s.studentCode), qrIssuedAt: Date.now() };
        try {
          await DB.saveStudent(cls.id, s.id, updated);
          state.db.students[cls.id][s.id] = updated;
          DB.writeCache(state.db);
          showToast(`Đã cấp mã QR mới: ${updated.qrToken}`, "success");
          render();
        } catch (err) {
          showToast("Lỗi cấp lại QR: " + err.message, "error");
        }
      };
    });

    document.querySelectorAll(".btn-del-stu").forEach(btn => {
      btn.onclick = async () => {
        const s = state.db.students[cls.id]?.[btn.dataset.sid];
        if (!s) return;
        if (!confirm(`Xóa học sinh "${s.fullName}" (${s.studentCode})?`)) return;
        try {
          await DB.deleteStudent(cls.id, s.id);
          delete state.db.students[cls.id][s.id];
          DB.writeCache(state.db);
          showToast("Đã xóa học sinh.", "success");
          render();
        } catch (err) {
          showToast("Lỗi xóa học sinh: " + err.message, "error");
        }
      };
    });
  }

  function openStudentModal(classId, existing = null) {
    openModal(`
      <div class="modal-head">
        <h3 class="modal-title">${existing ? "Sửa thông tin học sinh" : "Thêm học sinh mới"}</h3>
        <button class="btn btn-outline btn-xs" id="btnCloseModal" type="button">Đóng</button>
      </div>
      <div id="stuFormErr" class="form-error" style="display:none;"></div>
      <form id="studentForm">
        <div class="form-grid-2">
          <div class="form-group">
            <label class="form-label" for="stuCode">Mã học sinh</label>
            <input class="input-control" id="stuCode" type="text" value="${esc(existing?.studentCode || "")}" placeholder="Để trống sẽ tự động tạo mã" />
          </div>
          <div class="form-group">
            <label class="form-label" for="stuClass">Lớp / Tổ</label>
            <input class="input-control" id="stuClass" type="text" value="${esc(existing?.studentClass || "")}" placeholder="Ví dụ: 10A1" />
          </div>
        </div>
        <div class="form-group">
          <label class="form-label" for="stuName">Họ và tên *</label>
          <input class="input-control" id="stuName" type="text" value="${esc(existing?.fullName || "")}" placeholder="Nguyễn Văn A" required />
        </div>
        <div class="form-group">
          <label class="form-label" for="stuPhone">Số điện thoại</label>
          <input class="input-control" id="stuPhone" type="text" value="${esc(existing?.phone || "")}" placeholder="09xxxxxxxx" />
        </div>
        <div class="modal-footer">
          <button class="btn btn-outline" id="btnCancelModal" type="button">Hủy</button>
          <button class="btn btn-primary" type="submit">${existing ? "Lưu thay đổi" : "Thêm học sinh"}</button>
        </div>
      </form>
    `);
    document.getElementById("btnCloseModal").onclick = closeModal;
    document.getElementById("btnCancelModal").onclick = closeModal;
    document.getElementById("studentForm").onsubmit = async (e) => {
      e.preventDefault();
      const errEl = document.getElementById("stuFormErr");
      const id = existing ? existing.id : uid("stu");
      const fullName = document.getElementById("stuName").value.trim();
      const classStudents = getStudentsForClass(classId);

      const dupName = classStudents.find(
        s => s.id !== id && normalizeName(s.fullName) === normalizeName(fullName)
      );
      if (dupName) {
        errEl.textContent = `Học sinh "${fullName}" đã tồn tại trong lớp (chỉ giữ 1).`;
        errEl.style.display = "block";
        return;
      }

      let studentCode = document.getElementById("stuCode").value.trim();
      if (!studentCode) {
        studentCode = generateStudentCode(classId, fullName);
      } else {
        const dupCode = classStudents.find(
          s => s.id !== id && String(s.studentCode || "").trim().toUpperCase() === studentCode.toUpperCase()
        );
        if (dupCode) {
          errEl.textContent = `Mã học sinh "${studentCode}" đã được dùng cho "${dupCode.fullName}". Vui lòng chọn mã khác hoặc để trống để tự động tạo.`;
          errEl.style.display = "block";
          return;
        }
      }
      const payload = {
        id,
        studentCode,
        fullName,
        studentClass: document.getElementById("stuClass").value.trim(),
        phone: document.getElementById("stuPhone").value.trim(),
        qrToken: existing?.qrToken || generateQrToken(studentCode),
        qrIssuedAt: existing?.qrIssuedAt || Date.now()
      };
      try {
        await DB.saveStudent(classId, id, payload);
        if (!state.db.students[classId]) state.db.students[classId] = {};
        state.db.students[classId][id] = payload;
        DB.writeCache(state.db);
        closeModal();
        showToast(existing ? "Đã cập nhật học sinh." : "Đã thêm học sinh và cấp mã QR cố định.", "success");
        render();
      } catch (err) {
        showToast("Lỗi lưu học sinh: " + err.message, "error");
      }
    };
  }

  function openImportCsvModal(classId) {
    openModal(`
      <div class="modal-head">
        <h3 class="modal-title">Dán danh sách học sinh</h3>
        <button class="btn btn-outline btn-xs" id="btnCloseModal" type="button">Đóng</button>
      </div>
      <p style="font-size:13px;color:var(--on-surface-muted);margin-top:0;">
        Mỗi dòng gồm: <code>Họ và tên, Lớp/Tổ, Điện thoại</code> (cách nhau bởi dấu phẩy hoặc Tab; Lớp/Tổ và Điện thoại có thể bỏ trống). Hệ thống tự động tạo <strong>Mã HS</strong> và <strong>mã QR cố định</strong> cho từng em.
      </p>
      <div class="form-group">
        <textarea class="input-control" id="csvTextarea" rows="7" style="height:auto;padding:10px;" placeholder="Nguyễn Văn A, 10A1, 0901234567&#10;Trần Thị B, 10A1&#10;Lê Văn C"></textarea>
      </div>
      <div class="modal-footer">
        <button class="btn btn-outline" id="btnCancelModal" type="button">Hủy</button>
        <button class="btn btn-primary" id="btnConfirmImport" type="button">Nhập danh sách</button>
      </div>
    `);
    document.getElementById("btnCloseModal").onclick = closeModal;
    document.getElementById("btnCancelModal").onclick = closeModal;
    document.getElementById("btnConfirmImport").onclick = async () => {
      const raw = document.getElementById("csvTextarea").value.trim();
      if (!raw) return;
      const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const incoming = [];
      lines.forEach(line => {
        const parts = line.split(/[,\t;]/).map(p => p.trim());
        const fullName = parts[0] || "";
        if (!fullName) return;
        incoming.push({
          fullName,
          studentClass: parts[1] || "",
          phone: parts[2] || ""
        });
      });
      if (!incoming.length) {
        showToast("Không tìm thấy dòng hợp lệ.", "warning");
        return;
      }
      closeModal();
      await processBatchStudentImport(classId, incoming, "dán danh sách");
    };
  }

  function downloadStudentTemplate() {
    if (!window.XLSX) {
      showToast("Thư viện Excel chưa tải xong, vui lòng thử lại.", "warning");
      return;
    }
    const rows = [
      ["Họ và tên", "Lớp / Tổ", "Điện thoại"],
      ["Nguyễn Văn A", "10A1", "0901234567"],
      ["Trần Thị B", "10A1", ""],
      ["Lê Văn C", "", ""]
    ];
    const ws = window.XLSX.utils.aoa_to_sheet(rows);
    const wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, ws, "DanhSachHocSinh");
    window.XLSX.writeFile(wb, "Mau_DanhSach_HocSinh.xlsx");
  }

  async function importStudentsFromExcel(classId, file) {
    if (!window.XLSX) {
      showToast("Thư viện Excel chưa tải xong, vui lòng thử lại.", "warning");
      return;
    }
    try {
      const buf = await file.arrayBuffer();
      const wb = window.XLSX.read(buf, { type: "array" });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const rows = window.XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
      const incoming = [];
      rows.forEach((r, idx) => {
        const fullName = String(r[0] || "").trim();
        if (!fullName) return;
        const lower = fullName.toLowerCase();
        if (idx === 0 && (lower.includes("họ") || lower.includes("tên"))) return;
        incoming.push({
          fullName,
          studentClass: String(r[1] || "").trim(),
          phone: String(r[2] || "").trim()
        });
      });
      if (!incoming.length) {
        showToast("Không tìm thấy dữ liệu học sinh hợp lệ trong file.", "warning");
        return;
      }
      await processBatchStudentImport(classId, incoming, "Excel");
    } catch (err) {
      showToast("Lỗi đọc file Excel: " + err.message, "error");
    }
  }

  async function processBatchStudentImport(classId, incoming, sourceLabel = "danh sách") {
    const existingStudents = getStudentsForClass(classId);
    const existingNames = new Set(existingStudents.map(s => normalizeName(s.fullName)));
    const seenInBatch = new Set();
    const duplicateNames = [];

    incoming.forEach(item => {
      const norm = normalizeName(item.fullName);
      if (existingNames.has(norm) || seenInBatch.has(norm)) {
        if (!duplicateNames.some(d => normalizeName(d) === norm)) {
          duplicateNames.push(item.fullName);
        }
      }
      seenInBatch.add(norm);
    });

    const commitRows = async (keepDuplicates) => {
      const seenCommit = new Set(existingNames);
      const map = {};
      const usedCodes = new Set();
      let count = 0;
      let skipped = 0;

      incoming.forEach(item => {
        const norm = normalizeName(item.fullName);
        if (!keepDuplicates && seenCommit.has(norm)) {
          skipped++;
          return;
        }
        seenCommit.add(norm);
        const studentCode = generateStudentCode(classId, item.fullName, usedCodes);
        const id = uid("stu");
        map[id] = {
          id,
          studentCode,
          fullName: item.fullName,
          studentClass: item.studentClass || "",
          phone: item.phone || "",
          qrToken: generateQrToken(studentCode),
          qrIssuedAt: Date.now()
        };
        count++;
      });

      if (!count) {
        showToast("Tất cả học sinh trong danh sách đều bị trùng và đã được bỏ qua.", "warning");
        return;
      }

      try {
        await DB.saveStudentsMap(classId, map);
        state.db.students[classId] = { ...(state.db.students[classId] || {}), ...map };
        DB.writeCache(state.db);
        const skipMsg = skipped > 0 ? ` (đã bỏ qua ${skipped} học sinh trùng tên)` : "";
        showToast(`Đã nhập ${count} học sinh từ ${sourceLabel}${skipMsg}.`, "success");
        render();
      } catch (err) {
        showToast("Lỗi lưu danh sách: " + err.message, "error");
      }
    };

    if (!duplicateNames.length) {
      await commitRows(true);
      return;
    }

    openModal(`
      <div class="modal-head">
        <h3 class="modal-title">Phát hiện học sinh trùng tên</h3>
        <button class="btn btn-outline btn-xs" id="btnCloseModal" type="button">Đóng</button>
      </div>
      <p style="font-size:13.5px;color:var(--on-surface-muted);margin-top:0;">
        Hệ thống phát hiện <strong>${duplicateNames.length}</strong> tên học sinh bị trùng với danh sách lớp hoặc trùng trong ${esc(sourceLabel)}:
      </p>
      <div class="collapse-body" style="max-height:160px;overflow-y:auto;margin-bottom:14px;">
        ${duplicateNames.map(n => `<div>• <strong>${esc(n)}</strong></div>`).join("")}
      </div>
      <p style="font-size:13px;color:var(--on-surface-muted);margin:0;">
        Bạn muốn <strong>chỉ lấy 1</strong> (bỏ qua các bản trùng) hay <strong>lấy cả 2</strong> (vẫn tạo Mã HS riêng biệt cho từng em)?
      </p>
      <div class="modal-footer" style="flex-wrap:wrap;">
        <button class="btn btn-outline" id="btnCancelDupModal" type="button">Hủy</button>
        <button class="btn btn-outline" id="btnKeepBothDup" type="button">Lấy cả 2</button>
        <button class="btn btn-primary" id="btnKeepOneDup" type="button">Chỉ lấy 1 (Bỏ trùng)</button>
      </div>
    `);
    document.getElementById("btnCloseModal").onclick = closeModal;
    document.getElementById("btnCancelDupModal").onclick = closeModal;
    document.getElementById("btnKeepOneDup").onclick = async () => {
      closeModal();
      await commitRows(false);
    };
    document.getElementById("btnKeepBothDup").onclick = async () => {
      closeModal();
      await commitRows(true);
    };
  }

  function openQrCardModal(cls, student) {
    openModal(`
      <div class="modal-head">
        <h3 class="modal-title">Thẻ QR cố định của học sinh</h3>
        <button class="btn btn-outline btn-xs" id="btnCloseModal" type="button">Đóng</button>
      </div>
      <div class="qr-card-preview">
        <div style="font-size:12px;font-weight:700;color:#5C655F;text-transform:uppercase;">${esc(cls.name)}</div>
        <h3 style="margin:4px 0 2px;font-size:19px;">${esc(student.fullName)}</h3>
        <div class="mono" style="font-size:13px;color:#5C655F;">Mã HS: ${esc(student.studentCode)} ${student.studentClass ? "· " + esc(student.studentClass) : ""}</div>
        <div class="qr-box" id="singleQrBox"></div>
        <div class="mono" style="font-size:12.5px;font-weight:700;color:#1B4D3E;">${esc(student.qrToken)}</div>
        <div style="font-size:11.5px;color:#5C655F;margin-top:6px;">Xuất trình mã QR này cho Phụ trách / Admin quét khi điểm danh</div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-outline" id="btnDownloadQr" type="button">Tải ảnh QR</button>
        <button class="btn btn-primary" id="btnPrintSingleQr" type="button">In thẻ QR</button>
      </div>
    `);
    document.getElementById("btnCloseModal").onclick = closeModal;
    const box = document.getElementById("singleQrBox");
    if (window.QRCode) {
      new window.QRCode(box, {
        text: student.qrToken,
        width: 210,
        height: 210,
        colorDark: "#181C19",
        colorLight: "#FFFFFF",
        correctLevel: window.QRCode.CorrectLevel.M
      });
    } else {
      box.textContent = student.qrToken;
    }

    document.getElementById("btnDownloadQr").onclick = () => {
      const canvas = box.querySelector("canvas");
      const img = box.querySelector("img");
      const src = canvas ? canvas.toDataURL("image/png") : img?.src;
      if (!src) return;
      const a = document.createElement("a");
      a.href = src;
      a.download = `QR_${student.studentCode}_${student.fullName}.png`;
      a.click();
    };

    document.getElementById("btnPrintSingleQr").onclick = () => {
      printQrStudents(cls, [student]);
    };
  }

  function printAllQrCards(cls) {
    const list = getStudentsForClass(cls.id);
    if (!list.length) return;
    printQrStudents(cls, list);
  }

  function renderQrToCanvas(text, size = 200) {
    return new Promise((resolve) => {
      const host = document.createElement("div");
      host.style.position = "fixed";
      host.style.left = "-9999px";
      document.body.appendChild(host);
      new window.QRCode(host, {
        text,
        width: size,
        height: size,
        colorDark: "#000000",
        colorLight: "#FFFFFF",
        correctLevel: window.QRCode.CorrectLevel.M
      });
      setTimeout(() => {
        const canvas = host.querySelector("canvas");
        const img = host.querySelector("img");
        let dataUrl = "";
        if (canvas) {
          dataUrl = canvas.toDataURL("image/png");
        } else if (img && img.src) {
          dataUrl = img.src;
        }
        host.remove();
        resolve(dataUrl);
      }, 40);
    });
  }

  function drawQrCardOnCanvas(cls, stu, qrImg, w = 360, h = 420) {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = "#DCE2DC";
    ctx.lineWidth = 2;
    ctx.strokeRect(4, 4, w - 8, h - 8);

    ctx.fillStyle = "#1B4D3E";
    ctx.font = "bold 16px 'Be Vietnam Pro', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(String(cls.code || cls.name).slice(0, 28), w / 2, 36);

    ctx.fillStyle = "#191C1A";
    ctx.font = "bold 20px 'Be Vietnam Pro', sans-serif";
    ctx.fillText(String(stu.fullName).slice(0, 26), w / 2, 68);

    ctx.fillStyle = "#55605A";
    ctx.font = "15px 'Be Vietnam Pro', sans-serif";
    ctx.fillText(`${stu.studentCode}${stu.studentClass ? " · " + stu.studentClass : ""}`, w / 2, 94);

    if (qrImg) {
      ctx.drawImage(qrImg, (w - 230) / 2, 112, 230, 230);
    }

    ctx.fillStyle = "#1B4D3E";
    ctx.font = "bold 15px monospace";
    ctx.fillText(stu.qrToken, w / 2, 375);
    return c;
  }

  function loadImage(src) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  }

  async function downloadAllQrImage(cls) {
    const list = getStudentsForClass(cls.id);
    if (!list.length || !window.QRCode) return;
    showToast("Đang tạo ảnh thẻ QR cả lớp...", "success");
    const cols = 3;
    const cardW = 360;
    const cardH = 420;
    const gap = 20;
    const rows = Math.ceil(list.length / cols);
    const master = document.createElement("canvas");
    master.width = cols * cardW + (cols + 1) * gap;
    master.height = rows * cardH + (rows + 1) * gap;
    const ctx = master.getContext("2d");
    ctx.fillStyle = "#F4F5F0";
    ctx.fillRect(0, 0, master.width, master.height);

    for (let i = 0; i < list.length; i++) {
      const stu = list[i];
      const qrData = await renderQrToCanvas(stu.qrToken, 230);
      const img = qrData ? await loadImage(qrData) : null;
      const cardCanvas = drawQrCardOnCanvas(cls, stu, img, cardW, cardH);
      const col = i % cols;
      const row = Math.floor(i / cols);
      ctx.drawImage(cardCanvas, gap + col * (cardW + gap), gap + row * (cardH + gap));
    }

    const a = document.createElement("a");
    a.href = master.toDataURL("image/png");
    a.download = `The_QR_Ca_Lop_${cls.code || cls.id}.png`;
    a.click();
  }

  async function downloadAllQrPdf(cls) {
    const list = getStudentsForClass(cls.id);
    if (!list.length || !window.QRCode || !window.jspdf) {
      showToast("Thư viện PDF chưa sẵn sàng, vui lòng thử lại.", "warning");
      return;
    }
    showToast("Đang xuất PDF thẻ QR cả lớp...", "success");
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
    const cols = 3;
    const rowsPerPage = 3;
    const marginX = 10;
    const marginY = 12;
    const cardW = 60;
    const cardH = 84;
    const gapX = 5;
    const gapY = 6;

    for (let i = 0; i < list.length; i++) {
      if (i > 0 && i % (cols * rowsPerPage) === 0) {
        doc.addPage();
      }
      const posInPage = i % (cols * rowsPerPage);
      const col = posInPage % cols;
      const row = Math.floor(posInPage / cols);
      const x = marginX + col * (cardW + gapX);
      const y = marginY + row * (cardH + gapY);

      const stu = list[i];
      const qrData = await renderQrToCanvas(stu.qrToken, 240);
      const img = qrData ? await loadImage(qrData) : null;
      const cardCanvas = drawQrCardOnCanvas(cls, stu, img, 360, 420);
      doc.addImage(cardCanvas.toDataURL("image/png"), "PNG", x, y, cardW, cardH);
    }

    doc.save(`The_QR_Ca_Lop_${cls.code || cls.id}.pdf`);
  }

  function printQrStudents(cls, list) {
    const printArea = document.getElementById("printArea");
    printArea.innerHTML = "";
    list.forEach((stu) => {
      const card = document.createElement("div");
      card.className = "print-qr-card";
      card.innerHTML = `
        <div style="font-size:11px;color:#555;font-weight:700;">${esc(cls.code)}</div>
        <div style="font-size:14px;font-weight:700;margin:2px 0;">${esc(stu.fullName)}</div>
        <div style="font-size:11px;color:#555;margin-bottom:8px;">${esc(stu.studentCode)} ${stu.studentClass ? "· " + esc(stu.studentClass) : ""}</div>
        <div class="print-qr-target" style="display:flex;justify-content:center;margin:6px 0;"></div>
        <div style="font-size:11px;font-family:monospace;font-weight:700;">${esc(stu.qrToken)}</div>
      `;
      printArea.appendChild(card);
      const target = card.querySelector(".print-qr-target");
      if (window.QRCode) {
        new window.QRCode(target, {
          text: stu.qrToken,
          width: 130,
          height: 130,
          colorDark: "#000000",
          colorLight: "#FFFFFF"
        });
      }
    });
    setTimeout(() => window.print(), 250);
  }

  // =========================================================
  // VIEW 3: PHIÊN ĐIỂM DANH (QUÉT QR CỐ ĐỊNH CỦA HỌC SINH)
  // =========================================================
  function renderSessionsView() {
    const cls = ensureSelectedClass();
    const sessions = cls ? getSessionsForClass(cls.id) : [];
    const activeSession = cls ? ensureSelectedSession(cls.id) : null;
    const students = cls ? getStudentsForClass(cls.id) : [];
    const attMap = (cls && activeSession) ? getAttendanceMap(cls.id, activeSession.id) : {};
    const checkedCount = students.filter(s => {
      const r = attMap[s.id];
      return r && (r.status === "present" || r.status === "late");
    }).length;

    return `
      <div class="page-header">
        <div>
          <h1 class="page-title">Phiên điểm danh</h1>
          <p class="page-subtitle">Phụ trách / Admin quét mã QR cố định của học sinh để điểm danh (Học sinh không tự quét).</p>
        </div>
        <div class="page-actions">
          ${cls ? `<button class="btn btn-primary" id="btnOpenNewSession" type="button">+ Mở phiên mới</button>` : ""}
        </div>
      </div>

      ${renderClassSelectorCard()}

      ${cls ? `
        <section class="card">
          <button class="collapse-toggle" id="btnToggleSessionList" type="button">
            <span>${state.sessionListOpen ? "▼" : "▶"} Quản lý phiên điểm danh (${sessions.length} phiên)</span>
          </button>
          ${state.sessionListOpen ? `
            <div class="collapse-body" style="display:flex;flex-direction:column;gap:8px;">
              ${sessions.length ? sessions.map(ses => `
                <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:8px 10px;background:var(--surface);border:1px solid var(--outline);border-radius:10px;">
                  <div>
                    <strong>${esc(ses.title)} · ${esc(ses.shift || "Sáng")} · ${esc(ses.round || "Lần 1")}</strong>
                    <span style="font-size:12px;color:var(--on-surface-muted);margin-left:8px;">${formatDateVN(ses.date)}</span>
                    <span class="pill ${ses.status === "open" ? "pill-green" : "pill-muted"}" style="margin-left:6px;">
                      ${ses.status === "open" ? "Đang mở" : "Đã chốt"}
                    </span>
                  </div>
                  <div style="display:flex;gap:6px;">
                    <button class="btn ${ses.id === activeSession?.id ? "btn-primary" : "btn-outline"} btn-xs btn-pick-session" data-sesid="${esc(ses.id)}" type="button">
                      ${ses.id === activeSession?.id ? "Đang chọn" : "Chọn phiên"}
                    </button>
                  </div>
                </div>
              `).join("") : `<div style="color:var(--on-surface-muted);">Chưa có phiên nào. Hãy bấm <strong>+ Mở phiên mới</strong>.</div>`}
            </div>
          ` : ""}
        </section>

        ${activeSession ? `
          <div class="session-split">
            <!-- Left: Scanner Card -->
            <section class="card scanner-panel">
              <div class="scanner-eyebrow">QUÉT MÃ QR CỐ ĐỊNH HỌC SINH</div>
              <h2 class="scanner-session-title">${esc(activeSession.title)} · ${esc(activeSession.shift || "Sáng")} · ${esc(activeSession.round || "Lần 1")}</h2>
              <div class="scanner-session-sub">
                ${formatDateVN(activeSession.date)} ·
                <strong style="color:${activeSession.status === "open" ? "var(--emerald)" : "var(--wrong)"};">
                  ${activeSession.status === "open" ? "Đang mở" : "Đã chốt"}
                </strong>
              </div>

              <div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
                <button class="btn btn-outline btn-xs" id="btnToggleSessionStatus" type="button">
                  ${activeSession.status === "open" ? "Chốt phiên" : "Mở lại phiên"}
                </button>
                <button class="btn btn-outline btn-xs" id="btnEditSession" type="button">Sửa buổi học</button>
                ${isLoggedIn() ? `<button class="btn btn-danger-outline btn-xs" id="btnDeleteSession" type="button">Xóa phiên</button>` : ""}
              </div>

              <div style="display:flex;align-items:center;justify-content:center;gap:8px;margin-bottom:8px;">
                <span style="font-size:12px;color:var(--on-surface-muted);">Chế độ khi quét:</span>
                <select class="select-control" id="scanModeSelect" style="width:auto;height:32px;font-size:12.5px;padding:0 10px;">
                  <option value="present" ${state.scanStatusMode === "present" ? "selected" : ""}>Có mặt</option>
                  <option value="late" ${state.scanStatusMode === "late" ? "selected" : ""}>Đi muộn</option>
                </select>
              </div>

              <div class="qr-reader-frame" id="qrReaderBox">
                ${!state.scannerActive ? `
                  <div class="qr-reader-placeholder">
                    <div style="font-weight:700;margin-bottom:6px;">Camera chưa bật</div>
                    <div>Phụ trách bấm <strong>Bật Camera quét QR</strong> bên dưới để đưa mã QR cố định của học sinh vào khung hình.</div>
                  </div>
                ` : ""}
              </div>

              ${state.scannerActive ? `
                <div class="camera-zoom-bar" id="cameraZoomBar">
                  <button class="btn btn-outline btn-xs" id="btnZoomOut" type="button" title="Thu nhỏ">−</button>
                  <input class="zoom-slider" id="cameraZoomSlider" type="range" min="${state.cameraZoomMin}" max="${state.cameraZoomMax}" step="${state.cameraZoomStep}" value="${state.cameraZoom}" />
                  <button class="btn btn-outline btn-xs" id="btnZoomIn" type="button" title="Phóng to">+</button>
                  <span class="mono" id="cameraZoomLabel" style="font-size:12px;font-weight:700;min-width:36px;">${Number(state.cameraZoom).toFixed(1)}x</span>
                </div>
              ` : ""}

              <div style="display:flex;flex-direction:column;gap:8px;">
                <button class="btn btn-primary" id="btnToggleCamera" type="button" ${activeSession.status !== "open" ? "disabled" : ""}>
                  ${state.scannerActive ? "Tắt Camera" : "Bật Camera quét QR"}
                </button>
                ${state.scannerActive ? `
                  <button class="btn btn-outline btn-sm" id="btnSwitchCamera" type="button">
                    ⇄ Đổi camera (${state.cameraFacing === "environment" ? "Sau → Trước" : "Trước → Sau"})
                  </button>
                ` : ""}
                <label class="btn btn-outline btn-sm" style="cursor:${activeSession.status === "open" ? "pointer" : "not-allowed"};">
                  Quét từ file ảnh QR
                  <input id="qrImageFileInput" type="file" accept="image/*" hidden ${activeSession.status !== "open" ? "disabled" : ""} />
                </label>
              </div>
            </section>

            <!-- Right: Live Attendance List -->
            <section class="card">
              <div class="card-header-row">
                <div>
                  <h2 class="card-title">Danh sách điểm danh</h2>
                  <div id="sessionCheckedCount" style="font-size:13px;color:var(--on-surface-muted);">${checkedCount}/${students.length} học sinh đã điểm danh</div>
                </div>
                <span class="pill pill-green">● Trực tiếp</span>
              </div>

              <div class="manual-checkin-box">
                <h3 class="manual-checkin-title">Tìm &amp; Điểm danh thủ công</h3>
                <p class="manual-checkin-sub">
                  Nhập <strong>Tên học sinh</strong>, <strong>Mã học sinh</strong> hoặc <strong>Mã QR</strong> để lọc danh sách bên dưới và bấm trạng thái cho <strong>${esc(activeSession.title)}</strong>.
                </p>
                <form class="manual-input-row" id="manualCheckinForm">
                  <input class="input-control" id="manualCodeInput" type="search" value="${esc(state.manualSearch)}" placeholder="Tìm theo tên học sinh, mã HS hoặc mã QR..." ${activeSession.status !== "open" ? "disabled" : ""} />
                  <button class="btn btn-primary" type="submit" ${activeSession.status !== "open" ? "disabled" : ""}>Xác nhận có mặt</button>
                </form>
              </div>

              <div id="sessionAttendanceBlock">${renderSessionAttendanceBlock(cls, activeSession)}</div>
            </section>
          </div>
        ` : `
          <section class="card" style="text-align:center;padding:36px;">
            <p style="margin:0 0 12px;color:var(--on-surface-muted);">Lớp này chưa có phiên điểm danh nào.</p>
            <button class="btn btn-primary" id="btnEmptyOpenSession" type="button">+ Mở phiên đầu tiên</button>
          </section>
        `}
      ` : ""}
    `;
  }

  function renderSessionAttendanceBlock(cls, activeSession) {
    const students = getStudentsForClass(cls.id);
    const attMap = getAttendanceMap(cls.id, activeSession.id);
    const mq = state.manualSearch.trim().toLowerCase();
    const shownStudents = mq
      ? students.filter(s =>
          String(s.fullName).toLowerCase().includes(mq) ||
          String(s.studentCode).toLowerCase().includes(mq) ||
          String(s.qrToken).toLowerCase().includes(mq)
        )
      : students;
    return `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;font-size:12.5px;color:var(--on-surface-muted);">
        <span>Hiển thị ${shownStudents.length}/${students.length} học sinh</span>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>MÃ HS</th>
              <th class="col-student-name">HỌC SINH</th>
              <th>NGƯỜI ĐIỂM DANH</th>
              <th>TRẠNG THÁI</th>
              <th>NHẬT KÝ</th>
              <th>THAO TÁC</th>
            </tr>
          </thead>
          <tbody>
            ${shownStudents.length ? shownStudents.map(stu => {
              const rec = attMap[stu.id];
              const st = rec ? rec.status : "unmarked";
              const badge = st === "present"
                ? `<span class="pill pill-green">Có mặt</span>`
                : st === "late"
                  ? `<span class="pill pill-gold">Đi muộn</span>`
                  : st === "absent_excused"
                    ? `<span class="pill pill-gold">Vắng (P)</span>`
                    : (st === "absent_unexcused" || st === "absent")
                      ? `<span class="pill pill-red">Vắng (KP)</span>`
                      : `<span class="pill pill-muted">Chưa quét</span>`;
              return `
                <tr>
                  <td class="mono">${esc(stu.studentCode)}</td>
                  <td class="col-student-name"><strong>${esc(stu.fullName)}</strong></td>
                  <td>${rec?.scannedByName ? esc(rec.scannedByName) : "—"}</td>
                  <td>${badge}</td>
                  <td class="mono" style="font-size:12px;color:var(--on-surface-muted);white-space:nowrap;">${rec?.scannedAt ? formatTime(rec.scannedAt) : "—"}</td>
                  <td>
                    ${activeSession.status === "open" ? `
                      <div class="action-btn-group">
                        <button class="btn btn-outline btn-xs btn-mark-row" data-sid="${esc(stu.id)}" data-status="present" type="button">Có mặt</button>
                        <button class="btn btn-warning-outline btn-xs btn-mark-row" data-sid="${esc(stu.id)}" data-status="late" type="button">Đi muộn</button>
                        <button class="btn btn-warning-outline btn-xs btn-mark-row" data-sid="${esc(stu.id)}" data-status="absent_excused" type="button">Vắng (P)</button>
                        <button class="btn btn-danger-outline btn-xs btn-mark-row" data-sid="${esc(stu.id)}" data-status="absent_unexcused" type="button">Vắng (KP)</button>
                      </div>
                    ` : `<span style="font-size:12px;color:var(--on-surface-muted);">Đã chốt</span>`}
                  </td>
                </tr>
              `;
            }).join("") : `
              <tr><td colspan="6" style="text-align:center;padding:24px;color:var(--on-surface-muted);">Không tìm thấy học sinh phù hợp.</td></tr>
            `}
          </tbody>
        </table>
      </div>
    `;
  }

  function bindSessionRowActions(cls, activeSession) {
    document.querySelectorAll(".btn-mark-row").forEach(btn => {
      btn.onclick = async () => {
        await markStudentAttendance(cls.id, activeSession.id, btn.dataset.sid, btn.dataset.status, "manual");
      };
    });
  }

  function updateSessionAttendanceInPlace(cls, activeSession) {
    const students = getStudentsForClass(cls.id);
    const attMap = getAttendanceMap(cls.id, activeSession.id);
    const checkedCount = students.filter(s => {
      const r = attMap[s.id];
      return r && (r.status === "present" || r.status === "late");
    }).length;
    const countEl = document.getElementById("sessionCheckedCount");
    if (countEl) countEl.textContent = `${checkedCount}/${students.length} học sinh đã điểm danh`;
    const block = document.getElementById("sessionAttendanceBlock");
    if (block) {
      const prevLeft = block.querySelector(".table-wrap")?.scrollLeft || 0;
      block.innerHTML = renderSessionAttendanceBlock(cls, activeSession);
      const wrap = block.querySelector(".table-wrap");
      if (wrap && prevLeft > 0) wrap.scrollLeft = prevLeft;
      bindSessionRowActions(cls, activeSession);
    }
  }

  function bindSessionsView() {
    bindClassSelector();
    const cls = ensureSelectedClass();
    if (!cls) return;
    const activeSession = ensureSelectedSession(cls.id);

    const btnNew = document.getElementById("btnOpenNewSession") || document.getElementById("btnEmptyOpenSession");
    if (btnNew) btnNew.onclick = () => openSessionModal(cls.id);

    const btnToggleList = document.getElementById("btnToggleSessionList");
    if (btnToggleList) {
      btnToggleList.onclick = () => {
        state.sessionListOpen = !state.sessionListOpen;
        render();
      };
    }

    document.querySelectorAll(".btn-pick-session").forEach(btn => {
      btn.onclick = () => {
        stopQrScanner();
        state.selectedSessionId = btn.dataset.sesid;
        render();
      };
    });

    if (!activeSession) return;

    const scanMode = document.getElementById("scanModeSelect");
    if (scanMode) {
      scanMode.onchange = () => {
        state.scanStatusMode = scanMode.value;
      };
    }

    const btnToggleStatus = document.getElementById("btnToggleSessionStatus");
    if (btnToggleStatus) {
      btnToggleStatus.onclick = async () => {
        const nextStatus = activeSession.status === "open" ? "closed" : "open";
        if (nextStatus === "closed") stopQrScanner();
        const updated = { ...activeSession, status: nextStatus };
        try {
          await DB.saveSession(cls.id, activeSession.id, updated);
          state.db.sessions[cls.id][activeSession.id] = updated;
          DB.writeCache(state.db);
          showToast(nextStatus === "closed" ? "Đã chốt phiên điểm danh." : "Đã mở lại phiên.", "success");
          render();
        } catch (err) {
          showToast("Lỗi cập nhật phiên: " + err.message, "error");
        }
      };
    }

    const btnEditSes = document.getElementById("btnEditSession");
    if (btnEditSes) btnEditSes.onclick = () => openSessionModal(cls.id, activeSession);

    const btnDelSes = document.getElementById("btnDeleteSession");
    if (btnDelSes) {
      btnDelSes.onclick = async () => {
        if (!confirm(`Xóa phiên "${activeSession.title}" và dữ liệu điểm danh của phiên này?`)) return;
        stopQrScanner();
        try {
          await DB.deleteSession(cls.id, activeSession.id);
          delete state.db.sessions[cls.id][activeSession.id];
          if (state.db.attendance[cls.id]) delete state.db.attendance[cls.id][activeSession.id];
          state.selectedSessionId = "";
          DB.writeCache(state.db);
          showToast("Đã xóa phiên.", "success");
          render();
        } catch (err) {
          showToast("Lỗi xóa phiên: " + err.message, "error");
        }
      };
    }

    const btnCam = document.getElementById("btnToggleCamera");
    if (btnCam) {
      btnCam.onclick = () => {
        if (state.scannerActive) {
          stopQrScanner();
          render();
        } else {
          startQrScanner(cls, activeSession);
        }
      };
    }

    const btnSwitchCam = document.getElementById("btnSwitchCamera");
    if (btnSwitchCam) {
      btnSwitchCam.onclick = async () => {
        state.cameraFacing = state.cameraFacing === "environment" ? "user" : "environment";
        stopQrScanner();
        setTimeout(() => startQrScanner(cls, activeSession), 200);
      };
    }

    const btnZoomOut = document.getElementById("btnZoomOut");
    const btnZoomIn = document.getElementById("btnZoomIn");
    const zoomSlider = document.getElementById("cameraZoomSlider");
    if (btnZoomOut) {
      btnZoomOut.onclick = () => applyCameraZoom(state.cameraZoom - state.cameraZoomStep);
    }
    if (btnZoomIn) {
      btnZoomIn.onclick = () => applyCameraZoom(state.cameraZoom + state.cameraZoomStep);
    }
    if (zoomSlider) {
      zoomSlider.oninput = () => applyCameraZoom(parseFloat(zoomSlider.value));
    }

    const fileInput = document.getElementById("qrImageFileInput");
    if (fileInput) {
      fileInput.onchange = async (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file || !window.Html5Qrcode) return;
        try {
          const tempScanner = new window.Html5Qrcode("qrReaderBox");
          const decoded = await tempScanner.scanFile(file, true);
          await processScannedToken(cls, activeSession, decoded, "qr");
        } catch {
          playBeep(false);
          showToast("Không đọc được mã QR từ ảnh này.", "error");
        } finally {
          fileInput.value = "";
        }
      };
    }

    const manualInput = document.getElementById("manualCodeInput");
    if (manualInput) {
      manualInput.oninput = () => {
        state.manualSearch = manualInput.value;
        const pos = manualInput.selectionStart;
        render();
        const el = document.getElementById("manualCodeInput");
        if (el) {
          el.focus();
          el.setSelectionRange(pos, pos);
        }
      };
    }

    const manualForm = document.getElementById("manualCheckinForm");
    if (manualForm) {
      manualForm.onsubmit = async (e) => {
        e.preventDefault();
        const input = document.getElementById("manualCodeInput");
        const val = input.value.trim();
        if (!val) return;
        const students = getStudentsForClass(cls.id);
        const exact = students.find(
          s => s.qrToken.toLowerCase() === val.toLowerCase() || s.studentCode.toLowerCase() === val.toLowerCase()
        );
        const byName = students.filter(s => s.fullName.toLowerCase().includes(val.toLowerCase()));
        const targetStu = exact || (byName.length === 1 ? byName[0] : null);
        if (targetStu) {
          await markStudentAttendance(cls.id, activeSession.id, targetStu.id, "present", "manual");
          state.manualSearch = "";
          render();
        } else {
          showToast("Hãy bấm nút trạng thái ở danh sách gợi ý bên dưới.", "warning");
        }
      };
    }

    bindSessionRowActions(cls, activeSession);
  }

  async function startQrScanner(cls, activeSession) {
    if (!window.Html5Qrcode) {
      showToast("Thư viện quét QR chưa tải xong, vui lòng thử lại.", "warning");
      return;
    }
    state.scannerActive = true;
    state.cameraZoom = 2;
    state.cameraZoomMin = 1;
    state.cameraZoomMax = 4;
    state.cameraZoomStep = 0.2;
    state.cameraHardwareZoom = false;
    render();
    try {
      html5QrInstance = new window.Html5Qrcode("qrReaderBox", {
        experimentalFeatures: { useBarCodeDetectorIfSupported: true }
      });
      let cameraSource = { facingMode: state.cameraFacing };
      try {
        const cams = await window.Html5Qrcode.getCameras();
        if (cams && cams.length) {
          if (state.cameraFacing === "environment") {
            const backCams = cams.filter(c => /back|rear|environment|sau/i.test(c.label));
            const main1x = backCams.find(c => !/wide|ultra|macro|tele|depth|0\.5|2x|3x|5x|dual|triple/i.test(c.label));
            const cam0 = backCams.find(c => /camera2 0|back camera$/i.test(c.label));
            const picked = cam0 || main1x || backCams[0];
            if (picked) {
              cameraSource = picked.id;
            }
          } else {
            const frontCam = cams.find(c => /front|user|selfie|trước/i.test(c.label));
            if (frontCam) cameraSource = frontCam.id;
          }
        }
      } catch {
        // fallback to facingMode
      }
      await html5QrInstance.start(
        cameraSource,
        {
          fps: 12,
          videoConstraints: {
            facingMode: state.cameraFacing,
            width: { ideal: 1920 },
            height: { ideal: 1080 }
          }
        },
        (decodedText) => {
          processScannedToken(cls, activeSession, decodedText, "qr");
        },
        () => {}
      );
      setTimeout(detectCameraZoomCapabilities, 400);
    } catch (err) {
      state.scannerActive = false;
      html5QrInstance = null;
      showToast("Không mở được camera (hãy cấp quyền camera hoặc dùng HTTPS).", "error");
      render();
    }
  }

  function detectCameraZoomCapabilities() {
    const video = document.querySelector("#qrReaderBox video");
    const stream = video && video.srcObject;
    const track = stream && stream.getVideoTracks && stream.getVideoTracks()[0];
    if (track && track.getCapabilities) {
      const caps = track.getCapabilities();
      if (caps && caps.zoom) {
        state.cameraHardwareZoom = true;
        state.cameraZoomMin = caps.zoom.min || 1;
        state.cameraZoomMax = Math.min(caps.zoom.max || 5, 8);
        state.cameraZoomStep = caps.zoom.step || 0.1;
        state.cameraZoom = Math.max(state.cameraZoomMin, Math.min(state.cameraZoomMax, 2));
        const slider = document.getElementById("cameraZoomSlider");
        if (slider) {
          slider.min = state.cameraZoomMin;
          slider.max = state.cameraZoomMax;
          slider.step = state.cameraZoomStep;
          slider.value = state.cameraZoom;
        }
      }
    }
    applyCameraZoom(state.cameraZoom);
  }

  async function applyCameraZoom(nextZoom) {
    const clamped = Math.max(state.cameraZoomMin, Math.min(state.cameraZoomMax, Number(nextZoom) || 1));
    state.cameraZoom = Math.round(clamped * 10) / 10;
    const slider = document.getElementById("cameraZoomSlider");
    const label = document.getElementById("cameraZoomLabel");
    if (slider) slider.value = state.cameraZoom;
    if (label) label.textContent = `${state.cameraZoom.toFixed(1)}x`;

    const video = document.querySelector("#qrReaderBox video");
    if (!video) return;
    const stream = video.srcObject;
    const track = stream && stream.getVideoTracks && stream.getVideoTracks()[0];
    if (state.cameraHardwareZoom && track && track.applyConstraints) {
      try {
        await track.applyConstraints({ advanced: [{ zoom: state.cameraZoom }] });
        return;
      } catch {
        // fallback to CSS zoom
      }
    }
    video.style.transform = `scale(${state.cameraZoom})`;
    video.style.transformOrigin = "center center";
  }

  function stopQrScanner() {
    state.scannerActive = false;
    if (html5QrInstance) {
      const inst = html5QrInstance;
      html5QrInstance = null;
      inst.stop().then(() => inst.clear()).catch(() => {});
    }
  }

  async function processScannedToken(cls, activeSession, tokenRaw, method = "qr") {
    const token = String(tokenRaw || "").trim();
    if (!token) return false;

    const now = Date.now();
    if (method === "qr" && token === lastScanToken && now - lastScanAt < 3500) {
      return false;
    }
    lastScanToken = token;
    lastScanAt = now;

    const students = getStudentsForClass(cls.id);
    const match = students.find(
      s => s.qrToken.toLowerCase() === token.toLowerCase() || s.studentCode.toLowerCase() === token.toLowerCase()
    );

    if (!match) {
      playBeep(false);
      showToast(`Mã "${token}" không thuộc học sinh nào trong lớp ${cls.code}.`, "error");
      return false;
    }

    await markStudentAttendance(cls.id, activeSession.id, match.id, state.scanStatusMode, method);
    playBeep(true);
    return true;
  }

  async function markStudentAttendance(classId, sessionId, studentId, status, method) {
    const stu = state.db.students[classId]?.[studentId];
    if (!stu) return;
    const record = {
      status,
      scannedAt: Date.now(),
      scannedBy: state.auth ? state.auth.username : "unknown",
      scannedByName: state.auth ? (state.auth.fullName || state.auth.username) : "Không rõ",
      method
    };
    try {
      await DB.saveAttendance(classId, sessionId, studentId, record);
      if (!state.db.attendance[classId]) state.db.attendance[classId] = {};
      if (!state.db.attendance[classId][sessionId]) state.db.attendance[classId][sessionId] = {};
      state.db.attendance[classId][sessionId][studentId] = record;
      DB.writeCache(state.db);
      const label = status === "present"
        ? "Có mặt"
        : status === "late"
          ? "Đi muộn"
          : status === "absent_excused"
            ? "Vắng (P)"
            : "Vắng (KP)";
      const toastType = (status === "absent_unexcused" || status === "absent")
        ? "warning"
        : status === "absent_excused" || status === "late"
          ? "warning"
          : "success";
      showToast(`✓ ${stu.fullName} (${stu.studentCode}): ${label}`, toastType);
      const clsObj = state.db.classes[classId];
      const sesObj = state.db.sessions[classId]?.[sessionId];
      if (clsObj && sesObj && document.getElementById("sessionAttendanceBlock")) {
        updateSessionAttendanceInPlace(clsObj, sesObj);
      } else if (!state.scannerActive) {
        render();
      }
    } catch (err) {
      showToast("Lỗi lưu điểm danh: " + err.message, "error");
    }
  }

  function openSessionModal(classId, existing = null) {
    const count = getSessionsForClass(classId).length;
    const today = new Date().toISOString().slice(0, 10);
    openModal(`
      <div class="modal-head">
        <h3 class="modal-title">${existing ? "Sửa phiên điểm danh" : "Mở phiên điểm danh mới"}</h3>
        <button class="btn btn-outline btn-xs" id="btnCloseModal" type="button">Đóng</button>
      </div>
      <form id="sessionForm">
        <div class="form-group">
          <label class="form-label" for="sesTitle">Tên buổi học *</label>
          <input class="input-control" id="sesTitle" type="text" value="${esc(existing?.title || `Buổi ${count + 1}`)}" required />
        </div>
        <div class="form-grid-2">
          <div class="form-group">
            <label class="form-label" for="sesDate">Ngày *</label>
            <input class="input-control" id="sesDate" type="date" value="${esc(existing?.date || today)}" required />
          </div>
          <div class="form-group">
            <label class="form-label" for="sesShift">Ca học</label>
            <select class="select-control" id="sesShift">
              <option value="Sáng" ${existing?.shift === "Sáng" ? "selected" : ""}>Sáng</option>
              <option value="Chiều" ${existing?.shift === "Chiều" ? "selected" : ""}>Chiều</option>
              <option value="Tối" ${existing?.shift === "Tối" ? "selected" : ""}>Tối</option>
            </select>
          </div>
        </div>
        <div class="form-group">
          <label class="form-label" for="sesRound">Lần điểm danh</label>
          <input class="input-control" id="sesRound" type="text" value="${esc(existing?.round || "Lần 1")}" />
        </div>
        <div class="modal-footer">
          <button class="btn btn-outline" id="btnCancelModal" type="button">Hủy</button>
          <button class="btn btn-primary" type="submit">${existing ? "Lưu thay đổi" : "Mở phiên"}</button>
        </div>
      </form>
    `);
    document.getElementById("btnCloseModal").onclick = closeModal;
    document.getElementById("btnCancelModal").onclick = closeModal;
    document.getElementById("sessionForm").onsubmit = async (e) => {
      e.preventDefault();
      const id = existing ? existing.id : uid("ses");
      const payload = {
        id,
        title: document.getElementById("sesTitle").value.trim(),
        date: document.getElementById("sesDate").value,
        shift: document.getElementById("sesShift").value,
        round: document.getElementById("sesRound").value.trim() || "Lần 1",
        status: existing?.status || "open",
        createdAt: existing?.createdAt || Date.now(),
        createdBy: existing?.createdBy || (state.auth?.username || "admin")
      };
      try {
        await DB.saveSession(classId, id, payload);
        if (!state.db.sessions[classId]) state.db.sessions[classId] = {};
        state.db.sessions[classId][id] = payload;
        state.selectedSessionId = id;
        DB.writeCache(state.db);
        closeModal();
        showToast(existing ? "Đã cập nhật phiên." : "Đã mở phiên điểm danh mới.", "success");
        render();
      } catch (err) {
        showToast("Lỗi lưu phiên: " + err.message, "error");
      }
    };
  }

  // =========================================================
  // VIEW 4: BÁO CÁO ĐIỂM DANH (PUBLIC + AUTH)
  // =========================================================
  function renderReportsView() {
    const cls = ensureSelectedClass();
    const allStudents = cls ? getStudentsForClass(cls.id) : [];
    const sessions = cls ? getSessionsForClass(cls.id) : [];
    const q = state.reportSearch.trim().toLowerCase();
    const students = q
      ? allStudents.filter(s =>
          String(s.studentCode).toLowerCase().includes(q) ||
          String(s.fullName).toLowerCase().includes(q)
        )
      : allStudents;

    return `
      <div class="page-header">
        <div>
          <h1 class="page-title">Báo cáo điểm danh</h1>
          <p class="page-subtitle">Cập nhật trực tiếp theo thời gian thực. Người xem không cần đăng nhập vẫn theo dõi được trạng thái có mặt / đi muộn / vắng.</p>
        </div>
        <div class="page-actions">
          ${cls && students.length ? `<button class="btn btn-primary" id="btnExportExcel" type="button">↓ Xuất Excel</button>` : ""}
        </div>
      </div>

      ${renderClassSelectorCard()}

      ${cls ? `
        <div class="info-banner">
          Phiên đã chốt hiển thị trạng thái <strong>Có mặt</strong>, <strong>Đi muộn</strong> hoặc <strong>Vắng</strong> (có phép / không phép); phiên đang mở chưa chốt hiển thị <strong>Chưa chốt</strong>.
        </div>

        <section class="card">
          <div class="search-row">
            <div class="search-box">
              <input class="input-control" id="reportSearchInput" type="search" value="${esc(state.reportSearch)}" placeholder="Tìm học sinh theo mã HS hoặc họ tên..." />
            </div>
            <span style="font-size:13px;color:var(--on-surface-muted);">${students.length}/${allStudents.length} học sinh · ${sessions.length} buổi</span>
          </div>

          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th rowspan="2">STT</th>
                  <th rowspan="2">MÃ HS</th>
                  <th rowspan="2">HỌ VÀ TÊN</th>
                  ${sessions.map(ses => `
                    <th rowspan="2" style="text-align:center;">
                      <div>${esc(ses.title)}</div>
                      <div style="font-weight:500;text-transform:none;font-size:11px;">${formatDateVN(ses.date)} · ${esc(ses.shift || "Sáng")}</div>
                    </th>
                  `).join("")}
                  <th rowspan="2" style="text-align:center;">CÓ MẶT</th>
                  <th rowspan="2" style="text-align:center;">ĐI MUỘN</th>
                  <th colspan="2" style="text-align:center;border-bottom:1px solid var(--outline);">VẮNG</th>
                  <th rowspan="2" style="text-align:center;">TỔNG SỐ BUỔI</th>
                  <th rowspan="2">GHI CHÚ</th>
                </tr>
                <tr>
                  <th style="text-align:center;">Phép</th>
                  <th style="text-align:center;">Không phép</th>
                </tr>
              </thead>
              <tbody>
                ${students.length ? students.map((stu, idx) => {
                  let presentCount = 0;
                  let lateCount = 0;
                  let excusedCount = 0;
                  let unexcusedCount = 0;

                  const sessionCells = sessions.map(ses => {
                    const rec = getAttendanceMap(cls.id, ses.id)[stu.id];
                    let pill = `<span class="pill pill-muted">Chưa chốt</span>`;
                    if (rec && rec.status === "present") {
                      presentCount++;
                      pill = `<span class="pill pill-green">Có mặt</span>`;
                    } else if (rec && rec.status === "late") {
                      lateCount++;
                      pill = `<span class="pill pill-gold">Đi muộn</span>`;
                    } else if (rec && rec.status === "absent_excused") {
                      excusedCount++;
                      pill = `<span class="pill pill-gold">Vắng (P)</span>`;
                    } else if (rec && (rec.status === "absent_unexcused" || rec.status === "absent")) {
                      unexcusedCount++;
                      pill = `<span class="pill pill-red">Vắng (KP)</span>`;
                    } else if (ses.status === "closed") {
                      unexcusedCount++;
                      pill = `<span class="pill pill-red">Vắng (KP)</span>`;
                    }
                    return `<td style="text-align:center;">${pill}</td>`;
                  }).join("");

                  return `
                    <tr>
                      <td>${idx + 1}</td>
                      <td class="mono"><strong>${esc(stu.studentCode)}</strong></td>
                      <td><strong>${esc(stu.fullName)}</strong></td>
                      ${sessionCells}
                      <td style="text-align:center;font-weight:700;color:var(--emerald);">${presentCount}</td>
                      <td style="text-align:center;font-weight:700;color:var(--gold);">${lateCount}</td>
                      <td style="text-align:center;font-weight:700;color:${excusedCount ? "var(--gold)" : "var(--on-surface-muted)"};">${excusedCount}</td>
                      <td style="text-align:center;font-weight:700;color:${unexcusedCount ? "var(--wrong)" : "var(--on-surface-muted)"};">${unexcusedCount}</td>
                      <td style="text-align:center;font-weight:800;color:var(--primary);">${presentCount}</td>
                      <td>
                        ${isLoggedIn() ? `
                          <div style="display:flex;align-items:center;gap:6px;">
                            <span style="font-size:12.5px;">${esc(stu.note || "—")}</span>
                            <button class="btn btn-outline btn-xs btn-edit-note" data-sid="${esc(stu.id)}" type="button">Sửa</button>
                          </div>
                        ` : `<span>${esc(stu.note || "—")}</span>`}
                      </td>
                    </tr>
                  `;
                }).join("") : `
                  <tr>
                    <td colspan="${9 + sessions.length}" style="text-align:center;padding:28px;color:var(--on-surface-muted);">
                      Chưa có dữ liệu học sinh cho lớp này.
                    </td>
                  </tr>
                `}
              </tbody>
            </table>
          </div>
        </section>
      ` : ""}
    `;
  }

  function bindReportsView() {
    bindClassSelector();
    const cls = ensureSelectedClass();
    if (!cls) return;

    const searchInput = document.getElementById("reportSearchInput");
    if (searchInput) {
      searchInput.oninput = () => {
        state.reportSearch = searchInput.value;
        const pos = searchInput.selectionStart;
        render();
        const el = document.getElementById("reportSearchInput");
        if (el) {
          el.focus();
          el.setSelectionRange(pos, pos);
        }
      };
    }

    const btnExport = document.getElementById("btnExportExcel");
    if (btnExport) {
      btnExport.onclick = () => exportReportExcel(cls);
    }

    document.querySelectorAll(".btn-edit-note").forEach(btn => {
      btn.onclick = () => {
        const stu = state.db.students[cls.id]?.[btn.dataset.sid];
        if (!stu) return;
        openModal(`
          <div class="modal-head">
            <h3 class="modal-title">Ghi chú: ${esc(stu.fullName)}</h3>
            <button class="btn btn-outline btn-xs" id="btnCloseModal" type="button">Đóng</button>
          </div>
          <form id="noteForm">
            <div class="form-group">
              <label class="form-label" for="stuNoteInput">Nội dung ghi chú</label>
              <textarea class="input-control" id="stuNoteInput" rows="3" style="height:auto;padding:10px;" placeholder="Nhập ghi chú theo dõi...">${esc(stu.note || "")}</textarea>
            </div>
            <div class="modal-footer">
              <button class="btn btn-outline" id="btnCancelModal" type="button">Hủy</button>
              <button class="btn btn-primary" type="submit">Lưu ghi chú</button>
            </div>
          </form>
        `);
        document.getElementById("btnCloseModal").onclick = closeModal;
        document.getElementById("btnCancelModal").onclick = closeModal;
        document.getElementById("noteForm").onsubmit = async (e) => {
          e.preventDefault();
          const updated = { ...stu, note: document.getElementById("stuNoteInput").value.trim() };
          try {
            await DB.saveStudent(cls.id, stu.id, updated);
            state.db.students[cls.id][stu.id] = updated;
            DB.writeCache(state.db);
            closeModal();
            showToast("Đã lưu ghi chú.", "success");
            render();
          } catch (err) {
            showToast("Lỗi lưu ghi chú: " + err.message, "error");
          }
        };
      };
    });
  }

  function exportReportExcel(cls) {
    if (!window.XLSX) {
      showToast("Thư viện Excel chưa tải xong, vui lòng thử lại.", "warning");
      return;
    }
    const students = getStudentsForClass(cls.id);
    const sessions = getSessionsForClass(cls.id);
    const header = [
      "STT",
      "Mã HS",
      "Họ và tên",
      ...sessions.map(s => `${s.title} (${formatDateVN(s.date)})`),
      "Có mặt",
      "Đi muộn",
      "Vắng (Phép)",
      "Vắng (Không phép)",
      "Tổng số buổi",
      "Ghi chú"
    ];
    const rows = students.map((stu, idx) => {
      let presentCount = 0;
      let lateCount = 0;
      let excusedCount = 0;
      let unexcusedCount = 0;
      const cols = sessions.map(ses => {
        const rec = getAttendanceMap(cls.id, ses.id)[stu.id];
        if (rec?.status === "present") {
          presentCount++;
          return "Có mặt";
        }
        if (rec?.status === "late") {
          lateCount++;
          return "Đi muộn";
        }
        if (rec?.status === "absent_excused") {
          excusedCount++;
          return "Vắng (P)";
        }
        if (rec?.status === "absent_unexcused" || rec?.status === "absent" || ses.status === "closed") {
          unexcusedCount++;
          return "Vắng (KP)";
        }
        return "Chưa chốt";
      });
      return [idx + 1, stu.studentCode, stu.fullName, ...cols, presentCount, lateCount, excusedCount, unexcusedCount, presentCount, stu.note || ""];
    });
    const ws = window.XLSX.utils.aoa_to_sheet([header, ...rows]);
    const wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, ws, "BaoCaoDiemDanh");
    window.XLSX.writeFile(wb, `BaoCao_DiemDanh_${cls.code || cls.id}.xlsx`);
  }

  // =========================================================
  // VIEW 5: TÀI KHOẢN PHỤ TRÁCH (ADMIN ONLY)
  // =========================================================
  function canManageAccountItem(acc) {
    if (isAdmin()) return true;
    if (!canManageStaff() || !state.auth) return false;
    return acc.username === state.auth.username || acc.createdBy === state.auth.username;
  }

  function renderAccountsView() {
    const staffList = Object.values(state.db.staff_accounts || {}).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const showActionCol = canManageStaff();
    return `
      <div class="page-header">
        <div>
          <h1 class="page-title">Tài khoản phụ trách</h1>
          <p class="page-subtitle">${isAdmin() ? "Admin tạo tài khoản, mật khẩu và phân quyền cho các phụ trách." : "Bạn được cấp quyền tạo tài khoản phụ trách mới, sửa/xóa tài khoản của mình và các tài khoản bạn đã tạo."}</p>
        </div>
        <div class="page-actions">
          ${isAdmin() ? `<button class="btn btn-outline" id="btnFirebaseSettings" type="button">Cấu hình</button>` : ""}
          ${isAdmin() ? `<button class="btn btn-outline" id="btnChangeAdminPass" type="button">Đổi mật khẩu Admin</button>` : ""}
          <button class="btn btn-primary" id="btnCreateStaff" type="button">+ Tạo tài khoản phụ trách</button>
        </div>
      </div>

      <section class="card">
        <div class="card-header-row">
          <div class="card-title-group">
            <h2 class="card-title">Danh sách tài khoản phụ trách</h2>
            <span class="pill pill-green">${staffList.length}</span>
          </div>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>STT</th>
                <th>TÊN ĐĂNG NHẬP</th>
                <th>HỌ VÀ TÊN</th>
                <th>QUYỀN TẠO PHỤ TRÁCH</th>
                <th>TRẠNG THÁI</th>
                ${showActionCol ? `<th>THAO TÁC</th>` : ""}
              </tr>
            </thead>
            <tbody>
              ${staffList.length ? staffList.map((acc, idx) => {
                const canTouch = canManageAccountItem(acc);
                return `
                <tr>
                  <td>${idx + 1}</td>
                  <td class="mono"><strong>${esc(acc.username)}</strong></td>
                  <td>${esc(acc.fullName || acc.username)}</td>
                  <td>
                    <span class="pill ${acc.canManageStaff ? "pill-role" : "pill-muted"}">
                      ${acc.canManageStaff ? "Được phép" : "Không"}
                    </span>
                  </td>
                  <td>
                    <span class="pill ${acc.active !== false ? "pill-green" : "pill-red"}">
                      ${acc.active !== false ? "Đang hoạt động" : "Đang khóa"}
                    </span>
                  </td>
                  ${showActionCol ? `
                    <td>
                      ${canTouch ? `
                        <div style="display:flex;gap:6px;flex-wrap:wrap;">
                          <button class="btn btn-outline btn-xs btn-reset-staff-pass" data-user="${esc(acc.username)}" type="button">Sửa / Mật khẩu</button>
                          ${isAdmin() ? `
                            <button class="btn btn-outline btn-xs btn-toggle-staff" data-user="${esc(acc.username)}" type="button">
                              ${acc.active !== false ? "Khóa" : "Mở khóa"}
                            </button>
                          ` : ""}
                          <button class="btn btn-danger-outline btn-xs btn-del-staff" data-user="${esc(acc.username)}" type="button">Xóa</button>
                        </div>
                      ` : `<span style="font-size:12px;color:var(--on-surface-muted);">Chỉ xem</span>`}
                    </td>
                  ` : ""}
                </tr>
              `;
              }).join("") : `
                <tr>
                  <td colspan="${showActionCol ? 6 : 5}" style="text-align:center;padding:28px;color:var(--on-surface-muted);">
                    Chưa có tài khoản phụ trách nào. Bấm <strong>+ Tạo tài khoản phụ trách</strong> để cấp tài khoản mới.
                  </td>
                </tr>
              `}
            </tbody>
          </table>
        </div>
      </section>
    `;
  }

  function bindAccountsView() {
    document.getElementById("btnCreateStaff").onclick = () => openStaffModal();
    const btnPass = document.getElementById("btnChangeAdminPass");
    if (btnPass) btnPass.onclick = () => openChangeAdminPassModal();
    const btnCfg = document.getElementById("btnFirebaseSettings");
    if (btnCfg) btnCfg.onclick = () => openFirebaseSettingsModal();

    document.querySelectorAll(".btn-reset-staff-pass").forEach(btn => {
      btn.onclick = () => {
        const acc = state.db.staff_accounts[btn.dataset.user];
        if (acc) openStaffModal(acc);
      };
    });

    document.querySelectorAll(".btn-toggle-staff").forEach(btn => {
      btn.onclick = async () => {
        const acc = state.db.staff_accounts[btn.dataset.user];
        if (!acc) return;
        const updated = { ...acc, active: acc.active === false };
        try {
          await DB.saveStaffAccount(acc.username, updated);
          state.db.staff_accounts[acc.username] = updated;
          DB.writeCache(state.db);
          showToast(updated.active ? "Đã mở khóa tài khoản." : "Đã khóa tài khoản.", "success");
          render();
        } catch (err) {
          showToast("Lỗi cập nhật tài khoản: " + err.message, "error");
        }
      };
    });

    document.querySelectorAll(".btn-del-staff").forEach(btn => {
      btn.onclick = async () => {
        const uname = btn.dataset.user;
        if (!confirm(`Xóa tài khoản phụ trách "${uname}"?`)) return;
        try {
          await DB.deleteStaffAccount(uname);
          delete state.db.staff_accounts[uname];
          DB.writeCache(state.db);
          showToast("Đã xóa tài khoản.", "success");
          render();
        } catch (err) {
          showToast("Lỗi xóa tài khoản: " + err.message, "error");
        }
      };
    });
  }

  function openStaffModal(existing = null) {
    openModal(`
      <div class="modal-head">
        <h3 class="modal-title">${existing ? `Đổi mật khẩu: ${esc(existing.username)}` : "Tạo tài khoản phụ trách"}</h3>
        <button class="btn btn-outline btn-xs" id="btnCloseModal" type="button">Đóng</button>
      </div>
      <div id="staffFormErr" class="form-error" style="display:none;"></div>
      <form id="staffForm">
        <div class="form-group">
          <label class="form-label" for="staffUsername">Tên đăng nhập *</label>
          <input class="input-control" id="staffUsername" type="text" value="${esc(existing?.username || "")}" ${existing ? "disabled" : ""} placeholder="Ví dụ: phutrach01" required />
        </div>
        <div class="form-group">
          <label class="form-label" for="staffFullName">Họ và tên phụ trách *</label>
          <input class="input-control" id="staffFullName" type="text" value="${esc(existing?.fullName || "")}" placeholder="Ví dụ: Thầy Nguyễn Văn B" required />
        </div>
        <div class="form-group">
          <label class="form-label" for="staffPass">${existing ? "Mật khẩu mới (để trống nếu giữ nguyên)" : "Mật khẩu *"}</label>
          <input class="input-control" id="staffPass" type="text" placeholder="Nhập mật khẩu (tối thiểu 4 ký tự)" ${existing ? "" : "required"} minlength="4" />
        </div>
        ${isAdmin() ? `
          <div class="form-group">
            <label class="checkbox-row" for="staffCanManage">
              <input id="staffCanManage" type="checkbox" ${existing?.canManageStaff ? "checked" : ""} />
              <span>Cho phép tài khoản này tạo tài khoản phụ trách</span>
            </label>
          </div>
        ` : ""}
        <div class="modal-footer">
          <button class="btn btn-outline" id="btnCancelModal" type="button">Hủy</button>
          <button class="btn btn-primary" type="submit">${existing ? "Cập nhật" : "Tạo tài khoản"}</button>
        </div>
      </form>
    `);
    document.getElementById("btnCloseModal").onclick = closeModal;
    document.getElementById("btnCancelModal").onclick = closeModal;
    document.getElementById("staffForm").onsubmit = async (e) => {
      e.preventDefault();
      const errEl = document.getElementById("staffFormErr");
      const username = existing ? existing.username : sanitizeUsername(document.getElementById("staffUsername").value);
      const fullName = document.getElementById("staffFullName").value.trim();
      const pass = document.getElementById("staffPass").value;
      const canManageEl = document.getElementById("staffCanManage");
      const canManageStaffFlag = isAdmin()
        ? Boolean(canManageEl && canManageEl.checked)
        : Boolean(existing?.canManageStaff);
      if (!username || username === ADMIN_USER) {
        errEl.textContent = "Tên đăng nhập không hợp lệ.";
        errEl.style.display = "block";
        return;
      }
      if (!existing && state.db.staff_accounts[username]) {
        errEl.textContent = "Tên đăng nhập này đã tồn tại.";
        errEl.style.display = "block";
        return;
      }
      const passwordHash = pass ? await DB.hashPassword(pass) : existing.passwordHash;
      const payload = {
        username,
        fullName,
        passwordHash,
        role: "staff",
        canManageStaff: canManageStaffFlag,
        active: existing ? existing.active !== false : true,
        createdAt: existing?.createdAt || Date.now(),
        createdBy: existing?.createdBy || (state.auth?.username || ADMIN_USER)
      };
      try {
        await DB.saveStaffAccount(username, payload);
        state.db.staff_accounts[username] = payload;
        DB.writeCache(state.db);
        closeModal();
        showToast(existing ? "Đã cập nhật mật khẩu phụ trách." : `Đã tạo tài khoản "${username}".`, "success");
        render();
      } catch (err) {
        errEl.textContent = "Lỗi lưu Firebase: " + err.message;
        errEl.style.display = "block";
      }
    };
  }

  function openChangeAdminPassModal() {
    openModal(`
      <div class="modal-head">
        <h3 class="modal-title">Đổi mật khẩu Admin</h3>
        <button class="btn btn-outline btn-xs" id="btnCloseModal" type="button">Đóng</button>
      </div>
      <form id="adminPassForm">
        <div class="form-group">
          <label class="form-label" for="newAdminPass">Mật khẩu Admin mới *</label>
          <input class="input-control" id="newAdminPass" type="password" minlength="6" required placeholder="Tối thiểu 6 ký tự" />
        </div>
        <div class="modal-footer">
          <button class="btn btn-outline" id="btnCancelModal" type="button">Hủy</button>
          <button class="btn btn-primary" type="submit">Lưu mật khẩu</button>
        </div>
      </form>
    `);
    document.getElementById("btnCloseModal").onclick = closeModal;
    document.getElementById("btnCancelModal").onclick = closeModal;
    document.getElementById("adminPassForm").onsubmit = async (e) => {
      e.preventDefault();
      const pass = document.getElementById("newAdminPass").value;
      const hash = await DB.hashPassword(pass);
      const meta = { adminPasswordHash: hash, updatedAt: Date.now() };
      try {
        await DB.saveAdminMeta(meta);
        state.db.admin_meta = meta;
        DB.writeCache(state.db);
        closeModal();
        showToast("Đã cập nhật mật khẩu Admin.", "success");
      } catch (err) {
        showToast("Lỗi lưu mật khẩu: " + err.message, "error");
      }
    };
  }

  function openFirebaseSettingsModal() {
    openModal(`
      <div class="modal-head">
        <h3 class="modal-title">Cấu hình</h3>
        <button class="btn btn-outline btn-xs" id="btnCloseModal" type="button">Đóng</button>
      </div>
      <form id="fbConfigForm">
        <div class="form-group">
          <label class="form-label" for="fbUrlInput">URL cơ sở dữ liệu</label>
          <input class="input-control" id="fbUrlInput" type="url" value="${esc(DB.getDbUrl())}" required />
        </div>
        <div class="modal-footer">
          <button class="btn btn-outline" id="btnResetFbUrl" type="button">Mặc định</button>
          <button class="btn btn-primary" type="submit">Lưu &amp; Đồng bộ</button>
        </div>
      </form>
    `);
    document.getElementById("btnCloseModal").onclick = closeModal;
    document.getElementById("btnResetFbUrl").onclick = () => {
      document.getElementById("fbUrlInput").value = DB.DEFAULT_FIREBASE_DB_URL;
    };
    document.getElementById("fbConfigForm").onsubmit = async (e) => {
      e.preventDefault();
      DB.setDbUrl(document.getElementById("fbUrlInput").value);
      closeModal();
      await syncFromFirebase(false);
    };
  }

  // =========================================================
  // RENDER DISPATCHER & INIT
  // =========================================================
  function render() {
    const main = document.getElementById("mainContent");
    if (!main) return;

    const prevWinY = window.scrollY;
    const prevTableScrolls = Array.from(main.querySelectorAll(".table-wrap")).map(el => el.scrollLeft);

    if (state.view === "classes" && isLoggedIn()) {
      main.innerHTML = renderClassesView();
      bindClassesView();
    } else if (state.view === "students" && isLoggedIn()) {
      main.innerHTML = renderStudentsView();
      bindStudentsView();
    } else if (state.view === "sessions" && isLoggedIn()) {
      main.innerHTML = renderSessionsView();
      bindSessionsView();
    } else if (state.view === "accounts" && canManageStaff()) {
      main.innerHTML = renderAccountsView();
      bindAccountsView();
    } else {
      main.innerHTML = renderReportsView();
      bindReportsView();
    }

    const newTables = main.querySelectorAll(".table-wrap");
    prevTableScrolls.forEach((left, idx) => {
      if (newTables[idx] && left > 0) newTables[idx].scrollLeft = left;
    });
    if (prevWinY > 0) window.scrollTo(0, prevWinY);
  }

  function initAntiDevTools() {
    document.addEventListener("contextmenu", (e) => {
      e.preventDefault();
    });

    document.addEventListener("keydown", (e) => {
      const key = (e.key || "").toUpperCase();
      const ctrlOrCmd = e.ctrlKey || e.metaKey;
      if (
        key === "F12" ||
        (ctrlOrCmd && e.shiftKey && ["I", "J", "C", "K"].includes(key)) ||
        (ctrlOrCmd && key === "U")
      ) {
        e.preventDefault();
        e.stopPropagation();
        showToast("Không được phép sử dụng DevTools / F12.", "warning");
      }
    }, true);

    const toggleOverlay = (show) => {
      let overlay = document.getElementById("devtoolsBlockOverlay");
      if (show) {
        if (!overlay) {
          overlay = document.createElement("div");
          overlay.id = "devtoolsBlockOverlay";
          overlay.className = "devtools-block-overlay";
          overlay.innerHTML = `
            <div class="card" style="max-width:420px;padding:28px;">
              <h2 style="margin:0 0 8px;color:var(--wrong);">Truy cập bị hạn chế</h2>
              <p style="margin:0;color:var(--on-surface-muted);font-size:14px;">
                Vui lòng đóng Công cụ nhà phát triển (DevTools / F12) để tiếp tục sử dụng hệ thống Điểm danh.
              </p>
            </div>
          `;
          document.body.appendChild(overlay);
        }
      } else if (overlay) {
        overlay.remove();
      }
    };

    setInterval(() => {
      const isDesktop = !/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "");
      if (!isDesktop) return;
      const widthDiff = window.outerWidth - window.innerWidth > 170;
      const heightDiff = window.outerHeight - window.innerHeight > 190;
      toggleOverlay(widthDiff || heightDiff);
    }, 1000);
  }

  function init() {
    initAntiDevTools();
    applyTheme();
    applyRail();
    restoreSession();
    updateChrome();

    document.querySelectorAll("[data-nav]").forEach(btn => {
      btn.onclick = () => setView(btn.dataset.nav);
    });

    document.getElementById("btnOpenLogin").onclick = openLoginModal;
    document.getElementById("btnLogout").onclick = () => logout(true);

    const toggleTheme = () => {
      state.theme = state.theme === "dark" ? "light" : "dark";
      applyTheme();
    };
    document.getElementById("btnThemeToggleRail").onclick = toggleTheme;
    document.getElementById("btnThemeToggleTop").onclick = toggleTheme;

    document.getElementById("btnToggleRail").onclick = () => {
      state.railCollapsed = true;
      applyRail();
    };
    document.getElementById("btnRestoreRail").onclick = () => {
      state.railCollapsed = false;
      applyRail();
    };

    // Load cached immediately for instant paint, then sync Firebase
    const cached = DB.readCache();
    if (cached) state.db = cached;
    render();
    syncFromFirebase(true);

    // Live polling every 6 seconds when no modal is open, camera is idle, and user is not typing
    pollTimer = setInterval(() => {
      const modalOpen = document.getElementById("modalRoot").innerHTML.trim() !== "";
      const activeTag = document.activeElement && document.activeElement.tagName;
      const isTyping = activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT";
      if (!modalOpen && !isTyping && !state.scannerActive && document.visibilityState === "visible") {
        syncFromFirebase(true);
      }
    }, 6000);
  }

  document.addEventListener("DOMContentLoaded", init);
})();
