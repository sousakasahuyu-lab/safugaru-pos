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
  var SG_CFG = {"cartFn":"addToRegisterCart","soundFn":"playBeep","renderFn":"updateStickyCartBar","saveFn":"saveProduct","cooldownMs":3000,"forceBeep":false};

  // 1) SEED_IMAGES の旧ID / 新ID / code の相互エイリアスを作成（画像消失を防止）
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
  async function __sgReadDbProducts() {
    // 1) アプリ標準の getAllFromStore("products")
    var getAllFn = __sgGetFnByName("getAllFromStore");
    if (getAllFn) {
      try {
        var rows = await getAllFn("products");
        if (Array.isArray(rows) && rows.length > 0) {
          return { rows: rows, source: "IndexedDB" };
        }
      } catch (e) {
        console.warn("[Safugaru getAllFromStore]", e);
      }
    }

    // 2) グローバルの IDBDatabase 変数（db / database）から読み取り専用取得
    var dbVar = __sgGetVarByName("db") || __sgGetVarByName("database");
    if (dbVar && dbVar.objectStoreNames && typeof dbVar.objectStoreNames.contains === "function" && dbVar.objectStoreNames.contains("products")) {
      var directRows = await new Promise(function (resolve) {
        var done = false;
        var timer = setTimeout(function () { if (!done) { done = true; resolve([]); } }, 1500);
        try {
          var tx = dbVar.transaction("products", "readonly");
          var req = tx.objectStore("products").getAll();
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

    // 3) 最終フォールバック: indexedDB.databases() から readonly 取得（ストア作成・変更は行わない）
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
              req.onerror = function () {
                if (!done) { done = true; clearTimeout(timer); resolve([]); }
              };
              req.onblocked = function () {
                if (!done) { done = true; clearTimeout(timer); resolve([]); }
              };
              req.onsuccess = function () {
                var d = req.result;
                try {
                  if (!d.objectStoreNames || !d.objectStoreNames.contains("products")) {
                    d.close();
                    if (!done) { done = true; clearTimeout(timer); resolve([]); }
                    return;
                  }
                  var tx = d.transaction("products", "readonly");
                  var gReq = tx.objectStore("products").getAll();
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
    } catch (e) {}
    return false;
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

      if (beforeStock !== null && beforeStock <= 0) {
        outOfStock = true;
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
        __sgSetStatus("商品発見(カート関数未検出): " + (target.name || target.id) + "（在庫 " + (beforeStock !== null ? beforeStock : "未設定") + " / ID: " + target.id + "）");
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
