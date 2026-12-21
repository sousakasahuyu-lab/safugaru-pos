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

async function handleScannedCode(raw) {
  const status = document.getElementById("qr-status-text");
  const val = String(raw || "").trim();
  if (!val) return;
  try {
    // 既存の商品データ配列・IndexedDBのどちらからでも検索できるようにする
    let list = [];
    if (typeof products !== "undefined" && Array.isArray(products)) {
      list = products;
    } else if (typeof allProducts !== "undefined" && Array.isArray(allProducts)) {
      list = allProducts;
    } else if (typeof getAllFromStore === "function") {
      list = await getAllFromStore("products");
    }
    const target = list.find(p =>
      p && (String(p.id || "") === val || String(p.code || "") === val || (p.boothUrl && String(p.boothUrl).includes(val)))
    );
    if (!target) {
      if (status) status.textContent = `未登録コード: ${val}`;
      return;
    }
    let added = false;
    let method = "";
    // 1) 手動タップと全く同じ処理を通すため、該当商品のDOMボタンがあればクリックを発火
    const safeId = String(target.id || "").replace(/["\\]/g, "");
    const safeCode = String(target.code || "").replace(/["\\]/g, "");
    const btn = document.querySelector(`[data-product-id="${safeId}"], [data-id="${safeId}"], [data-code="${safeCode}"]`);
    if (btn && typeof btn.click === "function") {
      btn.click();
      added = true;
      method = "DOM";
    } else if (typeof addToCart === "function") {
      addToCart(target.id);
      added = true;
      method = "addToCart";
    } else if (typeof addItemToCart === "function") {
      addItemToCart(target.id);
      added = true;
      method = "addItemToCart";
    } else if (typeof addProductToCart === "function") {
      addProductToCart(target);
      added = true;
      method = "addProductToCart";
    } else if (typeof cart !== "undefined" && Array.isArray(cart)) {
      const currentStock = Number(target.stock || 0);
      if (currentStock <= 0) {
        if (status) status.textContent = `在庫切れ: ${target.name || target.code || target.id}`;
        return;
      }
      const existing = cart.find(c => c && (c.id === target.id || c.productId === target.id));
      if (existing) { existing.qty = (Number(existing.qty || existing.quantity || 1) + 1); }
      else { cart.push({ id: target.id, productId: target.id, name: target.name, price: Number(target.price || 0), qty: 1 }); }
      target.stock = currentStock - 1;
      if (typeof saveToStore === "function") await saveToStore("products", target);
      if (typeof renderCart === "function") renderCart();
      if (typeof updateCartUI === "function") updateCartUI();
      if (typeof renderProducts === "function") renderProducts();
      added = true;
      method = "cart";
    }
    if (added && method !== "DOM") playRegisterBeep();
    if (status) status.textContent = added ? `カート追加済(${method}): ${target.name || target.code || target.id}（3秒後に再スキャン可）` : `商品発見(カート関数未検出): ${target.name || target.code || target.id}`;
  } catch (err) {
    if (status) status.textContent = `照合エラー: ${err && err.message ? err.message : err}`;
  }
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
