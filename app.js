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
  var SG_CFG = {"cartFn":"addToRegisterCart","soundFn":"playBeep","renderFn":"updateStickyCartBar","saveFn":"saveProduct","cooldownMs":3000,"forceBeep":false,"appVersion":"v3.7","buildStamp":"2026/12/22 08:59","enableAdditiveDeposit":true,"enableOosSound":true,"enableVersionBadge":true,"enableGuestMode":true,"enableCashCounter":true,"enableUndoSale":true,"enableOwnerTags":true};
  window.__SG_APP_VERSION__ = SG_CFG.appVersion || "v3.7";
  window.__SG_BUILD_STAMP__ = SG_CFG.buildStamp || "";
  var __SG_OWNER_TAGS = ["サフガル工房", "ゲスト", "狼と羊工房", "焼肉ま工房", "小休み工房"];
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
            if (imgs[keys[i]]) {
              imgVal = imgs[keys[i]];
              break;
            }
          }
          if (imgVal) {
            keys.forEach(function (k) {
              if (!imgs[k]) imgs[k] = imgVal;
            });
          }
        });
      });
    } catch (e) {
      console.warn("[Safugaru Image Alias]", e);
    }
  };
  window.__sgSyncImageAliases();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", window.__sgSyncImageAliases);
  }

  // 2) Web Audio API レジ音（アプリ側に既存音関数が無い場合のフォールバック）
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
    } catch (e) {
      console.warn("[Safugaru Beep]", e);
    }
  };

  // 2-b) 在庫切れ専用エラー音（低めの二重ブザー「ブッ・ブー」＋バイブレーション）
  window.__sgPlayOutOfStockSound = function () {
    try {
      if (navigator.vibrate) navigator.vibrate([110, 60, 140]);
    } catch (e) {}
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!window.__sgAudioCtx) window.__sgAudioCtx = new AC();
      var ctx = window.__sgAudioCtx;
      if (ctx.state === "suspended") ctx.resume().catch(function () {});
      var t = ctx.currentTime;
      var tones = [
        { start: 0.0, dur: 0.12, f1: 245, f2: 215 },
        { start: 0.15, dur: 0.24, f1: 185, f2: 145 }
      ];
      tones.forEach(function (tn) {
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
    } catch (e) {
      console.warn("[Safugaru OOS Beep]", e);
    }
  };

  // アプリ内ミニトースト通知（alert()不使用・タップを妨げない）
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
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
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
      if (fn) {
        try {
          fn();
          return tried[i];
        } catch (e) {}
      }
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
      var ref = (0, eval)("typeof " + name + " === 'function' ? " + name + " : null");
      return ref;
    } catch (e) {
      return null;
    }
  }

  function __sgGetVarByName(name) {
    if (!name || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) return undefined;
    try {
      if (window[name] !== undefined) return window[name];
      return (0, eval)("typeof " + name + " !== 'undefined' ? " + name + " : undefined");
    } catch (e) {
      return undefined;
    }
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
      } catch (e) {
        return { raw: text, codeParam: "", isUrl: true };
      }
    }
    return { raw: text, codeParam: text, isUrl: false };
  }

  // 在庫数などの数値を安全にパース（全角数字・カンマ・空文字に対応）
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

  // IndexedDB の最新在庫データを取得（メモリ配列や SEED_PRODUCTS より最優先）
  async function __sgReadStoreAll(storeName) {
    var getAllFn = __sgGetFnByName("getAllFromStore");
    if (getAllFn) {
      try {
        var rows = await getAllFn(storeName);
        if (Array.isArray(rows) && rows.length > 0) {
          return { rows: rows, source: "IndexedDB" };
        }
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
          req.onsuccess = function () {
            if (!done) { done = true; clearTimeout(timer); resolve(Array.isArray(req.result) ? req.result : []); }
          };
          req.onerror = function () {
            if (!done) { done = true; clearTimeout(timer); resolve([]); }
          };
        } catch (e) {
          if (!done) { done = true; clearTimeout(timer); resolve([]); }
        }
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
          }).catch(function () {
            if (!done) { done = true; clearTimeout(timer); resolve([]); }
          });
        });
        for (var i = 0; i < dbInfos.length; i++) {
          var info = dbInfos[i];
          if (!info || !info.name) continue;
          var foundRows = await new Promise(function (resolve) {
            var done = false;
            var timer = setTimeout(function () { if (!done) { done = true; resolve([]); } }, 1500);
            try {
              var req = info.version ? window.indexedDB.open(info.name, info.version) : window.indexedDB.open(info.name);
              req.onupgradeneeded = function (ev) {
                try { ev.target.transaction.abort(); } catch (e) {}
              };
              req.onerror = function () { if (!done) { done = true; clearTimeout(timer); resolve([]); } };
              req.onblocked = function () { if (!done) { done = true; clearTimeout(timer); resolve([]); } };
              req.onsuccess = function () {
                var d = req.result;
                try {
                  if (!d.objectStoreNames || !d.objectStoreNames.contains(storeName)) {
                    d.close();
                    if (!done) { done = true; clearTimeout(timer); resolve([]); }
                    return;
                  }
                  var tx = d.transaction(storeName, "readonly");
                  var gReq = tx.objectStore(storeName).getAll();
                  gReq.onsuccess = function () {
                    var res = Array.isArray(gReq.result) ? gReq.result : [];
                    try { d.close(); } catch (e) {}
                    if (!done) { done = true; clearTimeout(timer); resolve(res); }
                  };
                  gReq.onerror = function () {
                    try { d.close(); } catch (e) {}
                    if (!done) { done = true; clearTimeout(timer); resolve([]); }
                  };
                } catch (e) {
                  try { d.close(); } catch (e2) {}
                  if (!done) { done = true; clearTimeout(timer); resolve([]); }
                }
              };
            } catch (e) {
              if (!done) { done = true; clearTimeout(timer); resolve([]); }
            }
          });
          if (foundRows.length > 0) {
            return { rows: foundRows, source: "IDB:" + info.name };
          }
        }
      } catch (e) {}
    }

    return { rows: [], source: "" };
  }

  async function __sgReadDbProducts() {
    return await __sgReadStoreAll("products");
  }

  // 全ストア一覧から売上・イベントストアを自動検出して読み込む
  async function __sgDiscoverStoresData(candidateNames) {
    for (var i = 0; i < candidateNames.length; i++) {
      var res = await __sgReadStoreAll(candidateNames[i]);
      if (res.rows && res.rows.length > 0) {
        return { rows: res.rows, storeName: candidateNames[i] };
      }
    }
    return { rows: [], storeName: "" };
  }

  // IndexedDB からレコードと主キー（inline / out-of-line 両対応）を安全に全件取得
  async function __sgReadStoreEntries(storeName) {
    function readFromDbObj(d, sourceLabel) {
      return new Promise(function (resolve) {
        var done = false;
        var timer = setTimeout(function () { if (!done) { done = true; resolve([]); } }, 1800);
        try {
          if (!d.objectStoreNames || !d.objectStoreNames.contains(storeName)) {
            if (!done) { done = true; clearTimeout(timer); resolve([]); }
            return;
          }
          var tx = d.transaction(storeName, "readonly");
          var os = tx.objectStore(storeName);
          var out = [];
          var req = os.openCursor();
          req.onsuccess = function (ev) {
            var cur = ev.target.result;
            if (cur) {
              out.push({ key: cur.primaryKey, value: cur.value, seq: out.length, source: sourceLabel });
              cur.continue();
            } else if (!done) {
              done = true;
              clearTimeout(timer);
              resolve(out);
            }
          };
          req.onerror = function () {
            if (!done) { done = true; clearTimeout(timer); resolve([]); }
          };
        } catch (e) {
          if (!done) { done = true; clearTimeout(timer); resolve([]); }
        }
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
            } catch (e) {
              if (!done) { done = true; clearTimeout(timer); resolve([]); }
            }
          });
          if (entries.length > 0) return entries;
        }
      } catch (e) {}
    }
    return [];
  }

  // IndexedDB から指定キーのレコードを1件削除
  async function __sgDeleteFromStore(storeName, key) {
    if (key === undefined || key === null) return false;
    var delFns = ["deleteFromStore", "removeFromStore", "deleteOne", "deleteRecord"];
    for (var fi = 0; fi < delFns.length; fi++) {
      var fn = __sgGetFnByName(delFns[fi]);
      if (!fn) continue;
      try {
        await fn(storeName, key);
        return true;
      } catch (e) {}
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
                if (!d.objectStoreNames || !d.objectStoreNames.contains(storeName)) {
                  try { d.close(); } catch (e) {}
                  resolve(false);
                  return;
                }
                try {
                  var tx = d.transaction(storeName, "readwrite");
                  var dReq = tx.objectStore(storeName).delete(key);
                  dReq.onsuccess = function () { try { d.close(); } catch (e) {} resolve(true); };
                  dReq.onerror = function () { try { d.close(); } catch (e) {} resolve(false); };
                } catch (e) {
                  try { d.close(); } catch (e2) {}
                  resolve(false);
                }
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

    // IndexedDB を最優先にしつつ、未登録のメモリ項目・より新しい updatedAt を持つメモリ項目を統合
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

  // DOMクリック / 既存カート追加関数を呼ぶ前にメモリ配列側へ最新在庫を反映
  function __sgSyncProductToMemory(target, extraIds) {
    if (!target) return;
    var matchIds = __sgCollectIds(target).concat(extraIds || []);
    var matchSet = Object.create(null);
    matchIds.forEach(function (id) { matchSet[String(id)] = true; });
    var latestStock = __sgReadStock(target);

    var arrays = __sgGetProductArrays();
    arrays.forEach(function (arr) {
      for (var i = 0; i < arr.length; i++) {
        var item = arr[i];
        if (!item) continue;
        var itemIds = __sgCollectIds(item);
        var hit = false;
        for (var j = 0; j < itemIds.length; j++) {
          if (matchSet[itemIds[j]]) { hit = true; break; }
        }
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

    // 1) 完全一致 / URL完全一致
    for (var j = 0; j < fields.length; j++) {
      if (fields[j] != null && String(fields[j]).trim() === key) return 1;
    }
    if (parsed.isUrl && p.boothUrl && String(p.boothUrl).trim() === parsed.raw) return 1;

    // 2) 大文字小文字無視一致
    for (var j2 = 0; j2 < fields.length; j2++) {
      if (fields[j2] != null && String(fields[j2]).trim().toLowerCase() === keyLow) return 2;
    }

    // 3) 区切り記号（_ や -）を無視した一致（例: V_2 <-> V2）
    if (keyNorm) {
      for (var j3 = 0; j3 < fields.length; j3++) {
        if (fields[j3] != null && __sgNormalizeCode(fields[j3]) === keyNorm) return 3;
      }
    }

    // 4) BOOTH URL のアイテムID部分一致 / 商品名完全一致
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
    var aIds = __sgCollectIds(a);
    var bIds = __sgCollectIds(b);
    for (var i = 0; i < aIds.length; i++) {
      if (bIds.indexOf(aIds[i]) !== -1) return true;
    }
    var aName = String(a.name || "").trim();
    var bName = String(b.name || "").trim();
    if (aName && bName && aName === bName) {
      var aPrice = __sgParseNum(a.price);
      var bPrice = __sgParseNum(b.price);
      if (aPrice === null || bPrice === null || aPrice === bPrice) return true;
    }
    return false;
  }

  // 全候補を集めて「実データ・在庫あり・強一致・最新updatedAt」を最優先で採用
  async function __sgMatchProductBest(sources, parsed) {
    var master = sources.master || [];
    var seedList = sources.seedList || [];
    var cands = [];
    var candIdx = Object.create(null);

    function pushCand(entry, score, extraIds) {
      var key = (entry.p && entry.p.id != null) ? String(entry.p.id) : ("__idx_" + cands.length);
      if (candIdx[key] !== undefined) {
        var cur = cands[candIdx[key]];
        if (score < cur.score) cur.score = score;
        if (extraIds) {
          extraIds.forEach(function (eid) {
            if (cur.extraIds.indexOf(eid) === -1) cur.extraIds.push(eid);
          });
        }
        return;
      }
      candIdx[key] = cands.length;
      cands.push({
        entry: { p: entry.p, source: entry.source, isLive: entry.isLive },
        score: score,
        extraIds: extraIds ? extraIds.slice() : []
      });
    }

    // 1) 実データ（IndexedDB / メモリ）から直接一致する候補を全収集
    for (var i = 0; i < master.length; i++) {
      var sc = __sgScoreMatch(master[i].p, parsed);
      if (sc > 0) pushCand(master[i], sc, __sgCollectIds(master[i].p));
    }

    // 2) SEED_PRODUCTS 経由のクロス逆引き（QRは新ID V2 だが、IndexedDBには旧ID g_2 で保存されているケースを救済）
    var seedMatches = [];
    for (var s = 0; s < seedList.length; s++) {
      var ssc = __sgScoreMatch(seedList[s], parsed);
      if (ssc > 0) seedMatches.push({ p: seedList[s], score: ssc });
    }
    for (var sm = 0; sm < seedMatches.length; sm++) {
      var sp = seedMatches[sm].p;
      var sIds = __sgCollectIds(sp);
      for (var mi = 0; mi < master.length; mi++) {
        if (__sgIsSameProductLoose(sp, master[mi].p)) {
          pushCand(master[mi], Math.max(2, seedMatches[sm].score), sIds);
        }
      }
    }

    // 3) 既にヒットした実データと同名・同価格の別IDレコード（旧ID/新IDの二重登録）も候補に追加
    var baseSnap = cands.slice();
    for (var bi = 0; bi < baseSnap.length; bi++) {
      var bp = baseSnap[bi].entry.p;
      var bIds = baseSnap[bi].extraIds;
      for (var mj = 0; mj < master.length; mj++) {
        if (__sgIsSameProductLoose(bp, master[mj].p)) {
          pushCand(master[mj], 4, bIds);
        }
      }
    }

    // 4) 候補があれば getOneFromStore("products", id) で最新レコードを再確認してから最適候補を選択
    if (cands.length > 0) {
      var getOneFn = __sgGetFnByName("getOneFromStore");
      if (getOneFn) {
        var checkLimit = Math.min(cands.length, 6);
        for (var ci = 0; ci < checkLimit; ci++) {
          var cid = cands[ci].entry.p && cands[ci].entry.p.id;
          if (!cid) continue;
          try {
            var latestOne = await getOneFn("products", cid);
            if (latestOne && typeof latestOne === "object") {
              cands[ci].entry.p = latestOne;
              cands[ci].entry.source = "IndexedDB(最新)";
              cands[ci].entry.isLive = true;
            }
          } catch (e) {}
        }
      }

      cands.sort(function (a, b) {
        var sa = __sgReadStock(a.entry.p);
        var sb = __sgReadStock(b.entry.p);
        var aAvail = (sa === null || sa > 0) ? 1 : 0;
        var bAvail = (sb === null || sb > 0) ? 1 : 0;
        if (aAvail !== bAvail) return bAvail - aAvail;
        if (a.score !== b.score) return a.score - b.score;
        var aHasNum = (sa !== null && sa > 0) ? 1 : 0;
        var bHasNum = (sb !== null && sb > 0) ? 1 : 0;
        if (aHasNum !== bHasNum) return bHasNum - aHasNum;
        return __sgParseTime(b.entry.p.updatedAt) - __sgParseTime(a.entry.p.updatedAt);
      });

      var best = cands[0];
      return {
        p: best.entry.p,
        source: best.entry.source,
        isLive: best.entry.isLive,
        score: best.score,
        extraIds: best.extraIds
      };
    }

    // 5) 実データ未登録で SEED_PRODUCTS のみ一致した場合
    if (seedMatches.length > 0) {
      seedMatches.sort(function (a, b) { return a.score - b.score; });
      return {
        p: seedMatches[0].p,
        source: "SEED初期値",
        isLive: false,
        score: seedMatches[0].score,
        extraIds: __sgCollectIds(seedMatches[0].p)
      };
    }

    return null;
  }

  function __sgSafeAttrVal(v) {
    return String(v || "").replace(/["\\]/g, "");
  }

  function __sgFindRegisterDomButton(target, extraIds) {
    function isSafeRegisterEl(el) {
      if (!el) return false;
      if (el.closest("#inventory-view, #view-inventory, #tab-inventory, [id*='inventory' i], [id*='modal' i], [id*='Modal'], .modal, .modal-content")) {
        return false;
      }
      var txt = (el.textContent || "").trim();
      var action = (el.getAttribute("data-action") || "").toLowerCase();
      if (action === "edit" || action === "delete" || txt === "編集" || txt === "削除") return false;
      return true;
    }

    var ids = [];
    __sgCollectIds(target).concat(extraIds || []).forEach(function (v) {
      if (v && ids.indexOf(v) === -1) ids.push(v);
    });
    var attrs = ["data-product-id", "data-id", "data-code", "data-sku", "data-item-id"];

    for (var i = 0; i < ids.length; i++) {
      var safe = __sgSafeAttrVal(ids[i]);
      if (!safe) continue;
      var selectors = attrs.map(function (a) { return "[" + a + '="' + safe + '"]'; }).join(", ");
      var matches = document.querySelectorAll(selectors);
      for (var m = 0; m < matches.length; m++) {
        if (isSafeRegisterEl(matches[m])) return matches[m];
      }
    }

    var onclickEls = document.querySelectorAll("[onclick]");
    for (var k = 0; k < onclickEls.length; k++) {
      var oc = onclickEls[k].getAttribute("onclick") || "";
      if (!/cart|add|select|pos|item/i.test(oc)) continue;
      if (!isSafeRegisterEl(onclickEls[k])) continue;
      for (var ii = 0; ii < ids.length; ii++) {
        if (ids[ii] && oc.indexOf(String(ids[ii])) !== -1) {
          return onclickEls[k];
        }
      }
    }

    var targetName = String(target.name || "").trim();
    if (targetName) {
      var regRoots = document.querySelectorAll("#register-view, #view-register, #tab-register, #pos-view, #pos-grid, #product-grid, #register-grid, .register-grid, .pos-grid, main");
      for (var r = 0; r < regRoots.length; r++) {
        var cards = regRoots[r].querySelectorAll(".product-card, .item-card, .reg-item, .pos-item, .card, button");
        for (var c = 0; c < cards.length; c++) {
          if (!isSafeRegisterEl(cards[c])) continue;
          var text = cards[c].textContent || "";
          if (text.indexOf(targetName) !== -1) return cards[c];
        }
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
    for (var i = 0; i < candidates.length; i++) {
      if (Array.isArray(candidates[i])) return candidates[i];
    }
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
    if (/id|code|key/i.test(firstParam)) {
      return fn(target.id);
    }
    return fn(target);
  }

  async function __sgSaveProductToDb(target) {
    try {
      if (target) target.updatedAt = new Date().toISOString();
      var saveCandidates = [];
      // フォーム保存用の引数なし saveProduct() は誤爆防止のため除外
      if (SG_CFG.saveFn && !/^saveProduct$/i.test(SG_CFG.saveFn)) saveCandidates.push(SG_CFG.saveFn);
      ["putToStore", "saveToStore", "putOne", "updateProductInStore"].forEach(function (n) {
        if (saveCandidates.indexOf(n) === -1) saveCandidates.push(n);
      });
      for (var i = 0; i < saveCandidates.length; i++) {
        var saveFn = __sgGetFnByName(saveCandidates[i]);
        if (!saveFn) continue;
        try { await saveFn("products", target); return true; } catch (e) {
          try { await saveFn(target); return true; } catch (e2) {}
        }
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
                if (!d.objectStoreNames || !d.objectStoreNames.contains("products")) {
                  try { d.close(); } catch (e) {}
                  resolve(false);
                  return;
                }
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
    fns.forEach(function (n) {
      var fn = __sgGetFnByName(n);
      if (fn) { try { fn(); } catch (e) {} }
    });
    setTimeout(function () {
      try { if (typeof window.__sgApplyGuestFilter === "function") window.__sgApplyGuestFilter(); } catch (e) {}
    }, 120);
  }

  /* ---- 別出品者モード＆出品者タグ状態管理 ---- */
  var __SG_GUEST_KEY = "sg_guest_mode_v1";
  var __SG_OWNER_KEY = "sg_owner_tags_v1";
  var __SG_STOCK_BACKUP_KEY = "sg_stock_backup_v1";
  var __SG_CASH_FLOAT_KEY = "sg_cash_float_v1";
  var __SG_UNDO_LOG_KEY = "sg_undo_log_v1";

  function __sgLoadGuestState() {
    try {
      var raw = localStorage.getItem(__SG_GUEST_KEY);
      if (raw) {
        var obj = JSON.parse(raw);
        if (obj && typeof obj === "object") {
          return {
            active: Boolean(obj.active),
            snapshotIds: Array.isArray(obj.snapshotIds) ? obj.snapshotIds.map(String) : [],
            snapshotAt: obj.snapshotAt || "",
            displayFilter: obj.displayFilter || "__NON_SAFUGARU__"
          };
        }
      }
    } catch (e) {}
    return { active: false, snapshotIds: [], snapshotAt: "", displayFilter: "__NON_SAFUGARU__" };
  }

  function __sgSaveGuestState(st) {
    try { localStorage.setItem(__SG_GUEST_KEY, JSON.stringify(st)); } catch (e) {}
  }

  function __sgLoadOwnerState() {
    try {
      var raw = localStorage.getItem(__SG_OWNER_KEY);
      if (raw) {
        var obj = JSON.parse(raw);
        if (obj && typeof obj === "object") {
          return {
            map: (obj.map && typeof obj.map === "object") ? obj.map : {},
            activeNewTag: __SG_OWNER_TAGS.indexOf(obj.activeNewTag) !== -1 ? obj.activeNewTag : "ゲスト"
          };
        }
      }
    } catch (e) {}
    return { map: {}, activeNewTag: "ゲスト" };
  }

  function __sgSaveOwnerState(st) {
    try { localStorage.setItem(__SG_OWNER_KEY, JSON.stringify(st)); } catch (e) {}
  }

  function __sgResolveProductOwner(p, guestState, seedIdSet, ownerState, itemIdHint) {
    var oState = ownerState || __sgLoadOwnerState();
    var ids = [];
    if (itemIdHint) ids.push(String(itemIdHint).trim());
    if (p) {
      __sgCollectIds(p).forEach(function (id) {
        if (ids.indexOf(id) === -1) ids.push(id);
      });
    }
    // 1) 明示的に設定された出品者タグを最優先
    for (var i = 0; i < ids.length; i++) {
      var savedTag = oState.map[ids[i]];
      if (savedTag && __SG_OWNER_TAGS.indexOf(savedTag) !== -1) return savedTag;
    }
    // 2) 商品オブジェクト自体に owner / sellerTag が入っていれば採用
    if (p) {
      var propTag = p.owner || p.sellerTag || p.exhibitor || "";
      if (propTag && __SG_OWNER_TAGS.indexOf(propTag) !== -1) return propTag;
    }
    // 3) 既存スナップショットまたは seed_data 由来なら「サフガル工房」
    var gState = guestState || __sgLoadGuestState();
    var sSet = seedIdSet || __sgBuildSeedIdSet();
    var snapSet = Object.create(null);
    gState.snapshotIds.forEach(function (id) { snapSet[String(id)] = true; });
    for (var j = 0; j < ids.length; j++) {
      if (snapSet[ids[j]] || sSet[ids[j]]) return "サフガル工房";
    }
    // 4) スナップショット取得後に追加された新規商品はデフォルトタグ（既定: ゲスト）
    if (gState.snapshotIds.length > 0) return oState.activeNewTag || "ゲスト";
    return "サフガル工房";
  }

  function __sgSetProductOwner(p, tag, ownerState) {
    if (!p || __SG_OWNER_TAGS.indexOf(tag) === -1) return;
    var oState = ownerState || __sgLoadOwnerState();
    var ids = __sgCollectIds(p);
    if (ids.length === 0) return;
    ids.forEach(function (id) {
      oState.map[id] = tag;
    });
    __sgSaveOwnerState(oState);
  }

  function __sgBuildSeedIdSet() {
    var set = Object.create(null);
    __sgGetSeedArray().forEach(function (p) {
      __sgCollectIds(p).forEach(function (id) { set[id] = true; });
    });
    return set;
  }

  function __sgIsProductHiddenByGuest(p, guestState, seedIdSet, ownerState) {
    if (!guestState || !guestState.active || !p) return false;
    var owner = __sgResolveProductOwner(p, guestState, seedIdSet, ownerState);
    var flt = guestState.displayFilter || "__NON_SAFUGARU__";
    if (flt === "__NON_SAFUGARU__") {
      return owner === "サフガル工房";
    }
    return owner !== flt;
  }

  async function __sgCaptureAllExistingIds() {
    var src = await __sgLoadProductSources();
    var set = Object.create(null);
    var out = [];
    function add(id) {
      var s = String(id || "").trim();
      if (!s || set[s]) return;
      set[s] = true;
      out.push(s);
    }
    src.master.forEach(function (entry) {
      __sgCollectIds(entry.p).forEach(add);
    });
    src.seedList.forEach(function (p) {
      __sgCollectIds(p).forEach(add);
    });
    return out;
  }

  async function __sgToggleGuestMode(forceState) {
    var st = __sgLoadGuestState();
    var nextActive = typeof forceState === "boolean" ? forceState : !st.active;
    if (nextActive) {
      if (st.snapshotIds.length === 0) {
        st.snapshotIds = await __sgCaptureAllExistingIds();
        st.snapshotAt = new Date().toLocaleString("ja-JP");
      }
      st.active = true;
      __sgSaveGuestState(st);
      var label = st.displayFilter === "__NON_SAFUGARU__" ? "サフガル工房を非表示" : (st.displayFilter + " のみ表示");
      __sgMiniToast("別出品者モードON：" + label + "にしました", "indigo");
    } else {
      st.active = false;
      __sgSaveGuestState(st);
      __sgMiniToast("別出品者モードOFF：すべての商品を表示しました", "info");
    }
    await __sgApplyGuestFilter();
    __sgSyncGuestButtonsAndBanner();
  }

  async function __sgRefreshGuestSnapshot() {
    var st = __sgLoadGuestState();
    st.snapshotIds = await __sgCaptureAllExistingIds();
    st.snapshotAt = new Date().toLocaleString("ja-JP");
    st.active = true;
    __sgSaveGuestState(st);
    await __sgApplyGuestFilter();
    __sgSyncGuestButtonsAndBanner();
    __sgMiniToast("現在の全 " + st.snapshotIds.length + " IDを「サフガル工房」基準に更新しました", "indigo");
  }

  window.__sgApplyGuestFilter = async function () {
    if (SG_CFG.enableGuestMode === false) return;
    var st = __sgLoadGuestState();
    var oState = __sgLoadOwnerState();

    // まず既存の非表示マークを全解除
    var prev = document.querySelectorAll("[data-sg-guest-hidden='1']");
    for (var pIdx = 0; pIdx < prev.length; pIdx++) {
      prev[pIdx].removeAttribute("data-sg-guest-hidden");
    }
    if (!st.active) {
      __sgSyncGuestButtonsAndBanner();
      return;
    }

    var seedSet = __sgBuildSeedIdSet();
    var src = await __sgLoadProductSources();
    var hiddenIds = Object.create(null);
    var visibleIds = Object.create(null);
    var hiddenNames = Object.create(null);
    var visibleNames = Object.create(null);

    src.master.forEach(function (entry) {
      var p = entry.p;
      if (!p) return;
      var nm = String(p.name || "").trim();
      var isHidden = __sgIsProductHiddenByGuest(p, st, seedSet, oState);
      if (isHidden) {
        __sgCollectIds(p).forEach(function (id) { hiddenIds[id] = true; });
        if (nm) hiddenNames[nm] = true;
      } else {
        __sgCollectIds(p).forEach(function (id) { visibleIds[id] = true; });
        if (nm) visibleNames[nm] = true;
      }
    });
    src.seedList.forEach(function (p) {
      if (!p) return;
      var isHidden = __sgIsProductHiddenByGuest(p, st, seedSet, oState);
      var nm = String(p.name || "").trim();
      if (isHidden) {
        __sgCollectIds(p).forEach(function (id) { if (!visibleIds[id]) hiddenIds[id] = true; });
        if (nm && !visibleNames[nm]) hiddenNames[nm] = true;
      } else {
        __sgCollectIds(p).forEach(function (id) { visibleIds[id] = true; });
        if (nm) visibleNames[nm] = true;
      }
    });

    // 安全な商品カード・一覧行のみを非表示にする（親コンテナやカート・モーダルは絶対に隠さない）
    var roots = document.querySelectorAll(
      "#register-view, #view-register, #tab-register, #pos-view, #inventory-view, #view-inventory, #tab-inventory, " +
      "#product-grid, #register-grid, #inventory-list, #pos-grid, .register-grid, .product-grid, .inventory-list, main"
    );
    var cardSelector = "[data-product-id], [data-id], [data-code], [data-sku], [data-item-id], .product-card, .item-card, .reg-item, .pos-item, .inventory-item, .inventory-row, .product-row, tr";
    var visited = [];

    function isProtectedEl(el) {
      if (!el || el === document.body || el === document.documentElement) return true;
      var tag = el.tagName ? el.tagName.toUpperCase() : "";
      if (tag === "MAIN" || tag === "SECTION" || tag === "HEADER" || tag === "NAV" || tag === "FORM" || tag === "TABLE" || tag === "TBODY" || tag === "THEAD") return true;
      if (el.closest("#sg-util-modal, #sg-export-modal, #sg-cash-modal, #sg-owner-modal, #sg-ver-badge, #sg-guest-banner, #cart, #cart-list, #cart-panel, .cart-panel, .cart-items, [id*='cart' i], [id*='modal' i], [id*='Modal'], .modal")) return true;
      return false;
    }

    function hasMultipleCardsInside(el) {
      var nested = el.querySelectorAll("[data-product-id], [data-id], [data-code], .product-card, .item-card");
      return nested.length >= 2;
    }

    function getElIds(el) {
      var out = [];
      ["data-product-id", "data-id", "data-code", "data-sku", "data-item-id"].forEach(function (attr) {
        var v = el.getAttribute(attr);
        if (v) out.push(String(v).trim());
      });
      var oc = el.getAttribute("onclick") || "";
      if (oc && /add|cart|edit|select|item|prod/i.test(oc)) {
        var ms = oc.match(/["']([^"']{1,40})["']/g);
        if (ms) {
          ms.forEach(function (q) {
            out.push(q.slice(1, -1).trim());
          });
        }
      }
      return out;
    }

    var hiddenNameList = Object.keys(hiddenNames).filter(function (nm) {
      return nm.length >= 2 && !visibleNames[nm];
    }).sort(function (a, b) { return b.length - a.length; });

    for (var r = 0; r < roots.length; r++) {
      var nodes = roots[r].querySelectorAll(cardSelector);
      for (var ni = 0; ni < nodes.length; ni++) {
        var el = nodes[ni];
        if (visited.indexOf(el) !== -1) continue;
        visited.push(el);
        if (isProtectedEl(el)) continue;
        if (el.tagName === "TR" && el.querySelector("th")) continue;
        if (hasMultipleCardsInside(el)) continue;

        var matchedHidden = false;
        var elIds = getElIds(el);
        if (elIds.length > 0) {
          for (var ei = 0; ei < elIds.length; ei++) {
            if (visibleIds[elIds[ei]]) { matchedHidden = false; break; }
            if (hiddenIds[elIds[ei]]) { matchedHidden = true; }
          }
        } else {
          var txt = (el.textContent || "").trim();
          if (txt && txt.length <= 240) {
            var isVisNamed = false;
            var vKeys = Object.keys(visibleNames);
            for (var vi = 0; vi < vKeys.length; vi++) {
              if (vKeys[vi] && txt.indexOf(vKeys[vi]) !== -1) { isVisNamed = true; break; }
            }
            if (!isVisNamed) {
              for (var hi = 0; hi < hiddenNameList.length; hi++) {
                if (txt.indexOf(hiddenNameList[hi]) !== -1) { matchedHidden = true; break; }
              }
            }
          }
        }

        if (matchedHidden) {
          el.setAttribute("data-sg-guest-hidden", "1");
        }
      }
    }
    __sgSyncGuestButtonsAndBanner();
  };

  function __sgSyncGuestButtonsAndBanner() {
    if (SG_CFG.enableGuestMode === false) return;
    var st = __sgLoadGuestState();
    var oState = __sgLoadOwnerState();
    var modeText = st.displayFilter === "__NON_SAFUGARU__" ? "サフガル工房を隠す" : (st.displayFilter + "のみ");

    var btns = document.querySelectorAll("[data-sg-guest-btn='1']");
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      if (st.active) {
        b.textContent = modeText + ": ON";
        b.style.background = "#4f46e5";
        b.style.color = "#ffffff";
        b.style.borderColor = "#4338ca";
      } else {
        b.textContent = "サフガル工房を隠す";
        b.style.background = "#ffffff";
        b.style.color = "#334155";
        b.style.borderColor = "#cbd5e1";
      }
    }

    var modalBtn = document.getElementById("sg-util-guest-toggle");
    var modalMeta = document.getElementById("sg-util-guest-meta");
    var fltSel = document.getElementById("sg-util-guest-filter");
    var defTagSel = document.getElementById("sg-util-default-owner");
    if (modalBtn) {
      modalBtn.textContent = st.active ? "ON（タップで全表示に戻す）" : "OFF（タップで絞り込みON）";
      modalBtn.style.background = st.active ? "#4f46e5" : "#e2e8f0";
      modalBtn.style.color = st.active ? "#ffffff" : "#0f172a";
    }
    if (fltSel) fltSel.value = st.displayFilter || "__NON_SAFUGARU__";
    if (defTagSel) defTagSel.value = oState.activeNewTag || "ゲスト";
    if (modalMeta) {
      modalMeta.textContent = st.active
        ? ("別出品者モード中（表示: " + (st.displayFilter === "__NON_SAFUGARU__" ? "サフガル工房以外すべて" : st.displayFilter) + "）／ 基準ID: " + st.snapshotIds.length + "件")
        : "通常モード（すべての出品者の商品を表示しています）";
    }

    var banner = document.getElementById("sg-guest-banner");
    if (st.active) {
      if (!banner) {
        banner = document.createElement("div");
        banner.id = "sg-guest-banner";
        banner.style.cssText = "position:fixed;bottom:calc(env(safe-area-inset-bottom,0px) + 10px);left:50%;transform:translateX(-50%);z-index:8750;background:rgba(79,70,229,0.94);color:#fff;padding:7px 12px;border-radius:999px;font:700 11px/1.2 system-ui,-apple-system,sans-serif;display:flex;align-items:center;gap:8px;box-shadow:0 6px 18px rgba(79,70,229,0.35);max-width:94vw;";
        banner.innerHTML = '<span id="sg-guest-banner-label">👤 別出品者モード中</span><button type="button" id="sg-guest-banner-off" style="background:#fff;color:#4338ca;border:none;border-radius:999px;padding:3px 9px;font:800 10px/1.2 system-ui,sans-serif;cursor:pointer;touch-action:manipulation;">解除</button>';
        document.body.appendChild(banner);
        document.getElementById("sg-guest-banner-off").addEventListener("click", function () {
          __sgToggleGuestMode(false);
        });
      }
      var lbl = document.getElementById("sg-guest-banner-label");
      if (lbl) lbl.textContent = "👤 " + (st.displayFilter === "__NON_SAFUGARU__" ? "別出品者モード中" : (st.displayFilter + " のみ表示中"));
      banner.style.display = "flex";
    } else if (banner) {
      banner.style.display = "none";
    }
  }

  function __sgInjectGuestButtonNextToSoldOut() {
    if (SG_CFG.enableGuestMode === false) return;
    var candidates = document.querySelectorAll("label, button, span, div");
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      if (el.closest("#sg-util-modal, #sg-export-modal, #sg-cash-modal, #sg-owner-modal, #sg-guest-banner")) continue;
      if (el.children.length > 2) continue;
      var txt = (el.textContent || "").replace(/\s+/g, "");
      if (!/^(?:売り切れ|売切|在庫切れ)(?:を|は)?隠す$/.test(txt)) continue;

      var anchor = el.closest("label, button") || el;
      var parent = anchor.parentElement;
      if (!parent) continue;
      if (parent.querySelector("[data-sg-guest-btn='1']")) continue;

      var btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("data-sg-guest-btn", "1");
      btn.style.cssText = "margin-left:6px;padding:5px 10px;border-radius:999px;border:1px solid #cbd5e1;background:#ffffff;color:#334155;font:700 11px/1.2 system-ui,-apple-system,sans-serif;cursor:pointer;white-space:nowrap;touch-action:manipulation;vertical-align:middle;";
      btn.textContent = "サフガル工房を隠す";
      btn.addEventListener("click", function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        __sgToggleGuestMode();
      });
      if (anchor.nextSibling) parent.insertBefore(btn, anchor.nextSibling);
      else parent.appendChild(btn);
      __sgSyncGuestButtonsAndBanner();
    }
  }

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
        if (inp.id) {
          var lb = document.querySelector('label[for="' + __sgSafeAttrVal(inp.id) + '"]');
          if (lb) lblTxt = lb.textContent || "";
        }
        var pTxt = inp.parentElement ? (inp.parentElement.textContent || "").slice(0, 40) : "";
        if (/deposit|received|cash|paid|tender|azukari|預|お預|支払/i.test(sig + " " + lblTxt + " " + pTxt)) {
          return inp;
        }
      }
      cur = cur.parentElement;
    }
    var globals = document.querySelectorAll(
      "#deposit-input, #cash-received, #received-amount, #paid-amount, #payment-received, #checkout-received, #deposit, " +
      "input[name*='deposit' i], input[name*='received' i], input[name*='cash' i], input[placeholder*='預'], input[aria-label*='預']"
    );
    for (var g = 0; g < globals.length; g++) {
      if (globals[g].offsetParent !== null) return globals[g];
    }
    return globals.length > 0 ? globals[0] : null;
  }

  function __sgParseDepositBtnAmount(btn) {
    if (!btn) return 0;
    if (btn.closest("#product-grid, #register-grid, .product-grid, .product-card, .item-card, .pos-item, #inventory-view, #view-inventory, #tab-inventory, #sales-view, #history-view, #events-view, #sg-util-modal, #sg-export-modal, #sg-cash-modal, #sg-owner-modal")) {
      return 0;
    }
    var rawAttr = btn.getAttribute("data-amount") || btn.getAttribute("data-deposit") || btn.getAttribute("data-value") || btn.getAttribute("data-add");
    var txt = (btn.textContent || "").replace(/\s+/g, "").replace(/[＋+¥￥,、]/g, "");
    var mText = txt.match(/^(10000|5000|1000|500|100)(?:円)?$/) || txt.match(/^(1|5|10)万(?:円)?$/) || txt.match(/^(1|5)千(?:円)?$/);
    var amt = 0;
    if (mText) {
      if (txt.indexOf("万") !== -1) amt = Number(mText[1]) * 10000;
      else if (txt.indexOf("千") !== -1) amt = Number(mText[1]) * 1000;
      else amt = Number(mText[1]);
    } else if (rawAttr && /^(10000|5000|1000|500|100)$/.test(String(rawAttr).trim())) {
      amt = Number(String(rawAttr).trim());
    }
    if (!amt) return 0;
    var inp = __sgFindDepositInput(btn);
    if (!inp) return 0;
    var oc = btn.getAttribute("onclick") || "";
    var p1 = btn.parentElement ? (btn.parentElement.textContent || "") : "";
    var p2 = (btn.parentElement && btn.parentElement.parentElement) ? (btn.parentElement.parentElement.textContent || "") : "";
    var hasDepositAttr = btn.hasAttribute("data-deposit");
    var looksDeposit = hasDepositAttr || /deposit|received|cash|paid|tender|azukari|預|お預|釣|会計|清算|支払/i.test(
      oc + " " + btn.id + " " + btn.className + " " + p1.slice(0, 80) + " " + p2.slice(0, 120)
    );
    return looksDeposit ? amt : 0;
  }

  function __sgSetDepositInputValue(inp, nextVal) {
    if (!inp) return;
    var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
    if (setter && typeof setter.set === "function") {
      setter.set.call(inp, String(nextVal));
    } else {
      inp.value = String(nextVal);
    }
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
      var curTxt = (b.textContent || "").trim();
      if (!/^[+＋]/.test(curTxt)) {
        b.classList.add("sg-additive-btn");
      }
      var parent = b.parentElement;
      if (parent && !parent.querySelector("[data-sg-deposit-clear='1']")) {
        var inpRef = __sgFindDepositInput(b);
        if (inpRef) {
          var clrBtn = document.createElement("button");
          clrBtn.type = "button";
          clrBtn.setAttribute("data-sg-deposit-clear", "1");
          clrBtn.textContent = "0円クリア";
          clrBtn.style.cssText = "margin-left:4px;padding:4px 9px;border-radius:10px;border:1px solid #cbd5e1;background:#f8fafc;color:#475569;font:700 11px/1.2 system-ui,-apple-system,sans-serif;cursor:pointer;white-space:nowrap;touch-action:manipulation;";
          clrBtn.addEventListener("click", function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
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
      ev.preventDefault();
      ev.stopPropagation();
      if (typeof ev.stopImmediatePropagation === "function") ev.stopImmediatePropagation();
      var cur = __sgParseNum(inp.value);
      var base = (cur !== null && cur > 0) ? cur : 0;
      __sgSetDepositInputValue(inp, base + amt);
      btn.setAttribute("data-sg-add-amt", String(amt));
      if (!/^[+＋]/.test((btn.textContent || "").trim())) {
        btn.classList.add("sg-additive-btn");
      }
    }, true);
    __sgDecorateDepositButtons();
  }

  /* ---- テスト用：全在庫 +10 ＆ バックアップ復元 ---- */
  function __sgLoadStockBackup() {
    try {
      var raw = localStorage.getItem(__SG_STOCK_BACKUP_KEY);
      if (!raw) return null;
      var obj = JSON.parse(raw);
      return (obj && obj.items && typeof obj.items === "object") ? obj : null;
    } catch (e) {
      return null;
    }
  }

  function __sgSyncStockBackupButton() {
    var info = document.getElementById("sg-stock-backup-info");
    var btn = document.getElementById("sg-btn-restore-stock");
    var bak = __sgLoadStockBackup();
    if (info) {
      info.textContent = bak
        ? ("バックアップあり: " + (bak.savedAt || "") + "（" + Object.keys(bak.items).length + "件）")
        : "※ 実行すると直前の在庫が自動バックアップされます。";
    }
    if (btn) {
      btn.disabled = !bak;
      btn.style.opacity = bak ? "1" : "0.45";
    }
  }

  async function __sgAdjustAllStockPlus10() {
    var src = await __sgLoadProductSources();
    var list = src.master.map(function (m) { return m.p; }).filter(Boolean);
    if (list.length === 0) {
      __sgMiniToast("対象の商品データが見つかりません", "warn");
      return;
    }
    var bakItems = {};
    var updatedCount = 0;
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      var key = p.id != null ? String(p.id) : (p.code != null ? String(p.code) : "");
      if (!key) continue;
      var curStock = __sgReadStock(p);
      var baseStock = curStock !== null ? curStock : 0;
      bakItems[key] = baseStock;
      p.stock = baseStock + 10;
      await __sgSaveProductToDb(p);
      __sgSyncProductToMemory(p, []);
      updatedCount++;
    }
    try {
      localStorage.setItem(__SG_STOCK_BACKUP_KEY, JSON.stringify({
        savedAt: new Date().toLocaleString("ja-JP"),
        items: bakItems
      }));
    } catch (e) {}
    __sgSyncStockBackupButton();
    __sgRefreshPosScreens();
    __sgMiniToast("全 " + updatedCount + " 件の在庫を +10 しました", "info");
  }

  async function __sgRestoreStockBackup() {
    var bak = __sgLoadStockBackup();
    if (!bak || !bak.items) {
      __sgMiniToast("復元できるバックアップがありません", "warn");
      return;
    }
    var src = await __sgLoadProductSources();
    var list = src.master.map(function (m) { return m.p; }).filter(Boolean);
    var restoredCount = 0;
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      var key = p.id != null ? String(p.id) : (p.code != null ? String(p.code) : "");
      if (!key || !Object.prototype.hasOwnProperty.call(bak.items, key)) continue;
      p.stock = Number(bak.items[key]);
      await __sgSaveProductToDb(p);
      __sgSyncProductToMemory(p, []);
      restoredCount++;
    }
    try { localStorage.removeItem(__SG_STOCK_BACKUP_KEY); } catch (e) {}
    __sgSyncStockBackupButton();
    __sgRefreshPosScreens();
    __sgMiniToast(restoredCount + " 件の在庫を直前の状態に復元しました", "info");
  }

  /* ---- イベント別 売上集計＆出品者別精算表（現金のみ） ---- */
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
    var fp = __sgParseNum(sale.price != null ? sale.price : sale.unitPrice) || 0;
    var fq = __sgParseNum(sale.qty != null ? sale.qty : (sale.quantity != null ? sale.quantity : 1)) || 1;
    return fp * fq;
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
    var fPid = String(sale.productId || sale.code || "");
    var fPrice = __sgParseNum(sale.price != null ? sale.price : sale.unitPrice) || 0;
    var fQty = __sgParseNum(sale.qty != null ? sale.qty : (sale.quantity != null ? sale.quantity : 1)) || 1;
    var fTotal = __sgParseNum(sale.total != null ? sale.total : sale.amount);
    return [{
      productId: fPid,
      name: String(sale.productName || sale.name || "会計合計"),
      price: fPrice || (fTotal !== null ? fTotal : 0),
      qty: fQty,
      subtotal: fTotal !== null ? fTotal : fPrice * fQty,
      category: String(sale.category || "")
    }];
  }

  function __sgFormatSaleDate(dtRaw) {
    if (!dtRaw) return "";
    var dObj = new Date(dtRaw);
    if (!isNaN(dObj.getTime())) return dObj.toLocaleString("ja-JP");
    return String(dtRaw);
  }

  async function __sgCollectSalesDataset() {
    var salesInfo = await __sgDiscoverStoresData(["sales", "orders", "transactions", "receipts", "history"]);
    var eventsInfo = await __sgDiscoverStoresData(["events", "eventList"]);

    var sales = salesInfo.rows || [];
    if (sales.length === 0) {
      ["sales", "allSales", "orders", "salesHistory", "transactions"].forEach(function (vn) {
        if (sales.length > 0) return;
        var v = __sgGetVarByName(vn);
        if (Array.isArray(v) && v.length > 0) sales = v;
      });
      if (sales.length === 0 && window.state && Array.isArray(window.state.sales)) sales = window.state.sales;
    }

    var events = eventsInfo.rows || [];
    if (events.length === 0) {
      ["events", "allEvents"].forEach(function (vn) {
        if (events.length > 0) return;
        var v = __sgGetVarByName(vn);
        if (Array.isArray(v) && v.length > 0) events = v;
      });
    }

    var eventNameById = Object.create(null);
    var eventNamesSet = Object.create(null);
    var activeEventName = "";
    events.forEach(function (ev) {
      if (!ev) return;
      var eid = String(ev.id != null ? ev.id : (ev.eventId != null ? ev.eventId : ""));
      var enam = String(ev.name || ev.title || ev.eventName || eid).trim();
      if (eid) eventNameById[eid] = enam || eid;
      if (enam) eventNamesSet[enam] = true;
      if (!activeEventName && (ev.active || ev.isActive || ev.selected)) activeEventName = enam;
    });

    var pSrc = await __sgLoadProductSources();
    var prodById = Object.create(null);
    pSrc.master.concat(pSrc.seedList.map(function (sp) { return { p: sp }; })).forEach(function (entry) {
      var p = entry.p;
      if (!p) return;
      __sgCollectIds(p).forEach(function (id) {
        if (!prodById[id]) prodById[id] = p;
      });
    });

    var guestState = __sgLoadGuestState();
    var ownerState = __sgLoadOwnerState();
    var seedIdSet = __sgBuildSeedIdSet();

    var detailRows = [];
    var saleHeaders = [];
    var latestSaleTime = -1;
    var latestEventFromSales = "";

    sales.forEach(function (sale, sIdx) {
      if (!sale || typeof sale !== "object") return;
      var evId = String(sale.eventId != null ? sale.eventId : "");
      var evName = String(sale.eventName || sale.event || (evId && eventNameById[evId]) || evId || "未分類イベント").trim();
      eventNamesSet[evName] = true;

      var dtRaw = sale.createdAt || sale.date || sale.timestamp || sale.soldAt || sale.time || "";
      var dtMs = __sgParseTime(dtRaw);
      if (dtMs >= latestSaleTime) {
        latestSaleTime = dtMs;
        latestEventFromSales = evName;
      }
      var dtStr = __sgFormatSaleDate(dtRaw);
      var saleId = String(sale.id != null ? sale.id : ("S" + (sIdx + 1)));
      var items = __sgExtractSaleItems(sale);
      var saleQtySum = 0;
      var saleAmountSum = 0;

      items.forEach(function (it) {
        var pid = it.productId;
        var pObj = prodById[pid] || null;
        var pname = String(it.name || (pObj && pObj.name) || pid || "(不明)");
        var pcat = String(it.category || (pObj && (pObj.parentCategory || pObj.category)) || "");
        var price = it.price || __sgParseNum(pObj ? pObj.price : 0) || 0;
        var qty = it.qty || 1;
        var sub = it.subtotal !== null ? it.subtotal : price * qty;
        var stock = pObj ? __sgReadStock(pObj) : null;
        var owner = __sgResolveProductOwner(pObj, guestState, seedIdSet, ownerState, pid);
        saleQtySum += qty;
        saleAmountSum += sub;
        detailRows.push({
          date: dtStr,
          eventName: evName,
          saleId: saleId,
          productId: (pObj && pObj.code) || pid || saleId,
          name: pname,
          category: pcat,
          price: price,
          qty: qty,
          subtotal: sub,
          stock: stock !== null ? stock : "",
          owner: owner
        });
      });

      var headerTotal = __sgParseNum(sale.total != null ? sale.total : sale.amount);
      saleHeaders.push({
        eventName: evName,
        saleId: saleId,
        qty: saleQtySum,
        total: headerTotal !== null ? headerTotal : saleAmountSum
      });
    });

    return {
      eventNames: Object.keys(eventNamesSet).sort(),
      activeEventName: activeEventName || latestEventFromSales || "",
      detailRows: detailRows,
      saleHeaders: saleHeaders,
      salesCount: sales.length
    };
  }

  function __sgBuildExportTable(dataset, eventFilter, mode, ownerFilter) {
    var dRows = dataset.detailRows.filter(function (r) {
      if (eventFilter !== "__ALL__" && r.eventName !== eventFilter) return false;
      if (ownerFilter && ownerFilter !== "__ALL__" && r.owner !== ownerFilter) return false;
      return true;
    });
    var hRows = dataset.saleHeaders.filter(function (r) {
      return eventFilter === "__ALL__" || r.eventName === eventFilter;
    });

    var stats;
    if (ownerFilter && ownerFilter !== "__ALL__") {
      var txSet = Object.create(null);
      var oQty = 0;
      var oAmt = 0;
      dRows.forEach(function (r) {
        txSet[r.saleId] = true;
        oQty += Number(r.qty) || 0;
        oAmt += Number(r.subtotal) || 0;
      });
      stats = { txCount: Object.keys(txSet).length, totalQty: oQty, totalAmount: oAmt };
    } else {
      stats = {
        txCount: hRows.length,
        totalQty: dRows.reduce(function (s, r) { return s + (Number(r.qty) || 0); }, 0),
        totalAmount: hRows.reduce(function (s, r) { return s + (Number(r.total) || 0); }, 0)
      };
    }

    // 出品者別精算カードの集計
    var ownerCardMap = Object.create(null);
    dRows.forEach(function (r) {
      if (!ownerCardMap[r.owner]) ownerCardMap[r.owner] = { owner: r.owner, qty: 0, total: 0 };
      ownerCardMap[r.owner].qty += Number(r.qty) || 0;
      ownerCardMap[r.owner].total += Number(r.subtotal) || 0;
    });
    var ownerCards = Object.keys(ownerCardMap).map(function (k) { return ownerCardMap[k]; }).sort(function (a, b) {
      var ia = __SG_OWNER_TAGS.indexOf(a.owner);
      var ib = __SG_OWNER_TAGS.indexOf(b.owner);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });

    if (mode === "owner") {
      var oMap = Object.create(null);
      dRows.forEach(function (r) {
        var key = r.eventName + "\0" + r.owner;
        if (!oMap[key]) {
          oMap[key] = { eventName: r.eventName, owner: r.owner, qty: 0, subtotal: 0, items: Object.create(null), txSet: Object.create(null) };
        }
        oMap[key].qty += Number(r.qty) || 0;
        oMap[key].subtotal += Number(r.subtotal) || 0;
        oMap[key].txSet[r.saleId] = true;
        oMap[key].items[r.name] = (oMap[key].items[r.name] || 0) + (Number(r.qty) || 0);
      });
      var ownerRows = Object.keys(oMap).map(function (k) { return oMap[k]; }).sort(function (a, b) {
        if (a.eventName !== b.eventName) return a.eventName.localeCompare(b.eventName, "ja");
        var ia = __SG_OWNER_TAGS.indexOf(a.owner);
        var ib = __SG_OWNER_TAGS.indexOf(b.owner);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      }).map(function (g) {
        var itemKeys = Object.keys(g.items);
        var breakdown = itemKeys.map(function (nm) { return nm + "×" + g.items[nm]; }).join(" / ");
        return [g.eventName, g.owner, Object.keys(g.txSet).length, g.qty, g.subtotal, itemKeys.length, breakdown];
      });
      return {
        headers: ["イベント名", "出品者", "関係会計数", "販売点数", "現金売上合計（精算額）", "商品種類数", "商品内訳"],
        rows: ownerRows,
        stats: stats,
        ownerCards: ownerCards
      };
    }

    if (mode === "summary") {
      var evMap = Object.create(null);
      if (ownerFilter && ownerFilter !== "__ALL__") {
        dRows.forEach(function (r) {
          if (!evMap[r.eventName]) evMap[r.eventName] = { eventName: r.eventName, txSet: Object.create(null), qty: 0, total: 0 };
          var e = evMap[r.eventName];
          e.txSet[r.saleId] = true;
          e.qty += Number(r.qty) || 0;
          e.total += Number(r.subtotal) || 0;
        });
        return {
          headers: ["イベント名", "会計件数", "販売点数", "現金売上合計"],
          rows: Object.keys(evMap).sort().map(function (k) {
            var e = evMap[k];
            return [e.eventName, Object.keys(e.txSet).length, e.qty, e.total];
          }),
          stats: stats,
          ownerCards: ownerCards
        };
      }
      hRows.forEach(function (h) {
        if (!evMap[h.eventName]) evMap[h.eventName] = { eventName: h.eventName, tx: 0, qty: 0, total: 0 };
        var e = evMap[h.eventName];
        e.tx++;
        e.qty += Number(h.qty) || 0;
        e.total += Number(h.total) || 0;
      });
      return {
        headers: ["イベント名", "会計件数", "販売点数", "現金売上合計"],
        rows: Object.keys(evMap).sort().map(function (k) {
          var e = evMap[k];
          return [e.eventName, e.tx, e.qty, e.total];
        }),
        stats: stats,
        ownerCards: ownerCards
      };
    }

    if (mode === "detail") {
      return {
        headers: ["日時", "イベント名", "会計ID", "商品ID", "商品名", "カテゴリ", "単価", "数量", "小計", "出品者"],
        rows: dRows.map(function (r) {
          return [r.date, r.eventName, r.saleId, r.productId, r.name, r.category, r.price, r.qty, r.subtotal, r.owner];
        }),
        stats: stats,
        ownerCards: ownerCards
      };
    }

    // 商品別集計（イベント × 商品）
    var pMap = Object.create(null);
    dRows.forEach(function (r) {
      var key = r.eventName + "\0" + r.productId + "\0" + r.name + "\0" + r.owner;
      if (!pMap[key]) {
        pMap[key] = {
          eventName: r.eventName,
          productId: r.productId,
          name: r.name,
          category: r.category,
          price: r.price,
          qty: 0,
          subtotal: 0,
          stock: r.stock,
          owner: r.owner
        };
      }
      pMap[key].qty += Number(r.qty) || 0;
      pMap[key].subtotal += Number(r.subtotal) || 0;
    });
    var aggRows = Object.keys(pMap).map(function (k) { return pMap[k]; }).sort(function (a, b) {
      if (a.eventName !== b.eventName) return a.eventName.localeCompare(b.eventName, "ja");
      return b.subtotal - a.subtotal;
    }).map(function (g) {
      return [g.eventName, g.productId, g.name, g.category, g.price, g.qty, g.subtotal, g.stock, g.owner];
    });
    return {
      headers: ["イベント名", "商品ID", "商品名", "カテゴリ", "単価", "販売数量", "現金売上金額", "現在庫", "出品者"],
      rows: aggRows,
      stats: stats,
      ownerCards: ownerCards
    };
  }

  function __sgDownloadCsv(filename, headers, rows) {
    var lines = [headers.map(__sgCsvCell).join(",")];
    rows.forEach(function (r) {
      lines.push(r.map(__sgCsvCell).join(","));
    });
    var blob = new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  /* ---- 種銭（準備金）＆レジ締め金種カウンター ---- */
  function __sgLoadCashStore() {
    try {
      var raw = localStorage.getItem(__SG_CASH_FLOAT_KEY);
      if (raw) {
        var obj = JSON.parse(raw);
        if (obj && typeof obj === "object" && obj.byEvent) return obj;
      }
    } catch (e) {}
    return { byEvent: {}, lastEventKey: "共通イベント" };
  }

  function __sgSaveCashStore(data) {
    try { localStorage.setItem(__SG_CASH_FLOAT_KEY, JSON.stringify(data)); } catch (e) {}
  }

  function __sgEmptyCoins() {
    var o = {};
    __SG_CASH_DENOMS.forEach(function (d) { o[String(d)] = 0; });
    return o;
  }

  function __sgSumCoins(coins) {
    return __SG_CASH_DENOMS.reduce(function (sum, d) {
      var n = __sgParseNum(coins && coins[String(d)]);
      return sum + d * (n && n > 0 ? Math.floor(n) : 0);
    }, 0);
  }

  function __sgFormatCoinBreakdown(coins) {
    var parts = [];
    __SG_CASH_DENOMS.forEach(function (d) {
      var n = __sgParseNum(coins && coins[String(d)]);
      if (n && n > 0) parts.push(d.toLocaleString() + "円×" + Math.floor(n));
    });
    return parts.join(" / ");
  }

  function __sgGetEventCashEntry(store, eventKey) {
    var key = eventKey || "共通イベント";
    if (!store.byEvent[key]) {
      store.byEvent[key] = {
        floatCoins: __sgEmptyCoins(),
        floatDirect: 0,
        floatUseDirect: false,
        floatTotal: 0,
        floatSavedAt: "",
        closeCoins: __sgEmptyCoins(),
        closeTotal: 0,
        closeSavedAt: "",
        floatPulled: false,
        memo: ""
      };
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
      '    <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">' +
      '      <select id="sg-cash-event" style="flex:1;min-width:160px;padding:8px 10px;border-radius:10px;border:1px solid #cbd5e1;font-size:12px;font-weight:700;background:#fff;"></select>' +
      '      <button type="button" id="sg-cash-add-ev" style="padding:8px 10px;border-radius:10px;border:1px solid #cbd5e1;background:#f8fafc;color:#334155;font-size:11px;font-weight:700;cursor:pointer;touch-action:manipulation;">＋別名イベント</button>' +
      '    </div>' +
      '    <div id="sg-cash-ev-add-row" style="display:none;gap:6px;align-items:center;">' +
      '      <input id="sg-cash-ev-new" type="text" placeholder="例: 2026冬コミ / ケモケット" style="flex:1;padding:7px 10px;border-radius:10px;border:1px solid #94a3b8;font-size:12px;" />' +
      '      <button type="button" id="sg-cash-ev-ok" style="padding:7px 12px;border-radius:10px;border:none;background:#0f172a;color:#fff;font-size:11px;font-weight:700;cursor:pointer;">追加</button>' +
      '    </div>' +
      '    <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;background:#f1f5f9;padding:4px;border-radius:12px;">' +
      '      <button type="button" id="sg-cash-tab-float" style="border:none;border-radius:9px;padding:9px 8px;font-size:12px;font-weight:800;cursor:pointer;touch-action:manipulation;">① 種銭を記録（開始時）</button>' +
      '      <button type="button" id="sg-cash-tab-close" style="border:none;border-radius:9px;padding:9px 8px;font-size:12px;font-weight:800;cursor:pointer;touch-action:manipulation;">② レジ締め・種銭を戻す</button>' +
      '    </div>' +
      '    <div id="sg-cash-panel-float" style="display:flex;flex-direction:column;gap:10px;">' +
      '      <div style="background:#fef3c7;border:1px solid #f59e0b;border-radius:12px;padding:10px;font-size:11px;line-height:1.45;color:#78350f;">' +
      '        <strong>重要：</strong>ここで入力した金額（種銭）は<strong>売上とは別</strong>です。イベント終了時には、<strong>最初にこの金額をレジから抜き出して戻す</strong>ための記録として使います。' +
      '      </div>' +
      '      <div style="display:flex;align-items:center;justify-content:space-between;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:10px 12px;">' +
      '        <span style="font-size:12px;font-weight:700;color:#475569;">種銭 合計（金種から自動計算）</span>' +
      '        <strong id="sg-float-total-disp" style="font-size:20px;font-weight:900;color:#b45309;font-family:monospace;">¥0</strong>' +
      '      </div>' +
      '      <div id="sg-float-coins-grid" style="display:flex;flex-direction:column;gap:6px;"></div>' +
      '      <div style="background:#f8fafc;border:1px dashed #cbd5e1;border-radius:12px;padding:9px 10px;display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:11px;">' +
      '        <label style="display:inline-flex;align-items:center;gap:5px;font-weight:700;cursor:pointer;"><input type="checkbox" id="sg-float-direct-chk" /> 金額だけ直接入力する</label>' +
      '        <input type="number" id="sg-float-direct-inp" min="0" step="100" placeholder="例: 10000" style="width:120px;padding:5px 8px;border-radius:8px;border:1px solid #cbd5e1;font-family:monospace;font-weight:700;font-size:13px;" /> 円' +
      '      </div>' +
      '      <div style="display:flex;gap:8px;">' +
      '        <button type="button" id="sg-float-reset" style="padding:10px 12px;border-radius:12px;border:1px solid #cbd5e1;background:#fff;color:#475569;font-size:12px;font-weight:700;cursor:pointer;touch-action:manipulation;">クリア</button>' +
      '        <button type="button" id="sg-float-save" style="flex:1;padding:10px 14px;border-radius:12px;border:none;background:#d97706;color:#fff;font-size:13px;font-weight:800;cursor:pointer;touch-action:manipulation;">種銭を保存する</button>' +
      '      </div>' +
      '      <div id="sg-float-saved-info" style="font-size:11px;color:#64748b;text-align:center;"></div>' +
      '    </div>' +
      '    <div id="sg-cash-panel-close" style="display:none;flex-direction:column;gap:10px;">' +
      '      <div id="sg-pull-alert" style="border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:6px;">' +
      '        <div id="sg-pull-alert-title" style="font-size:13px;font-weight:900;"></div>' +
      '        <div id="sg-pull-alert-detail" style="font-size:11px;line-height:1.4;"></div>' +
      '        <label style="display:inline-flex;align-items:center;gap:7px;font-size:12px;font-weight:800;cursor:pointer;margin-top:2px;">' +
      '          <input type="checkbox" id="sg-pull-done-chk" style="width:18px;height:18px;" />' +
      '          <span id="sg-pull-done-label">種銭をレジから抜きました（確認済）</span>' +
      '        </label>' +
      '      </div>' +
      '      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">' +
      '        <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:9px;text-align:center;">' +
      '          <div style="font-size:10px;color:#64748b;font-weight:700;">レジ内現金 合計（数えた額）</div>' +
      '          <div id="sg-close-total-disp" style="font-size:17px;font-weight:900;font-family:monospace;">¥0</div>' +
      '        </div>' +
      '        <div style="background:#fef3c7;border:1px solid #fde68a;border-radius:12px;padding:9px;text-align:center;">' +
      '          <div style="font-size:10px;color:#92400e;font-weight:700;">－ 抜くべき種銭（売上外）</div>' +
      '          <div id="sg-close-float-disp" style="font-size:17px;font-weight:900;color:#b45309;font-family:monospace;">¥0</div>' +
      '        </div>' +
      '        <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:12px;padding:9px;text-align:center;">' +
      '          <div style="font-size:10px;color:#065f46;font-weight:700;">＝ 純売上現金（手元に残る）</div>' +
      '          <div id="sg-close-net-disp" style="font-size:17px;font-weight:900;color:#047857;font-family:monospace;">¥0</div>' +
      '        </div>' +
      '        <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:12px;padding:9px;text-align:center;">' +
      '          <div style="font-size:10px;color:#1e40af;font-weight:700;">帳簿上の現金売上（アプリ記録）</div>' +
      '          <div id="sg-close-book-disp" style="font-size:17px;font-weight:900;color:#1d4ed8;font-family:monospace;">¥0</div>' +
      '        </div>' +
      '      </div>' +
      '      <div id="sg-close-diff-box" style="border-radius:12px;padding:10px 12px;text-align:center;font-size:14px;font-weight:900;"></div>' +
      '      <div id="sg-close-coins-grid" style="display:flex;flex-direction:column;gap:6px;"></div>' +
      '      <div style="display:flex;flex-wrap:wrap;gap:8px;">' +
      '        <button type="button" id="sg-close-refresh" style="padding:9px 11px;border-radius:12px;border:1px solid #bfdbfe;background:#eff6ff;color:#1e40af;font-size:11px;font-weight:700;cursor:pointer;touch-action:manipulation;">売上額を再取得</button>' +
      '        <button type="button" id="sg-close-copy" style="flex:1;min-width:120px;padding:9px 12px;border-radius:12px;border:none;background:#0f172a;color:#fff;font-size:12px;font-weight:800;cursor:pointer;touch-action:manipulation;">📋 締め結果をコピー</button>' +
      '        <button type="button" id="sg-close-save" style="flex:1;min-width:110px;padding:9px 12px;border-radius:12px;border:none;background:#059669;color:#fff;font-size:12px;font-weight:800;cursor:pointer;touch-action:manipulation;">締め結果を保存</button>' +
      '      </div>' +
      '      <div id="sg-close-saved-info" style="font-size:11px;color:#64748b;text-align:center;"></div>' +
      '    </div>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(modal);

    document.getElementById("sg-cash-close").addEventListener("click", function () {
      if (modal.parentNode) modal.parentNode.removeChild(modal);
    });
    modal.addEventListener("click", function (ev) {
      if (ev.target === modal && modal.parentNode) modal.parentNode.removeChild(modal);
    });

    var cashStore = __sgLoadCashStore();
    var dataset = await __sgCollectSalesDataset();
    var evSel = document.getElementById("sg-cash-event");
    var knownEvents = [];
    function addEvOpt(nm) {
      var clean = String(nm || "").trim();
      if (!clean || knownEvents.indexOf(clean) !== -1) return;
      knownEvents.push(clean);
    }
    addEvOpt("共通イベント");
    dataset.eventNames.forEach(addEvOpt);
    Object.keys(cashStore.byEvent || {}).forEach(addEvOpt);
    if (preferredEvent) addEvOpt(preferredEvent);

    function rebuildEventSelect(selectName) {
      evSel.innerHTML = "";
      knownEvents.forEach(function (nm) {
        var o = document.createElement("option");
        o.value = nm;
        o.textContent = nm;
        evSel.appendChild(o);
      });
      evSel.value = (selectName && knownEvents.indexOf(selectName) !== -1) ? selectName : knownEvents[0];
    }

    var initialEv = preferredEvent || dataset.activeEventName || cashStore.lastEventKey || "共通イベント";
    rebuildEventSelect(initialEv);

    function getBookCashForEvent(evName) {
      var rows = evName === "共通イベント" && dataset.eventNames.length <= 1
        ? dataset.saleHeaders
        : dataset.saleHeaders.filter(function (h) { return h.eventName === evName; });
      return rows.reduce(function (s, r) { return s + (Number(r.total) || 0); }, 0);
    }

    function renderCoinRows(containerId, coinsObj, onChange) {
      var box = document.getElementById(containerId);
      box.innerHTML = "";
      __SG_CASH_DENOMS.forEach(function (d) {
        var k = String(d);
        var val = Math.max(0, Math.floor(__sgParseNum(coinsObj[k]) || 0));
        var row = document.createElement("div");
        row.style.cssText = "display:flex;align-items:center;gap:6px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:5px 8px;";
        row.innerHTML =
          '<span style="width:68px;font-weight:800;font-size:12px;font-family:monospace;color:#0f172a;">' + d.toLocaleString() + '円</span>' +
          '<button type="button" data-op="-" style="width:32px;height:32px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;font-size:16px;font-weight:800;cursor:pointer;touch-action:manipulation;line-height:1;">−</button>' +
          '<input type="number" inputmode="numeric" min="0" value="' + val + '" style="width:54px;text-align:center;padding:5px 4px;border-radius:8px;border:1px solid #cbd5e1;font-size:13px;font-weight:800;font-family:monospace;" />' +
          '<button type="button" data-op="+" style="width:32px;height:32px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;font-size:16px;font-weight:800;cursor:pointer;touch-action:manipulation;line-height:1;">＋</button>' +
          '<span style="flex:1;text-align:right;font-size:12px;font-family:monospace;color:#475569;font-weight:700;" data-sub="1">¥' + (d * val).toLocaleString() + '</span>';

        var inp = row.querySelector("input");
        var sub = row.querySelector("[data-sub='1']");
        function applyVal(next) {
          var v = Math.max(0, Math.floor(__sgParseNum(next) || 0));
          coinsObj[k] = v;
          inp.value = String(v);
          sub.textContent = "¥" + (d * v).toLocaleString();
          onChange();
        }
        row.querySelector("[data-op='-']").addEventListener("click", function () { applyVal((coinsObj[k] || 0) - 1); });
        row.querySelector("[data-op='+']").addEventListener("click", function () { applyVal((coinsObj[k] || 0) + 1); });
        inp.addEventListener("input", function () { applyVal(inp.value); });
        box.appendChild(row);
      });
    }

    var currentTab = "float";
    function switchTab(tab) {
      currentTab = tab;
      var pf = document.getElementById("sg-cash-panel-float");
      var pc = document.getElementById("sg-cash-panel-close");
      var tf = document.getElementById("sg-cash-tab-float");
      var tc = document.getElementById("sg-cash-tab-close");
      if (tab === "float") {
        pf.style.display = "flex"; pc.style.display = "none";
        tf.style.background = "#ffffff"; tf.style.color = "#92400e";
        tc.style.background = "transparent"; tc.style.color = "#475569";
      } else {
        pf.style.display = "none"; pc.style.display = "flex";
        tc.style.background = "#ffffff"; tc.style.color = "#065f46";
        tf.style.background = "transparent"; tf.style.color = "#475569";
      }
      updateDisplays();
    }

    function updateDisplays() {
      var evName = evSel.value || "共通イベント";
      var ent = __sgGetEventCashEntry(cashStore, evName);
      var floatSum = ent.floatUseDirect ? Math.max(0, Math.floor(__sgParseNum(ent.floatDirect) || 0)) : __sgSumCoins(ent.floatCoins);
      ent.floatTotal = floatSum;
      var closeSum = __sgSumCoins(ent.closeCoins);
      ent.closeTotal = closeSum;

      document.getElementById("sg-float-total-disp").textContent = "¥" + floatSum.toLocaleString();
      document.getElementById("sg-float-direct-chk").checked = Boolean(ent.floatUseDirect);
      document.getElementById("sg-float-direct-inp").value = String(ent.floatDirect || 0);
      document.getElementById("sg-float-direct-inp").disabled = !ent.floatUseDirect;
      document.getElementById("sg-float-saved-info").textContent = ent.floatSavedAt ? ("前回保存: " + ent.floatSavedAt + "（¥" + floatSum.toLocaleString() + "）") : "まだ保存されていません";

      // 抜き忘れ防止アラート
      var pullAlert = document.getElementById("sg-pull-alert");
      var pullTitle = document.getElementById("sg-pull-alert-title");
      var pullDetail = document.getElementById("sg-pull-alert-detail");
      var pullChk = document.getElementById("sg-pull-done-chk");
      var pullLbl = document.getElementById("sg-pull-done-label");
      pullChk.checked = Boolean(ent.floatPulled);

      if (floatSum <= 0) {
        pullAlert.style.background = "#f8fafc"; pullAlert.style.border = "1px solid #cbd5e1"; pullAlert.style.color = "#334155";
        pullTitle.textContent = "種銭の記録はまだ ¥0 です";
        pullDetail.textContent = "お釣り準備金（種銭）がある場合は、上の「① 種銭を記録」タブで先に記録してください。";
        pullLbl.textContent = "種銭なし／確認済";
      } else if (ent.floatPulled) {
        pullAlert.style.background = "#ecfdf5"; pullAlert.style.border = "2px solid #10b981"; pullAlert.style.color = "#065f46";
        pullTitle.textContent = "✅ 種銭 ¥" + floatSum.toLocaleString() + " の抜き出し確認済";
        var brkOk = ent.floatUseDirect ? "直接入力額" : (__sgFormatCoinBreakdown(ent.floatCoins) || "内訳なし");
        pullDetail.textContent = "種銭内訳: " + brkOk + " ／ 残った現金が今回の純売上現金です。";
        pullLbl.textContent = "種銭 ¥" + floatSum.toLocaleString() + " をレジから抜きました";
      } else {
        pullAlert.style.background = "#fef2f2"; pullAlert.style.border = "2px solid #ef4444"; pullAlert.style.color = "#991b1b";
        pullTitle.textContent = "⚠ 忘れ注意！最初に種銭 ¥" + floatSum.toLocaleString() + " を抜いてください";
        var brk = ent.floatUseDirect ? "直接入力額" : (__sgFormatCoinBreakdown(ent.floatCoins) || "内訳なし");
        pullDetail.textContent = "種銭は売上外です。抜く内訳: " + brk;
        pullLbl.textContent = "種銭 ¥" + floatSum.toLocaleString() + " をレジから抜きました（チェック）";
      }

      var netCash = closeSum - floatSum;
      var bookCash = getBookCashForEvent(evName);
      var diff = netCash - bookCash;
      document.getElementById("sg-close-total-disp").textContent = "¥" + closeSum.toLocaleString();
      document.getElementById("sg-close-float-disp").textContent = "¥" + floatSum.toLocaleString();
      document.getElementById("sg-close-net-disp").textContent = "¥" + netCash.toLocaleString();
      document.getElementById("sg-close-book-disp").textContent = "¥" + bookCash.toLocaleString();

      var diffBox = document.getElementById("sg-close-diff-box");
      if (diff === 0) {
        diffBox.style.background = "#dcfce7"; diffBox.style.color = "#166534"; diffBox.style.border = "1px solid #86efac";
        diffBox.textContent = "✅ 帳簿とピッタリ一致！（過不足 ¥0）";
      } else if (diff > 0) {
        diffBox.style.background = "#dbeafe"; diffBox.style.color = "#1e40af"; diffBox.style.border = "1px solid #93c5fd";
        diffBox.textContent = "＋¥" + diff.toLocaleString() + " 現金が多いです（数え直し推奨）";
      } else {
        diffBox.style.background = "#fee2e2"; diffBox.style.color = "#991b1b"; diffBox.style.border = "1px solid #fca5a5";
        diffBox.textContent = "−¥" + Math.abs(diff).toLocaleString() + " 現金が不足しています（種銭・釣銭確認）";
      }
      document.getElementById("sg-close-saved-info").textContent = ent.closeSavedAt ? ("前回締め保存: " + ent.closeSavedAt) : "まだ締め結果を保存していません";
    }

    function loadCurrentEventGrids() {
      var evName = evSel.value || "共通イベント";
      cashStore.lastEventKey = evName;
      var ent = __sgGetEventCashEntry(cashStore, evName);
      renderCoinRows("sg-float-coins-grid", ent.floatCoins, updateDisplays);
      renderCoinRows("sg-close-coins-grid", ent.closeCoins, updateDisplays);
      updateDisplays();
    }

    evSel.addEventListener("change", loadCurrentEventGrids);
    document.getElementById("sg-cash-tab-float").addEventListener("click", function () { switchTab("float"); });
    document.getElementById("sg-cash-tab-close").addEventListener("click", function () { switchTab("close"); });

    document.getElementById("sg-cash-add-ev").addEventListener("click", function () {
      var r = document.getElementById("sg-cash-ev-add-row");
      r.style.display = r.style.display === "flex" ? "none" : "flex";
    });
    document.getElementById("sg-cash-ev-ok").addEventListener("click", function () {
      var nm = (document.getElementById("sg-cash-ev-new").value || "").trim();
      if (!nm) return;
      addEvOpt(nm);
      rebuildEventSelect(nm);
      document.getElementById("sg-cash-ev-new").value = "";
      document.getElementById("sg-cash-ev-add-row").style.display = "none";
      loadCurrentEventGrids();
    });

    document.getElementById("sg-float-direct-chk").addEventListener("change", function (ev) {
      var ent = __sgGetEventCashEntry(cashStore, evSel.value || "共通イベント");
      ent.floatUseDirect = ev.target.checked;
      updateDisplays();
    });
    document.getElementById("sg-float-direct-inp").addEventListener("input", function (ev) {
      var ent = __sgGetEventCashEntry(cashStore, evSel.value || "共通イベント");
      ent.floatDirect = Math.max(0, Math.floor(__sgParseNum(ev.target.value) || 0));
      updateDisplays();
    });
    document.getElementById("sg-float-reset").addEventListener("click", function () {
      var ent = __sgGetEventCashEntry(cashStore, evSel.value || "共通イベント");
      ent.floatCoins = __sgEmptyCoins();
      ent.floatDirect = 0;
      ent.floatUseDirect = false;
      ent.floatPulled = false;
      loadCurrentEventGrids();
    });
    document.getElementById("sg-float-save").addEventListener("click", function () {
      var evName = evSel.value || "共通イベント";
      var ent = __sgGetEventCashEntry(cashStore, evName);
      ent.floatSavedAt = new Date().toLocaleString("ja-JP");
      cashStore.lastEventKey = evName;
      __sgSaveCashStore(cashStore);
      updateDisplays();
      __sgMiniToast("種銭 ¥" + ent.floatTotal.toLocaleString() + " を保存しました（売上外）", "info");
    });

    document.getElementById("sg-pull-done-chk").addEventListener("change", function (ev) {
      var evName = evSel.value || "共通イベント";
      var ent = __sgGetEventCashEntry(cashStore, evName);
      ent.floatPulled = ev.target.checked;
      cashStore.lastEventKey = evName;
      __sgSaveCashStore(cashStore);
      updateDisplays();
    });
    document.getElementById("sg-close-refresh").addEventListener("click", async function () {
      dataset = await __sgCollectSalesDataset();
      updateDisplays();
      __sgMiniToast("帳簿上の現金売上を最新化しました", "info");
    });
    document.getElementById("sg-close-save").addEventListener("click", function () {
      var evName = evSel.value || "共通イベント";
      var ent = __sgGetEventCashEntry(cashStore, evName);
      ent.closeSavedAt = new Date().toLocaleString("ja-JP");
      cashStore.lastEventKey = evName;
      __sgSaveCashStore(cashStore);
      updateDisplays();
      __sgMiniToast("レジ締め結果を保存しました", "info");
    });
    document.getElementById("sg-close-copy").addEventListener("click", function () {
      var evName = evSel.value || "共通イベント";
      var ent = __sgGetEventCashEntry(cashStore, evName);
      var floatSum = ent.floatTotal || 0;
      var closeSum = ent.closeTotal || 0;
      var netCash = closeSum - floatSum;
      var bookCash = getBookCashForEvent(evName);
      var diff = netCash - bookCash;
      var report = [
        "【レジ締め結果】" + evName + "（" + new Date().toLocaleString("ja-JP") + "）",
        "レジ内現金合計: ¥" + closeSum.toLocaleString() + "（" + (__sgFormatCoinBreakdown(ent.closeCoins) || "内訳なし") + "）",
        "種銭（売上外・抜く額）: ¥" + floatSum.toLocaleString() + (ent.floatPulled ? " [抜取済]" : " [未抜取注意!]"),
        "純売上現金（合計−種銭）: ¥" + netCash.toLocaleString(),
        "帳簿上の現金売上: ¥" + bookCash.toLocaleString(),
        "過不足: " + (diff === 0 ? "¥0（一致）" : ((diff > 0 ? "+" : "-") + "¥" + Math.abs(diff).toLocaleString()))
      ].join("\n");
      var ok = __sgCopyText(report);
      __sgMiniToast(ok ? "締め結果をコピーしました" : "コピーに失敗しました", ok ? "info" : "error");
    });

    loadCurrentEventGrids();
    switchTab("float");
  };

  /* ---- 直前の会計を1つ取り消し（Undo・在庫自動復元） ---- */
  async function __sgFindLatestSale() {
    var storeCandidates = ["sales", "orders", "transactions", "receipts", "history"];
    for (var i = 0; i < storeCandidates.length; i++) {
      var stName = storeCandidates[i];
      var entries = await __sgReadStoreEntries(stName);
      if (entries.length === 0) continue;
      entries.sort(function (a, b) {
        var va = a.value || {};
        var vb = b.value || {};
        var ta = __sgParseTime(va.createdAt || va.date || va.timestamp || va.soldAt || va.time);
        var tb = __sgParseTime(vb.createdAt || vb.date || vb.timestamp || vb.soldAt || vb.time);
        if (ta !== tb) return tb - ta;
        var na = Number(a.key);
        var nb = Number(b.key);
        if (!isNaN(na) && !isNaN(nb) && na !== nb) return nb - na;
        return b.seq - a.seq;
      });
      return { storeName: stName, key: entries[0].key, sale: entries[0].value };
    }
    return null;
  }

  async function __sgUndoLatestSale() {
    var latest = await __sgFindLatestSale();
    if (!latest || !latest.sale) {
      __sgMiniToast("取り消せる会計データが見つかりません", "warn");
      return { ok: false };
    }
    var sale = latest.sale;
    var items = __sgExtractSaleItems(sale);
    var total = __sgCalcSaleTotal(sale);
    var deleted = await __sgDeleteFromStore(latest.storeName, latest.key);
    if (!deleted) {
      __sgMiniToast("会計データの削除に失敗しました", "error");
      return { ok: false };
    }

    // メモリ上の sales 配列からも除去
    ["sales", "allSales", "orders", "salesHistory", "transactions"].forEach(function (vn) {
      var arr = __sgGetVarByName(vn);
      if (!Array.isArray(arr)) return;
      for (var i = arr.length - 1; i >= 0; i--) {
        if (arr[i] && (String(arr[i].id) === String(sale.id) || String(arr[i].id) === String(latest.key))) {
          arr.splice(i, 1);
        }
      }
    });
    if (window.state && Array.isArray(window.state.sales)) {
      for (var wi = window.state.sales.length - 1; wi >= 0; wi--) {
        var ws = window.state.sales[wi];
        if (ws && (String(ws.id) === String(sale.id) || String(ws.id) === String(latest.key))) {
          window.state.sales.splice(wi, 1);
        }
      }
    }

    // 在庫を元に戻す
    var pSrc = await __sgLoadProductSources();
    var restoredItems = [];
    for (var ii = 0; ii < items.length; ii++) {
      var it = items[ii];
      var qty = Number(it.qty) || 0;
      if (qty <= 0) continue;
      var matched = null;
      var normItId = __sgNormalizeCode(it.productId);
      for (var mi = 0; mi < pSrc.master.length; mi++) {
        var cand = pSrc.master[mi].p;
        if (!cand) continue;
        var cIds = __sgCollectIds(cand);
        if (it.productId && cIds.indexOf(it.productId) !== -1) { matched = cand; break; }
        if (normItId) {
          for (var ci = 0; ci < cIds.length; ci++) {
            if (__sgNormalizeCode(cIds[ci]) === normItId) { matched = cand; break; }
          }
          if (matched) break;
        }
      }
      if (!matched && it.name) {
        for (var mn = 0; mn < pSrc.master.length; mn++) {
          if (pSrc.master[mn].p && String(pSrc.master[mn].p.name || "").trim() === it.name.trim()) {
            matched = pSrc.master[mn].p;
            break;
          }
        }
      }
      if (matched) {
        var curStock = __sgReadStock(matched);
        if (curStock !== null) {
          matched.stock = curStock + qty;
          await __sgSaveProductToDb(matched);
          __sgSyncProductToMemory(matched, []);
          restoredItems.push((matched.name || matched.id) + " +" + qty);
        }
      }
    }

    // 取消履歴を直近5件まで記録
    try {
      var logRaw = localStorage.getItem(__SG_UNDO_LOG_KEY);
      var logs = logRaw ? JSON.parse(logRaw) : [];
      if (!Array.isArray(logs)) logs = [];
      logs.unshift({
        undoneAt: new Date().toLocaleString("ja-JP"),
        total: total,
        summary: items.map(function (it) { return it.name + "×" + it.qty; }).join(" / "),
        restored: restoredItems.join(" / ")
      });
      localStorage.setItem(__SG_UNDO_LOG_KEY, JSON.stringify(logs.slice(0, 5)));
    } catch (e) {}

    __sgRefreshPosScreens();
    __sgMiniToast("直前の会計（¥" + total.toLocaleString() + "）を取り消し、在庫を復元しました", "info");
    return { ok: true, total: total, restoredCount: restoredItems.length };
  }

  /* ---- 出品者タグ管理モーダル ---- */
  window.__sgOpenOwnerTagModal = async function () {
    var existing = document.getElementById("sg-owner-modal");
    if (existing) existing.parentNode.removeChild(existing);

    var modal = document.createElement("div");
    modal.id = "sg-owner-modal";
    modal.style.cssText = "position:fixed;inset:0;z-index:9670;background:rgba(15,23,42,0.7);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:10px;box-sizing:border-box;";
    modal.innerHTML =
      '<div style="background:#fff;color:#0f172a;border-radius:20px;width:min(96vw,700px);max-height:90dvh;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 20px 50px rgba(0,0,0,0.32);font-family:system-ui,-apple-system,sans-serif;">' +
      '  <div style="padding:13px 16px;background:#eef2ff;border-bottom:1px solid #c7d2fe;display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
      '    <div><div style="font-weight:800;font-size:15px;color:#312e81;">🏷 出品者タグ管理</div><div style="font-size:11px;color:#4338ca;margin-top:2px;">商品ごとにタグを設定すると、精算表と表示絞り込みに自動反映されます</div></div>' +
      '    <button type="button" id="sg-owner-close" style="background:#c7d2fe;color:#1e1b4b;border:none;border-radius:10px;padding:6px 12px;font-weight:800;font-size:12px;cursor:pointer;">閉じる</button>' +
      '  </div>' +
      '  <div style="padding:12px 14px;display:flex;flex-direction:column;gap:10px;overflow-y:auto;flex:1;">' +
      '    <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:9px 10px;display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:12px;">' +
      '      <span style="font-weight:800;color:#334155;">新しく追加する商品の初期タグ:</span>' +
      '      <select id="sg-owner-def-sel" style="padding:5px 8px;border-radius:8px;border:1px solid #cbd5e1;font-weight:700;font-size:12px;background:#fff;"></select>' +
      '    </div>' +
      '    <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">' +
      '      <input id="sg-owner-search" type="text" placeholder="商品名・IDで検索…" style="flex:1;min-width:150px;padding:8px 10px;border-radius:10px;border:1px solid #cbd5e1;font-size:12px;" />' +
      '      <select id="sg-owner-filter" style="padding:8px 10px;border-radius:10px;border:1px solid #cbd5e1;font-size:12px;font-weight:700;background:#fff;"></select>' +
      '    </div>' +
      '    <div id="sg-owner-bulk-bar" style="background:#fff7ed;border:1px solid #fed7aa;border-radius:12px;padding:8px 10px;display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:11px;">' +
      '      <span id="sg-owner-bulk-count" style="font-weight:700;color:#9a3412;">表示中 0件</span>' +
      '      <select id="sg-owner-bulk-sel" style="padding:5px 8px;border-radius:8px;border:1px solid #fdba74;font-weight:700;background:#fff;"></select>' +
      '      <button type="button" id="sg-owner-bulk-btn" style="padding:6px 10px;border-radius:8px;border:none;background:#ea580c;color:#fff;font-weight:800;cursor:pointer;touch-action:manipulation;">表示中に一括設定</button>' +
      '    </div>' +
      '    <div id="sg-owner-bulk-confirm" style="display:none;background:#fff1f2;border:1px solid #fda4af;border-radius:10px;padding:8px 10px;font-size:11px;color:#881337;">' +
      '      <span id="sg-owner-bulk-msg"></span>' +
      '      <div style="display:flex;gap:6px;margin-top:6px;">' +
      '        <button type="button" id="sg-owner-bulk-yes" style="flex:1;background:#e11d48;color:#fff;border:none;border-radius:8px;padding:6px;font-weight:800;cursor:pointer;">はい、一括変更</button>' +
      '        <button type="button" id="sg-owner-bulk-no" style="flex:1;background:#e2e8f0;color:#0f172a;border:none;border-radius:8px;padding:6px;font-weight:700;cursor:pointer;">やめる</button>' +
      '      </div>' +
      '    </div>' +
      '    <div id="sg-owner-counts" style="display:flex;flex-wrap:wrap;gap:5px;font-size:10px;font-weight:700;"></div>' +
      '    <div id="sg-owner-list" style="border:1px solid #e2e8f0;border-radius:12px;overflow-y:auto;max-height:46dvh;display:flex;flex-direction:column;"></div>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(modal);

    document.getElementById("sg-owner-close").addEventListener("click", function () {
      if (modal.parentNode) modal.parentNode.removeChild(modal);
    });
    modal.addEventListener("click", function (ev) {
      if (ev.target === modal && modal.parentNode) modal.parentNode.removeChild(modal);
    });

    var gState = __sgLoadGuestState();
    var oState = __sgLoadOwnerState();
    var seedSet = __sgBuildSeedIdSet();
    var src = await __sgLoadProductSources();
    var allProds = (src.master.length > 0 ? src.master.map(function (m) { return m.p; }) : src.seedList).filter(Boolean);

    var defSel = document.getElementById("sg-owner-def-sel");
    var fltSel = document.getElementById("sg-owner-filter");
    var bulkSel = document.getElementById("sg-owner-bulk-sel");

    __SG_OWNER_TAGS.forEach(function (tag) {
      if (tag !== "サフガル工房") {
        var od = document.createElement("option"); od.value = tag; od.textContent = tag; defSel.appendChild(od);
      }
      var ob = document.createElement("option"); ob.value = tag; ob.textContent = tag; bulkSel.appendChild(ob);
    });
    defSel.value = oState.activeNewTag || "ゲスト";
    defSel.addEventListener("change", function () {
      oState.activeNewTag = defSel.value;
      __sgSaveOwnerState(oState);
      __sgSyncGuestButtonsAndBanner();
      __sgMiniToast("新規商品の初期タグを「" + defSel.value + "」にしました", "indigo");
    });

    var optAll = document.createElement("option"); optAll.value = "__ALL__"; optAll.textContent = "すべての出品者"; fltSel.appendChild(optAll);
    __SG_OWNER_TAGS.forEach(function (tag) {
      var of = document.createElement("option"); of.value = tag; of.textContent = tag; fltSel.appendChild(of);
    });

    var lastFiltered = [];
    function renderList() {
      var q = (document.getElementById("sg-owner-search").value || "").trim().toLowerCase();
      var flt = fltSel.value;

      var counts = {};
      __SG_OWNER_TAGS.forEach(function (t) { counts[t] = 0; });
      allProds.forEach(function (p) {
        var t = __sgResolveProductOwner(p, gState, seedSet, oState);
        counts[t] = (counts[t] || 0) + 1;
      });
      document.getElementById("sg-owner-counts").innerHTML = __SG_OWNER_TAGS.map(function (t) {
        var bg = t === "サフガル工房" ? "#ffedd5;color:#9a3412" : "#e0e7ff;color:#3730a3";
        return '<span style="padding:3px 8px;border-radius:999px;background:' + bg + ';">' + __sgEscapeHtml(t) + ": " + (counts[t] || 0) + "</span>";
      }).join("");

      lastFiltered = allProds.filter(function (p) {
        var t = __sgResolveProductOwner(p, gState, seedSet, oState);
        if (flt !== "__ALL__" && t !== flt) return false;
        if (q) {
          var hay = [p.name, p.id, p.code, p.oldId].filter(Boolean).join(" ").toLowerCase();
          if (hay.indexOf(q) === -1) return false;
        }
        return true;
      });

      document.getElementById("sg-owner-bulk-count").textContent = "表示中 " + lastFiltered.length + "件";
      var listEl = document.getElementById("sg-owner-list");
      if (lastFiltered.length === 0) {
        listEl.innerHTML = '<div style="padding:20px;text-align:center;font-size:12px;color:#64748b;">一致する商品がありません</div>';
        return;
      }

      listEl.innerHTML = "";
      var shown = lastFiltered.slice(0, 200);
      shown.forEach(function (p) {
        var curTag = __sgResolveProductOwner(p, gState, seedSet, oState);
        var row = document.createElement("div");
        row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-bottom:1px solid #f1f5f9;";
        var info = document.createElement("div");
        info.style.cssText = "min-width:0;flex:1;";
        info.innerHTML =
          '<div style="font-size:12px;font-weight:700;color:#0f172a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + __sgEscapeHtml(p.name || p.id || "(無題)") + '</div>' +
          '<div style="font-size:10px;color:#64748b;font-family:monospace;">' + __sgEscapeHtml(p.code || p.id || "-") + ' ／ ¥' + (Number(p.price) || 0).toLocaleString() + '</div>';

        var sel = document.createElement("select");
        sel.style.cssText = "padding:6px 6px;border-radius:8px;border:1px solid #cbd5e1;font-size:11px;font-weight:700;background:#fff;flex-shrink:0;";
        __SG_OWNER_TAGS.forEach(function (tag) {
          var o = document.createElement("option"); o.value = tag; o.textContent = tag; sel.appendChild(o);
        });
        sel.value = curTag;
        sel.addEventListener("change", function () {
          __sgSetProductOwner(p, sel.value, oState);
          renderList();
          if (__sgLoadGuestState().active) __sgApplyGuestFilter();
          __sgMiniToast("「" + (p.name || p.id) + "」→ " + sel.value, "indigo");
        });
        row.appendChild(info);
        row.appendChild(sel);
        listEl.appendChild(row);
      });
      if (lastFiltered.length > shown.length) {
        var note = document.createElement("div");
        note.style.cssText = "padding:8px;text-align:center;font-size:10px;color:#64748b;background:#f8fafc;";
        note.textContent = "先頭200件を表示中（検索で絞り込んでください／一括変更は全 " + lastFiltered.length + "件に適用）";
        listEl.appendChild(note);
      }
    }

    document.getElementById("sg-owner-search").addEventListener("input", renderList);
    fltSel.addEventListener("change", renderList);

    var bConf = document.getElementById("sg-owner-bulk-confirm");
    document.getElementById("sg-owner-bulk-btn").addEventListener("click", function () {
      if (lastFiltered.length === 0) return;
      document.getElementById("sg-owner-bulk-msg").textContent = "表示中の " + lastFiltered.length + " 件をすべて「" + bulkSel.value + "」に変更しますか？";
      bConf.style.display = "block";
    });
    document.getElementById("sg-owner-bulk-no").addEventListener("click", function () { bConf.style.display = "none"; });
    document.getElementById("sg-owner-bulk-yes").addEventListener("click", function () {
      bConf.style.display = "none";
      var tag = bulkSel.value;
      lastFiltered.forEach(function (p) { __sgSetProductOwner(p, tag, oState); });
      renderList();
      if (__sgLoadGuestState().active) __sgApplyGuestFilter();
      __sgMiniToast(lastFiltered.length + " 件を「" + tag + "」に一括変更しました", "indigo");
    });

    renderList();
  };

  window.__sgOpenExportModal = async function (defaultMode) {
    var existing = document.getElementById("sg-export-modal");
    if (existing) existing.parentNode.removeChild(existing);

    var modal = document.createElement("div");
    modal.id = "sg-export-modal";
    modal.style.cssText = "position:fixed;inset:0;z-index:9650;background:rgba(15,23,42,0.68);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box;";
    modal.innerHTML =
      '<div style="background:#fff;color:#0f172a;border-radius:20px;width:min(96vw,800px);max-height:90dvh;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 20px 50px rgba(0,0,0,0.3);font-family:system-ui,-apple-system,sans-serif;">' +
      '  <div style="padding:14px 16px;background:#f8fafc;border-bottom:1px solid #e2e8f0;display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
      '    <div><div style="font-weight:800;font-size:15px;">📊 イベント別集計・出品者精算表（現金のみ）</div><div style="font-size:11px;color:#64748b;margin-top:2px;">CSV保存 または スプレッドシート貼付用コピー（TSV）</div></div>' +
      '    <button type="button" id="sg-exp-close" style="background:#e2e8f0;color:#0f172a;border:none;border-radius:10px;padding:6px 12px;font-weight:700;font-size:12px;cursor:pointer;">閉じる</button>' +
      '  </div>' +
      '  <div style="padding:12px 16px;display:flex;flex-direction:column;gap:10px;overflow-y:auto;flex:1;">' +
      '    <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">' +
      '      <select id="sg-exp-event" style="flex:1;min-width:140px;padding:8px 10px;border-radius:10px;border:1px solid #cbd5e1;font-size:12px;font-weight:700;background:#fff;"></select>' +
      '      <select id="sg-exp-owner" style="min-width:130px;padding:8px 10px;border-radius:10px;border:1px solid #cbd5e1;font-size:12px;font-weight:700;background:#fff;"></select>' +
      '      <select id="sg-exp-mode" style="padding:8px 10px;border-radius:10px;border:1px solid #cbd5e1;font-size:12px;font-weight:700;background:#fff;">' +
      '        <option value="owner">出品者別精算表（タグ別）</option>' +
      '        <option value="product">商品別集計（イベント×商品）</option>' +
      '        <option value="summary">イベント別サマリー（現金）</option>' +
      '        <option value="detail">会計明細（1商品1行）</option>' +
      '      </select>' +
      '    </div>' +
      '    <div id="sg-exp-float-note" style="display:none;background:#fef3c7;border:1px solid #f59e0b;color:#92400e;border-radius:10px;padding:7px 10px;font-size:11px;font-weight:700;"></div>' +
      '    <div id="sg-exp-stats" style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;"></div>' +
      '    <div id="sg-exp-owner-cards" style="display:none;grid-template-columns:repeat(auto-fill,minmax(135px,1fr));gap:6px;"></div>' +
      '    <div style="display:flex;flex-wrap:wrap;gap:8px;">' +
      '      <button type="button" id="sg-exp-csv" style="flex:1;min-width:150px;background:#059669;color:#fff;border:none;border-radius:12px;padding:10px 12px;font-weight:800;font-size:12px;cursor:pointer;touch-action:manipulation;">📥 CSVダウンロード</button>' +
      '      <button type="button" id="sg-exp-tsv" style="flex:1;min-width:150px;background:#0f172a;color:#fff;border:none;border-radius:12px;padding:10px 12px;font-weight:800;font-size:12px;cursor:pointer;touch-action:manipulation;">📋 スプレッドシート用にコピー</button>' +
      '    </div>' +
      '    <div id="sg-exp-table-wrap" style="border:1px solid #e2e8f0;border-radius:12px;overflow:auto;max-height:42dvh;">' +
      '      <div style="padding:20px;text-align:center;font-size:12px;color:#64748b;">集計データを読み込み中…</div>' +
      '    </div>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(modal);

    document.getElementById("sg-exp-close").addEventListener("click", function () {
      if (modal.parentNode) modal.parentNode.removeChild(modal);
    });
    modal.addEventListener("click", function (ev) {
      if (ev.target === modal && modal.parentNode) modal.parentNode.removeChild(modal);
    });

    var dataset = await __sgCollectSalesDataset();
    var evSel = document.getElementById("sg-exp-event");
    var ownerSel = document.getElementById("sg-exp-owner");
    var modeSel = document.getElementById("sg-exp-mode");
    modeSel.value = defaultMode || "owner";

    var optAll = document.createElement("option");
    optAll.value = "__ALL__";
    optAll.textContent = "すべてのイベント（全 " + dataset.salesCount + " 会計）";
    evSel.appendChild(optAll);
    dataset.eventNames.forEach(function (nm) {
      var o = document.createElement("option"); o.value = nm; o.textContent = nm; evSel.appendChild(o);
    });

    var optOAll = document.createElement("option");
    optOAll.value = "__ALL__";
    optOAll.textContent = "すべての出品者";
    ownerSel.appendChild(optOAll);
    __SG_OWNER_TAGS.forEach(function (tag) {
      var o = document.createElement("option"); o.value = tag; o.textContent = tag; ownerSel.appendChild(o);
    });

    var currentTable = { headers: [], rows: [], stats: { txCount: 0, totalQty: 0, totalAmount: 0 }, ownerCards: [] };

    function renderExp() {
      currentTable = __sgBuildExportTable(dataset, evSel.value, modeSel.value, ownerSel.value);

      // 選択イベントの種銭案内
      var floatNote = document.getElementById("sg-exp-float-note");
      var cashStore = __sgLoadCashStore();
      var evKey = evSel.value === "__ALL__" ? (dataset.activeEventName || cashStore.lastEventKey || "") : evSel.value;
      var cEnt = evKey && cashStore.byEvent && cashStore.byEvent[evKey] ? cashStore.byEvent[evKey] : null;
      if (cEnt && cEnt.floatTotal > 0) {
        floatNote.style.display = "block";
        floatNote.textContent = "💴 " + evKey + " の記録済み種銭: ¥" + cEnt.floatTotal.toLocaleString() + "（売上外／レジから抜く額・" + (cEnt.floatPulled ? "抜取確認済" : "⚠ 未抜取注意") + "）";
      } else {
        floatNote.style.display = "none";
      }

      document.getElementById("sg-exp-stats").innerHTML =
        '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:8px;text-align:center;"><div style="font-size:10px;color:#64748b;font-weight:700;">会計件数</div><div style="font-size:16px;font-weight:800;">' + currentTable.stats.txCount + '件</div></div>' +
        '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:8px;text-align:center;"><div style="font-size:10px;color:#64748b;font-weight:700;">販売点数</div><div style="font-size:16px;font-weight:800;">' + currentTable.stats.totalQty + '点</div></div>' +
        '<div style="background:#fff7ed;border:1px solid #fed7aa;border-radius:10px;padding:8px;text-align:center;"><div style="font-size:10px;color:#c2410c;font-weight:700;">現金売上合計</div><div style="font-size:16px;font-weight:800;color:#9a3412;">¥' + currentTable.stats.totalAmount.toLocaleString() + '</div></div>';

      var cardsEl = document.getElementById("sg-exp-owner-cards");
      if (modeSel.value === "owner" && currentTable.ownerCards.length > 0) {
        cardsEl.style.display = "grid";
        cardsEl.innerHTML = currentTable.ownerCards.map(function (c) {
          var isMain = c.owner === "サフガル工房";
          return '<div style="background:' + (isMain ? '#fff7ed;border:1px solid #fdba74' : '#eef2ff;border:1px solid #a5b4fc') + ';border-radius:10px;padding:8px;text-align:center;">' +
            '<div style="font-size:10px;font-weight:800;color:' + (isMain ? '#9a3412' : '#312e81') + ';">' + __sgEscapeHtml(c.owner) + '</div>' +
            '<div style="font-size:15px;font-weight:900;font-family:monospace;color:#0f172a;margin-top:2px;">¥' + c.total.toLocaleString() + '</div>' +
            '<div style="font-size:10px;color:#64748b;">' + c.qty + '点</div></div>';
        }).join("");
      } else {
        cardsEl.style.display = "none";
      }

      var wrap = document.getElementById("sg-exp-table-wrap");
      if (currentTable.rows.length === 0) {
        wrap.innerHTML = '<div style="padding:20px;text-align:center;font-size:12px;color:#64748b;">売上データがありません。レジで会計を行うとここに自動集計されます。</div>';
        return;
      }
      var shown = currentTable.rows.slice(0, 100);
      var html = '<table style="width:100%;border-collapse:collapse;font-size:11px;white-space:nowrap;"><thead><tr>';
      currentTable.headers.forEach(function (h) {
        html += '<th style="position:sticky;top:0;background:#f1f5f9;padding:7px 8px;border-bottom:1px solid #cbd5e1;text-align:left;font-weight:800;">' + __sgEscapeHtml(h) + '</th>';
      });
      html += '</tr></thead><tbody>';
      shown.forEach(function (r) {
        html += '<tr>';
        r.forEach(function (cell) {
          html += '<td style="padding:6px 8px;border-bottom:1px solid #f1f5f9;">' + __sgEscapeHtml(cell) + '</td>';
        });
        html += '</tr>';
      });
      html += '</tbody></table>';
      if (currentTable.rows.length > shown.length) {
        html += '<div style="padding:6px;text-align:center;font-size:10px;color:#64748b;background:#f8fafc;">プレビューは先頭100行表示（CSV/コピーには全 ' + currentTable.rows.length + ' 行が含まれます）</div>';
      }
      wrap.innerHTML = html;
    }

    evSel.addEventListener("change", renderExp);
    ownerSel.addEventListener("change", renderExp);
    modeSel.addEventListener("change", renderExp);
    renderExp();

    document.getElementById("sg-exp-csv").addEventListener("click", function () {
      if (currentTable.rows.length === 0) {
        __sgMiniToast("出力できる売上データがありません", "warn");
        return;
      }
      var d = new Date();
      var stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") + String(d.getDate()).padStart(2, "0");
      var evSlug = evSel.value === "__ALL__" ? "all" : evSel.value.replace(/[\\/:*?"<>|\s]+/g, "_");
      var ownSlug = ownerSel.value === "__ALL__" ? "" : ("_" + ownerSel.value.replace(/\s+/g, ""));
      var fn = "safugaru_" + modeSel.value + "_" + evSlug + ownSlug + "_" + stamp + ".csv";
      __sgDownloadCsv(fn, currentTable.headers, currentTable.rows);
      __sgMiniToast("CSVを保存しました（スプレッドシートでそのまま開けます）", "info");
    });

    document.getElementById("sg-exp-tsv").addEventListener("click", function () {
      if (currentTable.rows.length === 0) {
        __sgMiniToast("コピーできる売上データがありません", "warn");
        return;
      }
      var lines = [currentTable.headers.map(__sgTsvCell).join("\t")];
      currentTable.rows.forEach(function (r) {
        lines.push(r.map(__sgTsvCell).join("\t"));
      });
      var ok = __sgCopyText(lines.join("\n"));
      __sgMiniToast(ok ? "コピー完了！スプレッドシートに貼り付けてください" : "コピーに失敗しました", ok ? "info" : "error");
    });
  };

  /* ---- 右上バージョンバッジ＆便利メニュー ---- */
  function __sgEnsureInjectedStyles() {
    if (document.getElementById("sg-injected-style")) return;
    var st = document.createElement("style");
    st.id = "sg-injected-style";
    st.textContent = [
      "[data-sg-guest-hidden='1'] { display: none !important; }",
      ".sg-additive-btn::before { content: '+'; font-weight: 800; margin-right: 1px; }",
      "#sg-ver-badge { position: fixed; top: calc(env(safe-area-inset-top, 0px) + 6px); right: 6px; z-index: 8800; display: inline-flex; align-items: center; gap: 4px; padding: 4px 9px; border-radius: 999px; background: rgba(15,23,42,0.88); color: #fff; border: 1px solid rgba(255,255,255,0.24); font: 800 10px/1.1 ui-monospace,SFMono-Regular,Menlo,monospace; letter-spacing: 0.02em; box-shadow: 0 3px 10px rgba(15,23,42,0.24); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); cursor: pointer; touch-action: manipulation; }",
      "#sg-ver-badge:active { transform: scale(0.95); }"
    ].join("\n");
    document.head.appendChild(st);
  }

  async function __sgRefreshUndoCard() {
    var infoEl = document.getElementById("sg-undo-info");
    var askBtn = document.getElementById("sg-undo-ask-btn");
    var logEl = document.getElementById("sg-undo-log");
    if (!infoEl || !askBtn) return;

    var latest = await __sgFindLatestSale();
    if (!latest || !latest.sale) {
      infoEl.textContent = "現在、取り消せる直前の会計はありません。";
      askBtn.disabled = true;
      askBtn.style.opacity = "0.5";
    } else {
      var s = latest.sale;
      var items = __sgExtractSaleItems(s);
      var total = __sgCalcSaleTotal(s);
      var dt = __sgFormatSaleDate(s.createdAt || s.date || s.timestamp || s.soldAt || s.time);
      var desc = items.map(function (it) { return it.name + "×" + it.qty; }).join(" / ");
      infoEl.textContent = (dt ? (dt + " ／ ") : "") + "¥" + total.toLocaleString() + "（" + (desc || "明細") + "）";
      askBtn.disabled = false;
      askBtn.style.opacity = "1";
    }

    if (logEl) {
      try {
        var raw = localStorage.getItem(__SG_UNDO_LOG_KEY);
        var logs = raw ? JSON.parse(raw) : [];
        if (Array.isArray(logs) && logs.length > 0) {
          logEl.textContent = "直近の取消: " + logs[0].undoneAt + " ¥" + (Number(logs[0].total) || 0).toLocaleString() + "（" + logs[0].summary + "）";
        } else {
          logEl.textContent = "";
        }
      } catch (e) {}
    }
  }

  function __sgRefreshCashStatusLine() {
    var el = document.getElementById("sg-util-cash-status");
    if (!el) return;
    var store = __sgLoadCashStore();
    var evKey = store.lastEventKey || "共通イベント";
    var ent = store.byEvent && store.byEvent[evKey] ? store.byEvent[evKey] : null;
    if (ent && ent.floatTotal > 0) {
      el.textContent = evKey + " 種銭: ¥" + ent.floatTotal.toLocaleString() + (ent.floatPulled ? "（抜取確認済）" : "（⚠ 終了時に抜くの注意）");
    } else {
      el.textContent = "開始時の種銭（売上外）や終了時の金種チェックに使えます。";
    }
  }

  function __sgOpenUtilModal() {
    var existing = document.getElementById("sg-util-modal");
    if (existing) {
      existing.style.display = "flex";
      __sgSyncGuestButtonsAndBanner();
      __sgSyncStockBackupButton();
      __sgRefreshCashStatusLine();
      __sgRefreshUndoCard();
      return;
    }

    var filterOptionsHtml = '<option value="__NON_SAFUGARU__">サフガル工房以外すべて</option>' +
      __SG_OWNER_TAGS.filter(function (t) { return t !== "サフガル工房"; }).map(function (t) {
        return '<option value="' + __sgEscapeHtml(t) + '">' + __sgEscapeHtml(t) + ' のみ</option>';
      }).join("");
    var defaultOwnerHtml = __SG_OWNER_TAGS.filter(function (t) { return t !== "サフガル工房"; }).map(function (t) {
      return '<option value="' + __sgEscapeHtml(t) + '">' + __sgEscapeHtml(t) + '</option>';
    }).join("");

    var modal = document.createElement("div");
    modal.id = "sg-util-modal";
    modal.style.cssText = "position:fixed;inset:0;z-index:9600;background:rgba(15,23,42,0.65);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box;";
    modal.innerHTML =
      '<div style="background:#fff;color:#0f172a;border-radius:22px;width:min(94vw,430px);max-height:90dvh;overflow-y:auto;padding:16px;box-shadow:0 20px 45px rgba(0,0,0,0.28);font-family:system-ui,-apple-system,sans-serif;display:flex;flex-direction:column;gap:11px;">' +
      '  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;border-bottom:1px solid #e2e8f0;padding-bottom:10px;">' +
      '    <div><div style="font-weight:800;font-size:15px;">さふがる工房 POS 便利メニュー</div><div style="font-size:11px;color:#64748b;">現在バージョン: <strong style="color:#ea580c;font-family:monospace;">' + __sgEscapeHtml(window.__SG_APP_VERSION__) + '</strong>' + (window.__SG_BUILD_STAMP__ ? ' / ' + __sgEscapeHtml(window.__SG_BUILD_STAMP__) : '') + '</div></div>' +
      '    <button type="button" id="sg-util-close" style="background:#e2e8f0;color:#0f172a;border:none;border-radius:10px;padding:6px 12px;font-weight:700;font-size:12px;cursor:pointer;">閉じる</button>' +
      '  </div>' +
      (SG_CFG.enableUndoSale !== false
        ? '  <div style="background:#fff1f2;border:1px solid #fecdd3;border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:7px;">' +
          '    <div style="font-weight:800;font-size:13px;color:#9f1239;">↩ 直前の会計を1つ取り消し（Undo）</div>' +
          '    <div id="sg-undo-info" style="font-size:11px;color:#881337;line-height:1.4;">直前の会計を確認中…</div>' +
          '    <button type="button" id="sg-undo-ask-btn" style="background:#e11d48;color:#fff;border:none;border-radius:10px;padding:9px 12px;font-weight:800;font-size:12px;cursor:pointer;touch-action:manipulation;">直前の会計を取り消して在庫を戻す</button>' +
          '    <div id="sg-undo-confirm" style="display:none;background:#fff;border:1px solid #fb7185;border-radius:10px;padding:8px;font-size:11px;color:#881337;">この会計を削除し、売れた点数分の在庫を元に戻しますか？<div style="display:flex;gap:6px;margin-top:6px;"><button type="button" id="sg-undo-yes" style="flex:1;background:#be123c;color:#fff;border:none;border-radius:8px;padding:7px;font-weight:800;cursor:pointer;">はい、取り消す</button><button type="button" id="sg-undo-no" style="flex:1;background:#e2e8f0;color:#0f172a;border:none;border-radius:8px;padding:7px;font-weight:700;cursor:pointer;">やめる</button></div></div>' +
          '    <div id="sg-undo-log" style="font-size:10px;color:#be123c;"></div>' +
          '  </div>'
        : '') +
      (SG_CFG.enableCashCounter !== false
        ? '  <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:7px;">' +
          '    <div style="font-weight:800;font-size:13px;color:#92400e;">💴 種銭（準備金）＆レジ締め金種カウンター</div>' +
          '    <div id="sg-util-cash-status" style="font-size:11px;color:#b45309;line-height:1.35;"></div>' +
          '    <button type="button" id="sg-util-open-cash" style="background:#d97706;color:#fff;border:none;border-radius:10px;padding:10px 12px;font-weight:800;font-size:12px;cursor:pointer;touch-action:manipulation;">種銭・レジ締め画面を開く</button>' +
          '  </div>'
        : '') +
      (SG_CFG.enableGuestMode !== false
        ? '  <div style="background:#eef2ff;border:1px solid #c7d2fe;border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:8px;">' +
          '    <div style="font-weight:800;font-size:13px;color:#312e81;">👤 別出品者モード＆タグ絞り込み</div>' +
          '    <div id="sg-util-guest-meta" style="font-size:11px;color:#4338ca;line-height:1.4;"></div>' +
          '    <button type="button" id="sg-util-guest-toggle" style="border:none;border-radius:10px;padding:9px 12px;font-weight:800;font-size:12px;cursor:pointer;touch-action:manipulation;"></button>' +
          '    <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:11px;color:#312e81;">' +
          '      <span style="font-weight:700;">ON時の表示対象:</span>' +
          '      <select id="sg-util-guest-filter" style="flex:1;min-width:140px;padding:5px 8px;border-radius:8px;border:1px solid #a5b4fc;background:#fff;font-weight:700;font-size:11px;">' + filterOptionsHtml + '</select>' +
          '    </div>' +
          '    <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:11px;color:#312e81;">' +
          '      <span style="font-weight:700;">新規商品の初期タグ:</span>' +
          '      <select id="sg-util-default-owner" style="flex:1;min-width:140px;padding:5px 8px;border-radius:8px;border:1px solid #a5b4fc;background:#fff;font-weight:700;font-size:11px;">' + defaultOwnerHtml + '</select>' +
          '    </div>' +
          '    <button type="button" id="sg-util-guest-resnap" style="background:#fff;color:#4338ca;border:1px solid #a5b4fc;border-radius:10px;padding:7px 10px;font-weight:700;font-size:11px;cursor:pointer;touch-action:manipulation;">今の全商品を「サフガル工房」基準に取り直す</button>' +
          '    <div id="sg-resnap-confirm" style="display:none;background:#fff;border:1px solid #818cf8;border-radius:10px;padding:8px;font-size:11px;">今ある商品をすべて非表示基準に上書きしますか？<div style="display:flex;gap:6px;margin-top:6px;"><button type="button" id="sg-resnap-yes" style="flex:1;background:#4f46e5;color:#fff;border:none;border-radius:8px;padding:6px;font-weight:700;cursor:pointer;">はい、更新</button><button type="button" id="sg-resnap-no" style="flex:1;background:#e2e8f0;color:#0f172a;border:none;border-radius:8px;padding:6px;font-weight:700;cursor:pointer;">やめる</button></div></div>' +
          '  </div>'
        : '') +
      (SG_CFG.enableOwnerTags !== false
        ? '  <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:8px;">' +
          '    <div style="font-weight:800;font-size:13px;color:#065f46;">📊 出品者タグ管理＆精算表（現金のみ）</div>' +
          '    <div style="display:flex;gap:6px;">' +
          '      <button type="button" id="sg-util-open-owner" style="flex:1;background:#4f46e5;color:#fff;border:none;border-radius:10px;padding:10px 10px;font-weight:800;font-size:11px;cursor:pointer;touch-action:manipulation;">🏷 商品タグを管理</button>' +
          '      <button type="button" id="sg-util-open-export" style="flex:1;background:#059669;color:#fff;border:none;border-radius:10px;padding:10px 10px;font-weight:800;font-size:11px;cursor:pointer;touch-action:manipulation;">📊 精算表・CSV出力</button>' +
          '    </div>' +
          '  </div>'
        : '  <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:8px;">' +
          '    <div style="font-weight:800;font-size:13px;color:#065f46;">📊 イベント別 売上集計（現金のみ）</div>' +
          '    <button type="button" id="sg-util-open-export" style="background:#059669;color:#fff;border:none;border-radius:10px;padding:10px 12px;font-weight:800;font-size:12px;cursor:pointer;touch-action:manipulation;">スプレッドシート出力画面を開く</button>' +
          '  </div>') +
      '  <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:8px;">' +
      '    <div style="font-weight:800;font-size:13px;color:#334155;">🧪 テスト用：全在庫一括 +10</div>' +
      '    <div id="sg-stock-backup-info" style="font-size:11px;color:#64748b;"></div>' +
      '    <button type="button" id="sg-btn-plus10-ask" style="background:#f59e0b;color:#fff;border:none;border-radius:10px;padding:9px 12px;font-weight:800;font-size:12px;cursor:pointer;touch-action:manipulation;">全商品の在庫を +10 にする</button>' +
      '    <div id="sg-plus10-confirm" style="display:none;background:#fff;border:1px solid #fbbf24;border-radius:10px;padding:8px;font-size:11px;">直前の在庫をバックアップした上で、全商品の在庫を +10 します。よろしいですか？<div style="display:flex;gap:6px;margin-top:6px;"><button type="button" id="sg-plus10-yes" style="flex:1;background:#d97706;color:#fff;border:none;border-radius:8px;padding:6px;font-weight:700;cursor:pointer;">実行する</button><button type="button" id="sg-plus10-no" style="flex:1;background:#e2e8f0;color:#0f172a;border:none;border-radius:8px;padding:6px;font-weight:700;cursor:pointer;">やめる</button></div></div>' +
      '    <button type="button" id="sg-btn-restore-stock" style="background:#fff;color:#92400e;border:1px solid #fcd34d;border-radius:10px;padding:7px 10px;font-weight:700;font-size:11px;cursor:pointer;touch-action:manipulation;">↩ 直前の在庫に元に戻す</button>' +
      '  </div>' +
      '  <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:8px;">' +
      '    <div style="font-weight:800;font-size:13px;color:#334155;">🔊 サウンドテスト</div>' +
      '    <div style="display:flex;gap:8px;">' +
      '      <button type="button" id="sg-snd-ok" style="flex:1;background:#0f172a;color:#fff;border:none;border-radius:10px;padding:8px;font-weight:700;font-size:11px;cursor:pointer;">追加音（ピピッ）</button>' +
      '      <button type="button" id="sg-snd-oos" style="flex:1;background:#dc2626;color:#fff;border:none;border-radius:10px;padding:8px;font-weight:700;font-size:11px;cursor:pointer;">在庫切れ（ブブー）</button>' +
      '    </div>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(modal);

    document.getElementById("sg-util-close").addEventListener("click", function () { modal.style.display = "none"; });
    modal.addEventListener("click", function (ev) { if (ev.target === modal) modal.style.display = "none"; });

    var undoAsk = document.getElementById("sg-undo-ask-btn");
    var undoBox = document.getElementById("sg-undo-confirm");
    if (undoAsk && undoBox) {
      undoAsk.addEventListener("click", function () { if (!undoAsk.disabled) undoBox.style.display = "block"; });
      document.getElementById("sg-undo-no").addEventListener("click", function () { undoBox.style.display = "none"; });
      document.getElementById("sg-undo-yes").addEventListener("click", async function () {
        undoBox.style.display = "none";
        await __sgUndoLatestSale();
        await __sgRefreshUndoCard();
      });
    }

    var cashBtn = document.getElementById("sg-util-open-cash");
    if (cashBtn) {
      cashBtn.addEventListener("click", function () {
        modal.style.display = "none";
        window.__sgOpenCashCounterModal();
      });
    }

    var gToggle = document.getElementById("sg-util-guest-toggle");
    if (gToggle) gToggle.addEventListener("click", function () { __sgToggleGuestMode(); });

    var gFltSel = document.getElementById("sg-util-guest-filter");
    if (gFltSel) {
      gFltSel.addEventListener("change", async function () {
        var gs = __sgLoadGuestState();
        gs.displayFilter = gFltSel.value;
        __sgSaveGuestState(gs);
        if (gs.active) await __sgApplyGuestFilter();
        __sgSyncGuestButtonsAndBanner();
      });
    }

    var defOwnerSel = document.getElementById("sg-util-default-owner");
    if (defOwnerSel) {
      defOwnerSel.addEventListener("change", function () {
        var os = __sgLoadOwnerState();
        os.activeNewTag = defOwnerSel.value;
        __sgSaveOwnerState(os);
        __sgMiniToast("新規商品の初期タグを「" + defOwnerSel.value + "」にしました", "indigo");
      });
    }

    var gResnap = document.getElementById("sg-util-guest-resnap");
    var rBox = document.getElementById("sg-resnap-confirm");
    if (gResnap && rBox) {
      gResnap.addEventListener("click", function () { rBox.style.display = "block"; });
      document.getElementById("sg-resnap-no").addEventListener("click", function () { rBox.style.display = "none"; });
      document.getElementById("sg-resnap-yes").addEventListener("click", async function () {
        rBox.style.display = "none";
        await __sgRefreshGuestSnapshot();
      });
    }

    var openOwnerBtn = document.getElementById("sg-util-open-owner");
    if (openOwnerBtn) {
      openOwnerBtn.addEventListener("click", function () {
        modal.style.display = "none";
        window.__sgOpenOwnerTagModal();
      });
    }

    document.getElementById("sg-util-open-export").addEventListener("click", function () {
      modal.style.display = "none";
      window.__sgOpenExportModal(SG_CFG.enableOwnerTags !== false ? "owner" : "product");
    });

    var pAsk = document.getElementById("sg-btn-plus10-ask");
    var pBox = document.getElementById("sg-plus10-confirm");
    pAsk.addEventListener("click", function () { pBox.style.display = "block"; });
    document.getElementById("sg-plus10-no").addEventListener("click", function () { pBox.style.display = "none"; });
    document.getElementById("sg-plus10-yes").addEventListener("click", async function () {
      pBox.style.display = "none";
      await __sgAdjustAllStockPlus10();
    });
    document.getElementById("sg-btn-restore-stock").addEventListener("click", async function () {
      await __sgRestoreStockBackup();
    });

    document.getElementById("sg-snd-ok").addEventListener("click", function () { __sgPlaySound(); });
    document.getElementById("sg-snd-oos").addEventListener("click", function () { window.__sgPlayOutOfStockSound(); });

    __sgSyncGuestButtonsAndBanner();
    __sgSyncStockBackupButton();
    __sgRefreshCashStatusLine();
    __sgRefreshUndoCard();
  }

  function __sgInitVersionAndObservers() {
    if (window.__sgPatchUiInitDone) return;
    window.__sgPatchUiInitDone = true;

    __sgEnsureInjectedStyles();
    __sgInitAdditiveDeposit();

    if (SG_CFG.enableVersionBadge !== false && !document.getElementById("sg-ver-badge")) {
      var badge = document.createElement("button");
      badge.type = "button";
      badge.id = "sg-ver-badge";
      badge.title = "タップして便利メニューを開く";
      badge.textContent = window.__SG_APP_VERSION__ + " ⚙";
      badge.addEventListener("click", function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        __sgOpenUtilModal();
      });
      document.body.appendChild(badge);
    }

    var obsTimer = null;
    function scheduleDomSync() {
      if (obsTimer) return;
      obsTimer = setTimeout(function () {
        obsTimer = null;
        __sgDecorateDepositButtons();
        __sgInjectGuestButtonNextToSoldOut();
        if (__sgLoadGuestState().active) {
          __sgApplyGuestFilter();
        }
      }, 180);
    }

    scheduleDomSync();
    if (typeof MutationObserver !== "undefined" && document.body) {
      var mo = new MutationObserver(function (mutations) {
        for (var i = 0; i < mutations.length; i++) {
          var tgt = mutations[i].target;
          if (tgt && tgt.closest && tgt.closest("#sg-util-modal, #sg-export-modal, #sg-cash-modal, #sg-owner-modal, #sg-mini-toast-wrap")) continue;
          if (mutations[i].addedNodes && mutations[i].addedNodes.length > 0) {
            scheduleDomSync();
            break;
          }
        }
      });
      mo.observe(document.body, { childList: true, subtree: true });
    }
    __sgSyncGuestButtonsAndBanner();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", __sgInitVersionAndObservers);
  } else {
    __sgInitVersionAndObservers();
  }

  async function __sgHandleScannedCodeImpl(raw) {
    if (window.__sgQrInFlight) return;
    window.__sgQrInFlight = true;
    try {
      var parsed = __sgExtractRawKey(raw);
      if (!parsed.raw) {
        __sgSetStatus("QRコードが空です");
        return;
      }

      var cooldownMs = Number(SG_CFG.cooldownMs || 3000);
      var now = Date.now();
      if (window.__sgLastCode === parsed.raw && now - (window.__sgLastTime || 0) < cooldownMs) {
        return;
      }

      var sources = await __sgLoadProductSources();
      var match = await __sgMatchProductBest(sources, parsed);
      if (!match || !match.p) {
        __sgSetStatus("未登録コード: " + (parsed.codeParam || parsed.raw));
        return;
      }

      var target = match.p;
      var sourceLabel = match.source || "不明";
      var cartRef = __sgGetCartArray();
      var beforeQty = __sgCountCartQty(cartRef);
      var beforeStock = __sgReadStock(target);
      var added = false;
      var method = "";
      var outOfStock = false;

      // 別出品者モードON中に非表示商品（サフガル工房商品）が読まれた場合の誤計上防止
      if (SG_CFG.enableGuestMode !== false) {
        var gState = __sgLoadGuestState();
        if (gState.active && __sgIsProductHiddenByGuest(target, gState, __sgBuildSeedIdSet())) {
          var warnCooldown = Math.min(cooldownMs, 2500);
          if (window.__sgLastOosCode !== parsed.raw || now - (window.__sgLastOosTime || 0) >= warnCooldown) {
            window.__sgLastOosCode = parsed.raw;
            window.__sgLastOosTime = now;
            if (SG_CFG.enableOosSound !== false) window.__sgPlayOutOfStockSound();
            __sgMiniToast("別出品者モード中は非表示: " + (target.name || target.id), "warn");
          }
          __sgSetStatus("非表示商品（別出品者モード中）: " + (target.name || target.id));
          return;
        }
      }

      if (beforeStock !== null && beforeStock <= 0) {
        outOfStock = true;
        var oosCooldown = Math.min(cooldownMs, 2500);
        if (window.__sgLastOosCode !== parsed.raw || now - (window.__sgLastOosTime || 0) >= oosCooldown) {
          window.__sgLastOosCode = parsed.raw;
          window.__sgLastOosTime = now;
          if (SG_CFG.enableOosSound !== false) window.__sgPlayOutOfStockSound();
          __sgMiniToast("在庫切れ: " + (target.name || target.id), "error");
        }
        var seedNote = !match.isLive ? " ／ 初期データ参照中（在庫タブの保存データとID不一致の可能性）" : "";
        __sgSetStatus("在庫切れ: " + (target.name || target.id) + "（在庫 " + beforeStock + " / ID: " + target.id + " / 取得元: " + sourceLabel + seedNote + "）");
        return;
      }

      // 既存関数・DOMボタン側が古いメモリ配列を見て在庫切れと誤判定しないよう事前同期
      __sgSyncProductToMemory(target, match.extraIds);

      var preferredFns = [];
      if (SG_CFG.cartFn) preferredFns.push(SG_CFG.cartFn);

      if (preferredFns.length > 0) {
        var pfn = __sgGetFnByName(preferredFns[0]);
        if (pfn) {
          try {
            await __sgCallByParamHint(pfn, target);
            var afterQty1 = __sgCountCartQty(__sgGetCartArray());
            if (cartRef === null || afterQty1 > beforeQty) {
              added = true;
              method = preferredFns[0];
            }
          } catch (e) {
            console.warn("[Safugaru preferredFn]", e);
          }
        }
      }

      if (!added) {
        var btn = __sgFindRegisterDomButton(target, match.extraIds);
        if (btn && typeof btn.click === "function") {
          btn.click();
          for (var w = 0; w < 6; w++) {
            await new Promise(function (r) { setTimeout(r, 50); });
            var afterQty2 = __sgCountCartQty(__sgGetCartArray());
            var afterStock2 = __sgReadStock(target);
            if (cartRef === null || afterQty2 > beforeQty || (beforeStock !== null && afterStock2 !== null && afterStock2 < beforeStock)) {
              added = true;
              method = "DOM";
              break;
            }
          }
        }
      }

      if (!added) {
        var commonCartFns = [
          "addToCart", "addItemToCart", "addProductToCart", "addCartItem",
          "pushToCart", "incrementCartItem", "addToOrder", "selectProductForCart",
          "handleAddToCart", "registerAddItem", "addItem"
        ];
        for (var fi = 0; fi < commonCartFns.length; fi++) {
          var fname = commonCartFns[fi];
          if (preferredFns.indexOf(fname) !== -1) continue;
          var fn = __sgGetFnByName(fname);
          if (!fn) continue;
          try {
            await __sgCallByParamHint(fn, target);
            var afterQty3 = __sgCountCartQty(__sgGetCartArray());
            if (cartRef === null || afterQty3 > beforeQty) {
              added = true;
              method = fname;
              break;
            }
          } catch (e) {}
        }
      }

      if (!added && Array.isArray(cartRef)) {
        var existing = null;
        for (var ci = 0; ci < cartRef.length; ci++) {
          var it = cartRef[ci];
          if (it && (String(it.id) === String(target.id) || String(it.productId) === String(target.id))) {
            existing = it;
            break;
          }
        }
        if (existing) {
          if (existing.qty != null) existing.qty = Number(existing.qty) + 1;
          else if (existing.quantity != null) existing.quantity = Number(existing.quantity) + 1;
          else if (existing.count != null) existing.count = Number(existing.count) + 1;
          else existing.qty = 2;
        } else {
          cartRef.push({
            id: target.id,
            productId: target.id,
            code: target.code || target.id,
            name: target.name || target.id,
            price: Number(target.price || 0),
            qty: 1,
            quantity: 1
          });
        }
        if (beforeStock !== null) {
          target.stock = Math.max(0, beforeStock - 1);
          await __sgSaveProductToDb(target);
          __sgSyncProductToMemory(target, match.extraIds);
        }
        added = true;
        method = "cart";
      }

      if (added) {
        window.__sgLastCode = parsed.raw;
        window.__sgLastTime = now;

        if (method === "cart") {
          var renderFns = [];
          if (SG_CFG.renderFn) renderFns.push(SG_CFG.renderFn);
          ["renderCart", "updateCartUI", "updateCart", "renderRegister", "renderProducts", "renderInventory", "updateTotals", "saveCart"].forEach(function (rn) {
            if (renderFns.indexOf(rn) === -1) renderFns.push(rn);
          });
          renderFns.forEach(function (rn) {
            var rf = __sgGetFnByName(rn);
            if (rf) { try { rf(); } catch (e) {} }
          });
        }

        __sgPlaySound();

        var dispStock = (method === "cart" && beforeStock !== null) ? Math.max(0, beforeStock - 1) : beforeStock;
        var stockText = dispStock !== null ? ("在庫 " + dispStock + " / ") : "";
        var secLabel = (cooldownMs / 1000).toFixed(cooldownMs % 1000 === 0 ? 0 : 1);
        __sgSetStatus("カート追加済(" + method + "): " + (target.name || target.id) + "（" + stockText + secLabel + "秒後に再スキャン可）");
      } else if (!outOfStock) {
        // カート内にすでに在庫上限ぶん入っている等で弾かれた場合も在庫切れ音で知らせる
        var cartCountForTarget = 0;
        if (Array.isArray(cartRef)) {
          cartRef.forEach(function (it) {
            if (it && (String(it.id) === String(target.id) || String(it.productId) === String(target.id))) {
              cartCountForTarget += Number(it.qty != null ? it.qty : (it.quantity != null ? it.quantity : 1));
            }
          });
        }
        if (beforeStock !== null && cartCountForTarget >= beforeStock) {
          var limCooldown = Math.min(cooldownMs, 2500);
          if (window.__sgLastOosCode !== parsed.raw || now - (window.__sgLastOosTime || 0) >= limCooldown) {
            window.__sgLastOosCode = parsed.raw;
            window.__sgLastOosTime = now;
            if (SG_CFG.enableOosSound !== false) window.__sgPlayOutOfStockSound();
            __sgMiniToast("在庫上限に達しています: " + (target.name || target.id), "error");
          }
          __sgSetStatus("在庫上限（残り在庫なし）: " + (target.name || target.id) + "（在庫 " + beforeStock + " / カート内 " + cartCountForTarget + "）");
        } else {
          __sgSetStatus("商品発見(カート関数未検出): " + (target.name || target.id) + "（在庫 " + (beforeStock !== null ? beforeStock : "未設定") + " / ID: " + target.id + "）");
        }
      }
    } catch (err) {
      console.error("[Safugaru handleScannedCode]", err);
      __sgSetStatus("読取エラー: " + (err && err.message ? err.message : err));
    } finally {
      window.__sgQrInFlight = false;
    }
  }

  window.handleScannedCode = __sgHandleScannedCodeImpl;
})();
/* === SAFUGARU_QR_PATCH_END === */
