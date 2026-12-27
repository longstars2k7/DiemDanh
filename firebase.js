(function () {
  const DEFAULT_FIREBASE_DB_URL = "https://diemdanh-7e612-default-rtdb.asia-southeast1.firebasedatabase.app";
  const DB_URL_STORAGE_KEY = "diemdanh_firebase_url_v1";
  const CACHE_KEY = "diemdanh_rtdb_cache_v1";
  const ROOT_NODE = "diemdanh";

  function getDbUrl() {
    const saved = localStorage.getItem(DB_URL_STORAGE_KEY);
    const url = (saved && saved.trim()) ? saved.trim() : DEFAULT_FIREBASE_DB_URL;
    return url.replace(/\/+$/, "");
  }

  function setDbUrl(url) {
    const cleaned = String(url || "").trim().replace(/\/+$/, "");
    if (cleaned) {
      localStorage.setItem(DB_URL_STORAGE_KEY, cleaned);
    } else {
      localStorage.removeItem(DB_URL_STORAGE_KEY);
    }
  }

  async function hashPassword(plain) {
    const str = String(plain || "");
    if (window.crypto && window.crypto.subtle) {
      const buf = new TextEncoder().encode(str);
      const digest = await window.crypto.subtle.digest("SHA-256", buf);
      return Array.from(new Uint8Array(digest))
        .map(b => b.toString(16).padStart(2, "0"))
        .join("");
    }
    // Simple fallback hash for non-HTTPS local testing if subtle is unavailable
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return "fnv_" + (h >>> 0).toString(16);
  }

  async function fbRequest(path, method = "GET", body = undefined) {
    const base = getDbUrl();
    const cleanPath = String(path || "").replace(/^\/+/, "");
    const url = `${base}/${ROOT_NODE}${cleanPath ? "/" + cleanPath : ""}.json`;
    const opts = {
      method,
      cache: "no-store",
      headers: { "Content-Type": "application/json" }
    };
    if (body !== undefined) {
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(url, opts);
    if (!res.ok) {
      let detail = "";
      try {
        const errJson = await res.json();
        if (errJson && errJson.error) detail = ` (${errJson.error})`;
      } catch {
        // ignore parse errors
      }
      throw new Error(`Firebase HTTP ${res.status}${detail}`);
    }
    if (method === "DELETE") return null;
    return await res.json();
  }

  function readCache() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function writeCache(data) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(data || {}));
    } catch {
      // ignore quota errors
    }
  }

  async function loadAll() {
    const data = await fbRequest("", "GET");
    const normalized = {
      classes: (data && data.classes) || {},
      students: (data && data.students) || {},
      sessions: (data && data.sessions) || {},
      attendance: (data && data.attendance) || {},
      staff_accounts: (data && data.staff_accounts) || {},
      admin_meta: (data && data.admin_meta) || {}
    };
    writeCache(normalized);
    return normalized;
  }

  window.DiemDanhDB = {
    DEFAULT_FIREBASE_DB_URL,
    getDbUrl,
    setDbUrl,
    hashPassword,
    readCache,
    writeCache,
    loadAll,
    saveClass: (classId, cls) => fbRequest(`classes/${classId}`, "PUT", cls),
    deleteClass: async (classId) => {
      await fbRequest(`classes/${classId}`, "DELETE");
      await fbRequest(`students/${classId}`, "DELETE");
      await fbRequest(`sessions/${classId}`, "DELETE");
      await fbRequest(`attendance/${classId}`, "DELETE");
    },
    saveStudent: (classId, studentId, student) =>
      fbRequest(`students/${classId}/${studentId}`, "PUT", student),
    saveStudentsMap: (classId, map) =>
      fbRequest(`students/${classId}`, "PATCH", map),
    deleteStudent: (classId, studentId) =>
      fbRequest(`students/${classId}/${studentId}`, "DELETE"),
    saveSession: (classId, sessionId, session) =>
      fbRequest(`sessions/${classId}/${sessionId}`, "PUT", session),
    deleteSession: async (classId, sessionId) => {
      await fbRequest(`sessions/${classId}/${sessionId}`, "DELETE");
      await fbRequest(`attendance/${classId}/${sessionId}`, "DELETE");
    },
    saveAttendance: (classId, sessionId, studentId, record) =>
      fbRequest(`attendance/${classId}/${sessionId}/${studentId}`, "PUT", record),
    saveStaffAccount: (username, account) =>
      fbRequest(`staff_accounts/${username}`, "PUT", account),
    deleteStaffAccount: (username) =>
      fbRequest(`staff_accounts/${username}`, "DELETE"),
    saveAdminMeta: (meta) =>
      fbRequest(`admin_meta`, "PUT", meta)
  };
})();
