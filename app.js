// ============================================================
// さふがる工房 イベントレジ・在庫管理 v2 (完全オフライン対応)
// 既存DB (safugaruManager) との互換性を維持しつつ
// ・ボトムナビ / 下部固定会計バー / クイック預かり金
// ・オフラインQRコードスキャン (BarcodeDetector + 1.5秒誤連打防止 + 効果音)
// ・商品コード(code) & BOOTHリンク(boothUrl) 対応
// ・直前の会計取り消し(アンドゥ)
// ・Service Workerによる完全オフラインキャッシュ
// ============================================================

const DB_NAME = "safugaruManager";
let db = null;

const categoryData = {
  "キーホルダー": ["Vキーホルダー", "ケモぶらりん", "その他キーホルダー"],
  "缶バッジ": ["V缶バッジ", "その他缶バッジ"],
  "フィギュア": ["Vフィギュア", "その他フィギュア"],
  "その他": ["おもしろいもんコレクション", "がおがおアイコンシリーズ", "その他"]
};

let currentSection = "register-section";
let currentProductId = null;
let selectedParentCategory = null;
let selectedSubCategory = null;
let productSearchText = "";

let selectedRegisterEventId = "";
let registerParentCategory = "";
let registerSubCategory = "";
let registerSearchText = "";
let hideSoldOut = false;

let registerCart = [];
let reservationCart = [];

// QR Scanner State
let qrStream = null;
let qrScanActive = false;
let lastScannedCode = "";
let lastScannedTime = 0;

// ============================================================
// 初期化 & Service Worker
// ============================================================
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

function showToast(message) {
  const toast = document.getElementById("toast");
  if (!toast) return;
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => {
    toast.classList.remove("show");
  }, 1800);
}

function playBeep() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = 1100;
    gain.gain.value = 0.08;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.09);
  } catch (e) {}
  if (navigator.vibrate) {
    navigator.vibrate(40);
  }
}

function createId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

function escapeHTML(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function formatYen(val) {
  return "¥" + Number(val || 0).toLocaleString();
}

function formatDateTime(val) {
  if (!val) return "";
  return new Date(val).toLocaleString("ja-JP", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function getSellableStock(p) {
  return Math.max(0, Number(p.stock || 0) - Number(p.reserved || 0));
}

// ============================================================
// IndexedDB
// ============================================================
function setupStores(database) {
  if (!database.objectStoreNames.contains("products")) {
    database.createObjectStore("products", { keyPath: "id" });
  }
  if (!database.objectStoreNames.contains("reservations")) {
    database.createObjectStore("reservations", { keyPath: "id" });
  }
  if (!database.objectStoreNames.contains("sales")) {
    database.createObjectStore("sales", { keyPath: "id" });
  }
  if (!database.objectStoreNames.contains("inventoryHistory")) {
    database.createObjectStore("inventoryHistory", { keyPath: "id" });
  }
  if (!database.objectStoreNames.contains("events")) {
    database.createObjectStore("events", { keyPath: "id" });
  }
  if (!database.objectStoreNames.contains("eventInventory")) {
    database.createObjectStore("eventInventory", { keyPath: "id" });
  }
  if (!database.objectStoreNames.contains("eventExpenses")) {
    database.createObjectStore("eventExpenses", { keyPath: "id" });
  }
  if (!database.objectStoreNames.contains("productImages")) {
    database.createObjectStore("productImages", { keyPath: "productId" });
  }
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME);
    req.onupgradeneeded = e => setupStores(e.target.result);
    req.onsuccess = e => {
      db = e.target.result;
      const needed = ["products","reservations","sales","inventoryHistory","events","eventInventory","eventExpenses","productImages"];
      const missing = needed.some(name => !db.objectStoreNames.contains(name));
      if (!missing) {
        resolve(db);
        return;
      }
      const nextVer = db.version + 1;
      db.close();
      const upReq = indexedDB.open(DB_NAME, nextVer);
      upReq.onupgradeneeded = ev => setupStores(ev.target.result);
      upReq.onsuccess = ev => { db = ev.target.result; resolve(db); };
      upReq.onerror = () => reject(upReq.error);
    };
    req.onerror = () => reject(req.error);
  });
}

function getAllFromStore(storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function getOneFromStore(storeName, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function getImageMap() {
  const records = await getAllFromStore("productImages");
  const map = new Map();
  records.forEach(r => {
    if (r && r.productId && r.image) map.set(String(r.productId), r.image);
  });
  return map;
}

function attachProductImage(el, imageBlob, altText) {
  if (!imageBlob) return;
  const url = URL.createObjectURL(imageBlob);
  el.innerHTML = `<img src="${url}" alt="${escapeHTML(altText)}">`;
  const img = el.querySelector("img");
  if (img) img.onload = () => URL.revokeObjectURL(url);
}

// ============================================================
// ナビゲーション
// ============================================================
function showSection(sectionId) {
  currentSection = sectionId;
  document.querySelectorAll(".app-section").forEach(sec => sec.style.display = "none");
  const target = document.getElementById(sectionId);
  if (target) target.style.display = "block";

  document.querySelectorAll(".nav-item").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.section === sectionId);
  });

  if (sectionId !== "register-section") {
    stopQrScanner();
  }
  updateStickyCartBar();

  if (sectionId === "register-section") loadRegister();
  if (sectionId === "products-section") loadProducts();
  if (sectionId === "inventory-section") loadInventory();
  if (sectionId === "reservation-section") loadReservations();
  if (sectionId === "events-section") {
    loadEvents();
    loadHistory();
  }
  if (sectionId === "qr-print-section") loadQrPrintSheet();
}

// ============================================================
// レジ画面
// ============================================================
async function getEventInventoryMap(eventId) {
  if (!eventId) return new Map();
  const all = await getAllFromStore("eventInventory");
  const map = new Map();
  all.filter(i => String(i.eventId) === String(eventId))
     .forEach(i => map.set(String(i.productId), i));
  return map;
}

async function loadRegister() {
  const events = (await getAllFromStore("events")).filter(e => e.status !== "completed");
  const select = document.getElementById("register-event-select");
  if (select) {
    const prev = selectedRegisterEventId;
    select.innerHTML = `<option value="">通常販売（イベントなし）</option>` +
      events.map(e => `<option value="${escapeHTML(e.id)}">${escapeHTML(e.name)} (${escapeHTML(e.date || "")})</option>`).join("");
    if (events.some(e => String(e.id) === String(prev))) {
      select.value = prev;
    } else {
      selectedRegisterEventId = "";
      select.value = "";
    }
  }
  const note = document.getElementById("register-event-note");
  if (note) {
    note.textContent = selectedRegisterEventId ? "イベント持ち込み在庫から販売" : "通常在庫から販売";
  }

  renderRegisterCategories();
  await renderRegisterProducts();
  updateStickyCartBar();
}

function renderRegisterCategories() {
  const nav = document.getElementById("register-category-nav");
  const subNav = document.getElementById("register-sub-category-nav");
  if (!nav || !subNav) return;

  const parents = ["", ...Object.keys(categoryData)];
  nav.innerHTML = parents.map(cat => `
    <button type="button" class="category-pill ${registerParentCategory === cat ? "active" : ""}" data-cat="${escapeHTML(cat)}">
      ${cat ? escapeHTML(cat) : "すべて"}
    </button>
  `).join("");

  nav.querySelectorAll("button").forEach(btn => {
    btn.addEventListener("click", () => {
      registerParentCategory = btn.dataset.cat;
      registerSubCategory = "";
      renderRegisterCategories();
      renderRegisterProducts();
    });
  });

  if (registerParentCategory && categoryData[registerParentCategory]) {
    const subs = ["", ...categoryData[registerParentCategory]];
    subNav.innerHTML = subs.map(s => `
      <button type="button" class="sub-category-pill ${registerSubCategory === s ? "active" : ""}" data-sub="${escapeHTML(s)}">
        ${s ? escapeHTML(s) : "すべて"}
      </button>
    `).join("");
    subNav.querySelectorAll("button").forEach(btn => {
      btn.addEventListener("click", () => {
        registerSubCategory = btn.dataset.sub;
        renderRegisterCategories();
        renderRegisterProducts();
      });
    });
  } else {
    subNav.innerHTML = "";
  }
}

async function renderRegisterProducts() {
  const container = document.getElementById("register-product-list");
  if (!container) return;

  const products = await getAllFromStore("products");
  const imageMap = await getImageMap();
  const invMap = await getEventInventoryMap(selectedRegisterEventId);

  const q = registerSearchText.trim().toLowerCase();
  const list = products.map(p => {
    let sellable = 0;
    if (selectedRegisterEventId) {
      const inv = invMap.get(String(p.id));
      if (inv) {
        sellable = Math.max(0, Number(inv.quantity || 0) - Number(inv.soldQuantity || 0));
      }
    } else {
      sellable = getSellableStock(p);
    }
    return { product: p, sellable };
  }).filter(({ product: p, sellable }) => {
    if (hideSoldOut && sellable <= 0) return false;
    if (registerParentCategory && (p.parentCategory || p.category) !== registerParentCategory) return false;
    if (registerSubCategory && p.subCategory !== registerSubCategory) return false;
    if (q) {
      const text = `${p.name || ""} ${p.code || ""} ${p.parentCategory || ""} ${p.subCategory || ""}`.toLowerCase();
      if (!text.includes(q)) return false;
    }
    return true;
  });

  if (list.length === 0) {
    container.innerHTML = `<div style="grid-column:1/-1; text-align:center; padding:30px; color:var(--text-muted);">該当する商品がありません</div>`;
    return;
  }

  container.innerHTML = "";
  list.forEach(({ product: p, sellable }) => {
    const card = document.createElement("div");
    card.className = "register-product-card";
    card.innerHTML = `
      <div class="register-product-image">
        <span>📦</span>
        ${sellable <= 0 ? `<div class="sold-out-overlay">売り切れ</div>` : ""}
      </div>
      <div class="register-product-info">
        ${p.code ? `<span class="product-code-badge">${escapeHTML(p.code)}</span>` : ""}
        <div class="register-product-name">${escapeHTML(p.name)}</div>
        <div class="register-product-price">${formatYen(p.price)}</div>
        <div class="register-product-stock">残 ${sellable} 個</div>
      </div>
    `;
    const img = imageMap.get(String(p.id));
    if (img) attachProductImage(card.querySelector(".register-product-image"), img, p.name);

    if (sellable > 0) {
      card.addEventListener("click", () => addToRegisterCart(p, sellable));
    }
    container.appendChild(card);
  });
}

function addToRegisterCart(product, maxSellable) {
  const existing = registerCart.find(i => i.productId === product.id);
  if (existing) {
    if (existing.quantity >= maxSellable) {
      showToast("在庫上限です");
      return;
    }
    existing.quantity++;
  } else {
    if (maxSellable <= 0) {
      showToast("売り切れです");
      return;
    }
    registerCart.push({
      productId: product.id,
      name: product.name,
      price: Number(product.price || 0),
      quantity: 1
    });
  }
  playBeep();
  showToast(`${product.name} を追加`);
  updateStickyCartBar();
}

function getCartTotal() {
  return registerCart.reduce((sum, i) => sum + i.price * i.quantity, 0);
}

function getCartCount() {
  return registerCart.reduce((sum, i) => sum + i.quantity, 0);
}

function updateStickyCartBar() {
  const bar = document.getElementById("sticky-cart-bar");
  if (!bar) return;
  const count = getCartCount();
  if (currentSection === "register-section" && count > 0) {
    bar.classList.remove("hidden");
    document.getElementById("sticky-cart-count").textContent = `${count}点`;
    document.getElementById("sticky-cart-total").textContent = formatYen(getCartTotal());
  } else {
    bar.classList.add("hidden");
  }
}

function openCheckoutModal() {
  renderCheckoutCart();
  document.getElementById("checkout-modal").classList.add("show");
}

function renderCheckoutCart() {
  const el = document.getElementById("register-cart");
  if (!el) return;
  if (registerCart.length === 0) {
    el.innerHTML = `<p style="color:var(--text-muted); text-align:center;">カートは空です</p>`;
  } else {
    el.innerHTML = registerCart.map(item => `
      <div class="register-cart-item">
        <div>
          <div style="font-weight:700; font-size:14px;">${escapeHTML(item.name)}</div>
          <div style="font-size:12px; color:var(--text-muted);">${formatYen(item.price)} × ${item.quantity}</div>
        </div>
        <div class="register-cart-controls">
          <button type="button" class="qty-btn" data-minus="${escapeHTML(item.productId)}">−</button>
          <span style="min-width:20px; text-align:center; font-weight:700;">${item.quantity}</span>
          <button type="button" class="qty-btn" data-plus="${escapeHTML(item.productId)}">＋</button>
        </div>
      </div>
    `).join("");

    el.querySelectorAll("[data-minus]").forEach(btn => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.minus;
        const item = registerCart.find(i => i.productId === id);
        if (!item) return;
        item.quantity--;
        if (item.quantity <= 0) registerCart = registerCart.filter(i => i.productId !== id);
        renderCheckoutCart();
        updateStickyCartBar();
      });
    });
    el.querySelectorAll("[data-plus]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const id = btn.dataset.plus;
        const item = registerCart.find(i => i.productId === id);
        if (!item) return;
        const p = await getOneFromStore("products", id);
        if (!p) return;
        let max = getSellableStock(p);
        if (selectedRegisterEventId) {
          const invMap = await getEventInventoryMap(selectedRegisterEventId);
          const inv = invMap.get(String(id));
          max = inv ? Math.max(0, Number(inv.quantity || 0) - Number(inv.soldQuantity || 0)) : 0;
        }
        if (item.quantity < max) {
          item.quantity++;
          renderCheckoutCart();
          updateStickyCartBar();
        } else {
          showToast("在庫上限です");
        }
      });
    });
  }

  document.getElementById("register-total").textContent = formatYen(getCartTotal());
  updateChange();
}

function updateChange() {
  const total = getCartTotal();
  const cash = Number(document.getElementById("cash-received").value || 0);
  const change = Math.max(0, cash - total);
  document.getElementById("cash-change").textContent = formatYen(change);
  document.getElementById("complete-sale").disabled = (registerCart.length === 0 || cash < total);
}

async function completeSale() {
  if (registerCart.length === 0) return;
  const total = getCartTotal();
  const cashReceived = Number(document.getElementById("cash-received").value || 0);
  if (cashReceived < total) return;

  const sale = {
    id: createId(),
    items: registerCart.map(i => ({ ...i })),
    total,
    cashReceived,
    change: cashReceived - total,
    createdAt: new Date().toISOString(),
    eventId: selectedRegisterEventId || null
  };

  if (!selectedRegisterEventId) {
    const products = await getAllFromStore("products");
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["products", "sales"], "readwrite");
      const pStore = tx.objectStore("products");
      registerCart.forEach(item => {
        const p = products.find(x => x.id === item.productId);
        if (p) {
          p.stock = Math.max(0, Number(p.stock || 0) - item.quantity);
          pStore.put(p);
        }
      });
      tx.objectStore("sales").add(sale);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } else {
    const invMap = await getEventInventoryMap(selectedRegisterEventId);
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["eventInventory", "sales"], "readwrite");
      const invStore = tx.objectStore("eventInventory");
      registerCart.forEach(item => {
        const inv = invMap.get(String(item.productId));
        if (inv) {
          inv.soldQuantity = Number(inv.soldQuantity || 0) + item.quantity;
          invStore.put(inv);
        }
      });
      tx.objectStore("sales").add(sale);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  }

  registerCart = [];
  document.getElementById("cash-received").value = "";
  document.getElementById("checkout-modal").classList.remove("show");
  updateStickyCartBar();
  await renderRegisterProducts();
  showToast(`会計完了！お釣り ${formatYen(sale.change)}`);
}

// ============================================================
// オフラインQRスキャナー (BarcodeDetector + jsQR.min.js 対応)
// ============================================================
var nativeBarcodeDetector = null;
var qrEngine = "none";

function playRegisterBeep() {
  try {
    if (typeof playBeep === "function") { playBeep(); return; }
    if (typeof playAddSound === "function") { playAddSound(); return; }
    if (typeof playScanSound === "function") { playScanSound(); return; }
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(1046.5, ctx.currentTime);
    gain.gain.setValueAtTime(0.18, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.14);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.15);
  } catch (e) {}
}



async function detectQrEngine() {
  if ("BarcodeDetector" in window) {
    try {
      if (typeof BarcodeDetector.getSupportedFormats === "function") {
        const fmts = await BarcodeDetector.getSupportedFormats();
        if (Array.isArray(fmts) && fmts.includes("qr_code")) {
          if (!nativeBarcodeDetector) {
            nativeBarcodeDetector = new BarcodeDetector({ formats: ["qr_code"] });
          }
          return "native";
        }
      }
    } catch (e) {}
  }
  if (typeof window.jsQR === "function") {
    return "jsqr";
  }
  return "none";
}

async function toggleQrScanner() {
  if (qrScanActive) {
    stopQrScanner();
  } else {
    await startQrScanner();
  }
}

async function startQrScanner() {
  const panel = document.getElementById("qr-scanner-panel");
  const video = document.getElementById("qr-video");
  const status = document.getElementById("qr-status-text");
  panel.classList.add("open");

  qrEngine = await detectQrEngine();
  if (qrEngine === "none") {
    status.textContent = "QR読取エンジンが見つかりません（jsQR.min.js の読込を確認してください）";
    return;
  }

  try {
    qrStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
      audio: false
    });
    video.srcObject = qrStream;
    await video.play();
    qrScanActive = true;
    status.textContent = `QRコードを枠に合わせてください…（${qrEngine === "native" ? "標準" : "jsQR"}読取）`;
    scanLoop();
  } catch (err) {
    status.textContent = "カメラを起動できませんでした（HTTPS環境・許可設定を確認してください）";
  }
}

function stopQrScanner() {
  qrScanActive = false;
  if (qrStream) {
    qrStream.getTracks().forEach(t => t.stop());
    qrStream = null;
  }
  const panel = document.getElementById("qr-scanner-panel");
  if (panel) panel.classList.remove("open");
}

async function scanLoop() {
  if (!qrScanActive) return;
  const video = document.getElementById("qr-video");
  if (video && video.readyState >= video.HAVE_CURRENT_DATA && video.videoWidth > 0) {
    try {
      let raw = "";
      if (qrEngine === "native" && nativeBarcodeDetector) {
        const codes = await nativeBarcodeDetector.detect(video);
        if (codes.length > 0) raw = String(codes[0].rawValue || "").trim();
      } else if (qrEngine === "jsqr" && typeof window.jsQR === "function") {
        const canvas = document.getElementById("qr-canvas");
        const scale = Math.min(1, 640 / video.videoWidth);
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const res = window.jsQR(imgData.data, imgData.width, imgData.height, {
          inversionAttempts: "attemptBoth"
        });
        if (res && res.data) raw = String(res.data).trim();
      }

      if (raw) {
        const now = Date.now();
        if (raw !== lastScannedCode || now - lastScannedTime > 3000) {
          lastScannedCode = raw;
          lastScannedTime = now;
          const status = document.getElementById("qr-status-text");
          if (status) status.textContent = `読取成功: ${raw}（照合中…）`;
          await handleScannedCode(raw);
        }
      }
    } catch (e) {
      const status = document.getElementById("qr-status-text");
      if (status) status.textContent = `読取エラー: ${e && e.message ? e.message : e}`;
    }
  }
  requestAnimationFrame(scanLoop);
}

// ============================================================
// 商品管理 & QRコード印刷シート
// ============================================================
async function loadProducts() {
  const products = await getAllFromStore("products");
  const imageMap = await getImageMap();
  const nav = document.getElementById("category-navigation");
  const cats = ["", ...Object.keys(categoryData)];
  nav.innerHTML = cats.map(c => `
    <button type="button" class="category-pill ${(selectedParentCategory || "") === c ? "active" : ""}" data-cat="${escapeHTML(c)}">
      ${c ? escapeHTML(c) : "すべて"}
    </button>
  `).join("");
  nav.querySelectorAll("button").forEach(btn => {
    btn.addEventListener("click", () => {
      selectedParentCategory = btn.dataset.cat || null;
      loadProducts();
    });
  });

  const q = productSearchText.trim().toLowerCase();
  const filtered = products.filter(p => {
    if (selectedParentCategory && (p.parentCategory || p.category) !== selectedParentCategory) return false;
    if (q) {
      const txt = `${p.name || ""} ${p.code || ""}`.toLowerCase();
      if (!txt.includes(q)) return false;
    }
    return true;
  });

  const grid = document.getElementById("product-list");
  if (filtered.length === 0) {
    grid.innerHTML = `<div style="grid-column:1/-1; text-align:center; padding:30px; color:var(--text-muted);">商品がありません</div>`;
    return;
  }

  grid.innerHTML = "";
  filtered.forEach(p => {
    const card = document.createElement("div");
    card.className = "product-card";
    card.innerHTML = `
      <div class="product-image"><span>📦</span></div>
      <div class="product-info">
        ${p.code ? `<span class="product-code-badge">${escapeHTML(p.code)}</span>` : ""}
        <div class="product-name">${escapeHTML(p.name)}</div>
        <div class="product-price">${formatYen(p.price)}</div>
        <div class="product-stock">在庫 ${Number(p.stock || 0)} / 予約 ${Number(p.reserved || 0)}</div>
        ${p.boothUrl ? `<a class="booth-link-inline" href="${escapeHTML(p.boothUrl)}" target="_blank" rel="noopener">🔗 BOOTH</a>` : ""}
      </div>
    `;
    const img = imageMap.get(String(p.id));
    if (img) attachProductImage(card.querySelector(".product-image"), img, p.name);
    card.addEventListener("click", e => {
      if (e.target.closest("a")) return;
      openProductModal(p.id);
    });
    grid.appendChild(card);
  });
}

function populateParentSelect(selected) {
  const sel = document.getElementById("product-parent-category");
  sel.innerHTML = Object.keys(categoryData).map(p => `<option value="${escapeHTML(p)}" ${p === selected ? "selected" : ""}>${escapeHTML(p)}</option>`).join("");
  populateSubSelect(sel.value);
}

function populateSubSelect(parent, selected = "") {
  const sel = document.getElementById("product-sub-category");
  const list = categoryData[parent] || ["その他"];
  sel.innerHTML = list.map(s => `<option value="${escapeHTML(s)}" ${s === selected ? "selected" : ""}>${escapeHTML(s)}</option>`).join("");
}

async function openProductModal(productId = null) {
  currentProductId = productId;
  const preview = document.getElementById("image-preview");
  preview.innerHTML = `<span>画像なし</span>`;
  document.getElementById("product-image").value = "";

  if (!productId) {
    document.getElementById("product-modal-title").textContent = "商品を追加";
    const products = await getAllFromStore("products");
    const nextNum = String(products.length + 1).padStart(3, "0");
    document.getElementById("product-code").value = `SG-${nextNum}`;
    document.getElementById("product-name").value = "";
    document.getElementById("product-price").value = "";
    document.getElementById("product-stock").value = "";
    document.getElementById("product-booth-url").value = "";
    populateParentSelect("キーホルダー");
    document.getElementById("delete-product").style.display = "none";
  } else {
    const p = await getOneFromStore("products", productId);
    if (!p) return;
    document.getElementById("product-modal-title").textContent = "商品を編集";
    document.getElementById("product-code").value = p.code || "";
    document.getElementById("product-name").value = p.name || "";
    document.getElementById("product-price").value = p.price || 0;
    document.getElementById("product-stock").value = p.stock || 0;
    document.getElementById("product-booth-url").value = p.boothUrl || "";
    populateParentSelect(p.parentCategory || p.category || "キーホルダー");
    populateSubSelect(p.parentCategory || p.category || "キーホルダー", p.subCategory || "");
    document.getElementById("delete-product").style.display = "inline-flex";
    const imgRec = await getOneFromStore("productImages", productId);
    if (imgRec && imgRec.image) attachProductImage(preview, imgRec.image, p.name);
  }
  document.getElementById("product-modal").classList.add("show");
}

async function saveProduct() {
  const name = document.getElementById("product-name").value.trim();
  const code = document.getElementById("product-code").value.trim();
  const price = Number(document.getElementById("product-price").value || 0);
  const stock = Number(document.getElementById("product-stock").value || 0);
  const parentCategory = document.getElementById("product-parent-category").value;
  const subCategory = document.getElementById("product-sub-category").value;
  const boothUrl = document.getElementById("product-booth-url").value.trim();
  const file = document.getElementById("product-image").files?.[0] || null;

  if (!name) { alert("商品名を入力してください"); return; }

  const old = currentProductId ? await getOneFromStore("products", currentProductId) : null;
  const id = currentProductId || createId();
  const product = {
    ...(old || {}),
    id,
    code,
    name,
    price,
    stock,
    reserved: old ? Number(old.reserved || 0) : 0,
    parentCategory,
    subCategory,
    category: parentCategory,
    boothUrl,
    updatedAt: new Date().toISOString()
  };

  await new Promise((resolve, reject) => {
    const tx = db.transaction(["products", "productImages"], "readwrite");
    tx.objectStore("products").put(product);
    if (file) tx.objectStore("productImages").put({ productId: id, image: file, updatedAt: new Date().toISOString() });
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });

  document.getElementById("product-modal").classList.remove("show");
  await loadProducts();
  showToast("商品を保存しました");
}

async function deleteProduct() {
  if (!currentProductId) return;
  if (!confirm("この商品を削除しますか？")) return;
  await new Promise((resolve, reject) => {
    const tx = db.transaction(["products", "productImages"], "readwrite");
    tx.objectStore("products").delete(currentProductId);
    tx.objectStore("productImages").delete(currentProductId);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  document.getElementById("product-modal").classList.remove("show");
  await loadProducts();
  showToast("削除しました");
}

// ============================================================
// QRコード印刷シート（オフライン表示用プレースホルダー付き）
// ============================================================
async function loadQrPrintSheet() {
  const products = await getAllFromStore("products");
  const grid = document.getElementById("qr-print-grid");
  grid.innerHTML = products.map((p, idx) => {
    const code = p.code || `SG-${String(idx + 1).padStart(3, "0")}`;
    return `
      <div class="qr-label-card">
        <div style="width:76px; height:76px; margin:0 auto; border:2px solid #222; display:flex; align-items:center; justify-content:center; font-size:10px; font-weight:800; background:#fff;">
          QR<br>${escapeHTML(code)}
        </div>
        <div class="qr-label-code">${escapeHTML(code)}</div>
        <div class="qr-label-name">${escapeHTML(p.name)}</div>
        <div class="qr-label-price">${formatYen(p.price)}</div>
      </div>
    `;
  }).join("");
}

// ============================================================
// 在庫管理
// ============================================================
async function loadInventory() {
  const products = await getAllFromStore("products");
  document.getElementById("inventory-product-count").textContent = products.length;
  document.getElementById("inventory-total-stock").textContent = products.reduce((s, p) => s + Number(p.stock || 0), 0);
  document.getElementById("inventory-total-reserved").textContent = products.reduce((s, p) => s + Number(p.reserved || 0), 0);
  document.getElementById("inventory-total-sellable").textContent = products.reduce((s, p) => s + getSellableStock(p), 0);

  const list = document.getElementById("inventory-list");
  list.innerHTML = products.map(p => `
    <div class="inventory-row">
      <div>
        <div style="font-weight:700;">${escapeHTML(p.name)}</div>
        <div style="font-size:12px; color:var(--text-muted);">
          在庫 ${Number(p.stock || 0)} / 予約 ${Number(p.reserved || 0)} / 販売可 ${getSellableStock(p)}
        </div>
      </div>
      <button type="button" class="secondary-button" data-edit-prod="${escapeHTML(p.id)}">編集</button>
    </div>
  `).join("");
  list.querySelectorAll("[data-edit-prod]").forEach(btn => {
    btn.addEventListener("click", () => openProductModal(btn.dataset.editProd));
  });
}

// ============================================================
// 予約管理
// ============================================================
async function loadReservations() {
  const list = document.getElementById("reservation-list");
  const reservations = (await getAllFromStore("reservations")).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  if (reservations.length === 0) {
    list.innerHTML = `<div class="card-box" style="text-align:center; color:var(--text-muted);">予約はありません</div>`;
    return;
  }
  list.innerHTML = reservations.map(r => `
    <div class="card-box">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <strong>${escapeHTML(r.name)}</strong>
        <span style="font-size:12px; font-weight:700; color:${r.status === "received" ? "var(--accent)" : "var(--primary)"};">
          ${r.status === "received" ? "受渡済" : "未受取"}
        </span>
      </div>
      <div style="font-size:13px; margin:8px 0;">
        ${(r.items || []).map(i => `${escapeHTML(i.name)} × ${i.quantity}`).join("<br>")}
      </div>
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <strong>${formatYen(r.total)}</strong>
        <div style="display:flex; gap:6px;">
          ${r.status !== "received" ? `<button type="button" class="primary-button" data-receive="${escapeHTML(r.id)}" style="padding:6px 10px; font-size:12px;">受渡完了</button>` : ""}
          <button type="button" class="danger-button" data-del-res="${escapeHTML(r.id)}" style="padding:6px 10px; font-size:12px;">削除</button>
        </div>
      </div>
    </div>
  `).join("");

  list.querySelectorAll("[data-receive]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const r = await getOneFromStore("reservations", btn.dataset.receive);
      if (!r) return;
      const products = await getAllFromStore("products");
      await new Promise((resolve, reject) => {
        const tx = db.transaction(["products", "reservations"], "readwrite");
        (r.items || []).forEach(it => {
          const p = products.find(x => x.id === it.productId);
          if (p) {
            p.reserved = Math.max(0, Number(p.reserved || 0) - Number(it.quantity || 0));
            tx.objectStore("products").put(p);
          }
        });
        r.status = "received";
        tx.objectStore("reservations").put(r);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      loadReservations();
      showToast("受け渡し完了にしました");
    });
  });

  list.querySelectorAll("[data-del-res]").forEach(btn => {
    btn.addEventListener("click", async () => {
      if (!confirm("この予約を削除しますか？")) return;
      const r = await getOneFromStore("reservations", btn.dataset.delRes);
      if (!r) return;
      const products = await getAllFromStore("products");
      await new Promise((resolve, reject) => {
        const tx = db.transaction(["products", "reservations"], "readwrite");
        if (r.status !== "received") {
          (r.items || []).forEach(it => {
            const p = products.find(x => x.id === it.productId);
            if (p) {
              p.reserved = Math.max(0, Number(p.reserved || 0) - Number(it.quantity || 0));
              tx.objectStore("products").put(p);
            }
          });
        }
        tx.objectStore("reservations").delete(r.id);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      loadReservations();
    });
  });
}

// ============================================================
// イベント・売上履歴・アンドゥ・バックアップ
// ============================================================
async function loadEvents() {
  const list = document.getElementById("event-list");
  const events = (await getAllFromStore("events")).sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  if (events.length === 0) {
    list.innerHTML = `<div class="card-box" style="text-align:center; color:var(--text-muted);">イベントはありません</div>`;
    return;
  }
  list.innerHTML = events.map(ev => `
    <div class="card-box" style="display:flex; justify-content:space-between; align-items:center;">
      <div>
        <div style="font-weight:800;">${escapeHTML(ev.name)}</div>
        <div style="font-size:12px; color:var(--text-muted);">${escapeHTML(ev.date || "")} ${ev.memo ? " / " + escapeHTML(ev.memo) : ""}</div>
      </div>
      <span style="font-size:12px; font-weight:700; color:${ev.status === "completed" ? "var(--text-muted)" : "var(--accent)"};">
        ${ev.status === "completed" ? "終了" : "準備中/開催"}
      </span>
    </div>
  `).join("");
}

async function loadHistory() {
  const sales = (await getAllFromStore("sales")).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const total = sales.reduce((s, x) => s + Number(x.total || 0), 0);
  document.getElementById("history-summary").textContent = `売上合計：${formatYen(total)}（${sales.length}件）`;
  const list = document.getElementById("history-list");
  if (sales.length === 0) {
    list.innerHTML = `<div style="color:var(--text-muted); font-size:13px;">まだ売上履歴はありません</div>`;
    return;
  }
  list.innerHTML = sales.map(s => `
    <div style="padding:8px 0; border-bottom:1px solid var(--border); font-size:13px;">
      <div style="display:flex; justify-content:space-between;">
        <span style="color:var(--text-muted);">${formatDateTime(s.createdAt)}</span>
        <strong>${formatYen(s.total)}</strong>
      </div>
      <div>${(s.items || []).map(i => `${escapeHTML(i.name)}×${i.quantity}`).join(", ")}</div>
    </div>
  `).join("");
}

async function undoLastSale() {
  const sales = (await getAllFromStore("sales")).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  if (sales.length === 0) { showToast("取り消す会計がありません"); return; }
  const last = sales[0];
  if (!confirm(`直前の会計（${formatYen(last.total)}）を取り消して在庫を戻しますか？`)) return;

  if (!last.eventId) {
    const products = await getAllFromStore("products");
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["products", "sales"], "readwrite");
      (last.items || []).forEach(it => {
        const p = products.find(x => x.id === it.productId);
        if (p) {
          p.stock = Number(p.stock || 0) + Number(it.quantity || 0);
          tx.objectStore("products").put(p);
        }
      });
      tx.objectStore("sales").delete(last.id);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } else {
    const invMap = await getEventInventoryMap(last.eventId);
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["eventInventory", "sales"], "readwrite");
      (last.items || []).forEach(it => {
        const inv = invMap.get(String(it.productId));
        if (inv) {
          inv.soldQuantity = Math.max(0, Number(inv.soldQuantity || 0) - Number(it.quantity || 0));
          tx.objectStore("eventInventory").put(inv);
        }
      });
      tx.objectStore("sales").delete(last.id);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  }
  await loadHistory();
  showToast("直前の会計を取り消しました");
}

async function exportBackup() {
  const stores = ["products","reservations","sales","inventoryHistory","events","eventInventory","eventExpenses"];
  const data = { appName: "さふがる工房 イベント管理", backupVersion: 2, createdAt: new Date().toISOString(), stores: {} };
  for (const name of stores) {
    data.stores[name] = await getAllFromStore(name);
  }
  const blob = new Blob([JSON.stringify(data)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `さふがる工房_バックアップ_${new Date().toISOString().slice(0,10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast("バックアップを保存しました");
}

async function importBackup(file) {
  const text = await file.text();
  const data = JSON.parse(text);
  const stores = ["products","reservations","sales","inventoryHistory","events","eventInventory","eventExpenses"];
  await new Promise((resolve, reject) => {
    const tx = db.transaction(stores, "readwrite");
    stores.forEach(name => {
      if (Array.isArray(data.stores?.[name])) {
        const st = tx.objectStore(name);
        st.clear();
        data.stores[name].forEach(r => st.put(r));
      }
    });
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  showToast("バックアップを復元しました");
  showSection(currentSection);
}

// ============================================================
// イベントリスナー登録
// ============================================================
function bindEvents() {
  document.querySelectorAll(".nav-item").forEach(btn => {
    btn.addEventListener("click", () => showSection(btn.dataset.section));
  });

  document.getElementById("register-event-select").addEventListener("change", e => {
    selectedRegisterEventId = e.target.value;
    registerCart = [];
    loadRegister();
  });

  document.getElementById("register-product-search").addEventListener("input", e => {
    registerSearchText = e.target.value;
    renderRegisterProducts();
  });

  document.getElementById("hide-sold-out-toggle").addEventListener("change", e => {
    hideSoldOut = e.target.checked;
    renderRegisterProducts();
  });

  document.getElementById("toggle-qr-scanner-btn").addEventListener("click", toggleQrScanner);
  document.getElementById("close-qr-scanner-btn").addEventListener("click", stopQrScanner);

  document.getElementById("open-checkout-modal-btn").addEventListener("click", openCheckoutModal);
  document.getElementById("close-checkout-modal").addEventListener("click", () => document.getElementById("checkout-modal").classList.remove("show"));
  document.getElementById("cash-received").addEventListener("input", updateChange);
  document.getElementById("cash-exact-btn").addEventListener("click", () => {
    document.getElementById("cash-received").value = getCartTotal();
    updateChange();
  });
  document.querySelectorAll("[data-cash-set]").forEach(btn => {
    btn.addEventListener("click", () => {
      document.getElementById("cash-received").value = btn.dataset.cashSet;
      updateChange();
    });
  });
  document.getElementById("clear-cart-btn").addEventListener("click", () => {
    registerCart = [];
    document.getElementById("checkout-modal").classList.remove("show");
    updateStickyCartBar();
  });
  document.getElementById("complete-sale").addEventListener("click", completeSale);

  // Products
  document.getElementById("add-product-button").addEventListener("click", () => openProductModal(null));
  document.getElementById("product-search").addEventListener("input", e => {
    productSearchText = e.target.value;
    loadProducts();
  });
  document.getElementById("close-product-modal").addEventListener("click", () => document.getElementById("product-modal").classList.remove("show"));
  document.getElementById("cancel-product").addEventListener("click", () => document.getElementById("product-modal").classList.remove("show"));
  document.getElementById("product-parent-category").addEventListener("change", e => populateSubSelect(e.target.value));
  document.getElementById("save-product").addEventListener("click", saveProduct);
  document.getElementById("delete-product").addEventListener("click", deleteProduct);
  document.getElementById("product-image").addEventListener("change", e => {
    const file = e.target.files?.[0];
    if (!file) return;
    attachProductImage(document.getElementById("image-preview"), file, "プレビュー");
  });

  // QR Print
  document.getElementById("open-qr-print-btn").addEventListener("click", () => showSection("qr-print-section"));
  document.getElementById("back-from-qr-print").addEventListener("click", () => showSection("products-section"));

  // Reservations
  document.getElementById("add-reservation-button").addEventListener("click", async () => {
    reservationCart = [];
    document.getElementById("reservation-name").value = "";
    const products = await getAllFromStore("products");
    document.getElementById("reservation-product-select").innerHTML = products.map(p => `<option value="${escapeHTML(p.id)}">${escapeHTML(p.name)} (${formatYen(p.price)})</option>`).join("");
    renderReservationCart();
    document.getElementById("reservation-modal").classList.add("show");
  });
  document.getElementById("reservation-add-item-btn").addEventListener("click", async () => {
    const id = document.getElementById("reservation-product-select").value;
    const p = await getOneFromStore("products", id);
    if (!p) return;
    const ex = reservationCart.find(i => i.productId === id);
    if (ex) ex.quantity++;
    else reservationCart.push({ productId: p.id, name: p.name, price: Number(p.price || 0), quantity: 1 });
    renderReservationCart();
  });
  document.getElementById("close-reservation-modal").addEventListener("click", () => document.getElementById("reservation-modal").classList.remove("show"));
  document.getElementById("cancel-reservation").addEventListener("click", () => document.getElementById("reservation-modal").classList.remove("show"));
  document.getElementById("save-reservation").addEventListener("click", async () => {
    const name = document.getElementById("reservation-name").value.trim();
    if (!name || reservationCart.length === 0) { alert("お名前と商品を入力してください"); return; }
    const total = reservationCart.reduce((s, i) => s + i.price * i.quantity, 0);
    const products = await getAllFromStore("products");
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["products", "reservations"], "readwrite");
      reservationCart.forEach(it => {
        const p = products.find(x => x.id === it.productId);
        if (p) {
          p.reserved = Number(p.reserved || 0) + it.quantity;
          tx.objectStore("products").put(p);
        }
      });
      tx.objectStore("reservations").add({ id: createId(), name, items: reservationCart, total, status: "unreceived", createdAt: new Date().toISOString() });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    document.getElementById("reservation-modal").classList.remove("show");
    loadReservations();
    showToast("予約を保存しました");
  });

  // Events & History
  document.getElementById("add-event-button").addEventListener("click", () => document.getElementById("event-modal").classList.add("show"));
  document.getElementById("close-event-modal").addEventListener("click", () => document.getElementById("event-modal").classList.remove("show"));
  document.getElementById("cancel-event").addEventListener("click", () => document.getElementById("event-modal").classList.remove("show"));
  document.getElementById("save-event").addEventListener("click", async () => {
    const name = document.getElementById("event-name").value.trim();
    const date = document.getElementById("event-date").value;
    const memo = document.getElementById("event-memo").value.trim();
    if (!name) { alert("イベント名を入力してください"); return; }
    await new Promise((resolve, reject) => {
      const tx = db.transaction("events", "readwrite");
      tx.objectStore("events").add({ id: createId(), name, date, memo, status: "active", createdAt: new Date().toISOString() });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    document.getElementById("event-modal").classList.remove("show");
    loadEvents();
    showToast("イベントを追加しました");
  });

  document.getElementById("undo-last-sale-btn").addEventListener("click", undoLastSale);
  document.getElementById("clear-sales-history-button").addEventListener("click", async () => {
    if (!confirm("売上履歴をすべて削除しますか？")) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction("sales", "readwrite");
      tx.objectStore("sales").clear();
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    loadHistory();
  });

  document.getElementById("export-backup-button").addEventListener("click", exportBackup);
  document.getElementById("import-backup-button").addEventListener("click", () => document.getElementById("import-backup-file").click());
  document.getElementById("import-backup-file").addEventListener("change", e => {
    const f = e.target.files?.[0];
    if (f) importBackup(f);
    e.target.value = "";
  });
}

function renderReservationCart() {
  const el = document.getElementById("reservation-cart");
  const total = reservationCart.reduce((s, i) => s + i.price * i.quantity, 0);
  el.innerHTML = reservationCart.map(i => `<div style="font-size:13px; padding:4px 0;">${escapeHTML(i.name)} × ${i.quantity}</div>`).join("") || `<span style="color:var(--text-muted); font-size:13px;">商品未選択</span>`;
  document.getElementById("reservation-total").textContent = formatYen(total);
}


// ============================================================
// 初期データ自動投入（202点・軽量WebP画像付き）
// ============================================================
async function dataUrlToBlob(dataUrl) {
  const res = await fetch(dataUrl);
  return await res.blob();
}

async function seedInitialDataIfEmpty() {
  if (!window.SEED_PRODUCTS || !Array.isArray(window.SEED_PRODUCTS)) return;
  const existing = await getAllFromStore("products");
  if (existing.length > 0) return;

  // 商品データ登録
  await new Promise((resolve, reject) => {
    const tx = db.transaction("products", "readwrite");
    const store = tx.objectStore("products");
    window.SEED_PRODUCTS.forEach(p => store.put(p));
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });

  // 画像データ登録（軽量WebPサムネイル）
  if (window.SEED_IMAGES && typeof window.SEED_IMAGES === "object") {
    const entries = Object.entries(window.SEED_IMAGES);
    for (let i = 0; i < entries.length; i += 25) {
      const chunk = entries.slice(i, i + 25);
      const blobs = await Promise.all(
        chunk.map(async ([productId, dataUrl]) => {
          try {
            const blob = await dataUrlToBlob(dataUrl);
            return { productId, image: blob };
          } catch (e) {
            return null;
          }
        })
      );
      await new Promise((resolve, reject) => {
        const tx = db.transaction("productImages", "readwrite");
        const store = tx.objectStore("productImages");
        blobs.forEach(b => { if (b) store.put(b); });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    }
  }
  showToast(`初期商品 ${window.SEED_PRODUCTS.length}点 を読み込みました`);
}

// Start
document.addEventListener("DOMContentLoaded", async () => {
  await openDatabase();
  await seedInitialDataIfEmpty();
  bindEvents();
  showSection("register-section");
});


/* [Updater] BarcodeDetector getSupportedFormats() 判定 + window.jsQR フォールバック */
window.safugaruJsQrHelper = (function () {
  var lastText = "", lastAt = 0, lastFrame = 0;
  async function supportsNativeQr() {
    try {
      if (!("BarcodeDetector" in window)) return false;
      if (typeof window.BarcodeDetector.getSupportedFormats !== "function") return false;
      var formats = await window.BarcodeDetector.getSupportedFormats();
      return Array.isArray(formats) && formats.indexOf("qr_code") !== -1;
    } catch (e) { return false; }
  }
  function decodeFrame(videoEl, canvasEl, onDetected) {
    try {
      if (typeof window.jsQR !== "function" || !videoEl || !canvasEl) return false;
      var now = Date.now();
      if (now - lastFrame < 120) return false;
      lastFrame = now;
      if (!videoEl.videoWidth || !videoEl.videoHeight) return false;
      canvasEl.width = videoEl.videoWidth;
      canvasEl.height = videoEl.videoHeight;
      var ctx = canvasEl.getContext("2d", { willReadFrequently: true });
      if (!ctx) return false;
      ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);
      var img = ctx.getImageData(0, 0, canvasEl.width, canvasEl.height);
      var res = window.jsQR(img.data, img.width, img.height, { inversionAttempts: "attemptBoth" });
      if (!res || !res.data) return false;
      if (res.data === lastText && now - lastAt < 1500) return false;
      lastText = res.data; lastAt = now;
      if (typeof onDetected === "function") onDetected(res.data);
      return true;
    } catch (e) { return false; }
  }
  function matchProductByCode(products, rawCode) {
    var k = String(rawCode || "").trim();
    return (products || []).find(function (p) {
      return p && (p.code === k || p.id === k || p.boothUrl === k);
    }) || null;
  }
  return { supportsNativeQr: supportsNativeQr, decodeFrame: decodeFrame, matchProductByCode: matchProductByCode };
})();

/* [Updater] QR印刷サイズ 10mm 固定 */
var qrPrintSizeMm = 10;
var sizeMm = 10;

/* === SAFUGARU_QR_PATCH_START === */
(function () {
  var SG_CFG = {"cartFn":"addToRegisterCart","soundFn":"playBeep","renderFn":"updateStickyCartBar","saveFn":"saveProduct","cooldownMs":3000,"appVersion":"v3.10","buildStamp":"2026/12/22 10:14","enableAdditiveDeposit":true,"enableOosSound":true,"enableVersionBadge":true,"enableGuestMode":true,"enableCashCounter":true,"enableUndoSale":true,"enableInventoryTools":true,"enableEventBoard":true,"charaLookup":[{"k":"ヌメゲコライフゲコワンコ","n":48},{"k":"ヌメゲコライフヌメネコ","n":48},{"k":"シャーデンフォルモント","n":60},{"k":"アルクHグレイシャー","n":27},{"k":"ダルクHグレイシャー","n":27},{"k":"MARTHGCHAN","n":41},{"k":"マルスサムスクイード","n":41},{"k":"鍛治之熊ゴロッペ","n":9},{"k":"オオナミガロウ","n":8},{"k":"オオナミガロー","n":8},{"k":"ウタカタカオル","n":19},{"k":"ツクイランテン","n":32},{"k":"宮鐘セフィリオ","n":39},{"k":"サムスクイード","n":41},{"k":"ヌメゲコライフ","n":48},{"k":"狐焜宮ミッチー","n":63},{"k":"虎来楽ガルフ","n":2},{"k":"若葉ヒョウガ","n":7},{"k":"忠犬ワチャ公","n":22},{"k":"タカシマソラ","n":31},{"k":"ツクイランテ","n":32},{"k":"MARTHG","n":41},{"k":"兎奈フミヅキ","n":45},{"k":"十六夜レゴシ","n":54},{"k":"風悠流リース","n":55},{"k":"弓影フレディ","n":57},{"k":"虎鮫シャトラ","n":66},{"k":"獅子狼ナギサ","n":68},{"k":"蒼逆サフユ","n":1},{"k":"虎闇ガルフ","n":2},{"k":"翠浜リプル","n":3},{"k":"栞屋センタ","n":4},{"k":"日葵トキト","n":5},{"k":"音月タマキ","n":10},{"k":"猪頭屯福禄","n":11},{"k":"猪頭壱福禄","n":11},{"k":"影宮サイカ","n":16},{"k":"枝水アルム","n":17},{"k":"一ノ瀬カイ","n":23},{"k":"一之瀬カイ","n":23},{"k":"白波ライト","n":25},{"k":"川鰐グラム","n":29},{"k":"加賀見メイ","n":30},{"k":"加賀美メイ","n":30},{"k":"津久井爛天","n":32},{"k":"氷輝ヒロム","n":33},{"k":"赤尾ヒロキ","n":34},{"k":"究魔之ルウ","n":35},{"k":"天領イクト","n":36},{"k":"天宮リョウ","n":38},{"k":"セフィリオ","n":39},{"k":"雷音ガルル","n":40},{"k":"MARTH","n":41},{"k":"ヤキイモン","n":42},{"k":"狗狼カケル","n":46},{"k":"ゲコワンコ","n":48},{"k":"花狼ガブル","n":56},{"k":"吾真神ヨシ","n":59},{"k":"シャーデン","n":60},{"k":"赤井セイジ","n":61},{"k":"熊田ロック","n":62},{"k":"蒼月ロウヤ","n":64},{"k":"来幸純胤","n":6},{"k":"来幸純嵐","n":6},{"k":"ヒョウガ","n":7},{"k":"大浪牙狼","n":8},{"k":"大波牙狼","n":8},{"k":"オオナミ","n":8},{"k":"ゴロッペ","n":9},{"k":"猪頭福禄","n":11},{"k":"紅林夜一","n":12},{"k":"犬飼犬也","n":13},{"k":"星音ユウ","n":14},{"k":"シロベア","n":15},{"k":"バケネコ","n":18},{"k":"犬巻ソラ","n":20},{"k":"黒井獅音","n":21},{"k":"ワチャ公","n":22},{"k":"月元拓狼","n":24},{"k":"白黒悠遊","n":26},{"k":"高島ソラ","n":31},{"k":"ランテン","n":32},{"k":"銀琥ウル","n":37},{"k":"マルジイ","n":41},{"k":"マルジー","n":41},{"k":"水面音春","n":43},{"k":"黒鋼ハク","n":44},{"k":"フミヅキ","n":45},{"k":"ヌメネコ","n":48},{"k":"ヌメゲコ","n":48},{"k":"天魅狼牙","n":50},{"k":"夜空侑輝","n":51},{"k":"小憩ノア","n":52},{"k":"月詠ハロ","n":53},{"k":"フレディ","n":57},{"k":"コナロウ","n":58},{"k":"ミッチー","n":63},{"k":"咲山ナギ","n":65},{"k":"シャトラ","n":66},{"k":"熊上蒼暉","n":67},{"k":"化ケ猫","n":18},{"k":"葉月蓮","n":28},{"k":"天宮涼","n":38},{"k":"マル爺","n":41},{"k":"アレス","n":47},{"k":"コナ狼","n":58}]};
  window.__SG_APP_VERSION__ = SG_CFG.appVersion || "v3.9";
  window.__SG_BUILD_STAMP__ = SG_CFG.buildStamp || "";
  var __SG_CASH_DENOMS = [10000, 5000, 1000, 500, 100, 50, 10, 5, 1];
  window.__sgSyncImageAliases = function () {
    try {
      var imgs = (typeof SEED_IMAGES !== "undefined" && SEED_IMAGES && typeof SEED_IMAGES === "object")
        ? SEED_IMAGES
        : ((typeof SEED_DATA !== "undefined" && SEED_DATA && SEED_DATA.images && typeof SEED_DATA.images === "object")
          ? SEED_DATA.images
          : (window.SEED_IMAGES && typeof window.SEED_IMAGES === "object"
            ? window.SEED_IMAGES
            : (window.SEED_DATA && window.SEED_DATA.images && typeof window.SEED_DATA.images === "object" ? window.SEED_DATA.images : null)));
      if (!imgs) return;

      var sources = [];
      if (typeof SEED_PRODUCTS !== "undefined" && Array.isArray(SEED_PRODUCTS)) sources.push(SEED_PRODUCTS);
      if (Array.isArray(window.SEED_PRODUCTS) && window.SEED_PRODUCTS !== sources[0]) sources.push(window.SEED_PRODUCTS);
      if (typeof SEED_DATA !== "undefined" && SEED_DATA && Array.isArray(SEED_DATA.products)) sources.push(SEED_DATA.products);
      if (typeof products !== "undefined" && Array.isArray(products)) sources.push(products);
      if (Array.isArray(window.products)) sources.push(window.products);

      sources.forEach(function (list) {
        list.forEach(function (p) {
          if (!p) return;
          var keys = [p.id, p.code, p.oldId, p.legacyId, p.oldCode, p.imageKey].filter(Boolean).map(String);
          var imgVal = null;
          for (var i = 0; i < keys.length; i++) {
            if (imgs[keys[i]]) { imgVal = imgs[keys[i]]; break; }
          }
          if (imgVal) {
            keys.forEach(function (k) { if (!imgs[k]) imgs[k] = imgVal; });
          }
        });
      });
    } catch (e) { console.warn("[Safugaru Image Alias]", e); }
  };
  window.__sgSyncImageAliases();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", window.__sgSyncImageAliases);
  }

  window.__sgPlayRegisterBeep = function () {
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!window.__sgAudioCtx) window.__sgAudioCtx = new AC();
      var ctx = window.__sgAudioCtx;
      if (ctx.state === "suspended") ctx.resume().catch(function () {});
      var t = ctx.currentTime;
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(1480, t);
      osc.frequency.setValueAtTime(1960, t + 0.055);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.exponentialRampToValueAtTime(0.22, t + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.14);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.15);
    } catch (e) {}
  };

  window.__sgPlayOutOfStockSound = function () {
    try { if (navigator.vibrate) navigator.vibrate([110, 60, 140]); } catch (e) {}
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!window.__sgAudioCtx) window.__sgAudioCtx = new AC();
      var ctx = window.__sgAudioCtx;
      if (ctx.state === "suspended") ctx.resume().catch(function () {});
      var t = ctx.currentTime;
      [
        { start: 0.0, dur: 0.12, f1: 245, f2: 215 },
        { start: 0.15, dur: 0.24, f1: 185, f2: 145 }
      ].forEach(function (tn) {
        var osc = ctx.createOscillator();
        var filter = ctx.createBiquadFilter();
        var gain = ctx.createGain();
        osc.type = "sawtooth";
        osc.frequency.setValueAtTime(tn.f1, t + tn.start);
        osc.frequency.linearRampToValueAtTime(tn.f2, t + tn.start + tn.dur);
        filter.type = "lowpass";
        filter.frequency.setValueAtTime(920, t + tn.start);
        gain.gain.setValueAtTime(0.001, t + tn.start);
        gain.gain.exponentialRampToValueAtTime(0.18, t + tn.start + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.001, t + tn.start + tn.dur);
        osc.connect(filter);
        filter.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t + tn.start);
        osc.stop(t + tn.start + tn.dur + 0.02);
      });
    } catch (e) {}
  };

  function __sgMiniToast(msg, kind) {
    try {
      var wrap = document.getElementById("sg-mini-toast-wrap");
      if (!wrap) {
        wrap = document.createElement("div");
        wrap.id = "sg-mini-toast-wrap";
        wrap.style.cssText = "position:fixed;top:calc(env(safe-area-inset-top,0px) + 44px);left:50%;transform:translateX(-50%);z-index:9850;display:flex;flex-direction:column;gap:6px;pointer-events:none;width:min(92vw,360px);align-items:center;";
        document.body.appendChild(wrap);
      }
      var el = document.createElement("div");
      var bg = kind === "error" ? "#dc2626" : (kind === "warn" ? "#d97706" : (kind === "indigo" ? "#4f46e5" : "#0f172a"));
      el.textContent = msg;
      el.style.cssText = "background:" + bg + ";color:#fff;padding:8px 14px;border-radius:12px;font:700 12px/1.4 system-ui,-apple-system,sans-serif;box-shadow:0 8px 20px rgba(0,0,0,0.22);text-align:center;max-width:100%;transition:opacity .25s ease;";
      wrap.appendChild(el);
      setTimeout(function () {
        el.style.opacity = "0";
        setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 280);
      }, 2400);
    } catch (e) {}
  }

  function __sgCopyText(text) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.top = "-9999px";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      var ok = false;
      try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) return true;
    } catch (e) {}
    return false;
  }

  function __sgEscapeHtml(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function __sgCsvCell(v) {
    var s = String(v == null ? "" : v);
    if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function __sgTsvCell(v) {
    return String(v == null ? "" : v).replace(/[\t\r\n]+/g, " ");
  }

  function __sgPlaySound() {
    var tried = [];
    if (SG_CFG.soundFn) tried.push(SG_CFG.soundFn);
    ["playRegisterSound", "playAddSound", "playCartSound", "playScanSound", "playBeep", "playSound", "playSE", "playSe"].forEach(function (n) {
      if (tried.indexOf(n) === -1) tried.push(n);
    });
    for (var i = 0; i < tried.length; i++) {
      var fn = __sgGetFnByName(tried[i]);
      if (fn) { try { fn(); return tried[i]; } catch (e) {} }
    }
    window.__sgPlayRegisterBeep();
    return "WebAudio";
  }

  function __sgSetStatus(msg) {
    var el = document.getElementById("qr-status-text");
    if (el) el.textContent = msg;
  }

  function __sgGetFnByName(name) {
    if (!name || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) return null;
    try {
      if (typeof window[name] === "function") return window[name];
      return (0, eval)("typeof " + name + " === 'function' ? " + name + " : null");
    } catch (e) { return null; }
  }

  function __sgGetVarByName(name) {
    if (!name || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) return undefined;
    try {
      if (window[name] !== undefined) return window[name];
      return (0, eval)("typeof " + name + " !== 'undefined' ? " + name + " : undefined");
    } catch (e) { return undefined; }
  }

  function __sgNormalizeCode(s) {
    return String(s || "").trim().toUpperCase().replace(/[_\-\s]+/g, "");
  }

  function __sgExtractRawKey(raw) {
    var text = String(raw || "").trim();
    if (!text) return { raw: "", codeParam: "", isUrl: false };
    if (/^https?:\/\//i.test(text)) {
      try {
        var u = new URL(text);
        var p = u.searchParams.get("code") || u.searchParams.get("id") || u.searchParams.get("item") || "";
        return { raw: text, codeParam: p.trim(), isUrl: true };
      } catch (e) { return { raw: text, codeParam: "", isUrl: true }; }
    }
    return { raw: text, codeParam: text, isUrl: false };
  }

  function __sgParseNum(val) {
    if (val === undefined || val === null) return null;
    var s = String(val).trim();
    if (s === "") return null;
    s = s.replace(/[０-９]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
    }).replace(/－/g, "-").replace(/．/g, ".").replace(/,/g, "");
    var n = Number(s);
    return isNaN(n) ? null : n;
  }

  function __sgReadStock(p) {
    if (!p || typeof p !== "object") return null;
    var keys = ["stock", "stockQty", "stockCount", "inventory", "qty", "quantity", "count", "zaiko"];
    for (var i = 0; i < keys.length; i++) {
      if (Object.prototype.hasOwnProperty.call(p, keys[i])) {
        var v = __sgParseNum(p[keys[i]]);
        if (v !== null) return v;
      }
    }
    return null;
  }

  function __sgParseTime(val) {
    if (!val) return 0;
    if (typeof val === "number" && !isNaN(val)) return val < 1e12 ? val * 1000 : val;
    var t = Date.parse(String(val));
    return isNaN(t) ? 0 : t;
  }

  function __sgGetSeedArray() {
    var s1 = __sgGetVarByName("SEED_PRODUCTS");
    if (Array.isArray(s1)) return s1;
    var sd = __sgGetVarByName("SEED_DATA");
    if (sd && Array.isArray(sd.products)) return sd.products;
    return [];
  }

  function __sgGetProductArrays() {
    var seedArr = __sgGetSeedArray();
    var candidates = [
      __sgGetVarByName("products"),
      __sgGetVarByName("allProducts"),
      __sgGetVarByName("productsCache"),
      (typeof state !== "undefined" && state ? state.products : undefined),
      (window.state ? window.state.products : undefined)
    ];
    var out = [];
    for (var i = 0; i < candidates.length; i++) {
      var arr = candidates[i];
      if (!Array.isArray(arr)) continue;
      if (seedArr.length > 0 && arr === seedArr) continue;
      if (out.indexOf(arr) === -1) out.push(arr);
    }
    return out;
  }

  async function __sgReadStoreAll(storeName) {
    var getAllFn = __sgGetFnByName("getAllFromStore");
    if (getAllFn) {
      try {
        var rows = await getAllFn(storeName);
        if (Array.isArray(rows) && rows.length > 0) return { rows: rows, source: "IndexedDB" };
      } catch (e) {}
    }

    var dbVar = __sgGetVarByName("db") || __sgGetVarByName("database");
    if (dbVar && dbVar.objectStoreNames && typeof dbVar.objectStoreNames.contains === "function" && dbVar.objectStoreNames.contains(storeName)) {
      var directRows = await new Promise(function (resolve) {
        var done = false;
        var timer = setTimeout(function () { if (!done) { done = true; resolve([]); } }, 1500);
        try {
          var tx = dbVar.transaction(storeName, "readonly");
          var req = tx.objectStore(storeName).getAll();
          req.onsuccess = function () { if (!done) { done = true; clearTimeout(timer); resolve(Array.isArray(req.result) ? req.result : []); } };
          req.onerror = function () { if (!done) { done = true; clearTimeout(timer); resolve([]); } };
        } catch (e) { if (!done) { done = true; clearTimeout(timer); resolve([]); } }
      });
      if (directRows.length > 0) return { rows: directRows, source: "IDB直読" };
    }

    if (window.indexedDB && typeof window.indexedDB.databases === "function") {
      try {
        var dbInfos = await new Promise(function (resolve) {
          var done = false;
          var timer = setTimeout(function () { if (!done) { done = true; resolve([]); } }, 1500);
          window.indexedDB.databases().then(function (list) {
            if (!done) { done = true; clearTimeout(timer); resolve(Array.isArray(list) ? list : []); }
          }).catch(function () { if (!done) { done = true; clearTimeout(timer); resolve([]); } });
        });
        for (var i = 0; i < dbInfos.length; i++) {
          var info = dbInfos[i];
          if (!info || !info.name) continue;
          var foundRows = await new Promise(function (resolve) {
            var done = false;
            var timer = setTimeout(function () { if (!done) { done = true; resolve([]); } }, 1500);
            try {
              var req = info.version ? window.indexedDB.open(info.name, info.version) : window.indexedDB.open(info.name);
              req.onupgradeneeded = function (ev) { try { ev.target.transaction.abort(); } catch (e) {} };
              req.onerror = function () { if (!done) { done = true; clearTimeout(timer); resolve([]); } };
              req.onblocked = function () { if (!done) { done = true; clearTimeout(timer); resolve([]); } };
              req.onsuccess = function () {
                var d = req.result;
                try {
                  if (!d.objectStoreNames || !d.objectStoreNames.contains(storeName)) {
                    d.close(); if (!done) { done = true; clearTimeout(timer); resolve([]); } return;
                  }
                  var tx = d.transaction(storeName, "readonly");
                  var gReq = tx.objectStore(storeName).getAll();
                  gReq.onsuccess = function () {
                    var res = Array.isArray(gReq.result) ? gReq.result : [];
                    try { d.close(); } catch (e) {}
                    if (!done) { done = true; clearTimeout(timer); resolve(res); }
                  };
                  gReq.onerror = function () { try { d.close(); } catch (e) {} if (!done) { done = true; clearTimeout(timer); resolve([]); } };
                } catch (e) { try { d.close(); } catch (e2) {} if (!done) { done = true; clearTimeout(timer); resolve([]); } }
              };
            } catch (e) { if (!done) { done = true; clearTimeout(timer); resolve([]); } }
          });
          if (foundRows.length > 0) return { rows: foundRows, source: "IDB:" + info.name };
        }
      } catch (e) {}
    }
    return { rows: [], source: "" };
  }

  async function __sgReadDbProducts() { return await __sgReadStoreAll("products"); }

  async function __sgDiscoverStoresData(candidateNames) {
    for (var i = 0; i < candidateNames.length; i++) {
      var res = await __sgReadStoreAll(candidateNames[i]);
      if (res.rows && res.rows.length > 0) return { rows: res.rows, storeName: candidateNames[i] };
    }
    return { rows: [], storeName: "" };
  }

  async function __sgReadStoreEntries(storeName) {
    function readFromDbObj(d, sourceLabel) {
      return new Promise(function (resolve) {
        var done = false;
        var timer = setTimeout(function () { if (!done) { done = true; resolve([]); } }, 1800);
        try {
          if (!d.objectStoreNames || !d.objectStoreNames.contains(storeName)) {
            if (!done) { done = true; clearTimeout(timer); resolve([]); } return;
          }
          var tx = d.transaction(storeName, "readonly");
          var os = tx.objectStore(storeName);
          var out = [];
          var req = os.openCursor();
          req.onsuccess = function (ev) {
            var cur = ev.target.result;
            if (cur) { out.push({ key: cur.primaryKey, value: cur.value, seq: out.length, source: sourceLabel }); cur.continue(); }
            else if (!done) { done = true; clearTimeout(timer); resolve(out); }
          };
          req.onerror = function () { if (!done) { done = true; clearTimeout(timer); resolve([]); } };
        } catch (e) { if (!done) { done = true; clearTimeout(timer); resolve([]); } }
      });
    }
    var dbVar = __sgGetVarByName("db") || __sgGetVarByName("database");
    if (dbVar && dbVar.objectStoreNames && typeof dbVar.objectStoreNames.contains === "function" && dbVar.objectStoreNames.contains(storeName)) {
      var direct = await readFromDbObj(dbVar, "IDB");
      if (direct.length > 0) return direct;
    }
    if (window.indexedDB && typeof window.indexedDB.databases === "function") {
      try {
        var dbInfos = await window.indexedDB.databases();
        for (var i = 0; i < dbInfos.length; i++) {
          var info = dbInfos[i];
          if (!info || !info.name) continue;
          var entries = await new Promise(function (resolve) {
            var done = false;
            var timer = setTimeout(function () { if (!done) { done = true; resolve([]); } }, 1800);
            try {
              var req = info.version ? window.indexedDB.open(info.name, info.version) : window.indexedDB.open(info.name);
              req.onupgradeneeded = function (ev) { try { ev.target.transaction.abort(); } catch (e) {} };
              req.onerror = function () { if (!done) { done = true; clearTimeout(timer); resolve([]); } };
              req.onsuccess = async function () {
                var d = req.result;
                var list = await readFromDbObj(d, "IDB:" + info.name);
                try { d.close(); } catch (e) {}
                if (!done) { done = true; clearTimeout(timer); resolve(list); }
              };
            } catch (e) { if (!done) { done = true; clearTimeout(timer); resolve([]); } }
          });
          if (entries.length > 0) return entries;
        }
      } catch (e) {}
    }
    return [];
  }

  async function __sgDeleteFromStore(storeName, key) {
    if (key === undefined || key === null) return false;
    var delFns = ["deleteFromStore", "removeFromStore", "deleteOne", "deleteRecord"];
    for (var fi = 0; fi < delFns.length; fi++) {
      var fn = __sgGetFnByName(delFns[fi]);
      if (!fn) continue;
      try { await fn(storeName, key); return true; } catch (e) {}
    }
    var dbVar = __sgGetVarByName("db") || __sgGetVarByName("database");
    if (dbVar && dbVar.objectStoreNames && typeof dbVar.objectStoreNames.contains === "function" && dbVar.objectStoreNames.contains(storeName)) {
      var okDirect = await new Promise(function (resolve) {
        try {
          var tx = dbVar.transaction(storeName, "readwrite");
          var req = tx.objectStore(storeName).delete(key);
          req.onsuccess = function () { resolve(true); };
          req.onerror = function () { resolve(false); };
        } catch (e) { resolve(false); }
      });
      if (okDirect) return true;
    }
    if (window.indexedDB && typeof window.indexedDB.databases === "function") {
      try {
        var dbInfos = await window.indexedDB.databases();
        for (var i = 0; i < dbInfos.length; i++) {
          var info = dbInfos[i];
          if (!info || !info.name) continue;
          var ok = await new Promise(function (resolve) {
            try {
              var req = info.version ? window.indexedDB.open(info.name, info.version) : window.indexedDB.open(info.name);
              req.onupgradeneeded = function (ev) { try { ev.target.transaction.abort(); } catch (e) {} };
              req.onerror = function () { resolve(false); };
              req.onsuccess = function () {
                var d = req.result;
                if (!d.objectStoreNames || !d.objectStoreNames.contains(storeName)) { try { d.close(); } catch (e) {} resolve(false); return; }
                try {
                  var tx = d.transaction(storeName, "readwrite");
                  var dReq = tx.objectStore(storeName).delete(key);
                  dReq.onsuccess = function () { try { d.close(); } catch (e) {} resolve(true); };
                  dReq.onerror = function () { try { d.close(); } catch (e) {} resolve(false); };
                } catch (e) { try { d.close(); } catch (e2) {} resolve(false); }
              };
            } catch (e) { resolve(false); }
          });
          if (ok) return true;
        }
      } catch (e) {}
    }
    return false;
  }

  async function __sgLoadProductSources() {
    window.__sgSyncImageAliases();
    var dbInfo = await __sgReadDbProducts();
    var memArrays = __sgGetProductArrays();
    var memList = [];
    for (var m = 0; m < memArrays.length; m++) {
      if (memArrays[m].length > 0) { memList = memArrays[m]; break; }
    }
    var seedList = __sgGetSeedArray();
    var master = [];
    var idxById = Object.create(null);

    dbInfo.rows.forEach(function (p) {
      if (!p) return;
      var entry = { p: p, source: dbInfo.source, isLive: true };
      var key = p.id != null ? String(p.id) : "";
      if (key) idxById[key] = master.length;
      master.push(entry);
    });

    memList.forEach(function (p) {
      if (!p) return;
      var key = p.id != null ? String(p.id) : "";
      if (key && idxById[key] !== undefined) {
        var existing = master[idxById[key]];
        if (__sgParseTime(p.updatedAt) > __sgParseTime(existing.p.updatedAt)) {
          master[idxById[key]] = { p: p, source: "メモリ(最新)", isLive: true };
        }
        return;
      }
      var entry = { p: p, source: "メモリ", isLive: true };
      if (key) idxById[key] = master.length;
      master.push(entry);
    });

    return { master: master, seedList: seedList };
  }

  function __sgCollectIds(p) {
    if (!p) return [];
    return [p.id, p.code, p.oldId, p.legacyId, p.oldCode]
      .filter(function (v) { return v !== undefined && v !== null && String(v).trim() !== ""; })
      .map(function (v) { return String(v).trim(); });
  }

  function __sgSyncProductToMemory(target, extraIds) {
    if (!target) return;
    var matchIds = __sgCollectIds(target).concat(extraIds || []);
    var matchSet = Object.create(null);
    matchIds.forEach(function (id) { matchSet[String(id)] = true; });
    var latestStock = __sgReadStock(target);
    __sgGetProductArrays().forEach(function (arr) {
      for (var i = 0; i < arr.length; i++) {
        var item = arr[i];
        if (!item) continue;
        var itemIds = __sgCollectIds(item);
        var hit = false;
        for (var j = 0; j < itemIds.length; j++) { if (matchSet[itemIds[j]]) { hit = true; break; } }
        if (hit) {
          if (latestStock !== null) item.stock = latestStock;
          if (target.reserved !== undefined) item.reserved = target.reserved;
          if (target.price !== undefined) item.price = target.price;
          if (target.name) item.name = target.name;
          if (target.updatedAt) item.updatedAt = target.updatedAt;
        }
      }
    });
  }

  function __sgScoreMatch(p, parsed) {
    if (!p) return 0;
    var key = parsed.codeParam || parsed.raw;
    var keyLow = key.toLowerCase();
    var keyNorm = __sgNormalizeCode(key);
    var fields = [p.code, p.id, p.oldId, p.legacyId, p.oldCode];
    for (var j = 0; j < fields.length; j++) { if (fields[j] != null && String(fields[j]).trim() === key) return 1; }
    if (parsed.isUrl && p.boothUrl && String(p.boothUrl).trim() === parsed.raw) return 1;
    for (var j2 = 0; j2 < fields.length; j2++) { if (fields[j2] != null && String(fields[j2]).trim().toLowerCase() === keyLow) return 2; }
    if (keyNorm) {
      for (var j3 = 0; j3 < fields.length; j3++) { if (fields[j3] != null && __sgNormalizeCode(fields[j3]) === keyNorm) return 3; }
    }
    if (parsed.isUrl && p.boothUrl) {
      var m1 = String(parsed.raw).match(/items\/(\d+)/);
      var m2 = String(p.boothUrl).match(/items\/(\d+)/);
      if (m1 && m2 && m1[1] === m2[1]) return 4;
    }
    if (p.name && String(p.name).trim() === parsed.raw) return 4;
    return 0;
  }

  function __sgIsSameProductLoose(a, b) {
    if (!a || !b) return false;
    var aIds = __sgCollectIds(a), bIds = __sgCollectIds(b);
    for (var i = 0; i < aIds.length; i++) { if (bIds.indexOf(aIds[i]) !== -1) return true; }
    var aName = String(a.name || "").trim(), bName = String(b.name || "").trim();
    if (aName && bName && aName === bName) {
      var aPrice = __sgParseNum(a.price), bPrice = __sgParseNum(b.price);
      if (aPrice === null || bPrice === null || aPrice === bPrice) return true;
    }
    return false;
  }

  async function __sgMatchProductBest(sources, parsed) {
    var master = sources.master || [], seedList = sources.seedList || [];
    var cands = [], candIdx = Object.create(null);
    function pushCand(entry, score, extraIds) {
      var key = (entry.p && entry.p.id != null) ? String(entry.p.id) : ("__idx_" + cands.length);
      if (candIdx[key] !== undefined) {
        var cur = cands[candIdx[key]];
        if (score < cur.score) cur.score = score;
        if (extraIds) extraIds.forEach(function (eid) { if (cur.extraIds.indexOf(eid) === -1) cur.extraIds.push(eid); });
        return;
      }
      candIdx[key] = cands.length;
      cands.push({ entry: { p: entry.p, source: entry.source, isLive: entry.isLive }, score: score, extraIds: extraIds ? extraIds.slice() : [] });
    }
    for (var i = 0; i < master.length; i++) { var sc = __sgScoreMatch(master[i].p, parsed); if (sc > 0) pushCand(master[i], sc, __sgCollectIds(master[i].p)); }
    var seedMatches = [];
    for (var s = 0; s < seedList.length; s++) { var ssc = __sgScoreMatch(seedList[s], parsed); if (ssc > 0) seedMatches.push({ p: seedList[s], score: ssc }); }
    for (var sm = 0; sm < seedMatches.length; sm++) {
      var sp = seedMatches[sm].p, sIds = __sgCollectIds(sp);
      for (var mi = 0; mi < master.length; mi++) { if (__sgIsSameProductLoose(sp, master[mi].p)) pushCand(master[mi], Math.max(2, seedMatches[sm].score), sIds); }
    }
    var baseSnap = cands.slice();
    for (var bi = 0; bi < baseSnap.length; bi++) {
      var bp = baseSnap[bi].entry.p, bIds = baseSnap[bi].extraIds;
      for (var mj = 0; mj < master.length; mj++) { if (__sgIsSameProductLoose(bp, master[mj].p)) pushCand(master[mj], 4, bIds); }
    }
    if (cands.length > 0) {
      var getOneFn = __sgGetFnByName("getOneFromStore");
      if (getOneFn) {
        var checkLimit = Math.min(cands.length, 6);
        for (var ci = 0; ci < checkLimit; ci++) {
          var cid = cands[ci].entry.p && cands[ci].entry.p.id;
          if (!cid) continue;
          try {
            var latestOne = await getOneFn("products", cid);
            if (latestOne && typeof latestOne === "object") { cands[ci].entry.p = latestOne; cands[ci].entry.source = "IndexedDB(最新)"; cands[ci].entry.isLive = true; }
          } catch (e) {}
        }
      }
      cands.sort(function (a, b) {
        var sa = __sgReadStock(a.entry.p), sb = __sgReadStock(b.entry.p);
        var aAvail = (sa === null || sa > 0) ? 1 : 0, bAvail = (sb === null || sb > 0) ? 1 : 0;
        if (aAvail !== bAvail) return bAvail - aAvail;
        if (a.score !== b.score) return a.score - b.score;
        var aHasNum = (sa !== null && sa > 0) ? 1 : 0, bHasNum = (sb !== null && sb > 0) ? 1 : 0;
        if (aHasNum !== bHasNum) return bHasNum - aHasNum;
        return __sgParseTime(b.entry.p.updatedAt) - __sgParseTime(a.entry.p.updatedAt);
      });
      var best = cands[0];
      return { p: best.entry.p, source: best.entry.source, isLive: best.entry.isLive, score: best.score, extraIds: best.extraIds };
    }
    if (seedMatches.length > 0) {
      seedMatches.sort(function (a, b) { return a.score - b.score; });
      return { p: seedMatches[0].p, source: "SEED初期値", isLive: false, score: seedMatches[0].score, extraIds: __sgCollectIds(seedMatches[0].p) };
    }
    return null;
  }

  function __sgSafeAttrVal(v) { return String(v || "").replace(/["\\]/g, ""); }

  function __sgFindRegisterDomButton(target, extraIds) {
    function isSafeRegisterEl(el) {
      if (!el) return false;
      if (el.closest("#inventory-view, #view-inventory, #tab-inventory, [id*='inventory' i], [id*='modal' i], [id*='Modal'], .modal, .modal-content")) return false;
      var txt = (el.textContent || "").trim();
      var action = (el.getAttribute("data-action") || "").toLowerCase();
      if (action === "edit" || action === "delete" || txt === "編集" || txt === "削除") return false;
      return true;
    }
    var ids = [];
    __sgCollectIds(target).concat(extraIds || []).forEach(function (v) { if (v && ids.indexOf(v) === -1) ids.push(v); });
    var attrs = ["data-product-id", "data-id", "data-code", "data-sku", "data-item-id"];
    for (var i = 0; i < ids.length; i++) {
      var safe = __sgSafeAttrVal(ids[i]);
      if (!safe) continue;
      var matches = document.querySelectorAll(attrs.map(function (a) { return "[" + a + '="' + safe + '"]'; }).join(", "));
      for (var m = 0; m < matches.length; m++) { if (isSafeRegisterEl(matches[m])) return matches[m]; }
    }
    var onclickEls = document.querySelectorAll("[onclick]");
    for (var k = 0; k < onclickEls.length; k++) {
      var oc = onclickEls[k].getAttribute("onclick") || "";
      if (!/cart|add|select|pos|item/i.test(oc) || !isSafeRegisterEl(onclickEls[k])) continue;
      for (var ii = 0; ii < ids.length; ii++) { if (ids[ii] && oc.indexOf(String(ids[ii])) !== -1) return onclickEls[k]; }
    }
    var targetName = String(target.name || "").trim();
    if (targetName) {
      var regRoots = document.querySelectorAll("#register-view, #view-register, #tab-register, #pos-view, #pos-grid, #product-grid, #register-grid, .register-grid, .pos-grid, main");
      for (var r = 0; r < regRoots.length; r++) {
        var cards = regRoots[r].querySelectorAll(".product-card, .item-card, .reg-item, .pos-item, .card, button");
        for (var c = 0; c < cards.length; c++) { if (isSafeRegisterEl(cards[c]) && (cards[c].textContent || "").indexOf(targetName) !== -1) return cards[c]; }
      }
    }
    return null;
  }

  function __sgGetCartArray() {
    var candidates = [
      __sgGetVarByName("cart"),
      __sgGetVarByName("cartItems"),
      (typeof state !== "undefined" && state ? state.cart : undefined),
      (window.state ? window.state.cart : undefined)
    ];
    for (var i = 0; i < candidates.length; i++) { if (Array.isArray(candidates[i])) return candidates[i]; }
    return null;
  }

  function __sgCountCartQty(cartArr) {
    if (!Array.isArray(cartArr)) return 0;
    return cartArr.reduce(function (sum, item) {
      if (!item) return sum;
      var q = Number(item.qty != null ? item.qty : (item.quantity != null ? item.quantity : (item.count != null ? item.count : 1)));
      return sum + (isNaN(q) ? 1 : q);
    }, 0);
  }

  function __sgCallByParamHint(fn, target) {
    var src = "";
    try { src = Function.prototype.toString.call(fn); } catch (e) {}
    var m = src.match(/\(([^)]*)\)/);
    var firstParam = m && m[1] ? m[1].split(",")[0].trim() : "";
    if (/id|code|key/i.test(firstParam)) return fn(target.id);
    return fn(target);
  }

  async function __sgSaveProductToDb(target) {
    try {
      if (target) target.updatedAt = new Date().toISOString();
      var saveCandidates = [];
      if (SG_CFG.saveFn && !/^saveProduct$/i.test(SG_CFG.saveFn)) saveCandidates.push(SG_CFG.saveFn);
      ["putToStore", "saveToStore", "putOne", "updateProductInStore"].forEach(function (n) { if (saveCandidates.indexOf(n) === -1) saveCandidates.push(n); });
      for (var i = 0; i < saveCandidates.length; i++) {
        var saveFn = __sgGetFnByName(saveCandidates[i]);
        if (!saveFn) continue;
        try { await saveFn("products", target); return true; } catch (e) { try { await saveFn(target); return true; } catch (e2) {} }
      }
      var dbVar = __sgGetVarByName("db") || __sgGetVarByName("database");
      if (dbVar && dbVar.objectStoreNames && typeof dbVar.objectStoreNames.contains === "function" && dbVar.objectStoreNames.contains("products")) {
        return await new Promise(function (resolve) {
          try {
            var tx = dbVar.transaction("products", "readwrite");
            var req = tx.objectStore("products").put(target);
            req.onsuccess = function () { resolve(true); };
            req.onerror = function () { resolve(false); };
          } catch (e3) { resolve(false); }
        });
      }
      if (window.indexedDB && typeof window.indexedDB.databases === "function") {
        var dbInfos = await window.indexedDB.databases();
        for (var di = 0; di < dbInfos.length; di++) {
          var info = dbInfos[di];
          if (!info || !info.name) continue;
          var savedOk = await new Promise(function (resolve) {
            try {
              var req = info.version ? window.indexedDB.open(info.name, info.version) : window.indexedDB.open(info.name);
              req.onupgradeneeded = function (ev) { try { ev.target.transaction.abort(); } catch (e) {} };
              req.onerror = function () { resolve(false); };
              req.onsuccess = function () {
                var d = req.result;
                if (!d.objectStoreNames || !d.objectStoreNames.contains("products")) { try { d.close(); } catch (e) {} resolve(false); return; }
                try {
                  var tx = d.transaction("products", "readwrite");
                  var pReq = tx.objectStore("products").put(target);
                  pReq.onsuccess = function () { try { d.close(); } catch (e) {} resolve(true); };
                  pReq.onerror = function () { try { d.close(); } catch (e) {} resolve(false); };
                } catch (e) { try { d.close(); } catch (e2) {} resolve(false); }
              };
            } catch (e) { resolve(false); }
          });
          if (savedOk) return true;
        }
      }
    } catch (e) {}
    return false;
  }

  function __sgRefreshPosScreens() {
    var fns = [];
    if (SG_CFG.renderFn) fns.push(SG_CFG.renderFn);
    ["loadProducts", "renderProducts", "renderRegister", "renderInventory", "renderCart", "updateCartUI", "updateCart", "updateTotals", "refreshUI", "renderSales", "renderHistory", "renderEvents", "updateSummary", "renderDashboard"].forEach(function (n) {
      if (fns.indexOf(n) === -1) fns.push(n);
    });
    fns.forEach(function (n) { var fn = __sgGetFnByName(n); if (fn) { try { fn(); } catch (e) {} } });
    setTimeout(function () {
      try { if (typeof window.__sgApplyGuestFilter === "function") window.__sgApplyGuestFilter(); } catch (e) {}
      try { if (typeof window.__sgRefreshEventPill === "function") window.__sgRefreshEventPill(); } catch (e) {}
    }, 160);
  }

  /* ---- 共通：ID解析・シリーズ・キャラ番号ヘルパー ---- */
  var __SG_SERIES_META = {
    V: { order: 1, label: "ケモV", longLabel: "ケモVキーホルダー" },
    B: { order: 2, label: "ブラりん", longLabel: "ケモブラりん" },
    K: { order: 3, label: "缶バッジ", longLabel: "ケモカン（缶バッジ）" },
    I: { order: 4, label: "イモン", longLabel: "おもしろイモン" },
    G: { order: 5, label: "ガオガオ", longLabel: "ガオガオコレクション" },
    OTHER: { order: 9, label: "その他", longLabel: "パーツ・その他" }
  };

  function __sgNormMini(s) {
    return String(s || "").normalize("NFKC")
      .replace(/來/g, "来").replace(/冶/g, "治").replace(/㐂/g, "壱").replace(/混/g, "焜").replace(/嶋/g, "島").replace(/髙/g, "高")
      .replace(/[\u3041-\u3096]/g, function (ch) { return String.fromCharCode(ch.charCodeAt(0) + 0x60); })
      .replace(/[\s・･._\-‐−「」『』()\[\]【】/／,、。]/g, "").toUpperCase();
  }

  function __sgParseProductSortMeta(p, fallbackText) {
    var codeRaw = String((p && (p.code || p.id)) || "").trim();
    var nameRaw = String((p && p.name) || fallbackText || "").trim();
    var catRaw = String((p && (p.parentCategory || p.category || p.series)) || "").trim();
    var series = "OTHER", num = 99999, variant = 0;
    var mCode = codeRaw.match(/^([VBKIG])[\s_\-]?(\d+)(?:[_\-](\d+))?/i);
    if (mCode) {
      series = mCode[1].toUpperCase(); num = Number(mCode[2]); variant = mCode[3] ? Number(mCode[3]) : 0;
    } else {
      var mAnyNum = codeRaw.match(/(\d+)(?:[_\-](\d+))?/);
      if (mAnyNum) { num = Number(mAnyNum[1]); variant = mAnyNum[2] ? Number(mAnyNum[2]) : 0; }
      var normComb = __sgNormMini(nameRaw + " " + catRaw);
      if (/ケモブラ|ブラリン|ブラギン/.test(normComb)) series = "B";
      else if (/オモシロイモン|イモンコレ/.test(normComb)) series = "I";
      else if (/ガオガオ/.test(normComb)) series = "G";
      else if (/ケモカン|ケモ缶|缶バッジ|缶バッチ/.test(normComb)) series = "K";
      else if (/ケモV|ケモブイ|キーホルダー|アクキー/.test(normComb)) series = "V";
    }
    var charaNum = (mCode && !isNaN(num)) ? num : 99999;
    if (charaNum === 99999 && Array.isArray(SG_CFG.charaLookup) && nameRaw) {
      var nName = __sgNormMini(nameRaw).replace(/オモシロイモンコレクション|ガオガオアイコンシリーズ|ガオガオコレクション|ケモVキーホルダー|ケモブラリン|ケモカン/g, "");
      for (var i = 0; i < SG_CFG.charaLookup.length; i++) {
        var entry = SG_CFG.charaLookup[i];
        if (entry && entry.k && nName.indexOf(entry.k) !== -1) { charaNum = Number(entry.n); break; }
      }
    }
    var leadNum = num;
    var mLead = nameRaw.match(/^\s*#?(\d{1,4})(?=[\s・._\-　])/);
    if (!mCode && mLead) leadNum = Number(mLead[1]);
    var meta = __SG_SERIES_META[series] || __SG_SERIES_META.OTHER;
    return { code: codeRaw, series: series, seriesOrder: meta.order, seriesLabel: meta.longLabel, leadNum: isNaN(leadNum) ? 99999 : leadNum, charaNum: isNaN(charaNum) ? 99999 : charaNum, variant: isNaN(variant) ? 0 : variant, name: nameRaw };
  }

  /* ---- ストレージキー ---- */
  var __SG_MEMBER_KEY = "sg_member_mode_v2";
  var __SG_STOCK_BACKUP_KEY = "sg_stock_backup_v1";
  var __SG_CASH_FLOAT_KEY = "sg_cash_float_v1";
  var __SG_UNDO_LOG_KEY = "sg_undo_log_v1";
  var __SG_EVENT_SESS_KEY = "sg_event_sessions_v1";
  var __SG_MERGED_SALES_KEY = "sg_merged_sales_v1";

  window.__sgMutating = false;
  function __sgWithDomGuard(fn) {
    var prev = window.__sgMutating;
    window.__sgMutating = true;
    try { return fn(); } finally { window.__sgMutating = prev; }
  }

  function __sgIsOwnEl(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.id && /^sg-/.test(el.id)) return true;
    if (el.hasAttribute && (
      el.hasAttribute("data-sg-guest-btn") ||
      el.hasAttribute("data-sg-undo-btn") ||
      el.hasAttribute("data-sg-ev-status-bar") ||
      el.hasAttribute("data-sg-deposit-clear") ||
      el.hasAttribute("data-sg-inv-toolbar") ||
      el.hasAttribute("data-sg-inv-stepper")
    )) return true;
    if (el.closest && el.closest("#sg-ver-badge, #sg-event-pill, #sg-guest-banner, #sg-util-modal, #sg-export-modal, #sg-cash-modal, #sg-event-modal, #sg-undo-confirm-modal, #sg-mini-toast-wrap, [data-sg-inv-toolbar], [data-sg-inv-stepper], [data-sg-ev-status-bar]")) {
      return true;
    }
    return false;
  }

  function __sgSetTextIfDiff(el, txt) { if (el && el.textContent !== txt) el.textContent = txt; }
  function __sgSetAttrIfDiff(el, attr, val) {
    if (!el) return;
    if (val === null || val === undefined) { if (el.hasAttribute(attr)) el.removeAttribute(attr); }
    else { var s = String(val); if (el.getAttribute(attr) !== s) el.setAttribute(attr, s); }
  }

  /* ---- 別端末から取り込んだ売上レコードの管理 ---- */
  function __sgLoadMergedSales() {
    try {
      var raw = localStorage.getItem(__SG_MERGED_SALES_KEY);
      if (!raw) return [];
      var arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }
  function __sgSaveMergedSales(arr) {
    try { localStorage.setItem(__SG_MERGED_SALES_KEY, JSON.stringify(arr)); } catch (e) {}
  }

  /* ---- シンプル版「サフガル工房メンバー」モード ---- */
  function __sgLoadGuestState() {
    try {
      var raw = localStorage.getItem(__SG_MEMBER_KEY);
      if (raw) {
        var obj = JSON.parse(raw);
        if (obj && typeof obj === "object") {
          return { active: Boolean(obj.active), snapshotIds: Array.isArray(obj.snapshotIds) ? obj.snapshotIds.map(String) : [], snapshotAt: obj.snapshotAt || "" };
        }
      }
      var oldRaw = localStorage.getItem("sg_guest_mode_v1");
      if (oldRaw) {
        var oldObj = JSON.parse(oldRaw);
        if (oldObj && Array.isArray(oldObj.snapshotIds) && oldObj.snapshotIds.length > 0) {
          return { active: false, snapshotIds: oldObj.snapshotIds.map(String), snapshotAt: oldObj.snapshotAt || "" };
        }
      }
    } catch (e) {}
    return { active: false, snapshotIds: [], snapshotAt: "" };
  }
  function __sgSaveGuestState(st) { try { localStorage.setItem(__SG_MEMBER_KEY, JSON.stringify(st)); } catch (e) {} }
  function __sgBuildSeedIdSet() {
    var set = Object.create(null);
    __sgGetSeedArray().forEach(function (p) { __sgCollectIds(p).forEach(function (id) { set[id] = true; }); });
    return set;
  }
  function __sgBuildDefaultIdSet(guestState, seedIdSet) {
    var set = Object.create(null);
    var sSet = seedIdSet || __sgBuildSeedIdSet();
    Object.keys(sSet).forEach(function (k) { set[k] = true; });
    if (guestState && Array.isArray(guestState.snapshotIds)) {
      guestState.snapshotIds.forEach(function (id) { var s = String(id || "").trim(); if (s) set[s] = true; });
    }
    return set;
  }
  function __sgIsProductHiddenByGuest(p, guestState, seedIdSet) {
    if (!guestState || !guestState.active || !p) return false;
    var defaultSet = __sgBuildDefaultIdSet(guestState, seedIdSet);
    var ids = __sgCollectIds(p);
    for (var i = 0; i < ids.length; i++) { if (defaultSet[ids[i]]) return true; }
    return false;
  }
  function __sgIsDefaultCatalogProduct(p, guestState, seedIdSet) {
    if (!p) return false;
    var defaultSet = __sgBuildDefaultIdSet(guestState, seedIdSet);
    var ids = __sgCollectIds(p);
    for (var i = 0; i < ids.length; i++) { if (defaultSet[ids[i]]) return true; }
    var nm = __sgNormMini(p.name || "");
    if (nm && (nm.indexOf("シロベア") !== -1 || nm.indexOf("白ベア") !== -1)) return true;
    return false;
  }
  async function __sgCaptureAllExistingIds() {
    var src = await __sgLoadProductSources();
    var set = Object.create(null), out = [];
    function add(id) { var s = String(id || "").trim(); if (!s || set[s]) return; set[s] = true; out.push(s); }
    src.master.forEach(function (entry) { __sgCollectIds(entry.p).forEach(add); });
    src.seedList.forEach(function (p) { __sgCollectIds(p).forEach(add); });
    return out;
  }
  async function __sgToggleGuestMode(forceState) {
    var st = __sgLoadGuestState();
    var nextActive = typeof forceState === "boolean" ? forceState : !st.active;
    if (nextActive) {
      if (st.snapshotIds.length === 0) { st.snapshotIds = await __sgCaptureAllExistingIds(); st.snapshotAt = new Date().toLocaleString("ja-JP"); }
      st.active = true; __sgSaveGuestState(st);
      __sgMiniToast("サフガル工房メンバーON：新規追加商品のみ表示します", "indigo");
    } else {
      st.active = false; __sgSaveGuestState(st);
      __sgMiniToast("通常表示に戻しました（さふがる工房の商品を表示）", "info");
    }
    await window.__sgApplyGuestFilter();
    __sgSyncGuestButtonsAndBanner();
  }
  async function __sgRefreshGuestSnapshot() {
    var st = __sgLoadGuestState();
    st.snapshotIds = await __sgCaptureAllExistingIds();
    st.snapshotAt = new Date().toLocaleString("ja-JP");
    st.active = true; __sgSaveGuestState(st);
    await window.__sgApplyGuestFilter();
    __sgSyncGuestButtonsAndBanner();
    __sgMiniToast("今の全 " + st.snapshotIds.length + " IDを非表示基準に更新しました", "indigo");
  }

  var __sgGuestApplying = false;
  window.__sgApplyGuestFilter = async function () {
    if (SG_CFG.enableGuestMode === false || __sgGuestApplying) return;
    __sgGuestApplying = true;
    try {
      var st = __sgLoadGuestState();
      var roots = document.querySelectorAll("#register-view, #view-register, #tab-register, #pos-view, #inventory-view, #view-inventory, #tab-inventory, #products-view, #view-products, #tab-products, #admin-view, #view-admin, #catalog-view, #product-grid, #register-grid, #inventory-list, #products-list, #admin-list, #pos-grid, .register-grid, .product-grid, .inventory-list, .products-list, main");
      var cardSelector = "[data-product-id], [data-id], [data-code], [data-sku], [data-item-id], .product-card, .item-card, .reg-item, .pos-item, .inventory-item, .inventory-row, .product-row, .admin-item, .admin-row, tr, li";
      var seedSet = __sgBuildSeedIdSet();
      var defaultSet = __sgBuildDefaultIdSet(st, seedSet);
      var src = await __sgLoadProductSources();
      var hiddenIds = Object.create(null), visibleIds = Object.create(null), hiddenNames = Object.create(null), visibleNames = Object.create(null);
      src.master.forEach(function (entry) {
        var p = entry.p; if (!p) return;
        var nm = String(p.name || "").trim(), ids = __sgCollectIds(p);
        var isDefault = __sgIsDefaultCatalogProduct(p, st, seedSet);
        var isHidden = st.active ? isDefault : !isDefault;
        if (isHidden) { ids.forEach(function (id) { hiddenIds[id] = true; }); if (nm) hiddenNames[nm] = true; }
        else { ids.forEach(function (id) { visibleIds[id] = true; }); if (nm) visibleNames[nm] = true; }
      });
      src.seedList.forEach(function (p) {
        if (!p) return;
        var nm = String(p.name || "").trim();
        if (st.active) {
          __sgCollectIds(p).forEach(function (id) { if (!visibleIds[id]) hiddenIds[id] = true; });
          if (nm && !visibleNames[nm]) hiddenNames[nm] = true;
        } else {
          __sgCollectIds(p).forEach(function (id) { visibleIds[id] = true; });
          if (nm) visibleNames[nm] = true;
        }
      });
      var hiddenNameList = Object.keys(hiddenNames).filter(function (nm) { return nm.length >= 2 && !visibleNames[nm]; }).sort(function (a, b) { return b.length - a.length; });
      function isProtectedEl(el) {
        if (!el || el === document.body || el === document.documentElement) return true;
        var tag = el.tagName ? el.tagName.toUpperCase() : "";
        if (tag === "MAIN" || tag === "SECTION" || tag === "HEADER" || tag === "NAV" || tag === "FORM" || tag === "TABLE" || tag === "TBODY" || tag === "THEAD") return true;
        if (el.closest("#sg-util-modal, #sg-export-modal, #sg-cash-modal, #sg-event-modal, #sg-undo-confirm-modal, #sg-ver-badge, [data-sg-inv-toolbar], [data-sg-ev-status-bar], #cart, #cart-list, #cart-panel, .cart-panel, .cart-items, [id*='cart' i], [id*='modal' i], [id*='Modal'], .modal")) return true;
        return false;
      }
      function hasMultipleCardsInside(el) {
        return el.querySelectorAll("[data-product-id], [data-id], [data-code], .product-card, .item-card, .inventory-row, .product-row").length >= 2;
      }
      function getElIds(el) {
        var out = [];
        ["data-product-id", "data-id", "data-code", "data-sku", "data-item-id"].forEach(function (attr) { var v = el.getAttribute(attr); if (v) out.push(String(v).trim()); });
        var oc = el.getAttribute("onclick") || "";
        if (oc && /add|cart|edit|select|item|prod/i.test(oc)) { var ms = oc.match(/["']([^"']{1,40})["']/g); if (ms) ms.forEach(function (q) { out.push(q.slice(1, -1).trim()); }); }
        return out;
      }
      __sgWithDomGuard(function () {
        var seenSet = [];
        for (var r = 0; r < roots.length; r++) {
          var nodes = roots[r].querySelectorAll(cardSelector);
          for (var ni = 0; ni < nodes.length; ni++) {
            var el = nodes[ni];
            if (seenSet.indexOf(el) !== -1) continue;
            seenSet.push(el);
            if (isProtectedEl(el) || (el.tagName === "TR" && el.querySelector("th")) || hasMultipleCardsInside(el)) continue;
            var matchedHidden = false, elIds = getElIds(el);
            if (elIds.length > 0) {
              var anyVisible = false, anyHidden = false;
              for (var ei = 0; ei < elIds.length; ei++) {
                if (visibleIds[elIds[ei]]) { anyVisible = true; break; }
                if (hiddenIds[elIds[ei]]) anyHidden = true;
              }
              if (st.active) matchedHidden = !anyVisible && (anyHidden || Boolean(defaultSet[elIds[0]]));
              else matchedHidden = !anyVisible && anyHidden;
            } else {
              var txt = (el.textContent || "").trim();
              if (txt && txt.length <= 280) {
                var normTxt = __sgNormMini(txt);
                var isVisNamed = false, vKeys = Object.keys(visibleNames);
                for (var vi = 0; vi < vKeys.length; vi++) { if (vKeys[vi] && txt.indexOf(vKeys[vi]) !== -1) { isVisNamed = true; break; } }
                if (!isVisNamed) {
                  for (var hi = 0; hi < hiddenNameList.length; hi++) { if (txt.indexOf(hiddenNameList[hi]) !== -1) { matchedHidden = true; break; } }
                }
                if (!matchedHidden && st.active && (normTxt.indexOf("シロベア") !== -1 || normTxt.indexOf("白ベア") !== -1)) {
                  matchedHidden = true;
                }
              }
            }
            var cardToHide = el.closest(".product-card, .item-card, .reg-item, .pos-item, .inventory-item, .inventory-row, .product-row, .admin-item, .admin-row, tr, li") || el;
            var targetEl = (!isProtectedEl(cardToHide) && !hasMultipleCardsInside(cardToHide)) ? cardToHide : el;
            if (matchedHidden) {
              __sgSetAttrIfDiff(targetEl, "data-sg-guest-hidden", "1");
            } else if (st.active === false) {
              __sgSetAttrIfDiff(targetEl, "data-sg-guest-hidden", null);
            } else {
              __sgSetAttrIfDiff(targetEl, "data-sg-guest-hidden", null);
            }
          }
        }
      });
      __sgSyncGuestButtonsAndBanner();
    } finally { __sgGuestApplying = false; }
  };

  function __sgSyncGuestButtonsAndBanner() {
    if (SG_CFG.enableGuestMode === false) return;
    var st = __sgLoadGuestState();
    __sgWithDomGuard(function () {
      var btns = document.querySelectorAll("[data-sg-guest-btn='1']");
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        __sgSetTextIfDiff(b, st.active ? "サフガル工房メンバー: ON" : "サフガル工房メンバー");
        var bg = st.active ? "rgb(79, 70, 229)" : "rgb(255, 255, 255)";
        var col = st.active ? "rgb(255, 255, 255)" : "rgb(51, 65, 85)";
        var bd = st.active ? "rgb(67, 56, 202)" : "rgb(203, 213, 225)";
        if (b.style.backgroundColor !== bg) b.style.backgroundColor = bg;
        if (b.style.color !== col) b.style.color = col;
        if (b.style.borderColor !== bd) b.style.borderColor = bd;
      }
      var modalBtn = document.getElementById("sg-util-guest-toggle");
      var modalMeta = document.getElementById("sg-util-guest-meta");
      if (modalBtn) {
        __sgSetTextIfDiff(modalBtn, st.active ? "ON（タップでさふがる工房表示に戻す）" : "OFF（タップで新規追加商品のみ表示）");
        modalBtn.style.background = st.active ? "#4f46e5" : "#e2e8f0";
        modalBtn.style.color = st.active ? "#ffffff" : "#0f172a";
      }
      if (modalMeta) {
        __sgSetTextIfDiff(modalMeta, st.active ? ("デフォルト商品（基準 " + st.snapshotIds.length + " ID）を非表示にし、新規追加商品のみ表示中") : "OFFモード（さふがる工房のデフォルト商品を表示中）");
      }
      // ★ 下部に重なって出ていた「解除」バナーは不要なため、残っていれば削除する
      var banner = document.getElementById("sg-guest-banner");
      if (banner && banner.parentNode) banner.parentNode.removeChild(banner);
    });
  }

  /* ---- レジ画面：「サフガル工房メンバー」＋「↩ 1つ前の会計を取り消し」＋「イベント状態バー」 ---- */
  function __sgInjectGuestButtonNextToSoldOut() {
    __sgWithDomGuard(function () {
      var candidates = document.querySelectorAll("label, button, span, div");
      for (var i = 0; i < candidates.length; i++) {
        var el = candidates[i];
        if (__sgIsOwnEl(el) || el.children.length > 2) continue;
        var txt = (el.textContent || "").replace(/\s+/g, "");
        if (!/^(?:売り切れ|売切|在庫切れ)(?:を|は)?隠す$/.test(txt)) continue;

        var anchor = el.closest("label, button") || el;
        var parent = anchor.parentElement;
        if (!parent) continue;

        var lastInserted = anchor;

        if (SG_CFG.enableGuestMode !== false && !parent.querySelector("[data-sg-guest-btn='1']")) {
          var btn = document.createElement("button");
          btn.type = "button";
          btn.setAttribute("data-sg-guest-btn", "1");
          btn.style.cssText = "margin-left:6px;padding:5px 10px;border-radius:999px;border:1px solid #cbd5e1;background:#ffffff;color:#334155;font:700 11px/1.2 system-ui,-apple-system,sans-serif;cursor:pointer;white-space:nowrap;flex-shrink:0;touch-action:manipulation;vertical-align:middle;";
          btn.textContent = "サフガル工房メンバー";
          btn.addEventListener("click", function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            __sgToggleGuestMode();
          });
          if (lastInserted.nextSibling) parent.insertBefore(btn, lastInserted.nextSibling);
          else parent.appendChild(btn);
          lastInserted = btn;
        } else if (parent.querySelector("[data-sg-guest-btn='1']")) {
          lastInserted = parent.querySelector("[data-sg-guest-btn='1']");
        }

        // ★ v3.9 新規：「サフガル工房メンバー」のすぐ横に「↩ 1つ前の会計を取り消し」ボタンを配置
        if (SG_CFG.enableUndoSale !== false && !parent.querySelector("[data-sg-undo-btn='1']")) {
          var undoBtn = document.createElement("button");
          undoBtn.type = "button";
          undoBtn.setAttribute("data-sg-undo-btn", "1");
          undoBtn.style.cssText = "margin-left:6px;padding:5px 10px;border-radius:999px;border:1px solid #fda4af;background:#fff1f2;color:#be123c;font:800 11px/1.2 system-ui,-apple-system,sans-serif;cursor:pointer;white-space:nowrap;flex-shrink:0;touch-action:manipulation;vertical-align:middle;";
          undoBtn.textContent = "↩ 1つ前の会計を取り消し";
          undoBtn.addEventListener("click", function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            window.__sgOpenQuickUndoModal();
          });
          if (lastInserted.nextSibling) parent.insertBefore(undoBtn, lastInserted.nextSibling);
          else parent.appendChild(undoBtn);
        }

        // ★ v3.9 新規：レジ操作中に今イベントが開催中かどうか一目でわかるステータスバーをその行の上へ配置
        if (SG_CFG.enableEventBoard !== false && parent.parentElement && !parent.parentElement.querySelector("[data-sg-ev-status-bar='1']")) {
          var bar = document.createElement("div");
          bar.setAttribute("data-sg-ev-status-bar", "1");
          bar.style.cssText = "margin:4px 0 6px;padding:7px 11px;border-radius:12px;border:1px solid #cbd5e1;background:#f8fafc;color:#334155;display:flex;align-items:center;justify-content:space-between;gap:8px;font:700 11px/1.25 system-ui,-apple-system,sans-serif;cursor:pointer;touch-action:manipulation;";
          bar.innerHTML = '<span data-sg-ev-bar-text="1" style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">📅 イベント未開始（タップして開始）</span><span data-sg-ev-bar-btn="1" style="padding:4px 9px;border-radius:999px;background:#0284c7;color:#fff;font-size:10px;font-weight:800;white-space:nowrap;flex-shrink:0;">開始する</span>';
          bar.addEventListener("click", function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            window.__sgOpenEventBoardModal("now");
          });
          parent.parentElement.insertBefore(bar, parent);
        }
      }
    });
    __sgSyncGuestButtonsAndBanner();
  }

  /* ---- レジ直結「1つ前の会計を取り消し」確認モーダル ---- */
  window.__sgOpenQuickUndoModal = async function () {
    var existing = document.getElementById("sg-undo-confirm-modal");
    if (existing) existing.parentNode.removeChild(existing);

    var modal = document.createElement("div");
    modal.id = "sg-undo-confirm-modal";
    modal.style.cssText = "position:fixed;inset:0;z-index:9720;background:rgba(15,23,42,0.68);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box;";
    modal.innerHTML =
      '<div style="background:#fff;color:#0f172a;border-radius:20px;width:min(92vw,390px);padding:16px;box-shadow:0 20px 45px rgba(0,0,0,0.3);font-family:system-ui,-apple-system,sans-serif;display:flex;flex-direction:column;gap:12px;">' +
      '  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;border-bottom:1px solid #fecdd3;padding-bottom:8px;">' +
      '    <strong style="font-size:15px;color:#9f1239;">↩ 1つ前の会計を取り消し</strong>' +
      '    <button type="button" id="sg-qu-close" style="background:#f1f5f9;color:#334155;border:none;border-radius:9px;padding:5px 10px;font-size:12px;font-weight:700;cursor:pointer;">閉じる</button>' +
      '  </div>' +
      '  <div id="sg-qu-body" style="font-size:12px;color:#334155;line-height:1.5;text-align:center;padding:10px 0;">直前の会計を確認中…</div>' +
      '  <div style="display:flex;gap:8px;">' +
      '    <button type="button" id="sg-qu-cancel" style="flex:1;padding:11px;border:none;border-radius:12px;background:#e2e8f0;color:#0f172a;font-size:13px;font-weight:800;cursor:pointer;">やめる</button>' +
      '    <button type="button" id="sg-qu-ok" disabled style="flex:1;padding:11px;border:none;border-radius:12px;background:#e11d48;color:#fff;font-size:13px;font-weight:800;cursor:pointer;opacity:0.5;">取り消す</button>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(modal);

    function close() { if (modal.parentNode) modal.parentNode.removeChild(modal); }
    document.getElementById("sg-qu-close").addEventListener("click", close);
    document.getElementById("sg-qu-cancel").addEventListener("click", close);
    modal.addEventListener("click", function (ev) { if (ev.target === modal) close(); });

    var latest = await __sgFindLatestSale();
    var body = document.getElementById("sg-qu-body");
    var okBtn = document.getElementById("sg-qu-ok");

    if (!latest || !latest.sale) {
      body.textContent = "現在、取り消せる直前の会計データがありません。";
      return;
    }

    var s = latest.sale;
    var items = __sgExtractSaleItems(s);
    var total = __sgCalcSaleTotal(s);
    var dt = __sgFormatSaleDate(s.createdAt || s.date || s.timestamp || s.soldAt || s.time);
    var desc = items.map(function (it) { return it.name + "×" + it.qty; }).join(" / ");
    body.style.textAlign = "left";
    body.innerHTML =
      '<div style="background:#fff1f2;border:1px solid #fecdd3;border-radius:12px;padding:11px;">' +
      '  <div style="font-size:11px;color:#9f1239;">' + __sgEscapeHtml(dt || "直前の会計") + '</div>' +
      '  <div style="font-size:22px;font-weight:900;color:#be123c;font-family:monospace;margin:3px 0;">¥' + total.toLocaleString() + '</div>' +
      '  <div style="font-size:12px;color:#881337;font-weight:700;">' + __sgEscapeHtml(desc || "会計明細") + '</div>' +
      '</div>' +
      '<div style="font-size:11px;color:#64748b;margin-top:8px;">この会計を削除し、売れた点数分の在庫を元に戻します。よろしいですか？</div>';
    okBtn.disabled = false;
    okBtn.style.opacity = "1";
    okBtn.addEventListener("click", async function () {
      okBtn.disabled = true;
      okBtn.textContent = "処理中…";
      await __sgUndoLatestSale();
      close();
    });
  };

  /* ---- 預かり金ボタン加算式 ---- */
  function __sgFindDepositInput(btn) {
    var cur = btn.parentElement;
    for (var depth = 0; depth < 5 && cur && cur !== document.body; depth++) {
      var inputs = cur.querySelectorAll("input");
      for (var i = 0; i < inputs.length; i++) {
        var inp = inputs[i];
        if (inp.type === "hidden" || inp.type === "checkbox" || inp.type === "radio" || inp.type === "file" || inp.type === "search") continue;
        var sig = [inp.id, inp.name, inp.placeholder, inp.getAttribute("aria-label")].filter(Boolean).join(" ");
        var lblTxt = "";
        if (inp.id) { var lb = document.querySelector('label[for="' + __sgSafeAttrVal(inp.id) + '"]'); if (lb) lblTxt = lb.textContent || ""; }
        var pTxt = inp.parentElement ? (inp.parentElement.textContent || "").slice(0, 40) : "";
        if (/deposit|received|cash|paid|tender|azukari|預|お預|支払/i.test(sig + " " + lblTxt + " " + pTxt)) return inp;
      }
      cur = cur.parentElement;
    }
    var globals = document.querySelectorAll("#deposit-input, #cash-received, #received-amount, #paid-amount, #payment-received, #checkout-received, #deposit, input[name*='deposit' i], input[name*='received' i], input[name*='cash' i], input[placeholder*='預'], input[aria-label*='預']");
    for (var g = 0; g < globals.length; g++) { if (globals[g].offsetParent !== null) return globals[g]; }
    return globals.length > 0 ? globals[0] : null;
  }

  function __sgParseDepositBtnAmount(btn) {
    if (!btn) return 0;
    if (btn.closest("#product-grid, #register-grid, .product-grid, .product-card, .item-card, .pos-item, #inventory-view, #view-inventory, #tab-inventory, #sales-view, #history-view, #events-view, #sg-util-modal, #sg-export-modal, #sg-cash-modal, #sg-event-modal, #sg-undo-confirm-modal")) return 0;
    var rawAttr = btn.getAttribute("data-amount") || btn.getAttribute("data-deposit") || btn.getAttribute("data-value") || btn.getAttribute("data-add");
    var txt = (btn.textContent || "").replace(/\s+/g, "").replace(/[＋+¥￥,、]/g, "");
    var mText = txt.match(/^(10000|5000|1000|500|100)(?:円)?$/) || txt.match(/^(1|5|10)万(?:円)?$/) || txt.match(/^(1|5)千(?:円)?$/);
    var amt = 0;
    if (mText) {
      if (txt.indexOf("万") !== -1) amt = Number(mText[1]) * 10000;
      else if (txt.indexOf("千") !== -1) amt = Number(mText[1]) * 1000;
      else amt = Number(mText[1]);
    } else if (rawAttr && /^(10000|5000|1000|500|100)$/.test(String(rawAttr).trim())) amt = Number(String(rawAttr).trim());
    if (!amt) return 0;
    var inp = __sgFindDepositInput(btn);
    if (!inp) return 0;
    var oc = btn.getAttribute("onclick") || "";
    var p1 = btn.parentElement ? (btn.parentElement.textContent || "") : "";
    var p2 = (btn.parentElement && btn.parentElement.parentElement) ? (btn.parentElement.parentElement.textContent || "") : "";
    var looksDeposit = btn.hasAttribute("data-deposit") || /deposit|received|cash|paid|tender|azukari|預|お預|釣|会計|清算|支払/i.test(oc + " " + btn.id + " " + btn.className + " " + p1.slice(0, 80) + " " + p2.slice(0, 120));
    return looksDeposit ? amt : 0;
  }

  function __sgSetDepositInputValue(inp, nextVal) {
    if (!inp) return;
    var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
    if (setter && typeof setter.set === "function") setter.set.call(inp, String(nextVal));
    else inp.value = String(nextVal);
    try { inp.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) {}
    try { inp.dispatchEvent(new Event("change", { bubbles: true })); } catch (e) {}
  }

  function __sgDecorateDepositButtons() {
    if (SG_CFG.enableAdditiveDeposit === false) return;
    var btns = document.querySelectorAll("button, [role='button']");
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      if (b.getAttribute("data-sg-add-amt")) continue;
      var amt = __sgParseDepositBtnAmount(b);
      if (!amt) continue;
      b.setAttribute("data-sg-add-amt", String(amt));
      if (!/^[+＋]/.test((b.textContent || "").trim())) b.classList.add("sg-additive-btn");
      var parent = b.parentElement;
      if (parent && !parent.querySelector("[data-sg-deposit-clear='1']")) {
        if (__sgFindDepositInput(b)) {
          var clrBtn = document.createElement("button");
          clrBtn.type = "button";
          clrBtn.setAttribute("data-sg-deposit-clear", "1");
          clrBtn.textContent = "0円クリア";
          clrBtn.style.cssText = "margin-left:4px;padding:4px 9px;border-radius:10px;border:1px solid #cbd5e1;background:#f8fafc;color:#475569;font:700 11px/1.2 system-ui,-apple-system,sans-serif;cursor:pointer;white-space:nowrap;touch-action:manipulation;";
          clrBtn.addEventListener("click", function (ev) {
            ev.preventDefault(); ev.stopPropagation();
            var tInp = __sgFindDepositInput(ev.currentTarget);
            if (!tInp) return;
            __sgSetDepositInputValue(tInp, 0);
            __sgMiniToast("預かり金を 0円 にクリアしました", "info");
          });
          parent.appendChild(clrBtn);
        }
      }
    }
  }

  function __sgInitAdditiveDeposit() {
    if (SG_CFG.enableAdditiveDeposit === false || window.__sgAdditiveDepositInit) return;
    window.__sgAdditiveDepositInit = true;
    document.addEventListener("click", function (ev) {
      var tgt = ev.target;
      if (!tgt || typeof tgt.closest !== "function") return;
      var btn = tgt.closest("button, [role='button']");
      if (!btn || btn.getAttribute("data-sg-deposit-clear") === "1") return;
      var amt = Number(btn.getAttribute("data-sg-add-amt") || 0) || __sgParseDepositBtnAmount(btn);
      if (!amt) return;
      var inp = __sgFindDepositInput(btn);
      if (!inp) return;
      ev.preventDefault(); ev.stopPropagation();
      if (typeof ev.stopImmediatePropagation === "function") ev.stopImmediatePropagation();
      var cur = __sgParseNum(inp.value);
      __sgSetDepositInputValue(inp, ((cur !== null && cur > 0) ? cur : 0) + amt);
      btn.setAttribute("data-sg-add-amt", String(amt));
      if (!/^[+＋]/.test((btn.textContent || "").trim())) btn.classList.add("sg-additive-btn");
    }, true);
    __sgDecorateDepositButtons();
  }

  /* ---- テスト用：全在庫 +10 ＆ バックアップ復元 ---- */
  function __sgLoadStockBackup() {
    try { var raw = localStorage.getItem(__SG_STOCK_BACKUP_KEY); if (!raw) return null; var obj = JSON.parse(raw); return (obj && obj.items && typeof obj.items === "object") ? obj : null; } catch (e) { return null; }
  }
  function __sgSyncStockBackupButton() {
    var info = document.getElementById("sg-stock-backup-info");
    var btn = document.getElementById("sg-btn-restore-stock");
    var bak = __sgLoadStockBackup();
    if (info) info.textContent = bak ? ("バックアップあり: " + (bak.savedAt || "") + "（" + Object.keys(bak.items).length + "件）") : "※ 実行すると直前の在庫が自動バックアップされます。";
    if (btn) { btn.disabled = !bak; btn.style.opacity = bak ? "1" : "0.45"; }
  }
  async function __sgAdjustAllStockPlus10() {
    var src = await __sgLoadProductSources();
    var list = src.master.map(function (m) { return m.p; }).filter(Boolean);
    if (list.length === 0) { __sgMiniToast("対象の商品データが見つかりません", "warn"); return; }
    var backupItems = {};
    list.forEach(function (p) { var id = p.id != null ? String(p.id) : ""; if (!id) return; var cur = __sgReadStock(p); backupItems[id] = cur !== null ? cur : 0; });
    try { localStorage.setItem(__SG_STOCK_BACKUP_KEY, JSON.stringify({ savedAt: new Date().toLocaleString("ja-JP"), items: backupItems })); } catch (e) {}
    for (var i = 0; i < list.length; i++) {
      var prod = list[i], curStock = __sgReadStock(prod);
      prod.stock = (curStock !== null ? curStock : 0) + 10;
      await __sgSaveProductToDb(prod);
      __sgSyncProductToMemory(prod, []);
    }
    __sgSyncStockBackupButton(); __sgRefreshPosScreens();
    __sgMiniToast("全 " + list.length + " 商品の在庫を +10 しました", "info");
  }
  async function __sgRestoreStockBackup() {
    var bak = __sgLoadStockBackup();
    if (!bak || !bak.items) { __sgMiniToast("復元できるバックアップがありません", "warn"); return; }
    var src = await __sgLoadProductSources();
    var list = src.master.map(function (m) { return m.p; }).filter(Boolean), count = 0;
    for (var i = 0; i < list.length; i++) {
      var p = list[i], id = p.id != null ? String(p.id) : "";
      if (id && Object.prototype.hasOwnProperty.call(bak.items, id)) {
        p.stock = bak.items[id]; await __sgSaveProductToDb(p); __sgSyncProductToMemory(p, []); count++;
      }
    }
    try { localStorage.removeItem(__SG_STOCK_BACKUP_KEY); } catch (e) {}
    __sgSyncStockBackupButton(); __sgRefreshPosScreens();
    __sgMiniToast(count + " 商品の在庫をバックアップから復元しました", "info");
  }

  /* ---- イベントセッション管理 ---- */
  function __sgLoadEventSessions() {
    try {
      var raw = localStorage.getItem(__SG_EVENT_SESS_KEY);
      if (raw) {
        var obj = JSON.parse(raw);
        if (obj && Array.isArray(obj.sessions)) return { activeSessionId: String(obj.activeSessionId || ""), sessions: obj.sessions };
      }
    } catch (e) {}
    return { activeSessionId: "", sessions: [] };
  }
  function __sgSaveEventSessions(data) { try { localStorage.setItem(__SG_EVENT_SESS_KEY, JSON.stringify(data)); } catch (e) {} }
  function __sgGetActiveSession(data) {
    var st = data || __sgLoadEventSessions();
    if (!st.activeSessionId) return null;
    for (var i = 0; i < st.sessions.length; i++) { if (st.sessions[i] && st.sessions[i].id === st.activeSessionId) return st.sessions[i]; }
    return null;
  }
  function __sgMatchSessionByTime(ms, data) {
    var st = data || __sgLoadEventSessions();
    if (!ms || !st.sessions.length) return null;
    for (var i = st.sessions.length - 1; i >= 0; i--) {
      var s = st.sessions[i]; if (!s) continue;
      var startMs = __sgParseTime(s.startedAt);
      var endMs = s.endedAt ? __sgParseTime(s.endedAt) : Infinity;
      if (startMs && ms >= startMs - 1000 && ms <= endMs) return s;
    }
    return null;
  }

  /* ---- 売上集計＆別端末マージ対応 ---- */
  function __sgCalcSaleTotal(sale) {
    if (!sale || typeof sale !== "object") return 0;
    var t = __sgParseNum(sale.total != null ? sale.total : sale.amount);
    if (t !== null) return t;
    var items = Array.isArray(sale.items) ? sale.items : (Array.isArray(sale.cart) ? sale.cart : null);
    if (items && items.length > 0) {
      return items.reduce(function (sum, it) {
        if (!it) return sum;
        var price = __sgParseNum(it.price) || 0;
        var qty = __sgParseNum(it.qty != null ? it.qty : (it.quantity != null ? it.quantity : (it.count != null ? it.count : 1))) || 1;
        var sub = __sgParseNum(it.subtotal != null ? it.subtotal : it.total);
        return sum + (sub !== null ? sub : price * qty);
      }, 0);
    }
    return (__sgParseNum(sale.price != null ? sale.price : sale.unitPrice) || 0) * (__sgParseNum(sale.qty != null ? sale.qty : (sale.quantity != null ? sale.quantity : 1)) || 1);
  }

  function __sgExtractSaleItems(sale) {
    if (!sale || typeof sale !== "object") return [];
    var items = Array.isArray(sale.items) ? sale.items : (Array.isArray(sale.cart) ? sale.cart : null);
    if (items && items.length > 0) {
      return items.filter(Boolean).map(function (it) {
        return {
          productId: String(it.productId || it.id || it.code || ""),
          name: String(it.name || it.productName || it.id || "(不明)"),
          price: __sgParseNum(it.price) || 0,
          qty: __sgParseNum(it.qty != null ? it.qty : (it.quantity != null ? it.quantity : (it.count != null ? it.count : 1))) || 1,
          subtotal: __sgParseNum(it.subtotal != null ? it.subtotal : it.total),
          category: String(it.category || it.parentCategory || "")
        };
      });
    }
    var fPrice = __sgParseNum(sale.price != null ? sale.price : sale.unitPrice) || 0;
    var fQty = __sgParseNum(sale.qty != null ? sale.qty : (sale.quantity != null ? sale.quantity : 1)) || 1;
    var fTotal = __sgParseNum(sale.total != null ? sale.total : sale.amount);
    return [{ productId: String(sale.productId || sale.code || ""), name: String(sale.productName || sale.name || "会計合計"), price: fPrice || (fTotal !== null ? fTotal : 0), qty: fQty, subtotal: fTotal !== null ? fTotal : fPrice * fQty, category: String(sale.category || "") }];
  }

  function __sgFormatSaleDate(dtRaw) {
    if (!dtRaw) return "";
    var dObj = new Date(typeof dtRaw === "number" && dtRaw < 1e12 ? dtRaw * 1000 : dtRaw);
    return !isNaN(dObj.getTime()) ? dObj.toLocaleString("ja-JP") : String(dtRaw);
  }
  function __sgFormatShortTime(dtRaw) {
    if (!dtRaw) return "--:--";
    var dObj = new Date(typeof dtRaw === "number" && dtRaw < 1e12 ? dtRaw * 1000 : dtRaw);
    if (isNaN(dObj.getTime())) return String(dtRaw);
    return String(dObj.getHours()).padStart(2, "0") + ":" + String(dObj.getMinutes()).padStart(2, "0");
  }

  async function __sgCollectSalesDataset() {
    var salesInfo = await __sgDiscoverStoresData(["sales", "orders", "transactions", "receipts", "history"]);
    var eventsInfo = await __sgDiscoverStoresData(["events", "eventList"]);
    var sessStore = __sgLoadEventSessions();

    var localSales = salesInfo.rows || [];
    if (localSales.length === 0) {
      ["sales", "allSales", "orders", "salesHistory", "transactions"].forEach(function (vn) {
        if (localSales.length > 0) return;
        var v = __sgGetVarByName(vn);
        if (Array.isArray(v) && v.length > 0) localSales = v;
      });
      if (localSales.length === 0 && window.state && Array.isArray(window.state.sales)) localSales = window.state.sales;
    }

    // ★ v3.9：他端末からインポートされた売上も重複除外しつつ統合
    var mergedSales = __sgLoadMergedSales();
    var seenKey = Object.create(null);
    var sales = [];
    function pushSaleDedup(sale, isMerged) {
      if (!sale || typeof sale !== "object") return;
      var dtRaw = sale.createdAt || sale.date || sale.timestamp || sale.soldAt || sale.time || "";
      var tot = __sgCalcSaleTotal(sale);
      var sig = sale.__sgUid || (String(sale.id || "") + "|" + String(dtRaw) + "|" + String(tot));
      if (seenKey[sig]) return;
      seenKey[sig] = true;
      sales.push(sale);
    }
    localSales.forEach(function (s) { pushSaleDedup(s, false); });
    mergedSales.forEach(function (s) { pushSaleDedup(s, true); });

    var events = eventsInfo.rows || [];
    if (events.length === 0) {
      ["events", "allEvents"].forEach(function (vn) {
        if (events.length > 0) return;
        var v = __sgGetVarByName(vn);
        if (Array.isArray(v) && v.length > 0) events = v;
      });
    }

    var eventNameById = Object.create(null), eventNamesSet = Object.create(null), activeEventName = "";
    var activeSess = __sgGetActiveSession(sessStore);
    if (activeSess && activeSess.name) activeEventName = activeSess.name;
    sessStore.sessions.forEach(function (s) { if (s && s.name) eventNamesSet[s.name] = true; });
    events.forEach(function (ev) {
      if (!ev) return;
      var eid = String(ev.id != null ? ev.id : (ev.eventId != null ? ev.eventId : ""));
      var enam = String(ev.name || ev.title || ev.eventName || eid).trim();
      if (eid) eventNameById[eid] = enam || eid;
      if (enam) eventNamesSet[enam] = true;
      if (!activeEventName && (ev.active || ev.isActive || ev.selected)) activeEventName = enam;
    });

    var pSrc = await __sgLoadProductSources();
    var prodById = Object.create(null), uniqueCatalog = [], catSeen = Object.create(null);
    pSrc.master.concat(pSrc.seedList.map(function (sp) { return { p: sp }; })).forEach(function (entry) {
      var p = entry.p; if (!p) return;
      __sgCollectIds(p).forEach(function (id) { if (!prodById[id]) prodById[id] = p; });
      var primaryKey = String(p.code || p.id || "");
      if (primaryKey && !catSeen[primaryKey]) { catSeen[primaryKey] = true; uniqueCatalog.push(p); }
    });

    var detailRows = [], saleHeaders = [], latestSaleTime = -1, latestEventFromSales = "";
    sales.forEach(function (sale, sIdx) {
      if (!sale || typeof sale !== "object") return;
      var dtRaw = sale.createdAt || sale.date || sale.timestamp || sale.soldAt || sale.time || "";
      var dtMs = __sgParseTime(dtRaw);
      var dtStr = __sgFormatSaleDate(dtRaw), dtShort = __sgFormatShortTime(dtRaw);
      var evId = String(sale.eventId != null ? sale.eventId : "");
      var rawEvName = String(sale.__sgEventName || sale.eventName || sale.event || (evId && eventNameById[evId]) || evId || "").trim();
      var matchedSess = sale.__sgEventName ? null : __sgMatchSessionByTime(dtMs, sessStore);
      var evName = matchedSess ? matchedSess.name : (rawEvName || "未分類イベント");
      eventNamesSet[evName] = true;
      if (dtMs >= latestSaleTime) { latestSaleTime = dtMs; latestEventFromSales = evName; }

      var saleId = String(sale.id != null ? sale.id : ("S" + (sIdx + 1)));
      var items = __sgExtractSaleItems(sale);
      var saleQtySum = 0, saleAmountSum = 0, summaryParts = [];
      items.forEach(function (it) {
        var pid = it.productId, pObj = prodById[pid] || null;
        var pname = String(it.name || (pObj && pObj.name) || pid || "(不明)");
        var pcode = String((pObj && (pObj.code || pObj.id)) || pid || "");
        var meta = __sgParseProductSortMeta(pObj || { id: pcode, name: pname, category: it.category });
        var price = it.price || __sgParseNum(pObj ? pObj.price : 0) || 0;
        var qty = it.qty || 1;
        var sub = it.subtotal !== null ? it.subtotal : price * qty;
        var stock = pObj ? __sgReadStock(pObj) : null;
        saleQtySum += qty; saleAmountSum += sub; summaryParts.push(pname + "×" + qty);
        detailRows.push({
          date: dtStr, dateMs: dtMs, eventName: evName, sessionId: matchedSess ? matchedSess.id : (sale.__sgSessionId || ""),
          saleId: saleId, productId: pcode || saleId, name: pname, seriesLabel: meta.seriesLabel,
          charaNum: meta.charaNum < 99999 ? meta.charaNum : "", price: price, qty: qty, subtotal: sub, stock: stock !== null ? stock : ""
        });
      });
      var headerTotal = __sgParseNum(sale.total != null ? sale.total : sale.amount);
      saleHeaders.push({
        date: dtStr, shortTime: dtShort, dateMs: dtMs, eventName: evName,
        sessionId: matchedSess ? matchedSess.id : (sale.__sgSessionId || ""),
        saleId: saleId, qty: saleQtySum, total: headerTotal !== null ? headerTotal : saleAmountSum,
        summary: summaryParts.join(" / "),
        fromMerged: Boolean(sale.__sgMerged)
      });
    });

    saleHeaders.sort(function (a, b) {
      if (a.dateMs !== b.dateMs) return b.dateMs - a.dateMs;
      return String(b.saleId).localeCompare(String(a.saleId));
    });

    return {
      eventNames: Object.keys(eventNamesSet).sort(),
      activeEventName: activeEventName || latestEventFromSales || "",
      detailRows: detailRows,
      saleHeaders: saleHeaders,
      rawSales: sales,
      mergedCount: mergedSales.length,
      catalog: uniqueCatalog,
      sessions: sessStore.sessions,
      salesCount: sales.length
    };
  }

  function __sgBuildExportTable(dataset, eventFilter, mode, includeUnsold) {
    var dRows = dataset.detailRows.filter(function (r) { return eventFilter === "__ALL__" || r.eventName === eventFilter; });
    var hRows = dataset.saleHeaders.filter(function (r) { return eventFilter === "__ALL__" || r.eventName === eventFilter; });
    var stats = {
      txCount: hRows.length,
      totalQty: hRows.reduce(function (s, r) { return s + (Number(r.qty) || 0); }, 0),
      totalAmount: hRows.reduce(function (s, r) { return s + (Number(r.total) || 0); }, 0)
    };
    if (mode === "receipt") {
      return {
        headers: ["日時", "イベント名", "会計ID", "販売点数", "現金売上金額", "購入商品内訳"],
        rows: hRows.map(function (h) { return [h.date, h.eventName, h.saleId, h.qty, h.total, h.summary]; }),
        stats: stats
      };
    }
    if (mode === "events") {
      var evMap = Object.create(null);
      dataset.sessions.forEach(function (s) {
        if (!s || !s.name || (eventFilter !== "__ALL__" && s.name !== eventFilter)) return;
        var period = (s.startedAt ? __sgFormatSaleDate(s.startedAt) : "") + " 〜 " + (s.endedAt ? __sgFormatSaleDate(s.endedAt) : "開催中");
        evMap[s.name] = { eventName: s.name, period: period, tx: 0, qty: 0, total: 0, floatAmount: s.floatAmount || 0 };
      });
      hRows.forEach(function (h) {
        if (!evMap[h.eventName]) evMap[h.eventName] = { eventName: h.eventName, period: "-", tx: 0, qty: 0, total: 0, floatAmount: 0 };
        var e = evMap[h.eventName]; e.tx++; e.qty += Number(h.qty) || 0; e.total += Number(h.total) || 0;
      });
      return {
        headers: ["イベント名", "開催期間", "会計件数", "販売点数", "現金売上合計", "平均会計額", "種銭(売上外)"],
        rows: Object.keys(evMap).sort().map(function (k) {
          var e = evMap[k];
          return [e.eventName, e.period, e.tx, e.qty, e.total, e.tx > 0 ? Math.round(e.total / e.tx) : 0, e.floatAmount || 0];
        }),
        stats: stats
      };
    }
    var pMap = Object.create(null);
    if (includeUnsold) {
      dataset.catalog.forEach(function (p) {
        if (!p) return;
        var pid = String(p.code || p.id || ""); if (!pid) return;
        var meta = __sgParseProductSortMeta(p), stk = __sgReadStock(p);
        pMap[pid] = { productId: pid, name: String(p.name || pid), seriesOrder: meta.seriesOrder, seriesLabel: meta.seriesLabel, leadNum: meta.leadNum, variant: meta.variant, charaNum: meta.charaNum < 99999 ? meta.charaNum : "", price: __sgParseNum(p.price) || 0, qty: 0, subtotal: 0, stock: stk !== null ? stk : "" };
      });
    }
    dRows.forEach(function (r) {
      var key = String(r.productId || r.name);
      if (!pMap[key]) {
        var meta = __sgParseProductSortMeta({ id: r.productId, name: r.name });
        pMap[key] = { productId: r.productId, name: r.name, seriesOrder: meta.seriesOrder, seriesLabel: r.seriesLabel || meta.seriesLabel, leadNum: meta.leadNum, variant: meta.variant, charaNum: r.charaNum !== "" ? r.charaNum : (meta.charaNum < 99999 ? meta.charaNum : ""), price: r.price, qty: 0, subtotal: 0, stock: r.stock };
      }
      pMap[key].qty += Number(r.qty) || 0; pMap[key].subtotal += Number(r.subtotal) || 0;
    });
    var sortedProducts = Object.keys(pMap).map(function (k) { return pMap[k]; }).sort(function (a, b) {
      if (a.seriesOrder !== b.seriesOrder) return a.seriesOrder - b.seriesOrder;
      if (a.leadNum !== b.leadNum) return a.leadNum - b.leadNum;
      if (a.variant !== b.variant) return a.variant - b.variant;
      return String(a.productId).localeCompare(String(b.productId), "ja");
    });
    return {
      headers: ["商品ID", "商品名", "グッズ種別", "キャラ番号", "単価", "販売個数", "現金売上合計", "現在庫"],
      rows: sortedProducts.map(function (g) { return [g.productId, g.name, g.seriesLabel, g.charaNum, g.price, g.qty, g.subtotal, g.stock]; }),
      stats: stats
    };
  }

  function __sgDownloadFile(filename, content, mime) {
    var blob = new Blob([content], { type: mime });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }
  function __sgDownloadCsv(filename, headers, rows) {
    var lines = [headers.map(__sgCsvCell).join(",")];
    rows.forEach(function (r) { lines.push(r.map(__sgCsvCell).join(",")); });
    __sgDownloadFile(filename, "\uFEFF" + lines.join("\r\n"), "text/csv;charset=utf-8;");
  }

  /* ---- 種銭（準備金）＆レジ締め金種カウンター ---- */
  function __sgLoadCashStore() {
    try { var raw = localStorage.getItem(__SG_CASH_FLOAT_KEY); if (raw) { var obj = JSON.parse(raw); if (obj && typeof obj === "object" && obj.byEvent) return obj; } } catch (e) {}
    return { byEvent: {}, lastEventKey: "共通イベント" };
  }
  function __sgSaveCashStore(data) { try { localStorage.setItem(__SG_CASH_FLOAT_KEY, JSON.stringify(data)); } catch (e) {} }
  function __sgEmptyCoins() { var o = {}; __SG_CASH_DENOMS.forEach(function (d) { o[String(d)] = 0; }); return o; }
  function __sgSumCoins(coins) { return __SG_CASH_DENOMS.reduce(function (sum, d) { var n = __sgParseNum(coins && coins[String(d)]); return sum + d * (n && n > 0 ? Math.floor(n) : 0); }, 0); }
  function __sgFormatCoinBreakdown(coins) {
    var parts = [];
    __SG_CASH_DENOMS.forEach(function (d) { var n = __sgParseNum(coins && coins[String(d)]); if (n && n > 0) parts.push(d.toLocaleString() + "円×" + Math.floor(n)); });
    return parts.join(" / ");
  }
  function __sgGetEventCashEntry(store, eventKey) {
    var key = eventKey || "共通イベント";
    if (!store.byEvent[key]) {
      store.byEvent[key] = { floatCoins: __sgEmptyCoins(), floatDirect: 0, floatUseDirect: false, floatTotal: 0, floatSavedAt: "", closeCoins: __sgEmptyCoins(), closeTotal: 0, closeSavedAt: "", floatPulled: false, memo: "" };
    }
    return store.byEvent[key];
  }

  window.__sgOpenCashCounterModal = async function (preferredEvent) {
    var existing = document.getElementById("sg-cash-modal");
    if (existing) existing.parentNode.removeChild(existing);
    var modal = document.createElement("div");
    modal.id = "sg-cash-modal";
    modal.style.cssText = "position:fixed;inset:0;z-index:9660;background:rgba(15,23,42,0.7);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:10px;box-sizing:border-box;";
    modal.innerHTML =
      '<div style="background:#fff;color:#0f172a;border-radius:20px;width:min(96vw,560px);max-height:92dvh;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 20px 50px rgba(0,0,0,0.32);font-family:system-ui,-apple-system,sans-serif;">' +
      '  <div style="padding:13px 16px;background:#fffbeb;border-bottom:1px solid #fde68a;display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
      '    <div><div style="font-weight:800;font-size:15px;color:#92400e;">💴 種銭（準備金）＆レジ締め金種カウンター</div><div style="font-size:11px;color:#b45309;margin-top:2px;">※ 種銭は売上外です。終了時に抜く額を記録して忘れ防止！</div></div>' +
      '    <button type="button" id="sg-cash-close" style="background:#fde68a;color:#78350f;border:none;border-radius:10px;padding:6px 12px;font-weight:800;font-size:12px;cursor:pointer;">閉じる</button>' +
      '  </div>' +
      '  <div style="padding:12px 14px;overflow-y:auto;flex:1;display:flex;flex-direction:column;gap:12px;">' +
      '    <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;"><select id="sg-cash-event" style="flex:1;min-width:160px;padding:8px 10px;border-radius:10px;border:1px solid #cbd5e1;font-size:12px;font-weight:700;background:#fff;"></select><button type="button" id="sg-cash-add-ev" style="padding:8px 10px;border-radius:10px;border:1px solid #cbd5e1;background:#f8fafc;color:#334155;font-size:11px;font-weight:700;cursor:pointer;">＋別名イベント</button></div>' +
      '    <div id="sg-cash-ev-add-row" style="display:none;gap:6px;align-items:center;"><input id="sg-cash-ev-new" type="text" placeholder="例: 2026冬コミ / ケモケット" style="flex:1;padding:7px 10px;border-radius:10px;border:1px solid #94a3b8;font-size:12px;" /><button type="button" id="sg-cash-ev-ok" style="padding:7px 12px;border-radius:10px;border:none;background:#0f172a;color:#fff;font-size:11px;font-weight:700;cursor:pointer;">追加</button></div>' +
      '    <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;background:#f1f5f9;padding:4px;border-radius:12px;"><button type="button" id="sg-cash-tab-float" style="border:none;border-radius:9px;padding:9px 8px;font-size:12px;font-weight:800;cursor:pointer;">① 種銭を記録（開始時）</button><button type="button" id="sg-cash-tab-close" style="border:none;border-radius:9px;padding:9px 8px;font-size:12px;font-weight:800;cursor:pointer;">② レジ締め・種銭を戻す</button></div>' +
      '    <div id="sg-cash-panel-float" style="display:flex;flex-direction:column;gap:10px;">' +
      '      <div style="display:flex;align-items:center;justify-content:space-between;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:10px 12px;"><span style="font-size:12px;font-weight:700;color:#475569;">種銭 合計</span><strong id="sg-float-total-disp" style="font-size:20px;font-weight:900;color:#b45309;font-family:monospace;">¥0</strong></div>' +
      '      <div id="sg-float-coins-grid" style="display:flex;flex-direction:column;gap:6px;"></div>' +
      '      <div style="background:#f8fafc;border:1px dashed #cbd5e1;border-radius:12px;padding:9px 10px;display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:11px;"><label style="display:inline-flex;align-items:center;gap:5px;font-weight:700;cursor:pointer;"><input type="checkbox" id="sg-float-direct-chk" /> 金額だけ直接入力</label><input type="number" id="sg-float-direct-inp" min="0" step="100" style="width:120px;padding:5px 8px;border-radius:8px;border:1px solid #cbd5e1;font-family:monospace;font-weight:700;font-size:13px;" /> 円</div>' +
      '      <div style="display:flex;gap:8px;"><button type="button" id="sg-float-reset" style="padding:10px 12px;border-radius:12px;border:1px solid #cbd5e1;background:#fff;color:#475569;font-size:12px;font-weight:700;cursor:pointer;">クリア</button><button type="button" id="sg-float-save" style="flex:1;padding:10px 14px;border-radius:12px;border:none;background:#d97706;color:#fff;font-size:13px;font-weight:800;cursor:pointer;">種銭を保存する</button></div>' +
      '      <div id="sg-float-saved-info" style="font-size:11px;color:#64748b;text-align:center;"></div>' +
      '    </div>' +
      '    <div id="sg-cash-panel-close" style="display:none;flex-direction:column;gap:10px;">' +
      '      <div id="sg-pull-alert" style="border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:6px;"><div id="sg-pull-alert-title" style="font-size:13px;font-weight:900;"></div><div id="sg-pull-alert-detail" style="font-size:11px;line-height:1.4;"></div><label style="display:inline-flex;align-items:center;gap:7px;font-size:12px;font-weight:800;cursor:pointer;"><input type="checkbox" id="sg-pull-done-chk" style="width:18px;height:18px;" /><span id="sg-pull-done-label">種銭をレジから抜きました</span></label></div>' +
      '      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">' +
      '        <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:9px;text-align:center;"><div style="font-size:10px;color:#64748b;font-weight:700;">レジ内現金合計</div><div id="sg-close-total-disp" style="font-size:17px;font-weight:900;font-family:monospace;">¥0</div></div>' +
      '        <div style="background:#fef3c7;border:1px solid #fde68a;border-radius:12px;padding:9px;text-align:center;"><div style="font-size:10px;color:#92400e;font-weight:700;">－ 種銭（売上外）</div><div id="sg-close-float-disp" style="font-size:17px;font-weight:900;color:#b45309;font-family:monospace;">¥0</div></div>' +
      '        <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:12px;padding:9px;text-align:center;"><div style="font-size:10px;color:#065f46;font-weight:700;">＝ 純売上現金</div><div id="sg-close-net-disp" style="font-size:17px;font-weight:900;color:#047857;font-family:monospace;">¥0</div></div>' +
      '        <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:12px;padding:9px;text-align:center;"><div style="font-size:10px;color:#1e40af;font-weight:700;">帳簿上の現金売上</div><div id="sg-close-book-disp" style="font-size:17px;font-weight:900;color:#1d4ed8;font-family:monospace;">¥0</div></div>' +
      '      </div>' +
      '      <div id="sg-close-diff-box" style="border-radius:12px;padding:10px 12px;text-align:center;font-size:14px;font-weight:900;"></div>' +
      '      <div id="sg-close-coins-grid" style="display:flex;flex-direction:column;gap:6px;"></div>' +
      '      <div style="display:flex;flex-wrap:wrap;gap:8px;"><button type="button" id="sg-close-refresh" style="padding:9px 11px;border-radius:12px;border:1px solid #bfdbfe;background:#eff6ff;color:#1e40af;font-size:11px;font-weight:700;cursor:pointer;">売上額を再取得</button><button type="button" id="sg-close-copy" style="flex:1;padding:9px 12px;border-radius:12px;border:none;background:#0f172a;color:#fff;font-size:12px;font-weight:800;cursor:pointer;">📋 締め結果をコピー</button><button type="button" id="sg-close-save" style="flex:1;padding:9px 12px;border-radius:12px;border:none;background:#059669;color:#fff;font-size:12px;font-weight:800;cursor:pointer;">締め結果を保存</button></div>' +
      '      <div id="sg-close-saved-info" style="font-size:11px;color:#64748b;text-align:center;"></div>' +
      '    </div>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(modal);
    document.getElementById("sg-cash-close").addEventListener("click", function () { if (modal.parentNode) modal.parentNode.removeChild(modal); });
    modal.addEventListener("click", function (ev) { if (ev.target === modal && modal.parentNode) modal.parentNode.removeChild(modal); });

    var cashStore = __sgLoadCashStore();
    var dataset = await __sgCollectSalesDataset();
    var evSel = document.getElementById("sg-cash-event");
    var knownEvents = [];
    function addEvOpt(nm) { var c = String(nm || "").trim(); if (c && knownEvents.indexOf(c) === -1) knownEvents.push(c); }
    addEvOpt("共通イベント");
    dataset.eventNames.forEach(addEvOpt);
    dataset.sessions.forEach(function (s) { if (s && s.name) addEvOpt(s.name); });
    Object.keys(cashStore.byEvent || {}).forEach(addEvOpt);
    if (preferredEvent) addEvOpt(preferredEvent);
    function rebuildEventSelect(sel) {
      evSel.innerHTML = "";
      knownEvents.forEach(function (nm) { var o = document.createElement("option"); o.value = nm; o.textContent = nm; evSel.appendChild(o); });
      evSel.value = (sel && knownEvents.indexOf(sel) !== -1) ? sel : knownEvents[0];
    }
    rebuildEventSelect(preferredEvent || dataset.activeEventName || cashStore.lastEventKey || "共通イベント");

    function getBookCashForEvent(evName) {
      var rows = evName === "共通イベント" && dataset.eventNames.length <= 1 ? dataset.saleHeaders : dataset.saleHeaders.filter(function (h) { return h.eventName === evName; });
      return rows.reduce(function (s, r) { return s + (Number(r.total) || 0); }, 0);
    }
    function renderCoinRows(containerId, coinsObj, onChange) {
      var box = document.getElementById(containerId); box.innerHTML = "";
      __SG_CASH_DENOMS.forEach(function (d) {
        var k = String(d), val = Math.max(0, Math.floor(__sgParseNum(coinsObj[k]) || 0));
        var row = document.createElement("div");
        row.style.cssText = "display:flex;align-items:center;gap:6px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:5px 8px;";
        row.innerHTML = '<span style="width:68px;font-weight:800;font-size:12px;font-family:monospace;">' + d.toLocaleString() + '円</span><button type="button" data-op="-" style="width:32px;height:32px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;font-size:16px;font-weight:800;">−</button><input type="number" inputmode="numeric" min="0" value="' + val + '" style="width:54px;text-align:center;padding:5px 4px;border-radius:8px;border:1px solid #cbd5e1;font-size:13px;font-weight:800;font-family:monospace;" /><button type="button" data-op="+" style="width:32px;height:32px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;font-size:16px;font-weight:800;">＋</button><span style="flex:1;text-align:right;font-size:12px;font-family:monospace;color:#475569;font-weight:700;" data-sub="1">¥' + (d * val).toLocaleString() + '</span>';
        var inp = row.querySelector("input"), sub = row.querySelector("[data-sub='1']");
        function applyVal(next) { var v = Math.max(0, Math.floor(__sgParseNum(next) || 0)); coinsObj[k] = v; inp.value = String(v); sub.textContent = "¥" + (d * v).toLocaleString(); onChange(); }
        row.querySelector("[data-op='-']").addEventListener("click", function () { applyVal((coinsObj[k] || 0) - 1); });
        row.querySelector("[data-op='+']").addEventListener("click", function () { applyVal((coinsObj[k] || 0) + 1); });
        inp.addEventListener("input", function () { applyVal(inp.value); });
        box.appendChild(row);
      });
    }
    function switchTab(tab) {
      var pf = document.getElementById("sg-cash-panel-float"), pc = document.getElementById("sg-cash-panel-close");
      var tf = document.getElementById("sg-cash-tab-float"), tc = document.getElementById("sg-cash-tab-close");
      if (tab === "float") { pf.style.display = "flex"; pc.style.display = "none"; tf.style.background = "#fff"; tf.style.color = "#92400e"; tc.style.background = "transparent"; tc.style.color = "#475569"; }
      else { pf.style.display = "none"; pc.style.display = "flex"; tc.style.background = "#fff"; tc.style.color = "#065f46"; tf.style.background = "transparent"; tf.style.color = "#475569"; }
      updateDisplays();
    }
    function updateDisplays() {
      var evName = evSel.value || "共通イベント", ent = __sgGetEventCashEntry(cashStore, evName);
      var floatSum = ent.floatUseDirect ? Math.max(0, Math.floor(__sgParseNum(ent.floatDirect) || 0)) : __sgSumCoins(ent.floatCoins);
      ent.floatTotal = floatSum;
      var closeSum = __sgSumCoins(ent.closeCoins); ent.closeTotal = closeSum;
      document.getElementById("sg-float-total-disp").textContent = "¥" + floatSum.toLocaleString();
      document.getElementById("sg-float-direct-chk").checked = Boolean(ent.floatUseDirect);
      document.getElementById("sg-float-direct-inp").value = String(ent.floatDirect || 0);
      document.getElementById("sg-float-direct-inp").disabled = !ent.floatUseDirect;
      document.getElementById("sg-float-saved-info").textContent = ent.floatSavedAt ? ("前回保存: " + ent.floatSavedAt) : "まだ保存されていません";
      var pa = document.getElementById("sg-pull-alert"), pt = document.getElementById("sg-pull-alert-title"), pd = document.getElementById("sg-pull-alert-detail"), pc = document.getElementById("sg-pull-done-chk");
      pc.checked = Boolean(ent.floatPulled);
      if (floatSum <= 0) { pa.style.background = "#f8fafc"; pa.style.border = "1px solid #cbd5e1"; pa.style.color = "#334155"; pt.textContent = "種銭の記録は ¥0 です"; pd.textContent = "種銭がある場合は①タブで入力してください。"; }
      else if (ent.floatPulled) { pa.style.background = "#ecfdf5"; pa.style.border = "2px solid #10b981"; pa.style.color = "#065f46"; pt.textContent = "✅ 種銭 ¥" + floatSum.toLocaleString() + " 抜取確認済"; pd.textContent = "残った現金が今回の純売上現金です。"; }
      else { pa.style.background = "#fef2f2"; pa.style.border = "2px solid #ef4444"; pa.style.color = "#991b1b"; pt.textContent = "⚠ 種銭 ¥" + floatSum.toLocaleString() + " を先に抜いてください"; pd.textContent = "内訳: " + (ent.floatUseDirect ? "直接入力" : (__sgFormatCoinBreakdown(ent.floatCoins) || "内訳なし")); }
      var netCash = closeSum - floatSum, bookCash = getBookCashForEvent(evName), diff = netCash - bookCash;
      document.getElementById("sg-close-total-disp").textContent = "¥" + closeSum.toLocaleString();
      document.getElementById("sg-close-float-disp").textContent = "¥" + floatSum.toLocaleString();
      document.getElementById("sg-close-net-disp").textContent = "¥" + netCash.toLocaleString();
      document.getElementById("sg-close-book-disp").textContent = "¥" + bookCash.toLocaleString();
      var db = document.getElementById("sg-close-diff-box");
      if (diff === 0) { db.style.background = "#dcfce7"; db.style.color = "#166534"; db.textContent = "✅ 帳簿とピッタリ一致！（過不足 ¥0）"; }
      else if (diff > 0) { db.style.background = "#dbeafe"; db.style.color = "#1e40af"; db.textContent = "＋¥" + diff.toLocaleString() + " 現金が多いです"; }
      else { db.style.background = "#fee2e2"; db.style.color = "#991b1b"; db.textContent = "−¥" + Math.abs(diff).toLocaleString() + " 現金が不足しています"; }
      document.getElementById("sg-close-saved-info").textContent = ent.closeSavedAt ? ("前回締め保存: " + ent.closeSavedAt) : "まだ締め結果を保存していません";
    }
    function loadGrids() {
      var ent = __sgGetEventCashEntry(cashStore, evSel.value || "共通イベント");
      renderCoinRows("sg-float-coins-grid", ent.floatCoins, updateDisplays);
      renderCoinRows("sg-close-coins-grid", ent.closeCoins, updateDisplays);
      updateDisplays();
    }
    evSel.addEventListener("change", loadGrids);
    document.getElementById("sg-cash-tab-float").addEventListener("click", function () { switchTab("float"); });
    document.getElementById("sg-cash-tab-close").addEventListener("click", function () { switchTab("close"); });
    document.getElementById("sg-cash-add-ev").addEventListener("click", function () { var r = document.getElementById("sg-cash-ev-add-row"); r.style.display = r.style.display === "flex" ? "none" : "flex"; });
    document.getElementById("sg-cash-ev-ok").addEventListener("click", function () { var nm = (document.getElementById("sg-cash-ev-new").value || "").trim(); if (!nm) return; addEvOpt(nm); rebuildEventSelect(nm); document.getElementById("sg-cash-ev-new").value = ""; document.getElementById("sg-cash-ev-add-row").style.display = "none"; loadGrids(); });
    document.getElementById("sg-float-direct-chk").addEventListener("change", function (ev) { __sgGetEventCashEntry(cashStore, evSel.value).floatUseDirect = ev.target.checked; updateDisplays(); });
    document.getElementById("sg-float-direct-inp").addEventListener("input", function (ev) { __sgGetEventCashEntry(cashStore, evSel.value).floatDirect = Math.max(0, Math.floor(__sgParseNum(ev.target.value) || 0)); updateDisplays(); });
    document.getElementById("sg-float-reset").addEventListener("click", function () { var ent = __sgGetEventCashEntry(cashStore, evSel.value); ent.floatCoins = __sgEmptyCoins(); ent.floatDirect = 0; ent.floatUseDirect = false; ent.floatPulled = false; loadGrids(); });
    document.getElementById("sg-float-save").addEventListener("click", function () { var evName = evSel.value || "共通イベント", ent = __sgGetEventCashEntry(cashStore, evName); ent.floatSavedAt = new Date().toLocaleString("ja-JP"); cashStore.lastEventKey = evName; __sgSaveCashStore(cashStore); updateDisplays(); __sgMiniToast("種銭を保存しました", "info"); });
    document.getElementById("sg-pull-done-chk").addEventListener("change", function (ev) { var ent = __sgGetEventCashEntry(cashStore, evSel.value); ent.floatPulled = ev.target.checked; __sgSaveCashStore(cashStore); updateDisplays(); });
    document.getElementById("sg-close-refresh").addEventListener("click", async function () { dataset = await __sgCollectSalesDataset(); updateDisplays(); __sgMiniToast("売上額を再取得しました", "info"); });
    document.getElementById("sg-close-save").addEventListener("click", function () { var evName = evSel.value || "共通イベント", ent = __sgGetEventCashEntry(cashStore, evName); ent.closeSavedAt = new Date().toLocaleString("ja-JP"); __sgSaveCashStore(cashStore); updateDisplays(); __sgMiniToast("締め結果を保存しました", "info"); });
    document.getElementById("sg-close-copy").addEventListener("click", function () {
      var evName = evSel.value || "共通イベント", ent = __sgGetEventCashEntry(cashStore, evName), net = (ent.closeTotal || 0) - (ent.floatTotal || 0), book = getBookCashForEvent(evName), diff = net - book;
      var rep = "【レジ締め結果】" + evName + "\n現金合計: ¥" + (ent.closeTotal || 0).toLocaleString() + "\n種銭(抜く額): ¥" + (ent.floatTotal || 0).toLocaleString() + "\n純売上現金: ¥" + net.toLocaleString() + "\n帳簿売上: ¥" + book.toLocaleString() + "\n過不足: " + (diff === 0 ? "¥0" : ((diff > 0 ? "+" : "-") + "¥" + Math.abs(diff).toLocaleString()));
      __sgMiniToast(__sgCopyText(rep) ? "締め結果をコピーしました" : "コピーに失敗しました", "info");
    });
    loadGrids(); switchTab("float");
  };

  /* ---- 直前の会計を1つ取り消し（Undo・在庫自動復元） ---- */
  async function __sgFindLatestSale() {
    var storeCandidates = ["sales", "orders", "transactions", "receipts", "history"];
    for (var i = 0; i < storeCandidates.length; i++) {
      var stName = storeCandidates[i];
      var entries = await __sgReadStoreEntries(stName);
      if (entries.length === 0) continue;
      entries.sort(function (a, b) {
        var va = a.value || {}, vb = b.value || {};
        var ta = __sgParseTime(va.createdAt || va.date || va.timestamp || va.soldAt || va.time);
        var tb = __sgParseTime(vb.createdAt || vb.date || vb.timestamp || vb.soldAt || vb.time);
        if (ta !== tb) return tb - ta;
        var na = Number(a.key), nb = Number(b.key);
        if (!isNaN(na) && !isNaN(nb) && na !== nb) return nb - na;
        return b.seq - a.seq;
      });
      return { storeName: stName, key: entries[0].key, sale: entries[0].value };
    }
    return null;
  }

  async function __sgUndoLatestSale() {
    var latest = await __sgFindLatestSale();
    if (!latest || !latest.sale) { __sgMiniToast("取り消せる会計データが見つかりません", "warn"); return { ok: false }; }
    var sale = latest.sale, items = __sgExtractSaleItems(sale), total = __sgCalcSaleTotal(sale);
    var deleted = await __sgDeleteFromStore(latest.storeName, latest.key);
    if (!deleted) { __sgMiniToast("会計データの削除に失敗しました", "error"); return { ok: false }; }

    ["sales", "allSales", "orders", "salesHistory", "transactions"].forEach(function (vn) {
      var arr = __sgGetVarByName(vn); if (!Array.isArray(arr)) return;
      for (var i = arr.length - 1; i >= 0; i--) { if (arr[i] && (String(arr[i].id) === String(sale.id) || String(arr[i].id) === String(latest.key))) arr.splice(i, 1); }
    });
    if (window.state && Array.isArray(window.state.sales)) {
      for (var wi = window.state.sales.length - 1; wi >= 0; wi--) { var ws = window.state.sales[wi]; if (ws && (String(ws.id) === String(sale.id) || String(ws.id) === String(latest.key))) window.state.sales.splice(wi, 1); }
    }

    var pSrc = await __sgLoadProductSources(), restoredItems = [];
    for (var ii = 0; ii < items.length; ii++) {
      var it = items[ii], qty = Number(it.qty) || 0; if (qty <= 0) continue;
      var matched = null, normItId = __sgNormalizeCode(it.productId);
      for (var mi = 0; mi < pSrc.master.length; mi++) {
        var cand = pSrc.master[mi].p; if (!cand) continue;
        var cIds = __sgCollectIds(cand);
        if (it.productId && cIds.indexOf(it.productId) !== -1) { matched = cand; break; }
        if (normItId) { for (var ci = 0; ci < cIds.length; ci++) { if (__sgNormalizeCode(cIds[ci]) === normItId) { matched = cand; break; } } if (matched) break; }
      }
      if (!matched && it.name) { for (var mn = 0; mn < pSrc.master.length; mn++) { if (pSrc.master[mn].p && String(pSrc.master[mn].p.name || "").trim() === it.name.trim()) { matched = pSrc.master[mn].p; break; } } }
      if (matched) {
        var curStock = __sgReadStock(matched);
        if (curStock !== null) { matched.stock = curStock + qty; await __sgSaveProductToDb(matched); __sgSyncProductToMemory(matched, []); restoredItems.push((matched.name || matched.id) + " +" + qty); }
      }
    }
    try {
      var logRaw = localStorage.getItem(__SG_UNDO_LOG_KEY), logs = logRaw ? JSON.parse(logRaw) : [];
      if (!Array.isArray(logs)) logs = [];
      logs.unshift({ undoneAt: new Date().toLocaleString("ja-JP"), total: total, summary: items.map(function (it) { return it.name + "×" + it.qty; }).join(" / "), restored: restoredItems.join(" / ") });
      localStorage.setItem(__SG_UNDO_LOG_KEY, JSON.stringify(logs.slice(0, 5)));
    } catch (e) {}

    __sgRefreshPosScreens();
    if (typeof window.__sgRefreshEventPill === "function") window.__sgRefreshEventPill();
    __sgMiniToast("直前の会計（¥" + total.toLocaleString() + "）を取り消し、在庫を復元しました", "info");
    return { ok: true, total: total, restoredCount: restoredItems.length };
  }

  /* ---- 在庫タブ：ソート機能＆「−／＋」ボタン ---- */
  window.__sgInvState = window.__sgInvState || { sort: "default", dir: "asc", seriesFilter: "ALL" };
  var __sgInvPendingStock = Object.create(null);

  function __sgFindInventoryContainer() {
    var explicit = document.querySelectorAll("#inventory-view, #view-inventory, #tab-inventory, [data-view='inventory'], [data-tab='inventory'], .inventory-view, #inventory-panel, #inventory-section");
    for (var i = 0; i < explicit.length; i++) {
      var root = explicit[i]; if (!root || __sgIsOwnEl(root)) continue;
      if (root.offsetParent === null && window.getComputedStyle(root).display === "none") continue;
      return root;
    }
    var editBtns = document.querySelectorAll("button"), invBtns = [];
    for (var b = 0; b < editBtns.length; b++) {
      var btn = editBtns[b];
      if (__sgIsOwnEl(btn) || btn.closest("#register-view, #view-register, #tab-register, #pos-view, #sales-view, #history-view, #events-view, #cart, .modal, [id*='modal' i], [id*='Modal']") || btn.offsetParent === null) continue;
      var t = (btn.textContent || "").replace(/\s+/g, "");
      if (t === "編集" || (btn.getAttribute("data-action") || "").toLowerCase() === "edit") invBtns.push(btn);
    }
    if (invBtns.length >= 2) {
      var cur = invBtns[0].parentElement;
      for (var d = 0; d < 6 && cur && cur !== document.body; d++) {
        var cnt = 0; for (var k = 0; k < invBtns.length; k++) { if (cur.contains(invBtns[k])) cnt++; }
        if (cnt >= Math.min(2, invBtns.length)) return cur.parentElement || cur;
        cur = cur.parentElement;
      }
    }
    return null;
  }

  function __sgFindInventoryListEl(invRoot) {
    if (!invRoot) return null;
    var direct = invRoot.querySelector("#inventory-list, #inventory-grid, #stock-list, .inventory-list, .stock-list, tbody");
    if (direct && direct.children.length > 0) return direct;
    var btns = invRoot.querySelectorAll("button"), candidates = [];
    for (var i = 0; i < btns.length; i++) {
      var btn = btns[i]; if (__sgIsOwnEl(btn)) continue;
      var t = (btn.textContent || "").replace(/\s+/g, "");
      if (t === "編集" || (btn.getAttribute("data-action") || "").toLowerCase() === "edit") candidates.push(btn);
    }
    if (candidates.length === 0) return null;
    if (candidates.length === 1) { var row = candidates[0].closest("tr, li, .inventory-item, .inventory-row, .product-row, .card, [data-product-id], [data-id]"); return row ? row.parentElement : null; }
    var p = candidates[0].parentElement;
    while (p && p !== invRoot.parentElement && p !== document.body) {
      var hits = 0; for (var c = 0; c < candidates.length; c++) { if (p.contains(candidates[c])) hits++; }
      if (hits === candidates.length && p.children.length >= 2) return p;
      p = p.parentElement;
    }
    return null;
  }

  function __sgFindEditBtnInsideCard(card) {
    var btns = card.querySelectorAll("button");
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i]; if (__sgIsOwnEl(b)) continue;
      var txt = (b.textContent || "").replace(/\s+/g, "");
      if (txt === "編集" || (b.getAttribute("data-action") || "").toLowerCase() === "edit") return b;
    }
    return null;
  }

  function __sgMatchCardProduct(card, prodMapById, prodByName) {
    var attrs = ["data-product-id", "data-id", "data-code", "data-sku", "data-item-id"];
    var checkEls = [card];
    card.querySelectorAll("[data-product-id], [data-id], [data-code], [onclick]").forEach(function (n) { checkEls.push(n); });
    for (var i = 0; i < checkEls.length; i++) {
      var el = checkEls[i];
      for (var a = 0; a < attrs.length; a++) { var val = el.getAttribute(attrs[a]); if (val && prodMapById[String(val).trim()]) return prodMapById[String(val).trim()]; }
      var oc = el.getAttribute("onclick") || "";
      if (oc) { var ms = oc.match(/["']([^"']{1,40})["']/g); if (ms) { for (var m = 0; m < ms.length; m++) { var qid = ms[m].slice(1, -1).trim(); if (prodMapById[qid]) return prodMapById[qid]; } } }
    }
    var txt = (card.textContent || "").trim(), names = Object.keys(prodByName).sort(function (a, b) { return b.length - a.length; });
    for (var ni = 0; ni < names.length; ni++) { if (names[ni].length >= 2 && txt.indexOf(names[ni]) !== -1) return prodByName[names[ni]]; }
    return null;
  }

  function __sgUpdateCardStockLabel(card, newStock) {
    card.querySelectorAll("[data-stock], .stock-count, .stock-value, .inv-stock").forEach(function (n) { if (!__sgIsOwnEl(n)) __sgSetTextIfDiff(n, String(newStock)); });
    var walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT, null), node;
    while ((node = walker.nextNode())) {
      if (node.parentElement && __sgIsOwnEl(node.parentElement)) continue;
      var s = node.nodeValue || "";
      if (/在庫\s*[:：]?\s*\d+/.test(s)) { var r1 = s.replace(/(在庫\s*[:：]?\s*)\d+/, "$1" + newStock); if (r1 !== s) node.nodeValue = r1; }
      else if (/^残り\s*\d+/.test(s.trim())) { var r2 = s.replace(/(残り\s*)\d+/, "$1" + newStock); if (r2 !== s) node.nodeValue = r2; }
    }
  }

  function __sgApplyStepperBadgeStyle(valEl, stock) {
    __sgSetTextIfDiff(valEl, String(stock));
    var col = stock <= 0 ? "#dc2626" : (stock <= 2 ? "#d97706" : "#0f172a");
    if (valEl.style.color !== col) valEl.style.color = col;
  }

  async function __sgAdjustOneProductStock(prod, delta, card, valEl) {
    if (!prod) return;
    var key = String(prod.id != null ? prod.id : (prod.code || ""));
    var base = Object.prototype.hasOwnProperty.call(__sgInvPendingStock, key) ? __sgInvPendingStock[key] : (__sgReadStock(prod) !== null ? __sgReadStock(prod) : 0);
    var next = Math.max(0, base + delta);
    __sgInvPendingStock[key] = next; prod.stock = next;
    __sgWithDomGuard(function () { __sgApplyStepperBadgeStyle(valEl, next); __sgUpdateCardStockLabel(card, next); });
    await __sgSaveProductToDb(prod);
    __sgSyncProductToMemory(prod, []);
    setTimeout(function () { if (__sgInvPendingStock[key] === next) delete __sgInvPendingStock[key]; }, 350);
  }

  function __sgApplyInventorySortAndFilter(listEl) {
    if (!listEl) return;
    var st = window.__sgInvState, items = [];
    Array.from(listEl.children).forEach(function (el) { if ((el.tagName === "TR" && el.querySelector("th")) || __sgIsOwnEl(el)) return; items.push(el); });
    if (items.length === 0) return;
    __sgWithDomGuard(function () {
      items.forEach(function (el) {
        var series = el.getAttribute("data-sg-inv-series") || "OTHER";
        __sgSetAttrIfDiff(el, "data-sg-inv-series-hidden", (st.seriesFilter !== "ALL" && series !== st.seriesFilter) ? "1" : null);
      });
      var dirMul = st.dir === "desc" ? -1 : 1;
      var sorted = items.slice().sort(function (a, b) {
        if (st.sort === "default") return Number(a.getAttribute("data-sg-orig-idx") || 0) - Number(b.getAttribute("data-sg-orig-idx") || 0);
        var aLead = Number(a.getAttribute("data-sg-inv-lead") || 99999), bLead = Number(b.getAttribute("data-sg-inv-lead") || 99999);
        var aChara = Number(a.getAttribute("data-sg-inv-chara") || 99999), bChara = Number(b.getAttribute("data-sg-inv-chara") || 99999);
        var aSer = Number(a.getAttribute("data-sg-inv-ser-ord") || 9), bSer = Number(b.getAttribute("data-sg-inv-ser-ord") || 9);
        var aVar = Number(a.getAttribute("data-sg-inv-var") || 0), bVar = Number(b.getAttribute("data-sg-inv-var") || 0);
        var aCode = a.getAttribute("data-sg-inv-code") || "", bCode = b.getAttribute("data-sg-inv-code") || "";
        if (st.sort === "num") return ((aLead - bLead) || (aVar - bVar) || (aSer - bSer) || aCode.localeCompare(bCode, "ja")) * dirMul;
        if (st.sort === "chara") return ((aChara - bChara) * dirMul) || (aSer - bSer) || (aVar - bVar) || aCode.localeCompare(bCode, "ja");
        if (st.sort === "series") return ((aSer - bSer) * dirMul) || (aLead - bLead) || (aVar - bVar) || aCode.localeCompare(bCode, "ja");
        return 0;
      });
      var changed = false;
      for (var i = 0; i < sorted.length; i++) { if (sorted[i] !== items[i]) { changed = true; break; } }
      if (changed) { var frag = document.createDocumentFragment(); sorted.forEach(function (el) { frag.appendChild(el); }); listEl.appendChild(frag); }
    });
  }

  function __sgSyncInvToolbarButtons(toolbar) {
    if (!toolbar) return;
    var st = window.__sgInvState, arrow = st.dir === "desc" ? " ▼" : " ▲";
    __sgWithDomGuard(function () {
      toolbar.querySelectorAll("[data-sg-sort]").forEach(function (b) {
        var key = b.getAttribute("data-sg-sort"), baseLabel = b.getAttribute("data-sg-label"), active = st.sort === key;
        __sgSetTextIfDiff(b, (active && key !== "default") ? (baseLabel + arrow) : baseLabel);
        b.style.background = active ? "#0f172a" : "#ffffff"; b.style.color = active ? "#ffffff" : "#334155"; b.style.borderColor = active ? "#0f172a" : "#cbd5e1";
      });
      toolbar.querySelectorAll("[data-sg-ser-filter]").forEach(function (fb) {
        var fActive = st.seriesFilter === fb.getAttribute("data-sg-ser-filter");
        fb.style.background = fActive ? "#ea580c" : "#f1f5f9"; fb.style.color = fActive ? "#ffffff" : "#475569";
      });
    });
  }

  var __sgInvInjectBusy = false;
  window.__sgInjectInventoryControls = async function () {
    if (SG_CFG.enableInventoryTools === false || __sgInvInjectBusy) return;
    __sgInvInjectBusy = true;
    try {
      var invRoot = __sgFindInventoryContainer(); if (!invRoot) return;
      var listEl = __sgFindInventoryListEl(invRoot); if (!listEl) return;
      var src = await __sgLoadProductSources();
      var prodMapById = Object.create(null), prodByName = Object.create(null);
      src.master.concat(src.seedList.map(function (sp) { return { p: sp }; })).forEach(function (entry) {
        var p = entry.p; if (!p) return;
        __sgCollectIds(p).forEach(function (id) { if (!prodMapById[id]) prodMapById[id] = p; });
        var nm = String(p.name || "").trim(); if (nm && !prodByName[nm]) prodByName[nm] = p;
      });
      var anchorTarget = listEl.tagName === "TBODY" ? (listEl.closest("table") || listEl) : listEl;
      var toolbar = invRoot.querySelector("[data-sg-inv-toolbar='1']");
      if (!toolbar && anchorTarget.parentNode) {
        __sgWithDomGuard(function () {
          toolbar = document.createElement("div"); toolbar.setAttribute("data-sg-inv-toolbar", "1");
          toolbar.style.cssText = "display:flex;flex-direction:column;gap:6px;padding:9px 10px;margin:8px 0;background:#f8fafc;border:1px solid #cbd5e1;border-radius:14px;font-family:system-ui,-apple-system,sans-serif;";
          toolbar.innerHTML =
            '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:5px;"><span style="font-size:11px;font-weight:800;color:#475569;margin-right:2px;">並替:</span><button type="button" data-sg-sort="default" data-sg-label="標準" style="padding:6px 10px;border-radius:999px;border:1px solid #cbd5e1;font-size:11px;font-weight:800;">標準</button><button type="button" data-sg-sort="num" data-sg-label="先頭番号順" style="padding:6px 10px;border-radius:999px;border:1px solid #cbd5e1;font-size:11px;font-weight:800;">先頭番号順</button><button type="button" data-sg-sort="chara" data-sg-label="キャラ順" style="padding:6px 10px;border-radius:999px;border:1px solid #cbd5e1;font-size:11px;font-weight:800;">キャラ順</button><button type="button" data-sg-sort="series" data-sg-label="グッズ別" style="padding:6px 10px;border-radius:999px;border:1px solid #cbd5e1;font-size:11px;font-weight:800;">グッズ別</button></div>' +
            '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:4px;"><span style="font-size:10px;font-weight:700;color:#64748b;margin-right:2px;">絞込:</span><button type="button" data-sg-ser-filter="ALL" style="padding:4px 9px;border-radius:999px;border:none;font-size:10px;font-weight:800;">すべて</button><button type="button" data-sg-ser-filter="V" style="padding:4px 9px;border-radius:999px;border:none;font-size:10px;font-weight:800;">ケモV</button><button type="button" data-sg-ser-filter="B" style="padding:4px 9px;border-radius:999px;border:none;font-size:10px;font-weight:800;">ブラりん</button><button type="button" data-sg-ser-filter="K" style="padding:4px 9px;border-radius:999px;border:none;font-size:10px;font-weight:800;">缶バッジ</button><button type="button" data-sg-ser-filter="I" style="padding:4px 9px;border-radius:999px;border:none;font-size:10px;font-weight:800;">イモン</button><button type="button" data-sg-ser-filter="G" style="padding:4px 9px;border-radius:999px;border:none;font-size:10px;font-weight:800;">ガオガオ</button><button type="button" data-sg-ser-filter="OTHER" style="padding:4px 9px;border-radius:999px;border:none;font-size:10px;font-weight:800;">その他</button></div>';
          anchorTarget.parentNode.insertBefore(toolbar, anchorTarget);
          toolbar.querySelectorAll("[data-sg-sort]").forEach(function (btn) {
            btn.addEventListener("click", function (ev) {
              ev.preventDefault(); var key = btn.getAttribute("data-sg-sort");
              if (window.__sgInvState.sort === key && key !== "default") window.__sgInvState.dir = window.__sgInvState.dir === "asc" ? "desc" : "asc";
              else { window.__sgInvState.sort = key; window.__sgInvState.dir = "asc"; }
              __sgSyncInvToolbarButtons(toolbar); __sgApplyInventorySortAndFilter(listEl);
            });
          });
          toolbar.querySelectorAll("[data-sg-ser-filter]").forEach(function (btn) {
            btn.addEventListener("click", function (ev) { ev.preventDefault(); window.__sgInvState.seriesFilter = btn.getAttribute("data-sg-ser-filter") || "ALL"; __sgSyncInvToolbarButtons(toolbar); __sgApplyInventorySortAndFilter(listEl); });
          });
        });
      }
      __sgSyncInvToolbarButtons(toolbar);
      __sgWithDomGuard(function () {
        Array.from(listEl.children).forEach(function (card, idx) {
          if ((card.tagName === "TR" && card.querySelector("th")) || __sgIsOwnEl(card)) return;
          if (!card.hasAttribute("data-sg-orig-idx")) card.setAttribute("data-sg-orig-idx", String(idx));
          var prod = __sgMatchCardProduct(card, prodMapById, prodByName);
          var meta = __sgParseProductSortMeta(prod, card.textContent || "");
          __sgSetAttrIfDiff(card, "data-sg-inv-series", meta.series); __sgSetAttrIfDiff(card, "data-sg-inv-ser-ord", meta.seriesOrder);
          __sgSetAttrIfDiff(card, "data-sg-inv-lead", meta.leadNum); __sgSetAttrIfDiff(card, "data-sg-inv-chara", meta.charaNum);
          __sgSetAttrIfDiff(card, "data-sg-inv-var", meta.variant); __sgSetAttrIfDiff(card, "data-sg-inv-code", meta.code);
          if (!prod) return;
          var dispStock = __sgReadStock(prod) !== null ? __sgReadStock(prod) : 0;
          var existingStepper = card.querySelector("[data-sg-inv-stepper='1']");
          if (existingStepper) {
            var vEl = existingStepper.querySelector("[data-sg-step-val='1']");
            var key = String(prod.id != null ? prod.id : (prod.code || ""));
            if (vEl && !Object.prototype.hasOwnProperty.call(__sgInvPendingStock, key)) __sgApplyStepperBadgeStyle(vEl, dispStock);
            return;
          }
          var editBtn = __sgFindEditBtnInsideCard(card); if (!editBtn || !editBtn.parentNode) return;
          editBtn.setAttribute("data-sg-inv-edit-hidden", "1");
          var stepper = document.createElement("div"); stepper.setAttribute("data-sg-inv-stepper", "1");
          stepper.style.cssText = "display:inline-flex;align-items:center;gap:4px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:10px;padding:2px;vertical-align:middle;flex-shrink:0;";
          stepper.innerHTML = '<button type="button" data-sg-step="-1" style="width:34px;height:32px;border:none;border-radius:8px;background:#fee2e2;color:#b91c1c;font:900 18px/1 system-ui,sans-serif;cursor:pointer;">−</button><span data-sg-step-val="1" style="min-width:26px;text-align:center;font:800 13px/1 monospace;">' + dispStock + '</span><button type="button" data-sg-step="1" style="width:34px;height:32px;border:none;border-radius:8px;background:#dcfce7;color:#15803d;font:900 18px/1 system-ui,sans-serif;cursor:pointer;">＋</button>';
          var valSpan = stepper.querySelector("[data-sg-step-val='1']");
          __sgApplyStepperBadgeStyle(valSpan, dispStock);
          stepper.addEventListener("click", function (ev) { ev.stopPropagation(); });
          stepper.querySelector("[data-sg-step='-1']").addEventListener("click", function (ev) { ev.preventDefault(); ev.stopPropagation(); __sgAdjustOneProductStock(prod, -1, card, valSpan); });
          stepper.querySelector("[data-sg-step='1']").addEventListener("click", function (ev) { ev.preventDefault(); ev.stopPropagation(); __sgAdjustOneProductStock(prod, 1, card, valSpan); });
          editBtn.parentNode.insertBefore(stepper, editBtn);
        });
      });
      __sgApplyInventorySortAndFilter(listEl);
    } finally { __sgInvInjectBusy = false; }
  };

  /* ---- イベント開始＆ライブ売上・レジ状態バー同期・複数端末JSON統合 ---- */
  window.__sgRefreshEventPill = async function () {
    if (SG_CFG.enableEventBoard === false) return;
    var pill = document.getElementById("sg-event-pill");
    var bars = document.querySelectorAll("[data-sg-ev-status-bar='1']");
    var sessStore = __sgLoadEventSessions();
    var active = __sgGetActiveSession(sessStore);

    if (!active) {
      __sgWithDomGuard(function () {
        if (pill) {
          __sgSetTextIfDiff(pill, "📅 イベント開始");
          pill.style.background = "rgba(15,23,42,0.86)";
          pill.style.borderColor = "rgba(255,255,255,0.22)";
        }
        for (var i = 0; i < bars.length; i++) {
          var b = bars[i];
          b.style.background = "#f8fafc"; b.style.borderColor = "#cbd5e1"; b.style.color = "#334155";
          __sgSetTextIfDiff(b.querySelector("[data-sg-ev-bar-text='1']"), "⚪ イベント未開始（レジ打ち前にタップして開始）");
          var btn = b.querySelector("[data-sg-ev-bar-btn='1']");
          if (btn) { __sgSetTextIfDiff(btn, "イベント開始"); btn.style.background = "#0284c7"; }
        }
      });
      return;
    }

    var dataset = await __sgCollectSalesDataset();
    var matching = dataset.saleHeaders.filter(function (h) { return h.sessionId === active.id || h.eventName === active.name; });
    var sum = matching.reduce(function (s, r) { return s + (Number(r.total) || 0); }, 0);
    var shortName = active.name.length > 8 ? (active.name.slice(0, 8) + "…") : active.name;

    __sgWithDomGuard(function () {
      if (pill) {
        __sgSetTextIfDiff(pill, "● " + shortName + " ¥" + sum.toLocaleString() + " (" + matching.length + "件)");
        pill.style.background = "rgba(5,150,105,0.94)";
        pill.style.borderColor = "rgba(167,243,208,0.65)";
      }
      for (var i = 0; i < bars.length; i++) {
        var b = bars[i];
        b.style.background = "#ecfdf5"; b.style.borderColor = "#10b981"; b.style.color = "#065f46";
        __sgSetTextIfDiff(b.querySelector("[data-sg-ev-bar-text='1']"), "🟢 開催中: " + active.name + " ／ 合計 ¥" + sum.toLocaleString() + "（" + matching.length + "件）");
        var btn = b.querySelector("[data-sg-ev-bar-btn='1']");
        if (btn) { __sgSetTextIfDiff(btn, "詳細・終了"); btn.style.background = "#059669"; }
      }
    });
  };

  // ★ v3.9：JSON書き出し（他端末との統合・バックアップ用）
  async function __sgExportBundleJson() {
    var dataset = await __sgCollectSalesDataset();
    var sessStore = __sgLoadEventSessions();
    var cashStore = __sgLoadCashStore();
    var deviceId = localStorage.getItem("sg_device_id_v1");
    if (!deviceId) { deviceId = "DEV_" + Math.random().toString(36).slice(2, 8).toUpperCase(); try { localStorage.setItem("sg_device_id_v1", deviceId); } catch (e) {} }

    var taggedSales = dataset.rawSales.map(function (s, idx) {
      var copy = JSON.parse(JSON.stringify(s));
      var dtRaw = copy.createdAt || copy.date || copy.timestamp || copy.soldAt || copy.time || "";
      var dtMs = __sgParseTime(dtRaw);
      var matched = copy.__sgEventName ? null : __sgMatchSessionByTime(dtMs, sessStore);
      if (!copy.__sgEventName) copy.__sgEventName = matched ? matched.name : (copy.eventName || copy.event || "未分類イベント");
      if (!copy.__sgSessionId && matched) copy.__sgSessionId = matched.id;
      if (!copy.__sgUid) copy.__sgUid = deviceId + "_" + String(copy.id || idx) + "_" + String(dtMs || idx);
      return copy;
    });

    var payload = {
      format: "safugaru-pos-event-bundle-v1",
      exportedAt: new Date().toISOString(),
      deviceId: deviceId,
      sessions: sessStore.sessions,
      cashStore: cashStore,
      sales: taggedSales
    };
    var d = new Date();
    var stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0") + "_" + String(d.getHours()).padStart(2, "0") + String(d.getMinutes()).padStart(2, "0");
    __sgDownloadFile("safugaru_event_bundle_" + deviceId + "_" + stamp + ".json", JSON.stringify(payload, null, 2), "application/json;charset=utf-8;");
    __sgMiniToast("他端末と統合できるJSONデータを書き出しました（" + taggedSales.length + "件）", "info");
  }

  // ★ v3.9：別端末のJSONを読み込んで重複なく統合
  async function __sgImportBundleJson(file) {
    if (!file) return;
    try {
      var text = await file.text();
      var obj = JSON.parse(text);
      if (!obj || obj.format !== "safugaru-pos-event-bundle-v1" || !Array.isArray(obj.sales)) {
        __sgMiniToast("このJSONファイルはPOS統合データではありません", "error");
        return;
      }
      var sessStore = __sgLoadEventSessions();
      var existingSessIds = Object.create(null);
      sessStore.sessions.forEach(function (s) { if (s && s.id) existingSessIds[s.id] = true; });
      var addedSess = 0;
      if (Array.isArray(obj.sessions)) {
        obj.sessions.forEach(function (s) {
          if (!s || !s.id || existingSessIds[s.id]) return;
          existingSessIds[s.id] = true;
          sessStore.sessions.push(s);
          addedSess++;
        });
        __sgSaveEventSessions(sessStore);
      }

      var merged = __sgLoadMergedSales();
      var dataset = await __sgCollectSalesDataset();
      var seen = Object.create(null);
      dataset.rawSales.forEach(function (s) {
        var dtRaw = s.createdAt || s.date || s.timestamp || s.soldAt || s.time || "";
        seen[s.__sgUid || (String(s.id || "") + "|" + String(dtRaw) + "|" + String(__sgCalcSaleTotal(s)))] = true;
      });
      var addedSales = 0;
      obj.sales.forEach(function (s) {
        if (!s || typeof s !== "object") return;
        var dtRaw = s.createdAt || s.date || s.timestamp || s.soldAt || s.time || "";
        var sig = s.__sgUid || (String(s.id || "") + "|" + String(dtRaw) + "|" + String(__sgCalcSaleTotal(s)));
        if (seen[sig]) return;
        seen[sig] = true;
        s.__sgMerged = true;
        merged.push(s);
        addedSales++;
      });
      __sgSaveMergedSales(merged);
      window.__sgRefreshEventPill();
      __sgMiniToast("統合完了！会計 +" + addedSales + "件 ／ イベント +" + addedSess + "件", "info");
    } catch (e) {
      __sgMiniToast("JSONの読み込みに失敗しました", "error");
    }
  }

  window.__sgOpenEventBoardModal = async function (initialTab) {
    var existing = document.getElementById("sg-event-modal");
    if (existing) existing.parentNode.removeChild(existing);

    var modal = document.createElement("div");
    modal.id = "sg-event-modal";
    modal.style.cssText = "position:fixed;inset:0;z-index:9680;background:rgba(15,23,42,0.72);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:10px;box-sizing:border-box;";
    modal.innerHTML =
      '<div style="background:#fff;color:#0f172a;border-radius:22px;width:min(96vw,560px);max-height:92dvh;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 22px 52px rgba(0,0,0,0.34);font-family:system-ui,-apple-system,sans-serif;">' +
      '  <div style="padding:13px 16px;background:linear-gradient(135deg,#0284c7,#0369a1);color:#fff;display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
      '    <div><div style="font-weight:800;font-size:15px;">📅 イベント開始＆ライブ売上ボード</div><div style="font-size:11px;opacity:0.9;margin-top:2px;">終了時に自動ストック＋別端末データとのJSON統合にも対応</div></div>' +
      '    <button type="button" id="sg-ev-close" style="background:rgba(255,255,255,0.22);color:#fff;border:none;border-radius:10px;padding:6px 12px;font-weight:800;font-size:12px;cursor:pointer;">閉じる</button>' +
      '  </div>' +
      '  <div style="padding:10px 14px 0;background:#f8fafc;border-bottom:1px solid #e2e8f0;display:flex;gap:6px;">' +
      '    <button type="button" id="sg-ev-tab-now" style="flex:1;padding:9px;border:none;border-radius:10px 10px 0 0;font-size:12px;font-weight:800;cursor:pointer;">現在のイベント / 開始</button>' +
      '    <button type="button" id="sg-ev-tab-hist" style="flex:1;padding:9px;border:none;border-radius:10px 10px 0 0;font-size:12px;font-weight:800;cursor:pointer;">過去ストック・端末統合</button>' +
      '  </div>' +
      '  <div id="sg-ev-body" style="padding:14px;overflow-y:auto;flex:1;display:flex;flex-direction:column;gap:12px;"></div>' +
      '</div>';
    document.body.appendChild(modal);

    document.getElementById("sg-ev-close").addEventListener("click", function () { if (modal.parentNode) modal.parentNode.removeChild(modal); });
    modal.addEventListener("click", function (ev) { if (ev.target === modal && modal.parentNode) modal.parentNode.removeChild(modal); });

    var currentTab = initialTab || "now", body = document.getElementById("sg-ev-body"), lastEndedSummary = null;
    function syncTabs() {
      var tn = document.getElementById("sg-ev-tab-now"), th = document.getElementById("sg-ev-tab-hist");
      if (currentTab === "now") { tn.style.background = "#fff"; tn.style.color = "#0369a1"; th.style.background = "transparent"; th.style.color = "#64748b"; }
      else { th.style.background = "#fff"; th.style.color = "#0369a1"; tn.style.background = "transparent"; tn.style.color = "#64748b"; }
    }
    function buildTimelineHtml(rows) {
      if (!rows || rows.length === 0) return '<div style="padding:14px;text-align:center;font-size:12px;color:#64748b;background:#f8fafc;border:1px dashed #cbd5e1;border-radius:12px;">まだ会計はありません</div>';
      var shown = rows.slice(0, 20);
      return '<div style="border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">' +
        shown.map(function (r) {
          return '<div style="display:flex;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid #f1f5f9;"><span style="font:800 11px/1 monospace;color:#64748b;min-width:42px;">' + __sgEscapeHtml(r.shortTime) + '</span><div style="flex:1;min-width:0;"><div style="font-size:11px;font-weight:700;color:#0f172a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + (r.fromMerged ? '<span style="color:#4f46e5;">[統合]</span> ' : '') + __sgEscapeHtml(r.summary || "会計") + '</div><div style="font-size:10px;color:#64748b;">' + r.qty + '点</div></div><strong style="font:900 14px/1 monospace;color:#047857;">¥' + Number(r.total || 0).toLocaleString() + '</strong></div>';
        }).join("") + '</div>';
    }

    async function renderBody() {
      syncTabs();
      var sessStore = __sgLoadEventSessions();
      var dataset = await __sgCollectSalesDataset();
      var active = __sgGetActiveSession(sessStore);

      if (currentTab === "now") {
        if (lastEndedSummary) {
          var es = lastEndedSummary;
          body.innerHTML =
            '<div style="background:#ecfdf5;border:2px solid #10b981;border-radius:16px;padding:14px;display:flex;flex-direction:column;gap:10px;">' +
            '  <div style="font-size:13px;font-weight:900;color:#065f46;">✅ イベント終了＆ストック済：' + __sgEscapeHtml(es.name) + '</div>' +
            '  <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;"><div style="background:#fff;border-radius:10px;padding:8px;text-align:center;"><div style="font-size:10px;color:#64748b;">総売上(現金)</div><div style="font-size:16px;font-weight:900;color:#047857;font-family:monospace;">¥' + es.total.toLocaleString() + '</div></div><div style="background:#fff;border-radius:10px;padding:8px;text-align:center;"><div style="font-size:10px;color:#64748b;">会計数</div><div style="font-size:16px;font-weight:900;">' + es.txCount + '件</div></div><div style="background:#fff;border-radius:10px;padding:8px;text-align:center;"><div style="font-size:10px;color:#64748b;">販売点数</div><div style="font-size:16px;font-weight:900;">' + es.qty + '点</div></div></div>' +
            (es.floatAmount > 0 ? '<div style="background:#fef2f2;border:1px solid #ef4444;border-radius:10px;padding:8px;font-size:11px;font-weight:800;color:#991b1b;">⚠ 種銭（売上外）¥' + es.floatAmount.toLocaleString() + ' をレジから抜くのを忘れないでください！</div>' : '') +
            '  <div style="display:flex;flex-wrap:wrap;gap:6px;"><button type="button" id="sg-ev-end-cash" style="flex:1;padding:10px;border:none;border-radius:10px;background:#d97706;color:#fff;font-size:12px;font-weight:800;">💴 レジ締め</button><button type="button" id="sg-ev-end-exp" style="flex:1;padding:10px;border:none;border-radius:10px;background:#059669;color:#fff;font-size:12px;font-weight:800;">📊 CSV・表出力</button></div>' +
            '  <button type="button" id="sg-ev-end-next" style="padding:8px;border:1px solid #a7f3d0;border-radius:10px;background:#fff;color:#065f46;font-size:11px;font-weight:800;">次のイベントを開始する</button>' +
            '</div>';
          document.getElementById("sg-ev-end-cash").addEventListener("click", function () { if (modal.parentNode) modal.parentNode.removeChild(modal); window.__sgOpenCashCounterModal(es.name); });
          document.getElementById("sg-ev-end-exp").addEventListener("click", function () { if (modal.parentNode) modal.parentNode.removeChild(modal); window.__sgOpenExportModal("receipt", es.name); });
          document.getElementById("sg-ev-end-next").addEventListener("click", function () { lastEndedSummary = null; renderBody(); });
          return;
        }
        if (!active) {
          var today = new Date(), defaultName = today.getFullYear() + "/" + (today.getMonth() + 1) + "/" + today.getDate() + " イベント";
          body.innerHTML =
            '<div style="background:#f0f9ff;border:1px solid #bae6fd;border-radius:16px;padding:14px;display:flex;flex-direction:column;gap:10px;">' +
            '  <div style="font-size:13px;font-weight:900;color:#0369a1;">▶ 新しくイベントを開始する</div>' +
            '  <input id="sg-ev-new-name" type="text" value="' + __sgEscapeHtml(defaultName) + '" placeholder="例: ケモケット / 2026冬コミ" style="padding:10px 12px;border-radius:12px;border:1px solid #7dd3fc;font-size:13px;font-weight:700;" />' +
            '  <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;"><input id="sg-ev-new-float" type="number" inputmode="numeric" min="0" step="500" placeholder="種銭(任意)" style="padding:9px 10px;border-radius:12px;border:1px solid #fcd34d;font-size:13px;font-weight:800;font-family:monospace;" /><input id="sg-ev-new-memo" type="text" placeholder="メモ(卓番等)" style="padding:9px 10px;border-radius:12px;border:1px solid #cbd5e1;font-size:12px;" /></div>' +
            '  <button type="button" id="sg-ev-start-btn" style="padding:12px;border:none;border-radius:14px;background:#0284c7;color:#fff;font-size:14px;font-weight:900;cursor:pointer;">🚀 このイベントを開始する</button>' +
            '</div>' +
            '<div><div style="font-size:12px;font-weight:800;color:#334155;margin-bottom:6px;">🕒 アプリ内の直近の会計履歴</div>' + buildTimelineHtml(dataset.saleHeaders.slice(0, 8)) + '</div>';
          document.getElementById("sg-ev-start-btn").addEventListener("click", function () {
            var nm = (document.getElementById("sg-ev-new-name").value || "").trim() || defaultName;
            var flt = Math.max(0, Math.floor(__sgParseNum(document.getElementById("sg-ev-new-float").value) || 0));
            var memo = (document.getElementById("sg-ev-new-memo").value || "").trim();
            var sId = "EV_" + Date.now();
            sessStore.sessions.push({ id: sId, name: nm, startedAt: new Date().toISOString(), endedAt: "", memo: memo, floatAmount: flt });
            sessStore.activeSessionId = sId; __sgSaveEventSessions(sessStore);
            if (flt > 0) {
              var cStore = __sgLoadCashStore(), cEnt = __sgGetEventCashEntry(cStore, nm);
              cEnt.floatDirect = flt; cEnt.floatUseDirect = true; cEnt.floatTotal = flt; cEnt.floatSavedAt = new Date().toLocaleString("ja-JP"); cEnt.floatPulled = false; cStore.lastEventKey = nm; __sgSaveCashStore(cStore);
            }
            window.__sgRefreshEventPill(); __sgMiniToast("「" + nm + "」を開始しました！", "info"); renderBody();
          });
          return;
        }
        var evRows = dataset.saleHeaders.filter(function (h) { return h.sessionId === active.id || h.eventName === active.name; });
        var totalAmt = evRows.reduce(function (s, r) { return s + (Number(r.total) || 0); }, 0);
        var totalQty = evRows.reduce(function (s, r) { return s + (Number(r.qty) || 0); }, 0);
        body.innerHTML =
          '<div style="background:#ecfdf5;border:2px solid #10b981;border-radius:16px;padding:12px;display:flex;flex-direction:column;gap:8px;">' +
          '  <div style="display:flex;align-items:center;justify-content:space-between;"><div><span style="padding:2px 8px;border-radius:999px;background:#059669;color:#fff;font-size:10px;font-weight:900;">● 開催中</span> <strong style="font-size:15px;color:#065f46;margin-left:4px;">' + __sgEscapeHtml(active.name) + '</strong></div><button type="button" id="sg-ev-live-reload" style="padding:5px 9px;border:1px solid #6ee7b7;border-radius:8px;background:#fff;color:#047857;font-size:10px;font-weight:800;">更新</button></div>' +
          '  <div style="background:#fff;border-radius:12px;padding:10px;text-align:center;border:1px solid #a7f3d0;"><div style="font-size:10px;color:#047857;font-weight:700;">今回の現金売上 合計</div><div style="font-size:28px;font-weight:900;color:#065f46;font-family:monospace;">¥' + totalAmt.toLocaleString() + '</div><div style="font-size:11px;color:#475569;margin-top:2px;">会計 ' + evRows.length + '件 ／ 販売 ' + totalQty + '点</div></div>' +
          '</div>' +
          '<div><div style="font-size:12px;font-weight:800;color:#334155;margin-bottom:6px;">🕒 このイベントの直近の会計履歴</div>' + buildTimelineHtml(evRows) + '</div>' +
          '<div style="display:flex;gap:6px;"><button type="button" id="sg-ev-go-cash" style="flex:1;padding:10px;border:none;border-radius:12px;background:#d97706;color:#fff;font-size:12px;font-weight:800;">💴 種銭・レジ締め</button><button type="button" id="sg-ev-go-exp" style="flex:1;padding:10px;border:none;border-radius:12px;background:#059669;color:#fff;font-size:12px;font-weight:800;">📊 会計別・商品別出力</button></div>' +
          '<button type="button" id="sg-ev-end-ask" style="padding:10px;border:1px solid #fda4af;border-radius:12px;background:#fff1f2;color:#be123c;font-size:12px;font-weight:800;">⏹ このイベントを終了して集計をストック</button>' +
          '<div id="sg-ev-end-confirm" style="display:none;background:#fef2f2;border:1px solid #ef4444;border-radius:12px;padding:10px;font-size:11px;color:#991b1b;">「' + __sgEscapeHtml(active.name) + '」を終了して集計結果を過去履歴に保存しますか？<div style="display:flex;gap:6px;margin-top:8px;"><button type="button" id="sg-ev-end-yes" style="flex:1;padding:8px;border:none;border-radius:8px;background:#dc2626;color:#fff;font-weight:800;">はい、終了する</button><button type="button" id="sg-ev-end-no" style="flex:1;padding:8px;border:none;border-radius:8px;background:#e2e8f0;font-weight:700;">やめる</button></div></div>';
        document.getElementById("sg-ev-live-reload").addEventListener("click", renderBody);
        document.getElementById("sg-ev-go-cash").addEventListener("click", function () { if (modal.parentNode) modal.parentNode.removeChild(modal); window.__sgOpenCashCounterModal(active.name); });
        document.getElementById("sg-ev-go-exp").addEventListener("click", function () { if (modal.parentNode) modal.parentNode.removeChild(modal); window.__sgOpenExportModal("receipt", active.name); });
        document.getElementById("sg-ev-end-ask").addEventListener("click", function () { document.getElementById("sg-ev-end-confirm").style.display = "block"; });
        document.getElementById("sg-ev-end-no").addEventListener("click", function () { document.getElementById("sg-ev-end-confirm").style.display = "none"; });
        document.getElementById("sg-ev-end-yes").addEventListener("click", function () {
          active.endedAt = new Date().toISOString();
          active.summary = { total: totalAmt, txCount: evRows.length, qty: totalQty, closedAt: active.endedAt };
          sessStore.activeSessionId = ""; __sgSaveEventSessions(sessStore);
          lastEndedSummary = { name: active.name, total: totalAmt, txCount: evRows.length, qty: totalQty, floatAmount: active.floatAmount || 0 };
          window.__sgRefreshEventPill(); __sgMiniToast("イベント「" + active.name + "」の集計を保存しました", "info"); renderBody();
        });
        return;
      }

      // 過去ストック・複数端末統合タブ
      body.innerHTML =
        '<div style="background:#eef2ff;border:1px solid #c7d2fe;border-radius:14px;padding:11px;display:flex;flex-direction:column;gap:8px;">' +
        '  <div style="font-size:12px;font-weight:900;color:#312e81;">🔗 複数端末のデータ統合（オフラインJSON）</div>' +
        '  <div style="font-size:10px;color:#4338ca;line-height:1.4;">各端末で書き出したJSONを1台の端末で読み込むと、重複を除いて合算されます（現在、統合取込済: <b>' + dataset.mergedCount + '件</b>）。</div>' +
        '  <div style="display:flex;flex-wrap:wrap;gap:6px;">' +
        '    <button type="button" id="sg-ev-export-json" style="flex:1;min-width:130px;padding:8px;border:none;border-radius:9px;background:#4f46e5;color:#fff;font-size:11px;font-weight:800;cursor:pointer;">📤 この端末の記録を書き出し</button>' +
        '    <label style="flex:1;min-width:130px;padding:8px;border:1px solid #818cf8;border-radius:9px;background:#fff;color:#4338ca;font-size:11px;font-weight:800;cursor:pointer;text-align:center;">📥 別端末JSONを読み込み統合<input type="file" id="sg-ev-import-json" accept=".json" style="display:none;" /></label>' +
        '  </div>' +
        '</div>' +
        '<div style="display:flex;justify-content:flex-end;"><button type="button" id="sg-ev-all-csv" style="padding:7px 11px;border:none;border-radius:9px;background:#059669;color:#fff;font-size:11px;font-weight:800;cursor:pointer;">📊 全イベント一覧をCSV出力</button></div>' +
        '<div id="sg-ev-hist-list" style="display:flex;flex-direction:column;gap:8px;"></div>';

      document.getElementById("sg-ev-export-json").addEventListener("click", __sgExportBundleJson);
      document.getElementById("sg-ev-import-json").addEventListener("change", async function (ev) {
        if (ev.target.files && ev.target.files[0]) { await __sgImportBundleJson(ev.target.files[0]); renderBody(); }
      });
      document.getElementById("sg-ev-all-csv").addEventListener("click", function () {
        var tbl = __sgBuildExportTable(dataset, "__ALL__", "events", true);
        __sgDownloadCsv("safugaru_all_events_summary.csv", tbl.headers, tbl.rows);
        __sgMiniToast("全イベント一覧CSVを保存しました", "info");
      });

      var histList = document.getElementById("sg-ev-hist-list");
      var list = sessStore.sessions.slice().reverse();
      if (list.length === 0) {
        histList.innerHTML = '<div style="padding:20px;text-align:center;font-size:12px;color:#64748b;background:#f8fafc;border:1px dashed #cbd5e1;border-radius:14px;">まだ保存されたイベントはありません。</div>';
        return;
      }
      list.forEach(function (s) {
        var rows = dataset.saleHeaders.filter(function (h) { return h.sessionId === s.id || h.eventName === s.name; });
        var sum = rows.reduce(function (acc, r) { return acc + (Number(r.total) || 0); }, 0);
        var qty = rows.reduce(function (acc, r) { return acc + (Number(r.qty) || 0); }, 0);
        var isLive = s.id === sessStore.activeSessionId;
        var card = document.createElement("div");
        card.style.cssText = "border:1px solid " + (isLive ? "#10b981" : "#e2e8f0") + ";background:" + (isLive ? "#ecfdf5" : "#fff") + ";border-radius:14px;padding:11px;display:flex;flex-direction:column;gap:8px;";
        card.innerHTML =
          '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px;"><div><div style="font-size:13px;font-weight:900;">' + (isLive ? '<span style="color:#059669;">● </span>' : '') + __sgEscapeHtml(s.name) + '</div><div style="font-size:10px;color:#64748b;">' + __sgEscapeHtml(__sgFormatSaleDate(s.startedAt)) + ' 〜 ' + (s.endedAt ? __sgEscapeHtml(__sgFormatSaleDate(s.endedAt)) : '開催中') + '</div></div><strong style="font:900 17px/1 monospace;color:#047857;">¥' + sum.toLocaleString() + '</strong></div>' +
          '<div style="font-size:11px;color:#475569;">会計 <b>' + rows.length + '件</b> ／ 販売 <b>' + qty + '点</b>' + (s.floatAmount > 0 ? (' ／ 種銭 ¥' + s.floatAmount.toLocaleString()) : '') + '</div>' +
          '<div style="display:flex;flex-wrap:wrap;gap:6px;"><button type="button" data-act="exp" style="flex:1;padding:7px;border:none;border-radius:8px;background:#059669;color:#fff;font-size:11px;font-weight:800;">📊 会計別・商品別</button><button type="button" data-act="tl" style="padding:7px 10px;border:1px solid #cbd5e1;border-radius:8px;background:#f8fafc;font-size:11px;font-weight:700;">履歴</button>' + (isLive ? '' : '<button type="button" data-act="del" style="padding:7px 9px;border:1px solid #fecdd3;border-radius:8px;background:#fff1f2;color:#be123c;font-size:10px;font-weight:700;">削除</button>') + '</div>' +
          '<div data-slot="tl" style="display:none;"></div>' +
          '<div data-slot="del-conf" style="display:none;background:#fff1f2;border:1px solid #fb7185;border-radius:8px;padding:7px;font-size:10px;color:#881337;">一覧から削除しますか？<div style="display:flex;gap:5px;margin-top:5px;"><button type="button" data-del-ok="1" style="flex:1;padding:5px;border:none;border-radius:6px;background:#be123c;color:#fff;font-weight:800;">削除</button><button type="button" data-del-no="1" style="flex:1;padding:5px;border:none;border-radius:6px;background:#e2e8f0;font-weight:700;">やめる</button></div></div>';
        card.querySelector("[data-act='exp']").addEventListener("click", function () { if (modal.parentNode) modal.parentNode.removeChild(modal); window.__sgOpenExportModal("receipt", s.name); });
        card.querySelector("[data-act='tl']").addEventListener("click", function () { var tl = card.querySelector("[data-slot='tl']"); if (tl.style.display === "block") { tl.style.display = "none"; return; } tl.innerHTML = buildTimelineHtml(rows); tl.style.display = "block"; });
        var delBtn = card.querySelector("[data-act='del']");
        if (delBtn) {
          var dConf = card.querySelector("[data-slot='del-conf']");
          delBtn.addEventListener("click", function () { dConf.style.display = "block"; });
          card.querySelector("[data-del-no='1']").addEventListener("click", function () { dConf.style.display = "none"; });
          card.querySelector("[data-del-ok='1']").addEventListener("click", function () { sessStore.sessions = sessStore.sessions.filter(function (x) { return x.id !== s.id; }); __sgSaveEventSessions(sessStore); renderBody(); });
        }
        histList.appendChild(card);
      });
    }

    document.getElementById("sg-ev-tab-now").addEventListener("click", function () { currentTab = "now"; renderBody(); });
    document.getElementById("sg-ev-tab-hist").addEventListener("click", function () { currentTab = "hist"; renderBody(); });
    renderBody();
  };

  /* ---- 分離型 スプレッドシート出力モーダル ---- */
  window.__sgOpenExportModal = async function (defaultMode, preferredEvent) {
    var existing = document.getElementById("sg-export-modal");
    if (existing) existing.parentNode.removeChild(existing);
    var modal = document.createElement("div");
    modal.id = "sg-export-modal";
    modal.style.cssText = "position:fixed;inset:0;z-index:9650;background:rgba(15,23,42,0.68);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:10px;box-sizing:border-box;";
    modal.innerHTML =
      '<div style="background:#fff;color:#0f172a;border-radius:20px;width:min(96vw,820px);max-height:92dvh;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 20px 50px rgba(0,0,0,0.3);font-family:system-ui,-apple-system,sans-serif;">' +
      '  <div style="padding:13px 16px;background:#f8fafc;border-bottom:1px solid #e2e8f0;display:flex;align-items:center;justify-content:space-between;gap:8px;"><div><div style="font-weight:800;font-size:15px;">📊 イベント別 売上集計（会計別・全商品個別 分離出力）</div></div><button type="button" id="sg-exp-close" style="background:#e2e8f0;border:none;border-radius:10px;padding:6px 12px;font-weight:700;font-size:12px;">閉じる</button></div>' +
      '  <div style="padding:12px 14px;display:flex;flex-direction:column;gap:10px;overflow-y:auto;flex:1;">' +
      '    <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;"><select id="sg-exp-event" style="flex:1;min-width:170px;padding:8px 10px;border-radius:10px;border:1px solid #cbd5e1;font-size:12px;font-weight:700;background:#fff;"></select><label id="sg-exp-unsold-wrap" style="display:none;align-items:center;gap:5px;font-size:11px;font-weight:700;background:#f8fafc;border:1px solid #cbd5e1;padding:6px 9px;border-radius:10px;"><input type="checkbox" id="sg-exp-include-unsold" checked /> 0個も含める</label></div>' +
      '    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:5px;background:#f1f5f9;padding:4px;border-radius:12px;"><button type="button" data-exp-mode="receipt" style="border:none;border-radius:9px;padding:8px 6px;font-size:11px;font-weight:800;">① 会計ごとの集計</button><button type="button" data-exp-mode="product" style="border:none;border-radius:9px;padding:8px 6px;font-size:11px;font-weight:800;">② 全商品の個別集計</button><button type="button" data-exp-mode="events" style="border:none;border-radius:9px;padding:8px 6px;font-size:11px;font-weight:800;">③ イベント別合計</button></div>' +
      '    <div id="sg-exp-stats" style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;"></div>' +
      '    <div style="display:flex;flex-wrap:wrap;gap:6px;"><button type="button" id="sg-exp-csv" style="flex:1;background:#059669;color:#fff;border:none;border-radius:11px;padding:10px;font-weight:800;font-size:12px;">📥 この表をCSV保存</button><button type="button" id="sg-exp-tsv" style="flex:1;background:#0f172a;color:#fff;border:none;border-radius:11px;padding:10px;font-weight:800;font-size:12px;">📋 この表を貼付用コピー</button></div>' +
      '    <div id="sg-exp-table-wrap" style="border:1px solid #e2e8f0;border-radius:12px;overflow:auto;max-height:42dvh;"></div>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(modal);
    document.getElementById("sg-exp-close").addEventListener("click", function () { if (modal.parentNode) modal.parentNode.removeChild(modal); });
    modal.addEventListener("click", function (ev) { if (ev.target === modal && modal.parentNode) modal.parentNode.removeChild(modal); });

    var dataset = await __sgCollectSalesDataset();
    var evSel = document.getElementById("sg-exp-event"), unsoldChk = document.getElementById("sg-exp-include-unsold"), unsoldWrap = document.getElementById("sg-exp-unsold-wrap");
    var curMode = (defaultMode === "product" || defaultMode === "events") ? defaultMode : "receipt";
    var optAll = document.createElement("option"); optAll.value = "__ALL__"; optAll.textContent = "すべてのイベント（全 " + dataset.salesCount + " 会計）"; evSel.appendChild(optAll);
    dataset.eventNames.forEach(function (nm) { var o = document.createElement("option"); o.value = nm; o.textContent = nm; evSel.appendChild(o); });
    if (preferredEvent && dataset.eventNames.indexOf(preferredEvent) !== -1) evSel.value = preferredEvent;
    var currentTable = { headers: [], rows: [], stats: { txCount: 0, totalQty: 0, totalAmount: 0 } };
    function renderExp() {
      modal.querySelectorAll("[data-exp-mode]").forEach(function (b) { var active = b.getAttribute("data-exp-mode") === curMode; b.style.background = active ? "#fff" : "transparent"; b.style.color = active ? "#0f172a" : "#64748b"; });
      unsoldWrap.style.display = curMode === "product" ? "inline-flex" : "none";
      currentTable = __sgBuildExportTable(dataset, evSel.value, curMode, unsoldChk.checked);
      document.getElementById("sg-exp-stats").innerHTML =
        '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:8px;text-align:center;"><div style="font-size:10px;color:#64748b;font-weight:700;">会計件数</div><div style="font-size:16px;font-weight:800;">' + currentTable.stats.txCount + '件</div></div>' +
        '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:8px;text-align:center;"><div style="font-size:10px;color:#64748b;font-weight:700;">販売点数</div><div style="font-size:16px;font-weight:800;">' + currentTable.stats.totalQty + '点</div></div>' +
        '<div style="background:#fff7ed;border:1px solid #fed7aa;border-radius:10px;padding:8px;text-align:center;"><div style="font-size:10px;color:#c2410c;font-weight:700;">現金売上合計</div><div style="font-size:16px;font-weight:800;color:#9a3412;">¥' + currentTable.stats.totalAmount.toLocaleString() + '</div></div>';
      var wrap = document.getElementById("sg-exp-table-wrap");
      if (currentTable.rows.length === 0) { wrap.innerHTML = '<div style="padding:20px;text-align:center;font-size:12px;color:#64748b;">対象データがありません。</div>'; return; }
      var html = '<table style="width:100%;border-collapse:collapse;font-size:11px;white-space:nowrap;"><thead><tr>' + currentTable.headers.map(function (h) { return '<th style="position:sticky;top:0;background:#f1f5f9;padding:7px 8px;border-bottom:1px solid #cbd5e1;text-align:left;font-weight:800;">' + __sgEscapeHtml(h) + '</th>'; }).join("") + '</tr></thead><tbody>' + currentTable.rows.slice(0, 150).map(function (r) { return '<tr>' + r.map(function (c) { return '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;">' + __sgEscapeHtml(c) + '</td>'; }).join("") + '</tr>'; }).join("") + '</tbody></table>';
      wrap.innerHTML = html;
    }
    modal.querySelectorAll("[data-exp-mode]").forEach(function (b) { b.addEventListener("click", function () { curMode = b.getAttribute("data-exp-mode"); renderExp(); }); });
    evSel.addEventListener("change", renderExp); unsoldChk.addEventListener("change", renderExp); renderExp();
    document.getElementById("sg-exp-csv").addEventListener("click", function () { if (currentTable.rows.length === 0) return; __sgDownloadCsv("safugaru_" + curMode + ".csv", currentTable.headers, currentTable.rows); __sgMiniToast("CSVを保存しました", "info"); });
    document.getElementById("sg-exp-tsv").addEventListener("click", function () {
      var lines = [currentTable.headers.map(__sgTsvCell).join("\t")];
      currentTable.rows.forEach(function (r) { lines.push(r.map(__sgTsvCell).join("\t")); });
      __sgMiniToast(__sgCopyText(lines.join("\n")) ? "コピーしました" : "コピー失敗", "info");
    });
  };

  /* ---- 右上バージョンバッジ＆左上イベントピル＆便利メニュー ---- */
  function __sgEnsureInjectedStyles() {
    if (document.getElementById("sg-injected-style")) return;
    var st = document.createElement("style"); st.id = "sg-injected-style";
    st.textContent = [
      "[data-sg-guest-hidden='1'] { display: none !important; }",
      "[data-sg-inv-series-hidden='1'] { display: none !important; }",
      "[data-sg-inv-edit-hidden='1'] { display: none !important; }",
      ".sg-additive-btn::before { content: '+'; font-weight: 800; margin-right: 1px; }",
      "#sg-ver-badge { position: fixed; top: calc(env(safe-area-inset-top, 0px) + 6px); right: 6px; z-index: 8800; display: inline-flex; align-items: center; gap: 4px; padding: 4px 9px; border-radius: 999px; background: rgba(15,23,42,0.88); color: #fff; border: 1px solid rgba(255,255,255,0.24); font: 800 10px/1.1 ui-monospace,SFMono-Regular,Menlo,monospace; box-shadow: 0 3px 10px rgba(15,23,42,0.24); cursor: pointer; touch-action: manipulation; }",
      "#sg-event-pill { position: fixed; top: calc(env(safe-area-inset-top, 0px) + 6px); left: 6px; z-index: 8800; display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; border-radius: 999px; background: rgba(15,23,42,0.86); color: #fff; border: 1px solid rgba(255,255,255,0.22); font: 800 10px/1.1 system-ui,-apple-system,sans-serif; max-width: 68vw; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; box-shadow: 0 3px 10px rgba(15,23,42,0.24); cursor: pointer; touch-action: manipulation; }"
    ].join("\n");
    document.head.appendChild(st);
  }

  function __sgOpenUtilModal() {
    var existing = document.getElementById("sg-util-modal");
    if (existing) { existing.style.display = "flex"; __sgSyncGuestButtonsAndBanner(); __sgSyncStockBackupButton(); return; }
    var modal = document.createElement("div"); modal.id = "sg-util-modal";
    modal.style.cssText = "position:fixed;inset:0;z-index:9600;background:rgba(15,23,42,0.65);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box;";
    modal.innerHTML =
      '<div style="background:#fff;color:#0f172a;border-radius:22px;width:min(94vw,430px);max-height:90dvh;overflow-y:auto;padding:16px;box-shadow:0 20px 45px rgba(0,0,0,0.28);font-family:system-ui,-apple-system,sans-serif;display:flex;flex-direction:column;gap:11px;">' +
      '  <div style="display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #e2e8f0;padding-bottom:10px;"><div><div style="font-weight:800;font-size:15px;">さふがる工房 POS 便利メニュー</div><div style="font-size:11px;color:#64748b;">バージョン: <strong style="color:#ea580c;font-family:monospace;">' + __sgEscapeHtml(window.__SG_APP_VERSION__) + '</strong></div></div><button type="button" id="sg-util-close" style="background:#e2e8f0;border:none;border-radius:10px;padding:6px 12px;font-weight:700;font-size:12px;">閉じる</button></div>' +
      '  <button type="button" id="sg-util-open-event" style="background:#0284c7;color:#fff;border:none;border-radius:12px;padding:11px;font-weight:800;font-size:13px;">📅 イベント開始・ライブ売上・端末統合</button>' +
      '  <button type="button" id="sg-util-open-undo" style="background:#e11d48;color:#fff;border:none;border-radius:12px;padding:11px;font-weight:800;font-size:13px;">↩ 1つ前の会計を取り消し</button>' +
      '  <button type="button" id="sg-util-open-cash" style="background:#d97706;color:#fff;border:none;border-radius:12px;padding:11px;font-weight:800;font-size:13px;">💴 種銭＆レジ締め金種カウンター</button>' +
      '  <div style="display:flex;gap:6px;"><button type="button" id="sg-util-open-exp-rcpt" style="flex:1;background:#059669;color:#fff;border:none;border-radius:10px;padding:10px;font-weight:800;font-size:11px;">📊 会計ごとの集計</button><button type="button" id="sg-util-open-exp-prod" style="flex:1;background:#047857;color:#fff;border:none;border-radius:10px;padding:10px;font-weight:800;font-size:11px;">📊 全商品の個別集計</button></div>' +
      '  <div style="background:#eef2ff;border:1px solid #c7d2fe;border-radius:14px;padding:11px;display:flex;flex-direction:column;gap:6px;"><div style="font-weight:800;font-size:12px;color:#312e81;">👤 サフガル工房メンバー</div><div id="sg-util-guest-meta" style="font-size:10px;color:#4338ca;"></div><button type="button" id="sg-util-guest-toggle" style="border:none;border-radius:10px;padding:8px;font-weight:800;font-size:12px;"></button><button type="button" id="sg-util-guest-resnap" style="background:#fff;color:#4338ca;border:1px solid #a5b4fc;border-radius:10px;padding:7px;font-weight:700;font-size:11px;">今の全商品を非表示基準に取り直す</button></div>' +
      '  <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:14px;padding:11px;display:flex;flex-direction:column;gap:6px;"><div style="font-weight:800;font-size:12px;">🧪 テスト用：全在庫一括 +10</div><div id="sg-stock-backup-info" style="font-size:10px;color:#64748b;"></div><button type="button" id="sg-btn-plus10-ask" style="background:#f59e0b;color:#fff;border:none;border-radius:10px;padding:8px;font-weight:800;font-size:12px;">全商品の在庫を +10 にする</button><button type="button" id="sg-btn-restore-stock" style="background:#fff;color:#92400e;border:1px solid #fcd34d;border-radius:10px;padding:7px;font-weight:700;font-size:11px;">↩ 直前の在庫に元に戻す</button></div>' +
      '</div>';
    document.body.appendChild(modal);
    document.getElementById("sg-util-close").addEventListener("click", function () { modal.style.display = "none"; });
    modal.addEventListener("click", function (ev) { if (ev.target === modal) modal.style.display = "none"; });
    document.getElementById("sg-util-open-event").addEventListener("click", function () { modal.style.display = "none"; window.__sgOpenEventBoardModal("now"); });
    document.getElementById("sg-util-open-undo").addEventListener("click", function () { modal.style.display = "none"; window.__sgOpenQuickUndoModal(); });
    document.getElementById("sg-util-open-cash").addEventListener("click", function () { modal.style.display = "none"; window.__sgOpenCashCounterModal(); });
    document.getElementById("sg-util-open-exp-rcpt").addEventListener("click", function () { modal.style.display = "none"; window.__sgOpenExportModal("receipt"); });
    document.getElementById("sg-util-open-exp-prod").addEventListener("click", function () { modal.style.display = "none"; window.__sgOpenExportModal("product"); });
    document.getElementById("sg-util-guest-toggle").addEventListener("click", function () { __sgToggleGuestMode(); });
    document.getElementById("sg-util-guest-resnap").addEventListener("click", async function () { await __sgRefreshGuestSnapshot(); });
    document.getElementById("sg-btn-plus10-ask").addEventListener("click", async function () { await __sgAdjustAllStockPlus10(); });
    document.getElementById("sg-btn-restore-stock").addEventListener("click", async function () { await __sgRestoreStockBackup(); });
    __sgSyncGuestButtonsAndBanner(); __sgSyncStockBackupButton();
  }

  function __sgInitVersionAndObservers() {
    if (window.__sgPatchUiInitDone) return;
    window.__sgPatchUiInitDone = true;
    __sgEnsureInjectedStyles();
    __sgInitAdditiveDeposit();

    if (SG_CFG.enableVersionBadge !== false && !document.getElementById("sg-ver-badge")) {
      var badge = document.createElement("button"); badge.type = "button"; badge.id = "sg-ver-badge";
      badge.textContent = window.__SG_APP_VERSION__ + " ⚙";
      badge.addEventListener("click", function (ev) { ev.preventDefault(); ev.stopPropagation(); __sgOpenUtilModal(); });
      document.body.appendChild(badge);
    }
    // ★ 左上のリアルタイム売上ピルは不要なため表示しない（残っていれば削除）
    var oldPill = document.getElementById("sg-event-pill");
    if (oldPill && oldPill.parentNode) oldPill.parentNode.removeChild(oldPill);

    var obsTimer = null;
    function scheduleDomSync() {
      if (obsTimer) return;
      obsTimer = setTimeout(function () {
        obsTimer = null;
        __sgDecorateDepositButtons();
        __sgInjectGuestButtonNextToSoldOut();
        if (SG_CFG.enableInventoryTools !== false) window.__sgInjectInventoryControls();
        if (SG_CFG.enableGuestMode !== false) window.__sgApplyGuestFilter();
        if (SG_CFG.enableEventBoard !== false) window.__sgRefreshEventPill();
      }, 260);
    }
    scheduleDomSync();
    if (typeof MutationObserver !== "undefined" && document.body) {
      var mo = new MutationObserver(function (mutations) {
        if (window.__sgMutating) return;
        for (var i = 0; i < mutations.length; i++) {
          var m = mutations[i];
          if (m.type === "childList" && m.addedNodes && m.addedNodes.length > 0 && !__sgIsOwnEl(m.target)) {
            scheduleDomSync(); break;
          }
        }
      });
      mo.observe(document.body, { childList: true, subtree: true });
    }
    document.addEventListener("click", function (ev) { if (!__sgIsOwnEl(ev.target)) setTimeout(scheduleDomSync, 280); }, true);
    __sgSyncGuestButtonsAndBanner();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", __sgInitVersionAndObservers);
  else __sgInitVersionAndObservers();

  /* ---- QRスキャン処理 ---- */
  async function __sgHandleScannedCodeImpl(raw) {
    if (window.__sgQrInFlight) return;
    window.__sgQrInFlight = true;
    try {
      var parsed = __sgExtractRawKey(raw);
      if (!parsed.raw) { __sgSetStatus("QRコードが空です"); return; }
      var cooldownMs = Number(SG_CFG.cooldownMs || 3000), now = Date.now();
      if (window.__sgLastCode === parsed.raw && now - (window.__sgLastTime || 0) < cooldownMs) return;

      var sources = await __sgLoadProductSources();
      var match = await __sgMatchProductBest(sources, parsed);
      if (!match || !match.p) { __sgSetStatus("未登録コード: " + (parsed.codeParam || parsed.raw)); return; }

      var target = match.p, sourceLabel = match.source || "不明", cartRef = __sgGetCartArray();
      var beforeQty = __sgCountCartQty(cartRef), beforeStock = __sgReadStock(target);
      var added = false, method = "", outOfStock = false;

      if (SG_CFG.enableGuestMode !== false) {
        var gState = __sgLoadGuestState();
        if (gState.active && __sgIsProductHiddenByGuest(target, gState, __sgBuildSeedIdSet())) {
          if (SG_CFG.enableOosSound !== false) window.__sgPlayOutOfStockSound();
          __sgMiniToast("メンバーモード中は非表示: " + (target.name || target.id), "warn");
          return;
        }
      }

      if (beforeStock !== null && beforeStock <= 0) {
        outOfStock = true;
        if (SG_CFG.enableOosSound !== false) window.__sgPlayOutOfStockSound();
        __sgMiniToast("在庫切れ: " + (target.name || target.id), "error");
        __sgSetStatus("在庫切れ: " + (target.name || target.id) + "（取得元: " + sourceLabel + "）");
        return;
      }

      __sgSyncProductToMemory(target, match.extraIds);
      var preferredFns = SG_CFG.cartFn ? [SG_CFG.cartFn] : [];
      if (preferredFns.length > 0) {
        var pfn = __sgGetFnByName(preferredFns[0]);
        if (pfn) {
          try { await __sgCallByParamHint(pfn, target); if (cartRef === null || __sgCountCartQty(__sgGetCartArray()) > beforeQty) { added = true; method = preferredFns[0]; } } catch (e) {}
        }
      }
      if (!added) {
        var btn = __sgFindRegisterDomButton(target, match.extraIds);
        if (btn && typeof btn.click === "function") {
          btn.click();
          for (var w = 0; w < 6; w++) {
            await new Promise(function (r) { setTimeout(r, 50); });
            if (cartRef === null || __sgCountCartQty(__sgGetCartArray()) > beforeQty || (beforeStock !== null && __sgReadStock(target) < beforeStock)) { added = true; method = "DOM"; break; }
          }
        }
      }
      if (!added) {
        var commonCartFns = ["addToCart", "addItemToCart", "addProductToCart", "addCartItem", "pushToCart", "incrementCartItem", "addToOrder", "selectProductForCart", "handleAddToCart", "registerAddItem", "addItem"];
        for (var fi = 0; fi < commonCartFns.length; fi++) {
          var fname = commonCartFns[fi]; if (preferredFns.indexOf(fname) !== -1) continue;
          var fn = __sgGetFnByName(fname); if (!fn) continue;
          try { await __sgCallByParamHint(fn, target); if (cartRef === null || __sgCountCartQty(__sgGetCartArray()) > beforeQty) { added = true; method = fname; break; } } catch (e) {}
        }
      }
      if (!added && Array.isArray(cartRef)) {
        var existing = cartRef.find(function (it) { return it && (String(it.id) === String(target.id) || String(it.productId) === String(target.id)); });
        if (existing) { existing.qty = Number(existing.qty || existing.quantity || 1) + 1; }
        else { cartRef.push({ id: target.id, productId: target.id, code: target.code || target.id, name: target.name || target.id, price: Number(target.price || 0), qty: 1, quantity: 1 }); }
        if (beforeStock !== null) { target.stock = Math.max(0, beforeStock - 1); await __sgSaveProductToDb(target); __sgSyncProductToMemory(target, match.extraIds); }
        added = true; method = "cart";
      }
      if (added) {
        window.__sgLastCode = parsed.raw; window.__sgLastTime = now;
        if (method === "cart") __sgRefreshPosScreens();
        __sgPlaySound();
        __sgSetStatus("カート追加済(" + method + "): " + (target.name || target.id));
      } else if (!outOfStock) {
        __sgSetStatus("商品発見(カート関数未検出): " + (target.name || target.id));
      }
    } catch (err) { __sgSetStatus("読取エラー: " + (err && err.message ? err.message : err)); }
    finally { window.__sgQrInFlight = false; }
  }
  window.handleScannedCode = __sgHandleScannedCodeImpl;
})();
/* === SAFUGARU_QR_PATCH_END === */
