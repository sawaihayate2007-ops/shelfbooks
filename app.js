"use strict";
/* ShelfBooks — 本棚型PDF・コミックビューア
   設計の核:
   - 既定は右開き。見開きでは右のページが先、次へ進む方向は左向き。
     ページ順序・スライダー・端ボタン・スワイプ・矢印キーを全部そろえる。
   - 描けるのは既定で Apple Pencil（pointerType:"pen"）だけ。
     指はページ送りと拡大、手のひらの接触は無視する。モード切替なしで、
     ペンを下ろせばそのまま描ける。 */
const $ = (s, r=document) => r.querySelector(s);
const $$ = (s, r=document) => [...r.querySelectorAll(s)];
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const naturalCompare = (a, b) => a.localeCompare(b, "ja", {numeric:true, sensitivity:"base"});
const isImageName = n => /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(n);

let toastTimer;
function toast(msg){
  const el = $("#toast"); el.textContent = msg; el.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(()=>el.classList.remove("show"), 3400);
}
function escapeHtml(s){ return String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
function formatBytes(n){
  if(!n && n !== 0) return "";
  const u = ["B","KB","MB","GB"]; let i = 0;
  while(n >= 1024 && i < u.length-1){ n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

/* ---------------- settings ---------------- */
const settings = Object.assign({
  view:"shelf", sort:"recent", tool:"pen", color:"#1e293b", inkWidth:3,
  inkInput:"pen-only", pressure:true, brightness:100, turn:"none", zoom:100,
}, (()=>{try{return JSON.parse(localStorage.getItem("shelfbooks.settings")||"{}")}catch{return{}}})());
if(settings.tool === "hand") settings.tool = "pen";
settings.color = {"#1a1a2e":"#1e293b","#d92b2b":"#dc2626","#1565d8":"#2563eb"}[settings.color] || settings.color;
function saveSettings(){ localStorage.setItem("shelfbooks.settings", JSON.stringify(settings)); }
let folders = (()=>{try{return JSON.parse(localStorage.getItem("shelfbooks.folders")||"[]")}catch{return[]}})();
function saveFolders(){ localStorage.setItem("shelfbooks.folders", JSON.stringify(folders)); }
/* フォルダは「数学/過去問/2025」のようなパスで持ち、何階層でも入れ子にできる */
function normalizeFolderPath(p){
  return String(p || "").split("/").map(x => x.trim()).filter(Boolean).join("/");
}
function allFolderPaths(){
  const set = new Set();
  for(const f of folders){
    const parts = normalizeFolderPath(f).split("/").filter(Boolean);
    for(let i = 1; i <= parts.length; i++) set.add(parts.slice(0, i).join("/"));
  }
  for(const b of books){
    const parts = normalizeFolderPath(b.folder).split("/").filter(Boolean);
    for(let i = 1; i <= parts.length; i++) set.add(parts.slice(0, i).join("/"));
  }
  return [...set].sort((a, b) => naturalCompare(a, b));
}
function inFolder(bookFolder, path){
  const f = normalizeFolderPath(bookFolder);
  return f === path || f.startsWith(path + "/");
}
function addFolderPath(path){
  const p = normalizeFolderPath(path);
  if(!p) return "";
  if(!folders.includes(p)){ folders.push(p); saveFolders(); }
  return p;
}

/* ---------------- IndexedDB ---------------- */
const dbPromise = new Promise((resolve, reject) => {
  const req = indexedDB.open("shelfbooks", 2);
  req.onupgradeneeded = e => {
    const db = req.result;
    if(e.oldVersion < 1){
      db.createObjectStore("books", {keyPath:"id"});
      db.createObjectStore("files", {keyPath:"id"});
      db.createObjectStore("annotations", {keyPath:"key"});
    }
    if(e.oldVersion < 2){
      const store = req.transaction.objectStore("annotations");
      if(!store.indexNames.contains("byBook")) store.createIndex("byBook", "bookId", {unique:false});
    }
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});
async function idb(store, mode, fn){
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
const dbGetAll = store => idb(store, "readonly", s => s.getAll());
const dbGet = (store, key) => idb(store, "readonly", s => s.get(key));
const dbPut = (store, val) => idb(store, "readwrite", s => s.put(val));
const dbDelete = (store, key) => idb(store, "readwrite", s => s.delete(key));
const dbAnnotationsByBook = bookId => idb("annotations", "readonly", s => s.index("byBook").getAll(IDBKeyRange.only(bookId)));

/* ---------------- PDF.js (lazy) ---------------- */
let pdfjsPromise = null;
function loadPdfJs(){
  if(!pdfjsPromise){
    // PDF.js本体とworkerは同一オリジンに同梱する。
    // CDNのworkerは別オリジンでWorkerが起動できず、iOS Safariで表示が壊れるため。
    pdfjsPromise = import("./vendor/pdf.min.mjs").then(lib => {
      lib.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdf.worker.min.mjs", location.href).href;
      return lib;
    });
    pdfjsPromise.catch(() => { pdfjsPromise = null; });
  }
  return pdfjsPromise;
}
async function openPdf(data){
  const lib = await loadPdfJs();
  const task = lib.getDocument({
    data,
    // 日本語PDFはAdobe-Japan1のCMapが読めないと字が全部消える（共テ過去問で実証）。
    // CDN経由だと取得に失敗する環境があるため同梱して同一オリジンから読む
    cMapPacked: true,
    CMapReaderFactory: class {
      async fetch({name}){
        const {CMAPS} = await import("./vendor/cmaps-data.js");
        const b64 = CMAPS[name];
        if(!b64) throw new Error("CMap not bundled: " + name);
        const bin = atob(b64);
        const cMapData = new Uint8Array(bin.length);
        for(let i = 0; i < bin.length; i++) cMapData[i] = bin.charCodeAt(i);
        return {cMapData, isCompressed: true};
      }
    },
    standardFontDataUrl: "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/standard_fonts/",
    // 埋め込み日本語フォントをFontFace経由にすると字が消えるPDFがあるため、
    // グリフの輪郭を直接描く方式に固定する
    disableFontFace: true,
    useSystemFonts: false,
  });
  task.onPassword = (updatePassword, reason) => {
    const pw = prompt(reason === 1 ? "このPDFにはパスワードが必要です" : "パスワードが違います。もう一度入力してください");
    if(pw) updatePassword(pw); else task.destroy();
  };
  return task.promise;
}

/* ---------------- state ---------------- */
let books = [];
let filter = "all";           // all | unread | reading | bookmarked | folder:<name>
let editingBookId = null;

async function refreshBooks(){
  books = await dbGetAll("books");
  renderShelf();
  updateStorageInfo();
}
async function updateStorageInfo(){
  try{
    const est = await navigator.storage.estimate();
    $("#storageInfo").textContent = `保存容量の目安: ${formatBytes(est.usage)} / ${formatBytes(est.quota)}`;
  }catch{ $("#storageInfo").textContent = ""; }
}

/* ---------------- shelf ---------------- */
function bookProgress(b){ return b.pageCount ? Math.round(((b.page || 1) / b.pageCount) * 100) : 0; }
function visibleBooks(){
  const q = $("#searchInput").value.trim().toLowerCase();
  let list = books.filter(b => {
    if(q && !b.title.toLowerCase().includes(q)) return false;
    if(filter === "unread") return b.state === "unread";
    if(filter === "reading") return !!b.lastReadAt;
    if(filter === "bookmarked") return (b.bookmarks || []).length > 0;
    if(filter.startsWith("folder:")) return inFolder(b.folder, filter.slice(7));
    return true;
  });
  const by = {
    recent:(a,b) => (b.lastReadAt || b.createdAt) - (a.lastReadAt || a.createdAt),
    added:(a,b) => b.createdAt - a.createdAt,
    title:(a,b) => naturalCompare(a.title, b.title),
    progress:(a,b) => bookProgress(b) - bookProgress(a),
  }[settings.sort] || (() => 0);
  return list.sort(by);
}
let selectMode = false;
const selectedBooks = new Set();
function updateSelectBar(){
  $("#selectBar").hidden = !selectMode;
  $("#selectModeBtn").textContent = selectMode ? "選択中" : "選択";
  $("#selectLabel").textContent = `${selectedBooks.size}冊選択中`;
  const sel = $("#selectFolder");
  const cur = sel.value;
  sel.innerHTML = `<option value="">フォルダなし</option>` +
    allFolderPaths().map(f => `<option value="${escapeHtml(f)}">${"　".repeat(f.split("/").length - 1)}${escapeHtml(f)}</option>`).join("");
  sel.value = cur;
}
function renderShelf(){
  $("#countAll").textContent = books.length || "";
  $("#countUnread").textContent = books.filter(b => b.state === "unread").length || "";
  $("#countReading").textContent = books.filter(b => b.lastReadAt).length || "";
  $("#countBookmarked").textContent = books.filter(b => (b.bookmarks||[]).length).length || "";
  $$(".sidebar > button").forEach(btn => btn.classList.toggle("active", btn.dataset.filter === filter));
  const allPaths = allFolderPaths();
  const collapsed = new Set(settings.collapsedFolders || []);
  const isHidden = path => {
    const parts = path.split("/");
    for(let i = 1; i < parts.length; i++) if(collapsed.has(parts.slice(0, i).join("/"))) return true;
    return false;
  };
  $("#folderList").innerHTML = allPaths.filter(p => !isHidden(p)).map(path => {
    const depth = path.split("/").length - 1;
    const leaf = path.split("/").pop();
    const count = books.filter(b => inFolder(b.folder, path)).length;
    const hasChild = allPaths.some(p => p.startsWith(path + "/"));
    const isCollapsed = collapsed.has(path);
    return `<div class="folder-row" style="--depth:${depth}">
      ${hasChild ? `<button class="folder-toggle" data-toggle-folder="${escapeHtml(path)}" aria-label="${escapeHtml(path)}を${isCollapsed ? "開く" : "畳む"}">${isCollapsed ? "›" : "⌄"}</button>` : `<span class="folder-toggle-spacer"></span>`}
      <button data-folder="${escapeHtml(path)}" class="${filter === "folder:"+path ? "active" : ""}" title="${escapeHtml(path)}">${escapeHtml(leaf)} <span>${count || ""}</span></button>
      <button class="folder-add" data-add-child="${escapeHtml(path)}" title="${escapeHtml(path)}の中にフォルダを作る" aria-label="${escapeHtml(path)}の中にフォルダを作る">＋</button>
      <button class="folder-add" data-rename-folder="${escapeHtml(path)}" title="名前変更・移動" aria-label="${escapeHtml(path)}の名前変更・移動">✎</button>
      <button class="folder-add" data-delete-folder="${escapeHtml(path)}" title="フォルダを削除" aria-label="${escapeHtml(path)}を削除">🗑</button>
    </div>`;
  }).join("");
  $$("#folderList [data-folder]").forEach(btn => btn.onclick = () => { filter = "folder:" + btn.dataset.folder; renderShelf(); });
  $$("#folderList [data-toggle-folder]").forEach(btn => btn.onclick = () => {
    const set = new Set(settings.collapsedFolders || []);
    if(set.has(btn.dataset.toggleFolder)) set.delete(btn.dataset.toggleFolder);
    else set.add(btn.dataset.toggleFolder);
    settings.collapsedFolders = [...set];
    saveSettings();
    renderShelf();
  });
  $$("#folderList [data-add-child]").forEach(btn => btn.onclick = () => {
    const parent = btn.dataset.addChild;
    const name = prompt(`「${parent}」の中に作るフォルダ名（「2025/前期」のように / でさらに深くもできる）`);
    if(!name || !name.trim()) return;
    filter = "folder:" + addFolderPath(parent + "/" + name);
    renderShelf();
  });
  $$("#folderList [data-rename-folder]").forEach(btn => btn.onclick = async () => {
    const oldPath = btn.dataset.renameFolder;
    const input = prompt("新しいフォルダ名（パスで書くと移動もできる。例: 過去問/数学）", oldPath);
    if(!input || !input.trim()) return;
    const newPath = normalizeFolderPath(input);
    if(!newPath || newPath === oldPath) return;
    if(newPath.startsWith(oldPath + "/")){ toast("自分のフォルダの中へは移動できません"); return; }
    folders = folders.map(f => f === oldPath || f.startsWith(oldPath + "/") ? newPath + f.slice(oldPath.length) : f);
    if(!folders.includes(newPath)) folders.push(newPath);
    saveFolders();
    for(const b of books){
      if(inFolder(b.folder, oldPath)){
        b.folder = newPath + normalizeFolderPath(b.folder).slice(oldPath.length);
        await dbPut("books", b);
      }
    }
    if(filter === "folder:" + oldPath) filter = "folder:" + newPath;
    renderShelf();
    toast(`フォルダを「${newPath}」にしました`);
  });
  $$("#folderList [data-delete-folder]").forEach(btn => btn.onclick = async () => {
    const path = btn.dataset.deleteFolder;
    const inside = books.filter(b => inFolder(b.folder, path));
    if(!confirm(`フォルダ「${path}」を削除しますか？中の本${inside.length}冊はフォルダなしに戻ります（本は消えません）。`)) return;
    folders = folders.filter(f => !(f === path || f.startsWith(path + "/")));
    saveFolders();
    for(const b of inside){ b.folder = ""; await dbPut("books", b); }
    if(filter === "folder:" + path) filter = "all";
    renderShelf();
    toast("フォルダを削除しました");
  });

  const grid = $("#bookGrid");
  grid.className = "book-grid view-" + settings.view;
  $$(".segmented button").forEach(b => b.classList.toggle("active", b.dataset.view === settings.view));
  const list = visibleBooks();
  $("#emptyState").hidden = books.length > 0;
  grid.innerHTML = list.map(b => `
    <div class="book${selectMode && selectedBooks.has(b.id) ? " selected" : ""}" data-id="${b.id}" role="button" tabindex="0" aria-label="${escapeHtml(b.title)}を開く">
      ${selectMode ? `<span class="book-check">${selectedBooks.has(b.id) ? "✓" : ""}</span>` : ""}
      <div class="cover-wrap">
        ${b.cover ? `<img class="cover" src="${b.cover}" alt="">` : `<div class="cover-fallback">${escapeHtml(b.title)}</div>`}
        <div class="spine-title">${escapeHtml(b.title)}</div>
        ${b.state === "unread" ? `<span class="badge">未読</span>` : b.state === "done" ? `<span class="badge">既読</span>` : ""}
        <div class="progress"><i style="width:${bookProgress(b)}%"></i></div>
      </div>
      <div class="meta">
        <div class="title">${escapeHtml(b.title)}</div>
        <div class="sub">${b.pageCount}ページ ・ ${b.direction === "ltr" ? "左開き" : "右開き"}${b.folder ? " ・ " + escapeHtml(b.folder) : ""}${b.lastReadAt ? ` ・ ${b.page || 1}ページ目` : ""}</div>
      </div>
      <button class="menu-btn" data-menu="${b.id}" aria-label="${escapeHtml(b.title)}の設定">⋯</button>
    </div>`).join("");
  $$(".book", grid).forEach(el => {
    el.addEventListener("click", e => {
      if(e.target.closest("[data-menu]")) return;
      if(selectMode){
        if(selectedBooks.has(el.dataset.id)) selectedBooks.delete(el.dataset.id);
        else selectedBooks.add(el.dataset.id);
        renderShelf();
        return;
      }
      openReader(el.dataset.id);
    });
    el.addEventListener("keydown", e => { if(e.key === "Enter" && !selectMode) openReader(el.dataset.id); });
  });
  $$("[data-menu]", grid).forEach(btn => btn.onclick = e => { e.stopPropagation(); openEdit(btn.dataset.menu); });
  if(books.length && !list.length) grid.innerHTML = `<p style="color:var(--muted)">条件に合う本がありません。</p>`;
  updateSelectBar();
}

/* ---------------- import ---------------- */
async function makeCoverFromCanvas(srcCanvas){
  const c = document.createElement("canvas");
  const scale = 320 / srcCanvas.width;
  c.width = 320; c.height = Math.max(1, Math.round(srcCanvas.height * scale));
  c.getContext("2d").drawImage(srcCanvas, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", .82);
}
async function imageBlobToCanvas(blob, maxW = 900){
  const bmp = await createImageBitmap(blob);
  const scale = Math.min(1, maxW / bmp.width);
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close && bmp.close();
  return c;
}
function baseBook(title, kind, pageCount, cover){
  return {
    id: uid(), title, kind, pageCount, cover: cover || "",
    folder: filter.startsWith("folder:") ? filter.slice(7) : "",
    createdAt: Date.now(), lastReadAt: 0, page: 1, state: "unread",
    bookmarks: [], direction: "rtl", spread: "auto",   // 既定は右開き
  };
}
async function importPdf(file){
  const buf = await file.arrayBuffer();
  const pdf = await openPdf(new Uint8Array(buf));
  const page = await pdf.getPage(1);
  const vp = page.getViewport({scale: 1});
  const canvas = document.createElement("canvas");
  const scale = 640 / vp.width;
  const v2 = page.getViewport({scale});
  canvas.width = v2.width; canvas.height = v2.height;
  await page.render({canvasContext: canvas.getContext("2d"), viewport: v2}).promise;
  const book = baseBook(file.name.replace(/\.pdf$/i, ""), "pdf", pdf.numPages, await makeCoverFromCanvas(canvas));
  await dbPut("files", {id: book.id, blob: file});
  await dbPut("books", book);
  await pdf.destroy();
  return book;
}
async function readZipImages(file){
  if(typeof JSZip === "undefined") throw new Error("ZIP読み込み部品がまだ読み込めていません。通信を確認してもう一度どうぞ。");
  const zip = await JSZip.loadAsync(file);
  const entries = Object.values(zip.files)
    .filter(f => !f.dir && isImageName(f.name) && !/(^|\/)(__MACOSX|\.)/.test(f.name))
    .sort((a, b) => naturalCompare(a.name, b.name));
  if(!entries.length) throw new Error("ZIPの中に画像が見つかりませんでした。");
  const blobs = [];
  for(const e of entries){
    const blob = await e.async("blob");
    blobs.push(new Blob([blob], {type: blob.type || "image/jpeg"}));
  }
  return blobs;
}
async function importZip(file){
  const blobs = await readZipImages(file);
  const cover = await makeCoverFromCanvas(await imageBlobToCanvas(blobs[0], 640));
  const book = baseBook(file.name.replace(/\.(zip|cbz)$/i, ""), "images", blobs.length, cover);
  await dbPut("files", {id: book.id, blobs});
  await dbPut("books", book);
  return book;
}
async function importImages(files){
  const sorted = [...files].sort((a, b) => naturalCompare(a.name, b.name));
  const cover = await makeCoverFromCanvas(await imageBlobToCanvas(sorted[0], 640));
  const title = sorted.length === 1
    ? sorted[0].name.replace(/\.[^.]+$/, "")
    : sorted[0].name.replace(/\.[^.]+$/, "") + ` ほか${sorted.length - 1}枚`;
  const book = baseBook(title, "images", sorted.length, cover);
  await dbPut("files", {id: book.id, blobs: sorted});
  await dbPut("books", book);
  return book;
}
async function importFiles(fileList){
  const files = [...fileList];
  if(!files.length) return;
  const images = files.filter(f => f.type.startsWith("image/") || isImageName(f.name));
  const others = files.filter(f => !images.includes(f));
  let added = 0;
  try{
    if(images.length){ await importImages(images); added++; }
    for(const f of others){
      if(/\.pdf$/i.test(f.name) || f.type === "application/pdf"){ await importPdf(f); added++; }
      else if(/\.(zip|cbz)$/i.test(f.name)){ await importZip(f); added++; }
      else toast(`対応していない形式です: ${f.name}（PDF / ZIP / CBZ / 画像）`);
    }
    if(added) toast(`${added}冊を本棚に追加しました（右開きで登録）`);
  }catch(err){
    console.error(err);
    toast("追加できませんでした: " + (err.message || err));
  }
  await refreshBooks();
}
const DRIVE_CLIENT_ID = "265659491835-bu1raval6qiknn05plbs53anlrfumefd.apps.googleusercontent.com";
const DRIVE_API_KEY = "AIzaSyAgu2EgiscQTdmNtzXYeLuv8BiybSJhst0";
let driveToken = null, driveLibs = null;
function loadScript(src){
  return new Promise((res, rej) => {
    const el = document.createElement("script");
    el.src = src; el.onload = res; el.onerror = () => rej(new Error("Googleの部品を読み込めませんでした"));
    document.head.appendChild(el);
  });
}
async function ensureDriveLibs(){
  if(!driveLibs){
    driveLibs = (async () => {
      await loadScript("https://accounts.google.com/gsi/client");
    })();
  }
  return driveLibs;
}
function requestDriveToken(){
  return new Promise((res, rej) => {
    const client = google.accounts.oauth2.initTokenClient({
      client_id: DRIVE_CLIENT_ID,
      scope: "https://www.googleapis.com/auth/drive.readonly",
      callback: r => r && r.access_token ? res(r.access_token) : rej(new Error("Googleへのサインインが完了しませんでした")),
      error_callback: () => rej(new Error("Googleへのサインインがキャンセルされました")),
    });
    client.requestAccessToken({prompt: driveToken ? "" : "consent"});
  });
}
const driveState = {stack: [{id: "root", name: "マイドライブ"}], selected: new Map(), search: ""};
async function driveListFiles(){
  const mime = "(mimeType='application/vnd.google-apps.folder' or mimeType='application/pdf' or mimeType='application/zip' or mimeType contains 'image/')";
  let q;
  if(driveState.search){
    q = `name contains '${driveState.search.replace(/'/g, "\\'")}' and trashed=false and ${mime}`;
  }else{
    const parent = driveState.stack[driveState.stack.length - 1].id;
    q = `'${parent}' in parents and trashed=false and ${mime}`;
  }
  const files = [];
  let pageToken = "";
  do{
    const params = new URLSearchParams({
      q, fields: "nextPageToken,files(id,name,mimeType,size)",
      orderBy: "folder,name", pageSize: "200", spaces: "drive",
    });
    if(pageToken) params.set("pageToken", pageToken);
    const r = await fetch(`https://www.googleapis.com/drive/v3/files?${params}`, {
      headers: {Authorization: `Bearer ${driveToken}`},
    });
    if(!r.ok) throw new Error(`Driveの一覧を取得できませんでした（${r.status}）`);
    const data = await r.json();
    files.push(...(data.files || []));
    pageToken = data.nextPageToken || "";
  }while(pageToken);
  return files;
}
function renderDriveCrumbs(){
  $("#driveCrumbs").innerHTML = driveState.search
    ? `<span>検索結果: ${escapeHtml(driveState.search)}</span>`
    : driveState.stack.map((c, i) =>
        `<button data-crumb="${i}">${escapeHtml(c.name)}</button>`).join("<span> › </span>");
  $$("#driveCrumbs [data-crumb]").forEach(b => b.onclick = async () => {
    driveState.stack = driveState.stack.slice(0, Number(b.dataset.crumb) + 1);
    await refreshDriveList();
  });
}
function updateDriveSel(){
  $("#driveSelLabel").textContent = `${driveState.selected.size}件選択中`;
  $("#driveAddBtn").disabled = !driveState.selected.size;
}
async function refreshDriveList(){
  renderDriveCrumbs();
  const list = $("#driveList");
  list.innerHTML = `<p class="drive-msg">読み込み中…</p>`;
  try{
    const files = await driveListFiles();
    if(!files.length){ list.innerHTML = `<p class="drive-msg">ここにはPDF・ZIP・画像がありません</p>`; return; }
    list.innerHTML = files.map(f => {
      const isFolder = f.mimeType === "application/vnd.google-apps.folder";
      return `<div class="drive-row">
        ${isFolder ? `<span class="drive-check"></span>` :
          `<input type="checkbox" data-drive-check="${f.id}" ${driveState.selected.has(f.id) ? "checked" : ""}>`}
        <button class="drive-name" data-drive-open="${f.id}" data-folder="${isFolder ? 1 : ""}" data-name="${escapeHtml(f.name)}">
          ${isFolder ? "📁" : "📄"} ${escapeHtml(f.name)}</button>
        <span class="drive-size">${isFolder ? "" : formatBytes(Number(f.size || 0))}</span>
      </div>`;
    }).join("");
    const byId = new Map(files.map(f => [f.id, f]));
    $$("#driveList [data-drive-check]").forEach(cb => cb.onchange = () => {
      const f = byId.get(cb.dataset.driveCheck);
      if(cb.checked) driveState.selected.set(f.id, f); else driveState.selected.delete(f.id);
      updateDriveSel();
    });
    $$("#driveList [data-drive-open]").forEach(b => b.onclick = async () => {
      if(b.dataset.folder){
        driveState.search = ""; $("#driveSearch").value = "";
        driveState.stack.push({id: b.dataset.driveOpen, name: b.dataset.name});
        await refreshDriveList();
      }else{
        const cb = $(`[data-drive-check="${b.dataset.driveOpen}"]`);
        if(cb){ cb.checked = !cb.checked; cb.onchange(); }
      }
    });
  }catch(err){
    list.innerHTML = `<p class="drive-msg">${escapeHtml(err.message || String(err))}</p>`;
  }
}
async function importFromDrive(){
  try{
    toast("Google Driveを開いています…");
    await ensureDriveLibs();
    driveToken = await requestDriveToken();
    driveState.stack = [{id: "root", name: "マイドライブ"}];
    driveState.selected.clear();
    driveState.search = ""; $("#driveSearch").value = "";
    updateDriveSel();
    $("#driveModal").hidden = false;
    await refreshDriveList();
  }catch(err){
    console.error(err);
    toast("Driveから追加できませんでした: " + (err.message || err));
  }
}
async function addDemoBook(){
  const canvas = document.createElement("canvas");
  canvas.width = 640; canvas.height = 905;
  drawDemoPage(canvas.getContext("2d"), 640, 905, 1, 12);
  const book = baseBook("サンプル本（書き込み練習用）", "demo", 12, await makeCoverFromCanvas(canvas));
  await dbPut("books", book);
  await refreshBooks();
  openReader(book.id);
}
function drawDemoPage(ctx, w, h, page, total){
  ctx.fillStyle = page === 1 ? "#274156" : "#fffdf4";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = page === 1 ? "#ffeecb" : "#2b1d12";
  ctx.textAlign = "center";
  if(page === 1){
    ctx.font = `700 ${w * .11}px sans-serif`;
    ctx.fillText("ShelfBooks", w/2, h * .34);
    ctx.font = `${w * .045}px sans-serif`;
    ctx.fillText("右開き・Apple Pencil書き込み", w/2, h * .43);
    ctx.fillText("練習用サンプル", w/2, h * .49);
  }else{
    ctx.font = `700 ${w * .06}px sans-serif`;
    ctx.fillText(`第 ${page - 1} 章`, w/2, h * .14);
    ctx.textAlign = "left";
    ctx.font = `${w * .038}px sans-serif`;
    const lines = [
      "このページに Apple Pencil で直接書けます。",
      "指や手のひらでは描けません。",
      "",
      "・指のスワイプでページ送り",
      "・画面端のボタンはペンでも押せます",
      "・右開きなので「次へ」は左側です",
      "",
      "書き込みは自動で保存されます。",
      "あとで書き込み入りPDFにもできます。",
    ];
    lines.forEach((line, i) => ctx.fillText(line, w * .12, h * .26 + i * h * .055));
    // 罫線（書き込み練習用）
    ctx.strokeStyle = "rgba(21,101,216,.25)"; ctx.lineWidth = 1;
    for(let i = 0; i < 5; i++){
      const y = h * .72 + i * h * .05;
      ctx.beginPath(); ctx.moveTo(w * .1, y); ctx.lineTo(w * .9, y); ctx.stroke();
    }
  }
  ctx.textAlign = "center";
  ctx.font = `${w * .032}px sans-serif`;
  ctx.fillText(`${page} / ${total}`, w/2, h * .965);
}

/* ---------------- reader ---------------- */
const reader = {
  book: null, pdf: null, blobs: null, objectUrls: new Map(),
  page: 1, renderSeq: 0,
  strokes: new Map(),          // page -> [stroke]
  undoStack: [], redoStack: [],
  history: [], historyIndex: -1,
  penActive: false, lastPenUpAt: 0, renderTasks: new Set(),
};
const isRtl = () => !reader.book || reader.book.direction !== "ltr";
function spreadMode(){
  if(!reader.book) return false;
  if(reader.book.spread === "spread") return true;
  if(reader.book.spread === "single") return false;
  return innerWidth >= 900 && innerWidth > innerHeight; // auto
}
function coverSingle(){ return reader.book && reader.book.coverSingle !== false; }
function pairStart(page){
  if(!spreadMode()) return page;
  if(coverSingle()){
    if(page <= 1) return 1;
    return page % 2 === 0 ? page : page - 1;
  }
  return page % 2 === 1 ? page : page - 1;
}
function visiblePages(){
  const total = reader.book.pageCount;
  if(!spreadMode()) return [reader.page];
  const start = pairStart(reader.page);
  if(coverSingle() && start === 1) return [1];
  const pages = [start];
  if(start + 1 <= total) pages.push(start + 1);
  return pages; // 論理順。右開きでは CSS で右→左に並ぶ
}

async function openReader(bookId){
  const book = books.find(b => b.id === bookId) || await dbGet("books", bookId);
  if(!book) return;
  closeReader(true);
  reader.book = book;
  reader.page = clamp(book.page || 1, 1, book.pageCount);
  reader.history = [reader.page]; reader.historyIndex = 0;
  reader.strokes.clear(); reader.undoStack = []; reader.redoStack = [];
  $("#reader").hidden = false;
  document.body.style.overflow = "hidden";
  $("#readerTitle").textContent = book.title;
  syncInkBar();
  try{
    if(book.kind === "pdf"){
      const rec = await dbGet("files", book.id);
      if(!rec) throw new Error("ファイルが見つかりません。");
      reader.pdf = await openPdf(new Uint8Array(await rec.blob.arrayBuffer()));
    }else if(book.kind === "images"){
      const rec = await dbGet("files", book.id);
      if(!rec) throw new Error("ファイルが見つかりません。");
      reader.blobs = rec.blobs;
    }
  }catch(err){
    toast("開けませんでした: " + (err.message || err));
    closeReader();
    return;
  }
  book.lastReadAt = Date.now();
  if(book.state === "unread") book.state = "reading";
  await dbPut("books", book);
  await renderSpread();
}
function closeReader(silent){
  flushAllStrokes();
  for(const t of reader.renderTasks){ try{ t.cancel(); }catch{} }
  reader.renderTasks.clear();
  resetView();
  if(reader.pdf){ reader.pdf.destroy().catch(()=>{}); reader.pdf = null; }
  reader.objectUrls.forEach(u => URL.revokeObjectURL(u));
  reader.objectUrls.clear();
  reader.book = null; reader.blobs = null;
  $("#reader").hidden = true;
  $("#readerPanel").hidden = true;
  document.body.style.overflow = "";
  if(!silent) refreshBooks();
}
async function saveBookProgress(){
  if(!reader.book) return;
  reader.book.page = reader.page;
  reader.book.lastReadAt = Date.now();
  reader.book.state = Math.max(...visiblePages()) >= reader.book.pageCount ? "done" : "reading";
  await dbPut("books", reader.book);
  const i = books.findIndex(b => b.id === reader.book.id);
  if(i >= 0) books[i] = reader.book;
}

/* ----- annotations storage ----- */
async function loadStrokes(page){
  if(reader.strokes.has(page)) return reader.strokes.get(page);
  const rec = await dbGet("annotations", `${reader.book.id}:${page}`);
  const strokes = rec ? rec.strokes : [];
  reader.strokes.set(page, strokes);
  return strokes;
}
const saveTimers = new Map();
function roundedStrokes(strokes){
  // 保存時だけ丸める（座標4桁・筆圧2桁）。見た目は変わらず容量が減る
  return strokes.map(s => ({...s, points: s.points.map(p => ({
    x: Math.round(p.x * 10000) / 10000,
    y: Math.round(p.y * 10000) / 10000,
    p: Math.round((p.p || 0) * 100) / 100,
  }))}));
}
async function flushStrokes(page){
  clearTimeout(saveTimers.get(page));
  saveTimers.delete(page);
  if(!reader.book) return;
  try{
    await dbPut("annotations", {key: `${reader.book.id}:${page}`, bookId: reader.book.id, page, strokes: roundedStrokes(reader.strokes.get(page) || [])});
  }catch(err){
    console.error(err);
    toast("書き込みを保存できませんでした。空き容量やプライベートブラウズを確認してください。");
  }
}
function flushAllStrokes(){
  return Promise.all([...saveTimers.keys()].map(page => flushStrokes(page)));
}
function saveStrokesSoon(page){
  clearTimeout(saveTimers.get(page));
  saveTimers.set(page, setTimeout(() => flushStrokes(page), 250));
}

/* ----- page rendering ----- */
function stageBox(){
  const stage = $("#readerStage");
  const padX = 184, padY = 140;
  return {
    w: Math.max(200, stage.clientWidth - padX),
    h: Math.max(200, stage.clientHeight - padY),
  };
}
function safeDpr(cssW, cssH, scale, maxSide = 3072, maxPixels = 6000000){
  let dpr = Math.min(Math.min(devicePixelRatio || 1, 2) * scale, 4);
  if(cssW > 0 && cssH > 0) dpr = Math.min(dpr, maxSide / Math.max(cssW, cssH), Math.sqrt(maxPixels / (cssW * cssH)));
  return Math.max(0.5, dpr);
}
async function renderPageArt(pageNum, maxW, maxH, res = 1){
  const book = reader.book;
  const zoom = 1; // 拡大はtransform側。描画は等倍固定
  if(book.kind === "pdf"){
    const page = await reader.pdf.getPage(pageNum);
    const base = page.getViewport({scale: 1});
    const fit = Math.min(maxW / base.width, maxH / base.height) * zoom;
    const dpr = safeDpr(base.width * fit, base.height * fit, res);
    const vp = page.getViewport({scale: fit * dpr});
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
    canvas.style.width = Math.round(base.width * fit) + "px";
    canvas.style.height = Math.round(base.height * fit) + "px";
    canvas.className = "page-art";
    const task = page.render({canvasContext: canvas.getContext("2d"), viewport: vp});
    reader.renderTasks.add(task);
    try{ await task.promise; }finally{ reader.renderTasks.delete(task); try{ page.cleanup(); }catch{} }
    return canvas;
  }
  if(book.kind === "images"){
    if(!reader.objectUrls.has(pageNum)) reader.objectUrls.set(pageNum, URL.createObjectURL(reader.blobs[pageNum - 1]));
    const img = new Image();
    img.src = reader.objectUrls.get(pageNum);
    img.className = "page-art";
    img.alt = `${pageNum}ページ目`;
    await img.decode().catch(()=>{});
    if(!img.naturalWidth || !img.naturalHeight){ img.style.width = Math.round(maxW) + "px"; img.style.height = Math.round(maxH) + "px"; return img; }
    const fit = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight, 1.6) * zoom;
    img.style.width = Math.round(img.naturalWidth * fit) + "px";
    img.style.height = Math.round(img.naturalHeight * fit) + "px";
    return img;
  }
  // demo
  const canvas = document.createElement("canvas");
  const ratio = 1273 / 900;
  let w = Math.min(maxW, maxH / ratio) * zoom;
  canvas.width = 900; canvas.height = 1273;
  canvas.style.width = Math.round(w) + "px";
  canvas.style.height = Math.round(w * ratio) + "px";
  canvas.className = "page-art";
  drawDemoPage(canvas.getContext("2d"), 900, 1273, pageNum, book.pageCount);
  return canvas;
}
async function renderSpread(turnDir){
  if(!reader.book) return;
  const seq = ++reader.renderSeq;
  for(const t of reader.renderTasks){ try{ t.cancel(); }catch{} }
  reader.renderTasks.clear();
  for(const [pn, u] of [...reader.objectUrls]) if(Math.abs(pn - reader.page) > 5){ URL.revokeObjectURL(u); reader.objectUrls.delete(pn); }
  const pages = visiblePages();
  const box = stageBox();
  const maxW = spreadMode() ? box.w / 2 : box.w;
  const spread = $("#spread");
  spread.classList.toggle("rtl", isRtl());
  const frag = document.createDocumentFragment();
  for(const pageNum of pages){
    const art = await renderPageArt(pageNum, maxW, box.h);
    if(seq !== reader.renderSeq) return;
    const wrap = document.createElement("div");
    wrap.className = "page";
    wrap.dataset.page = pageNum;
    wrap.appendChild(art);
    const ink = document.createElement("canvas");
    ink.className = "ink-layer";
    ink.dataset.page = pageNum;
    wrap.appendChild(ink);
    // 描きかけ専用層。確定済みの線を毎回描き直さないための差分描画
    const active = document.createElement("canvas");
    active.className = "ink-layer active-ink";
    active.dataset.page = pageNum;
    wrap.appendChild(active);
    frag.appendChild(wrap);
  }
  spread.replaceChildren(frag);
  applyView(true);
  // ink layers sized to the rendered page
  for(const wrap of $$(".page", spread)){
    const pageNum = Number(wrap.dataset.page);
    const ink = $(".ink-layer:not(.active-ink)", wrap);
    const active = $(".active-ink", wrap);
    const rect = {width: wrap.offsetWidth, height: wrap.offsetHeight};
    const dpr = safeDpr(rect.width, rect.height, view.scale);
    for(const c of [ink, active]){
      c.width = Math.round(rect.width * dpr);
      c.height = Math.round(rect.height * dpr);
    }
    attachInkHandlers(active, pageNum);
    const st = await loadStrokes(pageNum);
    if(seq !== reader.renderSeq) return;
    drawStrokes(ink, st);
  }
  if(settings.turn !== "none" && turnDir){
    spread.classList.remove("turn-slide-next","turn-slide-prev","turn-curl-next","turn-curl-prev");
    void spread.offsetWidth;
    spread.classList.add(`turn-${settings.turn}-${turnDir}`);
  }
  updateReaderChrome();
  saveBookProgress();
}
function updateReaderChrome(){
  const book = reader.book; if(!book) return;
  const pages = visiblePages();
  $("#readerPageLabel").textContent =
    `${pages.join("–")} / ${book.pageCount} ページ ・ ${isRtl() ? "右開き" : "左開き"}`;
  const slider = $("#pageSlider");
  slider.max = book.pageCount;
  slider.value = reader.page;
  slider.style.direction = isRtl() ? "rtl" : "ltr"; // 右開きは右端が1ページ目
  $("#pageInput").value = reader.page;
  $("#pageInput").max = book.pageCount;
  $("#pageTotal").textContent = book.pageCount;
  // 端ボタン: 右開きでは左が「次へ」、右が「前へ」
  const left = $("#edgeLeft"), right = $("#edgeRight");
  if(isRtl()){
    left.textContent = "‹"; left.setAttribute("aria-label", "次のページへ");
    right.textContent = "›"; right.setAttribute("aria-label", "前のページへ");
  }else{
    left.textContent = "‹"; left.setAttribute("aria-label", "前のページへ");
    right.textContent = "›"; right.setAttribute("aria-label", "次のページへ");
  }
  $("#readerFooter").style.flexDirection = isRtl() ? "row-reverse" : "row";
  $("#prevBtn").textContent = isRtl() ? "前へ ›" : "‹ 前へ";
  $("#nextBtn").textContent = isRtl() ? "‹ 次へ" : "次へ ›";
  const marked = (book.bookmarks || []).some(bm => pages.includes(bm.page));
  const btn = $("#bookmarkBtn");
  btn.textContent = marked ? "★ しおり" : "☆ しおり";
  btn.setAttribute("aria-pressed", marked);
  $("#pinBtn").textContent = book.pinPage ? `📌${book.pinPage}` : "📌";
  $("#pinSetBtn").textContent = book.pinPage ? "ピン留めを解除" : "今のページをピン留め";
  $("#brightnessVeil").style.opacity = String((100 - settings.brightness) / 100 * .75);
}
async function goToPage(page, turnDir, fromHistory){
  if(!reader.book) return;
  const next = pairStart(clamp(page, 1, reader.book.pageCount));
  if(next === reader.page){ updateReaderChrome(); return; }
  if(!fromHistory){
    reader.history = reader.history.slice(0, reader.historyIndex + 1);
    if(reader.history[reader.history.length - 1] !== next) reader.history.push(next);
    reader.historyIndex = reader.history.length - 1;
  }
  const dir = turnDir || (next > reader.page ? "next" : "prev");
  flushAllStrokes(); // ページ切替前に書き込みを確定保存
  reader.page = next;
  resetView();
  await renderSpread(dir);
}
function maxPageStart(){ const t = reader.book ? reader.book.pageCount : 1; return spreadMode() ? pairStart(t) : t; }
let lastTurnAt = 0;
const turnLocked = () => { const n = Date.now(); if(n - lastTurnAt < 400) return true; lastTurnAt = n; return false; };
const goNext = () => {
  if(turnLocked()) return;
  if(reader.page >= maxPageStart()) return;
  const step = !spreadMode() ? 1 : (coverSingle() && reader.page === 1 ? 1 : 2);
  goToPage(Math.min(reader.page + step, maxPageStart()), "next");
};
const goPrev = () => {
  if(turnLocked()) return;
  if(reader.page <= 1) return;
  const step = !spreadMode() ? 1 : (coverSingle() && reader.page === 2 ? 1 : 2);
  goToPage(Math.max(reader.page - step, 1), "prev");
};
/* 画面の左右どちらが「次」かは開き方向で決まる */
function turnFromSide(side){ // side: "left" | "right"
  const nextSide = isRtl() ? "left" : "right";
  return side === nextSide ? goNext() : goPrev();
}

/* ----- ink: Apple Pencil only by default ----- */
function canDraw(e){
  if(e.pointerType === "pen") return true;
  if(settings.inkInput === "pen-mouse" && e.pointerType === "mouse") return true;
  if(settings.inkInput === "all") return e.pointerType !== "touch" || !isPalm(e);
  return false;
}
function isPalm(e){
  // 接触サイズ単独では決めない（数学アプリでも未確認）。縦横とも大きい時だけ手のひら扱い。
  // ペンを離した直後800msは、手のひらが残っている可能性が高いので少し厳しく見る。
  const w = e.width || 0, h = e.height || 0;
  if(w > 55 && h > 55) return true;
  if(Date.now() - reader.lastPenUpAt < 800 && w > 38 && h > 38) return true;
  return false;
}
function strokeWidthPx(stroke, pageCssWidth){
  const base = stroke.width * pageCssWidth / 1000;
  return stroke.tool === "highlighter" ? base * 4.5 : base;
}
function drawStroke(ctx, stroke, w, h){
  const pts = stroke.points;
  if(!pts.length) return;
  ctx.save();
  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  if(stroke.tool === "highlighter"){
    ctx.globalAlpha = .38;
    ctx.globalCompositeOperation = "multiply";
  }
  const widthAt = p => {
    const base = strokeWidthPx(stroke, w);
    if(stroke.tool === "highlighter" || !settings.pressure) return base;
    const pressure = clamp(p.p > 0 ? p.p : .5, 0.05, 1);
    return base * (0.45 + pressure * 1.1);
  };
  if(pts.length === 1){
    ctx.beginPath();
    ctx.arc(pts[0].x * w, pts[0].y * h, widthAt(pts[0]) / 2, 0, Math.PI * 2);
    ctx.fill(); ctx.restore(); return;
  }
  if(stroke.tool === "highlighter"){
    // 蛍光ペンは太さ一定。1回で描かないと継ぎ目が二重塗りで濃くなる
    ctx.beginPath();
    ctx.lineWidth = widthAt(pts[0]);
    ctx.moveTo(pts[0].x * w, pts[0].y * h);
    for(let i = 1; i < pts.length; i++){
      const a = pts[i - 1], b = pts[i];
      ctx.quadraticCurveTo(a.x * w, a.y * h, (a.x + b.x) / 2 * w, (a.y + b.y) / 2 * h);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last.x * w, last.y * h);
    ctx.stroke();
    ctx.restore(); return;
  }
  // 中点を通る二次ベジェで滑らかに。筆圧は区間ごとに太さを変える。
  for(let i = 1; i < pts.length; i++){
    const a = pts[i - 1], b = pts[i];
    const mx = (a.x + b.x) / 2 * w, my = (a.y + b.y) / 2 * h;
    ctx.beginPath();
    ctx.lineWidth = widthAt(b);
    if(i === 1) ctx.moveTo(a.x * w, a.y * h);
    else {
      const prev = pts[i - 2];
      ctx.moveTo((prev.x + a.x) / 2 * w, (prev.y + a.y) / 2 * h);
    }
    // 鋭い角（7やL）は曲線化せず角を残す
    let sharp = false;
    if(i >= 2){
      const prev = pts[i - 2];
      const v1x = a.x - prev.x, v1y = a.y - prev.y;
      const v2x = b.x - a.x, v2y = b.y - a.y;
      const m1 = Math.hypot(v1x, v1y), m2 = Math.hypot(v2x, v2y);
      if(m1 > 0 && m2 > 0 && (v1x * v2x + v1y * v2y) / (m1 * m2) < 0.2) sharp = true;
    }
    if(sharp){ ctx.lineTo(a.x * w, a.y * h); ctx.lineTo(mx, my); }
    else ctx.quadraticCurveTo(a.x * w, a.y * h, mx, my);
    ctx.stroke();
  }
  const last = pts[pts.length - 1], prev = pts[pts.length - 2];
  ctx.beginPath();
  ctx.lineWidth = widthAt(last);
  ctx.moveTo((prev.x + last.x) / 2 * w, (prev.y + last.y) / 2 * h);
  ctx.lineTo(last.x * w, last.y * h);
  ctx.stroke();
  ctx.restore();
}
function drawStrokes(inkCanvas, strokes){
  const ctx = inkCanvas.getContext("2d");
  ctx.clearRect(0, 0, inkCanvas.width, inkCanvas.height);
  for(const s of strokes) drawStroke(ctx, s, inkCanvas.width, inkCanvas.height);
}
function redrawPage(page){
  const ink = $(`.ink-layer:not(.active-ink)[data-page="${page}"]`);
  if(ink) drawStrokes(ink, reader.strokes.get(page) || []);
  const active = $(`.active-ink[data-page="${page}"]`);
  if(active && !active._drawing) active.getContext("2d").clearRect(0, 0, active.width, active.height);
}
function drawActiveStroke(active, stroke){
  const ctx = active.getContext("2d");
  ctx.clearRect(0, 0, active.width, active.height);
  drawStroke(ctx, stroke, active.width, active.height);
}
function pushUndo(page, before){
  // ストロークは不変として扱い、配列の参照コピーだけ持つ（深いコピーは重い）
  reader.undoStack.push({page, before, after: [...(reader.strokes.get(page) || [])]});
  const totalPoints = () => {
    const seen = new Set(); let n = 0;
    for(const it of reader.undoStack) for(const st of it.after) if(!seen.has(st)){ seen.add(st); n += st.points.length; }
    return n;
  };
  while(reader.undoStack.length > 30 || totalPoints() > 200000) reader.undoStack.shift();
  reader.redoStack = [];
  syncUndoButtons();
}
function syncUndoButtons(){
  $$(".undo-btn").forEach(b => b.disabled = !reader.undoStack.length);
  $$(".redo-btn").forEach(b => b.disabled = !reader.redoStack.length);
}
async function applyHistory(from, to){
  const item = from.pop();
  if(!item) return;
  to.push(item);
  reader.strokes.set(item.page, [...(from === reader.undoStack ? item.before : item.after)]);
  flushStrokes(item.page);
  if(visiblePages().includes(item.page)) redrawPage(item.page);
  syncUndoButtons();
}
function normalizePressure(e){
  let p = e.pressure;
  // penで0・NaN・undefinedが来る場面がある。その時だけ0.5に寄せる。
  // 0.05未満の小さい値は本物の弱い筆圧として残す（書き始め・書き終わりの細さ）
  if(p === undefined || p === null || Number.isNaN(p) || p === 0) return 0.5;
  if(e.pointerType === "mouse" && p < 0.05) return 0.5;
  return clamp(p, 0.02, 1);
}
function pointFromEvent(e, ink){
  const rect = ink.getBoundingClientRect();
  return {
    x: clamp((e.clientX - rect.left) / rect.width, 0, 1),
    y: clamp((e.clientY - rect.top) / rect.height, 0, 1),
    p: normalizePressure(e),
  };
}
function pointSegmentDistance(px, py, ax, ay, bx, by){
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy || 1e-9;
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function segmentsIntersect(a, b, c, d){
  const orient = (p, q, r) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  return orient(a, b, c) !== orient(a, b, d) && orient(c, d, a) !== orient(c, d, b);
}
/* 消しゴムは「現在点」ではなく「移動区間」と線の距離で判定する。
   点だけだと速く動かした時に線を飛び越えて消えない（数学アプリの実績） */
function eraserDistanceToStroke(from, to, stroke, aspect){
  const A = {x: from.x * aspect, y: from.y}, B = {x: to.x * aspect, y: to.y};
  const pts = stroke.points;
  let best = Infinity;
  for(let i = 0; i < pts.length; i++){
    const a = pts[i], b = pts[Math.min(i + 1, pts.length - 1)];
    const C = {x: a.x * aspect, y: a.y}, D = {x: b.x * aspect, y: b.y};
    if(segmentsIntersect(A, B, C, D)) return 0;
    best = Math.min(best,
      pointSegmentDistance(A.x, A.y, C.x, C.y, D.x, D.y),
      pointSegmentDistance(B.x, B.y, C.x, C.y, D.x, D.y),
      pointSegmentDistance(C.x, C.y, A.x, A.y, B.x, B.y),
      pointSegmentDistance(D.x, D.y, A.x, A.y, B.x, B.y));
  }
  return best;
}

/* 指の操作はページの上だけでなく画面全体（stage）で受ける。
   ページ上だけで受けると、指が余白にかかった瞬間にピンチが始まらない。
   拡大・一本指移動・スワイプ・タップは Pointer Events の単一状態機械で扱い、
   iOS Safari の gesture/touchmove はブラウザ標準の拡大・スクロール抑止だけに使う。 */
const view = {scale: 1, tx: 0, ty: 0};
const isZoomed = () => view.scale > 1.02;
function applyView(clampEdges = true, free = false){
  const spread = $("#spread"), stage = $("#readerStage");
  const cw = spread.offsetWidth, ch = spread.offsetHeight;
  const sw = stage.clientWidth, sh = stage.clientHeight;
  if(!free && view.scale <= 1.001){
    view.scale = 1;
    view.tx = cw > 0 ? Math.round((sw - cw) / 2) : 0;
    view.ty = ch > 0 ? Math.round((sh - ch) / 2) : 0;
  }else if(clampEdges && cw > 0 && ch > 0){
    const w = cw * view.scale, h = ch * view.scale;
    const padX = Math.min(40, Math.floor(sw * 0.08));
    const padY = Math.min(40, Math.floor(sh * 0.08));
    if(w <= sw - padX * 2) view.tx = (sw - w) / 2;
    else view.tx = clamp(view.tx, sw - w - padX, padX);
    if(h <= sh - padY * 2) view.ty = (sh - h) / 2;
    else view.ty = clamp(view.ty, sh - h - padY, padY);
  }
  spread.style.transformOrigin = "0 0";
  spread.style.transform = `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})`;
  settings.zoom = Math.round(view.scale * 100);
  syncZoomPill();
}
function zoomAt(clientX, clientY, newScale, clampEdges = true, free = false){
  const stage = $("#readerStage"), sr = stage.getBoundingClientRect();
  const x = clientX - sr.left, y = clientY - sr.top;
  newScale = clamp(newScale, free ? 0.8 : 1, 5);
  const k = newScale / view.scale;
  view.tx = x - (x - view.tx) * k;
  view.ty = y - (y - view.ty) * k;
  view.scale = newScale;
  applyView(clampEdges, free);
}
function resetView(){ view.scale = 1; view.tx = 0; view.ty = 0; applyView(true); }
let sharpenTimer = null;
function scheduleSharpen(){
  clearTimeout(sharpenTimer);
  sharpenTimer = setTimeout(async () => {
    if(!reader.book) return;
    if(reader.penActive){ scheduleSharpen(); return; }
    const seq = reader.renderSeq;
    const box = stageBox();
    const maxW = spreadMode() ? box.w / 2 : box.w;
    for(const wrap of $$("#spread .page")){
      const pageNum = Number(wrap.dataset.page);
      // 線の面も拡大率に合わせて細かくする（表示サイズは変えない）
      const cssW = wrap.offsetWidth, cssH = wrap.offsetHeight;
      for(const c of $$(".ink-layer", wrap)){
        const dpr = safeDpr(cssW, cssH, c.classList.contains("active-ink") ? Math.min(view.scale, 2) : view.scale);
        c.width = Math.round(cssW * dpr);
        c.height = Math.round(cssH * dpr);
      }
      redrawPage(pageNum);
      const old = $(".page-art", wrap);
      if(!old) continue;
      if(reader.book.kind !== "pdf") continue;
      const art = await renderPageArt(pageNum, maxW, box.h, Math.min(view.scale, 4));
      if(seq !== reader.renderSeq) return;
      art.style.width = old.style.width; art.style.height = old.style.height;
      if(old.tagName === "CANVAS"){ old.width = 0; old.height = 0; }
      old.replaceWith(art);
    }
  }, 350);
}
let cancelStageGestures = () => {};
function attachStageGestures(){
  const stage = $("#readerStage");
  const pts = new Map();
  let mode = "idle"; // idle | pan | pinch | swipe
  let pinch = null, pan = null, justPinchedUntil = 0;
  let tapTimer = null, tapToken = 0, lastTapAt = 0, lastTapX = 0, lastTapY = 0;
  let gestureStartView = null, gestureStartAt = 0;
  const clearPendingTap = () => { clearTimeout(tapTimer); tapTimer = null; tapToken++; lastTapAt = 0; };
  cancelStageGestures = (rollback = false) => {
    clearPendingTap();
    if(rollback && gestureStartView && Date.now() - gestureStartAt < 300){
      Object.assign(view, gestureStartView); applyView(true);
    }
    pts.clear(); mode = "idle"; pan = null; pinch = null;
    gestureStartView = null;
  };

  const dist2 = () => { const [a,b] = [...pts.values()]; return Math.hypot(a.x-b.x, a.y-b.y); };
  const center2 = () => { const [a,b] = [...pts.values()]; return {x:(a.x+b.x)/2, y:(a.y+b.y)/2}; };

  // 指はTouch Events、マウスはPointer Eventsで受ける（同じ状態機械に流し、二重処理しない）。
  // v40で指もPointer Eventsだけに寄せたら実機で指の移動・拡大が効かなくなったため、
  // v39まで実機で動いていた指=touch系の受け口に戻す。ペンはink層が受ける。
  const startPoint = (id, x, y, fromEdge = false) => {
    for(const [pid,pt] of pts) if(Date.now() - (pt.lastAt || pt.t) > 30000) pts.delete(pid);
    if(pts.size === 0){ gestureStartView = {...view}; gestureStartAt = Date.now(); }
    pts.set(id, {x, y, sx:x, sy:y, t:Date.now(), lastAt:Date.now(), fromEdge});
    if(pts.size === 2){
      clearPendingTap();
      const sr0 = stage.getBoundingClientRect(), c0 = center2();
      mode = "pinch";
      pinch = {dist: Math.max(10, dist2()), scale: view.scale,
               wx: (c0.x - sr0.left - view.tx) / view.scale,
               wy: (c0.y - sr0.top - view.ty) / view.scale};
      pan = null;
    }else if(pts.size === 1){
      if(isZoomed()){
        mode = "pan";
        pan = {pointerId: id, x, y, tx:view.tx, ty:view.ty, moved:false};
      }else{
        mode = "swipe";
        pan = null;
      }
    }
  };
  const movePoint = (id, x, y) => {
    if(!pts.has(id)) return false;
    const p = pts.get(id);
    p.x = x; p.y = y; p.lastAt = Date.now();
    if(mode === "pinch" && pinch && pts.size === 2){
      const c = center2(), d = Math.max(10, dist2());
      // 少し動くたび基準を取り直し、指の動きにそのまま追従させる
      zoomAt(c.x, c.y, view.scale * d / pinch.dist, false, true);
      pinch.dist = d;
      return true;
    }
    if(mode === "pan" && pan && pan.pointerId === id && pts.size === 1 && isZoomed()){
      const dx = x - pan.x, dy = y - pan.y;
      if(!pan.moved && Math.hypot(dx, dy) > 6){ pan.moved = true; clearPendingTap(); }
      if(pan.moved){ view.tx = pan.tx + dx; view.ty = pan.ty + dy; applyView(true); }
      return true;
    }
    if(mode === "swipe" && pts.size === 1){
      if(Math.hypot(x - p.sx, y - p.sy) > 12) clearPendingTap();
    }
    return false;
  };
  const finishPoint = (id, x, y, cancelled) => {
    const p = pts.get(id);
    pts.delete(id);
    if(mode === "pinch" && pts.size < 2){
      pinch = null;
      if(view.scale < 1) resetView();
      justPinchedUntil = Date.now() + 300;
      reader.justPinchedUntil = justPinchedUntil;
      applyView(true);
      saveSettings(); scheduleSharpen();
      if(pts.size === 1 && isZoomed()){
        const [rId, r] = [...pts.entries()][0];
        mode = "pan";
        pan = {pointerId: rId, x:r.x, y:r.y, tx:view.tx, ty:view.ty, moved:true};
      }else{
        mode = "idle";
        pan = null;
      }
      return;
    }
    if(pts.size > 0) return;
    const prevMode = mode;
    const wasPan = !!(pan && pan.moved);
    mode = "idle";
    pan = null;
    if(!p || cancelled || p.fromEdge || Date.now() < justPinchedUntil) return;
    if(wasPan) return;
    const dx = x - p.sx, dy = y - p.sy, dt = Date.now() - p.t;
    if(!isZoomed() && prevMode === "swipe" && Math.abs(dx) > 52 && Math.abs(dx) > Math.abs(dy) * 1.4 && dt < 1500){
      clearPendingTap();
      const swipeRight = dx > 0;
      if(isRtl() === swipeRight) goNext(); else goPrev();
      return;
    }
    if(Math.hypot(dx, dy) < 12 && dt < 350){
      const rel = x / innerWidth;
      // 等倍時の画面端タップはダブルタップ待ちせず即ページ送り
      if(!isZoomed() && (rel < 0.22 || rel > 0.78)){
        clearPendingTap();
        turnFromSide(rel < 0.22 ? "left" : "right");
        return;
      }
      const now = Date.now();
      if(now - lastTapAt < 320 && Math.hypot(x - lastTapX, y - lastTapY) < 48){
        clearPendingTap();
        if(isZoomed()) resetView(); else zoomAt(x, y, 2);
        saveSettings(); scheduleSharpen();
        return;
      }
      lastTapAt = now; lastTapX = x; lastTapY = y;
      const token = ++tapToken;
      clearTimeout(tapTimer);
      tapTimer = setTimeout(() => {
        if(token !== tapToken || reader.penActive) return;
        lastTapAt = 0;
        $("#reader").classList.toggle("chrome-hidden");
      }, 320);
    }
  };

  stage.addEventListener("pointerdown", e => {
    if(e.pointerType === "touch") return;   // 指はtouch系で受ける（二重処理防止）
    if(canDraw(e)) return;   // 描く入力はink層が受ける
    if(reader.penActive || isPalm(e)) return;
    if(e.target.closest("button")) return;
    startPoint(e.pointerId, e.clientX, e.clientY);
    try{ stage.setPointerCapture(e.pointerId); }catch{}
  });
  stage.addEventListener("pointermove", e => {
    if(e.pointerType === "touch") return;
    if(movePoint(e.pointerId, e.clientX, e.clientY)) e.preventDefault();
  });
  stage.addEventListener("pointerup", e => {
    if(e.pointerType === "touch") return;
    finishPoint(e.pointerId, e.clientX, e.clientY, false);
  });
  stage.addEventListener("pointercancel", e => {
    if(e.pointerType === "touch") return;
    finishPoint(e.pointerId, e.clientX, e.clientY, true);
  });
  stage.addEventListener("lostpointercapture", e => {
    if(e.pointerType === "touch") return;
    pts.delete(e.pointerId);
    if(pts.size === 0){ mode = "idle"; pan = null; pinch = null; }
  });

  const touchId = t => "t" + t.identifier;
  const isStylusTouch = t => t.touchType === "stylus";
  stage.addEventListener("touchstart", e => {
    // 2本目の指、または端ボタン上の指もピンチの相方として受ける
    if(e.target.closest("button") && pts.size === 0 && !e.target.closest(".edge-turn")) return;
    for(const t of e.changedTouches){
      if(isStylusTouch(t)) continue;              // ペンはink層が受ける
      if(reader.penActive) continue;              // 書き込み中の手のひらは無視
      if(pts.size === 0 && (t.radiusX || 0) > 40 && (t.radiusY || 0) > 40) continue; // 手のひら（2本目は弾かない）
      startPoint(touchId(t), t.clientX, t.clientY, !!e.target.closest(".edge-turn"));
    }
  }, {passive:true});
  stage.addEventListener("touchmove", e => {
    if(e.target.closest("button") && pts.size === 0) return;
    if([...e.touches].some(isStylusTouch)) return;
    e.preventDefault();   // ブラウザ標準のピンチ拡大・スクロールを止める
    for(const t of e.changedTouches){
      if(isStylusTouch(t)) continue;
      movePoint(touchId(t), t.clientX, t.clientY);
    }
  }, {passive:false});
  const touchFinish = cancelled => e => {
    for(const t of e.changedTouches){
      if(isStylusTouch(t)) continue;
      finishPoint(touchId(t), t.clientX, t.clientY, cancelled);
    }
  };
  stage.addEventListener("touchend", touchFinish(false));
  stage.addEventListener("touchcancel", touchFinish(true));
  const blockGesture = e => { e.preventDefault(); };
  stage.addEventListener("gesturestart", blockGesture, {passive:false});
  stage.addEventListener("gesturechange", blockGesture, {passive:false});
  stage.addEventListener("gestureend", blockGesture, {passive:false});
}

function attachInkHandlers(ink, page){
  ink.addEventListener("pointerdown", e => {
    if(canDraw(e)){
      e.preventDefault();
      collapseToolBar(); // 描き始めたら上部バーを畳み、浮遊ペンケースだけ残す（数学アプリの形）
      if(document.activeElement && document.activeElement.blur) document.activeElement.blur();
      if(getSelection) getSelection().removeAllRanges();
      ink.setPointerCapture(e.pointerId);
      reader.penActive = e.pointerType === "pen";
      // ペンが絶対優先: 手のひらが先に触れて始まったtouchジェスチャは破棄する
      // （ページ送りはtouch終了時に確定するので、ここで消せば元位置のまま）
      cancelStageGestures(true);
      const strokes = reader.strokes.get(page) || [];
      if(!reader.strokes.has(page)) reader.strokes.set(page, strokes);
      const before = [...strokes];
      if(settings.tool === "eraser"){
        ink._erasing = {before, last: pointFromEvent(e, ink), pointerId: e.pointerId};
        ink._eraseChanged = false;
        eraseAt(e, ink, page);
        return;
      }
      const stroke = {
        id: uid(), tool: settings.tool, color: settings.color,
        width: settings.inkWidth * 2.2 / view.scale, // 拡大しても画面上の太さが同じになるよう割る
        points: [pointFromEvent(e, ink)],
      };
      strokes.push(stroke);
      ink._drawing = {stroke, before, pointerId: e.pointerId};
      drawActiveStroke(ink, stroke);
      return;
    }
    // 指の操作はstage側で受ける（ページ外に指がかかっても拡大できるように）
  });
  ink.addEventListener("pointermove", e => {
    if(ink._drawing && e.pointerId === ink._drawing.pointerId){
      e.preventDefault();
      let events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      if(!events || !events.length) events = [e]; // 空配列だと点が丸ごと消える
      const pts = ink._drawing.stroke.points;
      const rect = ink.getBoundingClientRect();
      for(const ev of events){
        const pt = pointFromEvent(ev, ink);
        const last = pts[pts.length - 1];
        // 筆圧だけ前値と半分ずつ混ぜてならす（位置は生のまま。ならすと遅れて付いてくる）
        pt.p = last.p * 0.5 + pt.p * 0.5;
        const dist = Math.hypot((pt.x - last.x) * rect.width, (pt.y - last.y) * rect.height);
        if(dist < 0.6 && Math.abs(pt.p - last.p) < 0.05) continue;
        // 長い一歩は割って補間する（速く払った線の角と太さ変化を滑らかに）
        const steps = clamp(Math.floor(dist / 7), 1, 6);
        for(let s = 1; s <= steps; s++){
          const t = s / steps;
          pts.push({
            x: last.x + (pt.x - last.x) * t,
            y: last.y + (pt.y - last.y) * t,
            p: last.p + (pt.p - last.p) * t,
          });
        }
      }
      drawActiveStroke(ink, ink._drawing.stroke);
      return;
    }
    if(ink._erasing && e.pointerId === ink._erasing.pointerId){
      eraseAt(e, ink, page);
      return;
    }
  });
  const finish = e => {
    if(ink._drawing && e.pointerId === ink._drawing.pointerId){
      pushUndo(page, ink._drawing.before);
      ink._drawing = null;
      redrawPage(page); // 確定層へ移し、描きかけ層を消す
      flushStrokes(page);
    }
    if(ink._erasing && e.pointerId === ink._erasing.pointerId){
      if(ink._eraseChanged){ pushUndo(page, ink._erasing.before); flushStrokes(page); }
      ink._erasing = null; ink._eraseChanged = false;
    }
    if(e.pointerType === "pen"){ reader.penActive = false; reader.lastPenUpAt = Date.now(); }
  };
  ink.addEventListener("pointerup", finish);
  ink.addEventListener("pointercancel", finish);
  ink.addEventListener("contextmenu", e => e.preventDefault());
}
function eraseAt(e, ink, page){
  const strokes = reader.strokes.get(page) || [];
  const pt = pointFromEvent(e, ink);
  const from = ink._erasing ? ink._erasing.last : pt;
  if(ink._erasing) ink._erasing.last = pt;
  if(!strokes.length) return;
  const rect = ink.getBoundingClientRect();
  const aspect = rect.width / rect.height;
  const radius = Math.max(settings.inkWidth * 4 + 14, 16) / rect.height;
  const kept = strokes.filter(s => eraserDistanceToStroke(from, pt, s, aspect) > radius);
  if(kept.length !== strokes.length){
    reader.strokes.set(page, kept);
    ink._eraseChanged = true;
    redrawPage(page);
  }
}

/* ----- ink toolbar ----- */
function syncZoomPill(){ const el = $("#zoomPillPct"); if(el) el.textContent = Math.round(settings.zoom) + "%"; }
function collapseToolBar(){
  $("#toolBar").hidden = true;
  $("#toolHandle").hidden = false;
  $("#inkBar").hidden = false;
}
function expandToolBar(){
  $("#toolBar").hidden = false;
  $("#toolHandle").hidden = true;
  const bar = $("#inkBar");
  bar.hidden = true;
  bar.classList.remove("horizontal");
  bar.style.left = bar.style.top = bar.style.right = bar.style.transform = "";
  try{ localStorage.removeItem("shelfbooks-inkbar-pos"); localStorage.setItem("shelfbooks-inkbar-orient", "vertical"); }catch{}
}
function syncInkBar(){
  $$("[data-tool]").forEach(b => b.classList.toggle("active", b.dataset.tool === settings.tool));
  $$("[data-color]").forEach(b => b.classList.toggle("active", b.dataset.color === settings.color));
  $$("[data-size]").forEach(b => b.classList.toggle("active", Number(b.dataset.size) === settings.inkWidth));
  syncUndoButtons();
}

/* ----- panels: toc / bookmarks / search / settings ----- */
function openPanel(title, html){
  $("#panelTitle").textContent = title;
  $("#panelBody").innerHTML = html;
  $("#readerPanel").hidden = false;
}
async function showTocPanel(){
  const book = reader.book;
  let tocHtml = "";
  if(book.kind === "pdf" && reader.pdf){
    try{
      const outline = await reader.pdf.getOutline();
      if(outline && outline.length){
        const items = [];
        const walk = async (nodes, depth) => {
          for(const node of nodes){
            let pageNum = null;
            try{
              const dest = typeof node.dest === "string" ? await reader.pdf.getDestination(node.dest) : node.dest;
              if(dest && dest[0]) pageNum = (await reader.pdf.getPageIndex(dest[0])) + 1;
            }catch{}
            items.push({title: node.title, pageNum, depth});
            if(node.items && node.items.length) await walk(node.items, depth + 1);
          }
        };
        await walk(outline, 0);
        tocHtml = `<h3>目次</h3><div class="panel-list">` + items.map(it =>
          `<button data-goto="${it.pageNum || ""}" ${it.pageNum ? "" : "disabled"} style="padding-left:${0.8 + it.depth}rem"><span>${escapeHtml(it.title)}</span><span>${it.pageNum || ""}</span></button>`
        ).join("") + `</div>`;
      }
    }catch{}
  }
  const pinHtml = `<h3>ピン留め</h3>` + (book.pinPage
    ? `<div class="panel-list"><button data-goto="${book.pinPage}"><span>📌 ${book.pinPage}ページ</span><span>›</span></button><button data-clear-pin="1"><span>ピン留めを解除</span><span>✕</span></button></div>`
    : `<p style="color:var(--muted)">まだピン留めがありません。📌ボタンの長押しで付けられます。</p>`);
  const marks = [...(book.bookmarks || [])].sort((a, b) => a.page - b.page);
  const markHtml = `<h3>しおり</h3>` + (marks.length
    ? `<div class="panel-list">` + marks.map(bm =>
        `<button data-goto="${bm.page}"><span>${bm.page}ページ${bm.memo ? ` <span class="memo">${escapeHtml(bm.memo)}</span>` : ""}</span><span>›</span></button>`
      ).join("") + `</div>`
    : `<p style="color:var(--muted)">まだしおりがありません。上の「☆ しおり」で付けられます。</p>`);
  // 書き込みのあるページ一覧
  const all = await dbAnnotationsByBook(book.id);
  const inkPages = all.filter(r => r.strokes.length).map(r => r.page).sort((a,b)=>a-b);
  const inkHtml = `<h3>書き込みのあるページ</h3>` + (inkPages.length
    ? `<div class="panel-list">` + inkPages.map(p => `<button data-goto="${p}"><span>${p}ページ</span><span>›</span></button>`).join("") + `</div>`
    : `<p style="color:var(--muted)">まだ書き込みがありません。</p>`);
  openPanel("目次・しおり", tocHtml + pinHtml + markHtml + inkHtml);
  $$("#panelBody [data-goto]").forEach(btn => btn.onclick = () => {
    if(btn.dataset.goto){ $("#readerPanel").hidden = true; goToPage(Number(btn.dataset.goto)); }
  });
  const clearBtn = $("#panelBody [data-clear-pin]");
  if(clearBtn) clearBtn.onclick = async () => { await clearPin(); showTocPanel(); };
}
let thumbSeq = 0;
async function showThumbPanel(){
  const book = reader.book;
  const seq = ++thumbSeq;
  const ink = new Set((await dbAnnotationsByBook(book.id)).filter(r => r.strokes.length).map(r => r.page));
  openPanel("ページ一覧", `<div class="thumb-grid">` +
    Array.from({length: book.pageCount}, (_, i) => i + 1).map(p =>
      `<button class="thumb${visiblePages().includes(p) ? " current" : ""}" data-goto="${p}"><span class="thumb-img" data-thumb="${p}"></span><span>${p}${ink.has(p) ? " ✎" : ""}</span></button>`).join("") +
    `</div>`);
  $$("#panelBody [data-goto]").forEach(btn => btn.onclick = () => { $("#readerPanel").hidden = true; goToPage(Number(btn.dataset.goto)); });
  for(let p = 1; p <= book.pageCount; p++){
    if(seq !== thumbSeq || $("#readerPanel").hidden) return;
    try{
      const art = await renderPageArt(p, 150, 210);
      const slot = $(`[data-thumb="${p}"]`);
      if(slot){ art.style.width = "100%"; art.style.height = "auto"; slot.appendChild(art); }
    }catch{}
  }
}
async function setPin(){
  const book = reader.book; if(!book) return;
  book.pinPage = reader.page;
  reader.pinReturn = null;
  await dbPut("books", book);
  updateReaderChrome();
  toast(`${reader.page}ページをピン留めしました`);
}
async function clearPin(){
  const book = reader.book; if(!book || !book.pinPage) return;
  delete book.pinPage;
  reader.pinReturn = null;
  await dbPut("books", book);
  updateReaderChrome();
  toast("ピン留めを解除しました");
}
function showSearchPanel(){
  openPanel("本文検索", `
    <div class="search-row"><input id="textSearchInput" type="search" placeholder="検索する言葉"><button id="textSearchGo" class="primary">検索</button></div>
    <div id="textSearchResults" class="panel-list"></div>`);
  const run = async () => {
    const q = $("#textSearchInput").value.trim();
    const box = $("#textSearchResults");
    if(!q) return;
    if(reader.book.kind !== "pdf"){ box.innerHTML = "<p>本文検索はPDFだけ対応しています。</p>"; return; }
    box.innerHTML = "<p>検索中…</p>";
    const hits = [];
    for(let p = 1; p <= reader.pdf.numPages; p++){
      const page = await reader.pdf.getPage(p);
      const tc = await page.getTextContent();
      const text = tc.items.map(it => it.str).join("");
      const idx = text.toLowerCase().indexOf(q.toLowerCase());
      if(idx >= 0) hits.push({page: p, snippet: text.slice(Math.max(0, idx - 24), idx + q.length + 36)});
    }
    box.innerHTML = hits.length
      ? hits.map(h => `<button data-goto="${h.page}"><span>${h.page}ページ <span class="memo">…${escapeHtml(h.snippet)}…</span></span><span>›</span></button>`).join("")
      : "<p>見つかりませんでした（画像だけのPDFでは検索できません）。</p>";
    $$("#textSearchResults [data-goto]").forEach(btn => btn.onclick = () => {
      $("#readerPanel").hidden = true; goToPage(Number(btn.dataset.goto));
    });
  };
  $("#textSearchGo").onclick = run;
  $("#textSearchInput").addEventListener("keydown", e => { if(e.key === "Enter") run(); });
  $("#textSearchInput").focus();
}
function showSettingsPanel(){
  openPanel("表示・書き込み設定", "");
  const tpl = $("#settingsTemplate").content.cloneNode(true);
  $("#panelBody").appendChild(tpl);
  const book = reader.book;
  $("#setDirection").value = book.direction;
  $("#setSpread").value = book.spread;
  $("#setTurn").value = settings.turn;
  $("#setBrightness").value = settings.brightness;
  $("#setZoom").value = settings.zoom;
  $("#setInkInput").value = settings.inkInput;
  $("#setPressure").checked = settings.pressure;
  $("#setDirection").onchange = async e => { book.direction = e.target.value; await dbPut("books", book); renderSpread(); };
  $("#setSpread").onchange = async e => { book.spread = e.target.value; await dbPut("books", book); renderSpread(); };
  $("#setCoverSingle").checked = book.coverSingle !== false;
  $("#setCoverSingle").onchange = async e => { book.coverSingle = e.target.checked; await dbPut("books", book); renderSpread(); };
  $("#setTurn").onchange = e => { settings.turn = e.target.value; saveSettings(); };
  $("#setBrightness").oninput = e => { settings.brightness = Number(e.target.value); saveSettings(); updateReaderChrome(); };
  $("#setZoom").oninput = e => { const st = $("#readerStage").getBoundingClientRect(); zoomAt(st.left + st.width/2, st.top + st.height/2, Number(e.target.value)/100); saveSettings(); };
  $("#setInkInput").onchange = e => { settings.inkInput = e.target.value; saveSettings(); syncInkBar(); };
  $("#setPressure").onchange = e => { settings.pressure = e.target.checked; saveSettings(); renderSpread(); };
}

/* ----- export annotated PDF ----- */
function hexToRgb(hex){
  const m = hex.replace("#", "");
  const n = parseInt(m.length === 3 ? m.split("").map(c => c + c).join("") : m, 16);
  return {r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255};
}
async function exportAnnotatedPdf(){
  const book = reader.book;
  if(!book) return;
  if(typeof PDFLib === "undefined"){ toast("PDF書き出し部品がまだ読み込めていません。"); return; }
  toast("書き込み入りPDFを作っています…");
  try{
    const {PDFDocument, rgb} = PDFLib;
    await flushAllStrokes();
    const all = await dbAnnotationsByBook(book.id);
    const byPage = new Map(all.map(r => [r.page, r.strokes]));
    let doc;
    if(book.kind === "pdf"){
      const rec = await dbGet("files", book.id);
      doc = await PDFDocument.load(await rec.blob.arrayBuffer(), {ignoreEncryption: true});
    }else{
      doc = await PDFDocument.create();
      for(let p = 1; p <= book.pageCount; p++){
        let canvas;
        if(book.kind === "images"){
          canvas = await imageBlobToCanvas(reader.blobs[p - 1], 1600);
        }else{
          canvas = document.createElement("canvas");
          canvas.width = 900; canvas.height = 1273;
          drawDemoPage(canvas.getContext("2d"), 900, 1273, p, book.pageCount);
        }
        const jpg = await new Promise(res => canvas.toBlob(res, "image/jpeg", .9));
        const img = await doc.embedJpg(await jpg.arrayBuffer());
        const page = doc.addPage([img.width, img.height]);
        page.drawImage(img, {x: 0, y: 0, width: img.width, height: img.height});
      }
    }
    const pages = doc.getPages();
    for(const [pageNum, strokes] of byPage){
      const page = pages[pageNum - 1];
      if(!page || !strokes.length) continue;
      const {width, height} = page.getSize();
      for(const s of strokes){
        const c = hexToRgb(s.color);
        const thickness = Math.max(.6, s.width / 1000 * width * (s.tool === "highlighter" ? 4.5 : 1));
        const opacity = s.tool === "highlighter" ? .35 : 1;
        const pts = s.points;
        if(pts.length === 1){
          page.drawCircle({x: pts[0].x * width, y: (1 - pts[0].y) * height, size: thickness / 2, color: rgb(c.r, c.g, c.b), opacity});
          continue;
        }
        for(let i = 1; i < pts.length; i++){
          const a = pts[i - 1], b = pts[i];
          const p = settings.pressure && s.tool !== "highlighter" && b.p > 0 ? (0.45 + b.p * 1.1) : 1;
          page.drawLine({
            start: {x: a.x * width, y: (1 - a.y) * height},
            end: {x: b.x * width, y: (1 - b.y) * height},
            thickness: thickness * p, color: rgb(c.r, c.g, c.b), opacity,
            lineCap: PDFLib.LineCapStyle ? PDFLib.LineCapStyle.Round : undefined,
          });
        }
      }
    }
    // 右開きの順序をPDF側にも伝える（対応ビューアで右開きになる）
    try{
      const {PDFName, PDFString} = PDFLib;
      doc.catalog.set(PDFName.of("PageLayout"), PDFName.of(book.direction === "ltr" ? "TwoPageLeft" : "TwoPageRight"));
      doc.catalog.set(PDFName.of("ViewerPreferences"),
        doc.context.obj({Direction: PDFName.of(book.direction === "ltr" ? "L2R" : "R2L")}));
    }catch{}
    const bytes = await doc.save();
    const url = URL.createObjectURL(new Blob([bytes], {type: "application/pdf"}));
    const a = document.createElement("a");
    a.href = url;
    a.download = book.title + "（書き込み入り）.pdf";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    toast("書き込み入りPDFを書き出しました");
  }catch(err){
    console.error(err);
    toast("書き出しに失敗しました: " + (err.message || err));
  }
}

/* ---------------- edit dialog ---------------- */
function openEdit(bookId){
  const book = books.find(b => b.id === bookId);
  if(!book) return;
  editingBookId = bookId;
  $("#editTitle").value = book.title;
  $("#editFolder").innerHTML = `<option value="">（フォルダなし）</option>` +
    allFolderPaths().map(f => `<option value="${escapeHtml(f)}" ${f === book.folder ? "selected" : ""}>${"　".repeat(f.split("/").length - 1)}${escapeHtml(f)}</option>`).join("");
  $("#editState").value = book.state;
  $("#editDirection").value = book.direction;
  $("#editDialog").showModal();
}

/* ---------------- events ---------------- */
let timer = {minutes: 25, remain: 25 * 60, running: false, id: null};
function timerText(){ const m = Math.floor(timer.remain / 60), sec = timer.remain % 60; return m + ":" + String(sec).padStart(2, "0"); }
function syncTimer(){ $("#timerLabel").textContent = timerText(); $("#timerToggleBtn").textContent = timer.running ? "⏸" : "▶"; $("#timerSetBtn").textContent = timer.minutes + "分"; }
function initTimer(){
  timer.minutes = settings.timerMinutes || 25;
  timer.remain = timer.minutes * 60;
  syncTimer();
  $("#timerToggleBtn").onclick = () => {
    if(timer.running){ clearInterval(timer.id); timer.running = false; }
    else{
      timer.running = true;
      timer.id = setInterval(() => {
        timer.remain--;
        if(timer.remain <= 0){
          timer.remain = 0; clearInterval(timer.id); timer.running = false;
          toast("タイマー終了");
          if(navigator.vibrate) navigator.vibrate(300);
        }
        syncTimer();
      }, 1000);
    }
    syncTimer();
  };
  $("#timerResetBtn").onclick = () => { clearInterval(timer.id); timer.running = false; timer.remain = timer.minutes * 60; syncTimer(); };
  $("#timerSetBtn").onclick = () => {
    const input = prompt("タイマーは何分にしますか", String(timer.minutes));
    if(input === null) return;
    const n = clamp(Math.round(Number(input) || 0), 1, 600);
    timer.minutes = n; settings.timerMinutes = n; saveSettings();
    clearInterval(timer.id); timer.running = false; timer.remain = n * 60; syncTimer();
  };
}
function init(){
  if(navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(()=>{});
  $("#sortSelect").value = settings.sort;
  $("#updateBtn").onclick = async () => {
    const btn = $("#updateBtn"); btn.disabled = true; btn.textContent = "更新中…";
    try{
      if("serviceWorker" in navigator){
        const reg = await navigator.serviceWorker.getRegistration();
        if(reg){
          await reg.update();
          const sw = reg.installing || reg.waiting;
          if(sw){
            btn.textContent = "新しい版を待っています…";
            await new Promise(res => {
              const to = setTimeout(res, 8000);
              const check = () => { if(reg.waiting || sw.state === "installed" || sw.state === "activated"){ clearTimeout(to); res(); } };
              sw.addEventListener("statechange", check); check();
            });
            if(reg.waiting) reg.waiting.postMessage({type: "SKIP_WAITING"});
            return; // controllerchangeで再読み込みされる
          }
        }
      }
    }catch{}
    location.reload();
  };
  $("#importBtn").onclick = () => $("#fileInput").click();
  $("#driveImportBtn").onclick = importFromDrive;
  $("#selectModeBtn").onclick = () => {
    selectMode = !selectMode;
    if(!selectMode) selectedBooks.clear();
    renderShelf();
  };
  $("#selectCancelBtn").onclick = () => { selectMode = false; selectedBooks.clear(); renderShelf(); };
  $("#selectAllBtn").onclick = () => { visibleBooks().forEach(b => selectedBooks.add(b.id)); renderShelf(); };
  const selectedList = () => books.filter(b => selectedBooks.has(b.id));
  $("#selectMoveBtn").onclick = async () => {
    const list = selectedList(); if(!list.length) return;
    for(const b of list){ b.folder = $("#selectFolder").value; await dbPut("books", b); }
    toast(`${list.length}冊を移動しました`);
    selectedBooks.clear(); renderShelf();
  };
  $("#selectDoneBtn").onclick = async () => {
    const list = selectedList(); if(!list.length) return;
    for(const b of list){ b.state = "done"; await dbPut("books", b); }
    toast(`${list.length}冊を既読にしました`);
    selectedBooks.clear(); renderShelf();
  };
  $("#selectUnreadBtn").onclick = async () => {
    const list = selectedList(); if(!list.length) return;
    for(const b of list){ b.state = "unread"; await dbPut("books", b); }
    toast(`${list.length}冊を未読に戻しました`);
    selectedBooks.clear(); renderShelf();
  };
  $("#selectDeleteBtn").onclick = async () => {
    const list = selectedList(); if(!list.length) return;
    if(!confirm(`${list.length}冊を本棚から削除しますか？書き込みも消えます。`)) return;
    for(const b of list){
      await dbDelete("books", b.id);
      await dbDelete("files", b.id);
      for(const r of await dbAnnotationsByBook(b.id)) await dbDelete("annotations", r.key);
    }
    toast(`${list.length}冊を削除しました`);
    selectedBooks.clear();
    await refreshBooks();
  };
  $("#driveCloseBtn").onclick = () => { $("#driveModal").hidden = true; };
  let driveSearchTimer;
  $("#driveSearch").oninput = e => {
    clearTimeout(driveSearchTimer);
    driveSearchTimer = setTimeout(async () => { driveState.search = e.target.value.trim(); await refreshDriveList(); }, 400);
  };
  $("#driveAddBtn").onclick = async () => {
    const docs = [...driveState.selected.values()];
    $("#driveModal").hidden = true;
    try{
      const files = [];
      for(const doc of docs){
        toast(`Driveから取得中: ${doc.name}`);
        const r = await fetch(`https://www.googleapis.com/drive/v3/files/${doc.id}?alt=media`, {
          headers: {Authorization: `Bearer ${driveToken}`},
        });
        if(!r.ok) throw new Error(`${doc.name}を取得できませんでした（${r.status}）`);
        files.push(new File([await r.blob()], doc.name, {type: doc.mimeType || ""}));
      }
      await importFiles(files);
    }catch(err){
      console.error(err);
      toast("Driveから追加できませんでした: " + (err.message || err));
    }
  };
  $("#emptyImportBtn").onclick = () => $("#fileInput").click();
  $("#demoBtn").onclick = addDemoBook;
  $("#fileInput").onchange = e => { importFiles(e.target.files); e.target.value = ""; };
  $("#searchInput").oninput = renderShelf;
  $("#sortSelect").onchange = e => { settings.sort = e.target.value; saveSettings(); renderShelf(); };
  $$(".segmented button").forEach(b => b.onclick = () => { settings.view = b.dataset.view; saveSettings(); renderShelf(); });
  $$(".sidebar > button").forEach(b => b.onclick = () => { filter = b.dataset.filter; renderShelf(); });
  $("#addFolderBtn").onclick = () => {
    const parent = filter.startsWith("folder:") ? filter.slice(7) : "";
    const name = prompt(parent
      ? `「${parent}」の中に作るフォルダ名（「2025/前期」のように / でさらに深くもできる）`
      : "フォルダ名（「数学/過去問/2025」のように / で入れ子にできる）");
    if(!name || !name.trim()) return;
    filter = "folder:" + addFolderPath(parent ? parent + "/" + name : name);
    renderShelf();
  };
  // drag & drop
  addEventListener("dragover", e => { e.preventDefault(); document.body.classList.add("dragging"); });
  addEventListener("dragleave", e => { if(!e.relatedTarget) document.body.classList.remove("dragging"); });
  addEventListener("drop", e => {
    e.preventDefault(); document.body.classList.remove("dragging");
    if(e.dataTransfer.files.length) importFiles(e.dataTransfer.files);
  });
  // edit dialog
  $("#editForm").addEventListener("submit", async e => {
    if(e.submitter && e.submitter.value !== "save") return;
    const book = books.find(b => b.id === editingBookId);
    if(!book) return;
    book.title = $("#editTitle").value.trim() || book.title;
    book.folder = $("#editFolder").value;
    book.state = $("#editState").value;
    book.direction = $("#editDirection").value;
    await dbPut("books", book);
    refreshBooks();
  });
  $("#deleteBookBtn").onclick = async () => {
    const book = books.find(b => b.id === editingBookId);
    if(!book || !confirm(`「${book.title}」を本棚から削除しますか？書き込みも消えます。`)) return;
    await dbDelete("books", book.id);
    await dbDelete("files", book.id);
    const all = await dbAnnotationsByBook(book.id);
    for(const r of all) await dbDelete("annotations", r.key);
    $("#editDialog").close();
    refreshBooks();
  };
  // reader chrome
  attachStageGestures();
  $("#closeReaderBtn").onclick = () => closeReader();
  $("#readerMenuBtn").onclick = e => { e.stopPropagation(); $("#readerMenu").hidden = !$("#readerMenu").hidden; };
  document.addEventListener("click", e => { if(!e.target.closest(".menu-wrap")) $("#readerMenu").hidden = true; });
  $("#readerMenu").addEventListener("click", () => { $("#readerMenu").hidden = true; });
  initTimer();
  for(const [id, side] of [["#edgeLeft","left"],["#edgeRight","right"]]){
    const b = $(id); let downId = null;
    b.addEventListener("pointerdown", e => { downId = e.pointerId; e.stopPropagation(); });
    b.addEventListener("pointerup", e => { e.preventDefault(); e.stopPropagation(); if(e.pointerId === downId && Date.now() > (reader.justPinchedUntil || 0)) turnFromSide(side); downId = null; });
    b.addEventListener("pointercancel", () => { downId = null; });
    b.onclick = e => { e.preventDefault(); if(e.detail === 0) turnFromSide(side); };
  }
  $("#prevBtn").onclick = goPrev;
  $("#nextBtn").onclick = goNext;
  $("#pageSlider").oninput = e => { const v = Number(e.target.value); $("#readerPageLabel").textContent = v + " / " + reader.book.pageCount + " ページ"; };
  $("#pageSlider").onchange = e => goToPage(Number(e.target.value));
  $("#pageInput").onchange = e => goToPage(Number(e.target.value));
  $("#tocBtn").onclick = showTocPanel;
  $("#thumbBtn").onclick = showThumbPanel;
  $("#pinSetBtn").onclick = () => { const book = reader.book; if(book && book.pinPage) clearPin(); else setPin(); };
  (() => {
    const btn = $("#pinBtn"); let timer = null, long = false;
    btn.addEventListener("pointerdown", () => { long = false; timer = setTimeout(() => { long = true; const book = reader.book; if(book && book.pinPage && visiblePages().includes(book.pinPage)) clearPin(); else setPin(); }, 600); });
    btn.addEventListener("pointerup", () => clearTimeout(timer));
    btn.addEventListener("pointercancel", () => clearTimeout(timer));
    btn.onclick = () => {
      if(long) return;
      const book = reader.book; if(!book) return;
      if(!book.pinPage){ setPin(); return; }
      if(visiblePages().includes(book.pinPage) && reader.pinReturn){ const back = reader.pinReturn; reader.pinReturn = null; goToPage(back); }
      else { reader.pinReturn = reader.page; goToPage(book.pinPage); }
    };
  })();
  $("#textSearchBtn").onclick = showSearchPanel;
  $("#readerSettingsBtn").onclick = showSettingsPanel;
  $("#closePanelBtn").onclick = () => { $("#readerPanel").hidden = true; };
  $("#bookmarkBtn").onclick = async () => {
    const book = reader.book; if(!book) return;
    book.bookmarks = book.bookmarks || [];
    const pages = visiblePages(); const i = book.bookmarks.findIndex(bm => pages.includes(bm.page));
    if(i >= 0) book.bookmarks.splice(i, 1);
    else{
      const memo = prompt(`${reader.page}ページにしおりを付けます。メモ（空でも可）`, "");
      if(memo === null) return;
      book.bookmarks.push({page: reader.page, memo: memo.trim(), at: Date.now()});
    }
    await dbPut("books", book);
    updateReaderChrome();
  };
  // ink bar
  $$("[data-tool]").forEach(b => b.onclick = () => { settings.tool = b.dataset.tool; saveSettings(); syncInkBar(); });
  $$("[data-color]").forEach(b => b.onclick = () => {
    settings.color = b.dataset.color;
    if(settings.tool === "eraser") settings.tool = "pen";
    saveSettings(); syncInkBar();
  });
  $$("[data-size]").forEach(b => b.onclick = () => { settings.inkWidth = Number(b.dataset.size); saveSettings(); syncInkBar(); });
  $$(".undo-btn").forEach(b => b.onclick = () => applyHistory(reader.undoStack, reader.redoStack));
  $$(".redo-btn").forEach(b => b.onclick = () => applyHistory(reader.redoStack, reader.undoStack));
  $("#toolCollapseBtn").onclick = collapseToolBar;
  $("#toolHandle").onclick = expandToolBar;
  $("#clearPageBtn").onclick = async () => {
    for(const page of visiblePages()){
      const strokes = await loadStrokes(page);
      if(!strokes.length) continue;
      if(!confirm(`${page}ページの書き込みを全部消しますか？`)) continue;
      const before = [...strokes];
      reader.strokes.set(page, []);
      pushUndo(page, before);
      redrawPage(page);
      flushStrokes(page);
    }
  };
  $("#exportPdfBtn").onclick = exportAnnotatedPdf;
  const applyZoom = z => { const st = $("#readerStage").getBoundingClientRect(); zoomAt(st.left + st.width/2, st.top + st.height/2, z/100); saveSettings(); scheduleSharpen(); };
  $("#zoomResetBtn").onclick = () => applyZoom(100);
  $("#zoomInBtn").onclick = () => applyZoom(settings.zoom * 1.25);
  $("#zoomOutBtn").onclick = () => applyZoom(settings.zoom / 1.25);
  $("#zoomPillPct").onclick = () => applyZoom(100);
  // ペンケース: ハンドルのタップで開閉、ドラッグで移動
  (() => {
    const bar = $("#inkBar"), handle = $("#inkHandle");
    let drag = null;
    handle.addEventListener("pointerdown", e => {
      const r = bar.getBoundingClientRect();
      drag = {x: e.clientX, y: e.clientY, left: r.left, top: r.top, moved: false};
      handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener("pointermove", e => {
      if(!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if(Math.abs(dx) + Math.abs(dy) > 8) drag.moved = true;
      if(drag.moved){
        bar.style.left = clamp(drag.left + dx, 4, Math.max(4, innerWidth - bar.offsetWidth - 4)) + "px";
        bar.style.top = clamp(drag.top + dy, 4, Math.max(4, innerHeight - bar.offsetHeight - 4)) + "px";
        bar.style.right = "auto";
        bar.style.transform = "none";
      }
    });
    handle.addEventListener("pointercancel", () => { drag = null; });
    handle.addEventListener("pointerup", () => {
      
      if(drag && drag.moved){
        try{ localStorage.setItem("shelfbooks-inkbar-pos", JSON.stringify({left: bar.style.left, top: bar.style.top})); }catch{}
      }
      drag = null;
    });
    try{
      if(localStorage.getItem("shelfbooks-inkbar-orient") === "horizontal") bar.classList.add("horizontal");
      const pos = JSON.parse(localStorage.getItem("shelfbooks-inkbar-pos") || "null");
      if(pos && pos.left){ bar.style.left = clamp(parseFloat(pos.left) || 0, 4, Math.max(4, innerWidth - 60)) + "px"; bar.style.top = clamp(parseFloat(pos.top) || 0, 4, Math.max(4, innerHeight - 60)) + "px"; bar.style.right = "auto"; bar.style.transform = "none"; }
    }catch{}
    $("#inkOrient").onclick = () => {
      const r = bar.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const horiz = bar.classList.toggle("horizontal");
      bar.style.right = "auto";
      bar.style.transform = "none";
      bar.style.left = clamp(cx - bar.offsetWidth / 2, 4, Math.max(4, innerWidth - bar.offsetWidth - 4)) + "px";
      bar.style.top = clamp(cy - bar.offsetHeight / 2, 4, Math.max(4, innerHeight - bar.offsetHeight - 4)) + "px";
      try{
        localStorage.setItem("shelfbooks-inkbar-orient", horiz ? "horizontal" : "vertical");
        localStorage.setItem("shelfbooks-inkbar-pos", JSON.stringify({left: bar.style.left, top: bar.style.top}));
      }catch{}
    };
  })();
  // keyboard: 矢印は開き方向に合わせる（右開きでは ← が次へ）
  addEventListener("keydown", e => {
    if($("#reader").hidden) return;
    if(/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
    if(e.key === "Escape"){ $("#readerPanel").hidden = true; return; }
    if((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z"){
      e.preventDefault();
      applyHistory(e.shiftKey ? reader.redoStack : reader.undoStack, e.shiftKey ? reader.undoStack : reader.redoStack);
      return;
    }
    if(e.key === "ArrowLeft") turnFromSide("left");
    else if(e.key === "ArrowRight") turnFromSide("right");
    else if(e.key === " " || e.key === "PageDown"){ e.preventDefault(); goNext(); }
    else if(e.key === "PageUp") goPrev();
  });
  addEventListener("pagehide", flushAllStrokes);
  document.addEventListener("visibilitychange", () => { if(document.hidden) flushAllStrokes(); });
  let resizeTimer, lastStageSize = "";
  addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const st = $("#readerStage"), size = st.clientWidth + "x" + st.clientHeight;
      if(size === lastStageSize || reader.penActive) return;
      lastStageSize = size;
      if(reader.book) renderSpread();
    }, 220);
  });
  if("serviceWorker" in navigator && location.protocol.startsWith("http")){
    let reloading = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if(reloading || reader.penActive) return;
      reloading = true;
      location.reload();
    });
    navigator.serviceWorker.register("sw.js", {updateViaCache: "none"}).then(reg => {
      reg.update().catch(()=>{});
      document.addEventListener("visibilitychange", () => { if(!document.hidden) reg.update().catch(()=>{}); });
      addEventListener("focus", () => reg.update().catch(()=>{}));
    }).catch(()=>{});
  }
  refreshBooks();
}
document.addEventListener("DOMContentLoaded", init);

/* ===== mockup-lite連携口（開発用） =====
   本人がmockup-liteスペースで実際のボタンを選択して実装指示を残すための部品一覧の提供と、
   要望の場所を見るための画面移動（本棚／読書）だけを受け付ける。
   発売・公開の時にはこのブロックごと外す。データ変更・その他の操作命令は受け付けない。
   仕様: ~/workspace/mockup-lite-bridge/PROTOCOL.md */
(() => {
  if(window.parent === window) return; // 埋め込まれた時だけ有効
  // 応答する親オリジンの許可リスト（正規表現）。公開版ではこのブロックごと削除する。
  const ALLOWED_PARENT_ORIGINS = [
    /^https:\/\/([a-z0-9-]+\.)*muse\.ai$/,
    /^hatch-spaces:\/\/[a-z0-9-]+\.metaaivm\.com$/, // 実機のmockup-liteスペース
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
  ];
  const allowed = origin => ALLOWED_PARENT_ORIGINS.some(re => re.test(origin));
  // 例外（2026-12-24本人承認）: 共有先スペースでは枠の制限で親の素性が見えず
  // event.originが"null"（不透明オリジン）になる。その場合だけ、部品の名前・位置・役割を
  // targetOrigin "*"で返す。本人のデータは含めない。素性が見える不許可オリジンには返さない。
  const opaque = origin => origin === "null" || origin === "";
  let parentTarget = null; // 返信先。許可オリジンならその文字列、不透明オリジンなら"*"
  const appInfo = () => ({
    name: "ShelfBooks",
    version: (document.querySelector(".app-version")?.textContent || "").trim(),
    screen: document.querySelector("#reader")?.hidden ? "本棚" : "読書",
    url: location.origin + location.pathname,
  });
  const componentId = el => {
    if(el.id) return el.id;
    for(const key of ["view", "filter", "tool", "color", "size"]){
      if(el.dataset && el.dataset[key]) return `data-${key}=${el.dataset[key]}`;
    }
    return el.tagName.toLowerCase();
  };
  const componentLabel = el => {
    const label = el.getAttribute("aria-label") || el.title || el.placeholder ||
      (el.tagName === "SELECT" ? el.getAttribute("aria-label") : "") ||
      (el.textContent || "").replace(/\s+/g, " ").trim();
    return (label || el.tagName.toLowerCase()).slice(0, 40);
  };
  // 任意項目（2026-12-24本人承認）: 見た目の現在値と、コード内で対象を特定する情報。
  // 画面には出さない。要望の差分（現在値→希望値）と特定情報として親が残す。
  const cssEscape = s => (window.CSS && window.CSS.escape) ? window.CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  const componentSelector = el => {
    if(el.id) return `#${cssEscape(el.id)}`;
    for(const key of ["view", "filter", "tool", "color", "size"]){
      if(el.dataset && el.dataset[key]) return `${el.tagName.toLowerCase()}[data-${key}="${el.dataset[key]}"]`;
    }
    const parts = [];
    let node = el;
    while(node && node !== document.body && parts.length < 4){
      if(node.id){ parts.unshift(`#${cssEscape(node.id)}`); break; }
      let part = node.tagName.toLowerCase();
      const cls = [...node.classList].filter(c => !/^(active|selected|hidden|open)$/.test(c))[0];
      if(cls) part += `.${cssEscape(cls)}`;
      const parent = node.parentElement;
      if(parent){
        const same = [...parent.children].filter(c => c.tagName === node.tagName);
        if(same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(" > ");
  };
  const componentCodeName = el => {
    const id = componentId(el);
    return id !== el.tagName.toLowerCase() ? id : ([...el.classList][0] || id);
  };
  // 任意項目（2026-12-24本人承認・AI Studio改善案）: 置き場所の構造と特定の厚み。
  // 座標だけだとabsolute固定の崩れる実装になるため、親のレイアウトと前後兄弟を添える。
  const siblingInfo = sib => {
    // 本人のデータを含む領域や、操作部品でない兄弟（題名など）は渡さない
    if(!sib || sib.closest("#bookGrid, #folderList")) return null;
    if(!sib.matches("button, input, select, [role='button']")) return null;
    return {id: componentId(sib), name: componentLabel(sib)};
  };
  const componentLayout = el => {
    const parent = el.parentElement;
    if(!parent) return null;
    const ps = getComputedStyle(parent);
    return {
      parentDisplay: ps.display,
      flexDirection: ps.flexDirection,
      justifyContent: ps.justifyContent,
      alignItems: ps.alignItems,
      gap: ps.gap,
      position: getComputedStyle(el).position,
      prevSibling: siblingInfo(el.previousElementSibling),
      nextSibling: siblingInfo(el.nextElementSibling),
    };
  };
  // 部品が参照しているCSS変数（インラインと一致するスタイル規則から var(--x) を拾う）
  let cssRulesCache = null;
  const allCssRules = () => {
    if(cssRulesCache) return cssRulesCache;
    cssRulesCache = [];
    for(const sheet of document.styleSheets){
      let rules;
      try{ rules = sheet.cssRules; }catch{ continue; }
      for(const rule of rules) if(rule.selectorText && rule.style) cssRulesCache.push(rule);
    }
    return cssRulesCache;
  };
  const componentCssVars = el => {
    const names = new Set();
    const scan = text => { for(const m of String(text).matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) names.add(m[1]); };
    scan(el.getAttribute("style") || "");
    for(const rule of allCssRules()){
      if(!rule.style.cssText.includes("var(--")) continue;
      let match = false;
      try{ match = el.matches(rule.selectorText); }catch{ continue; }
      if(match) scan(rule.style.cssText);
    }
    if(!names.size) return null;
    const cs = getComputedStyle(el);
    const out = {};
    for(const name of [...names].slice(0, 12)) out[name] = cs.getPropertyValue(name).trim();
    return out;
  };
  const selectorCount = selector => {
    try{ return document.querySelectorAll(selector).length; }catch{ return 1; }
  };
  const collect = () => {
    const out = [];
    const els = document.querySelectorAll("button, input, select, [role='button']");
    for(const el of els){
      if(out.length >= 200) break;
      if(el.closest("#bookGrid, #folderList")) continue; // 本人のデータを含む領域は渡さない
      const r = el.getBoundingClientRect();
      if(r.width < 4 || r.height < 4) continue;
      if(r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
      const style = getComputedStyle(el);
      if(style.display === "none" || style.visibility === "hidden") continue;
      const selector = componentSelector(el);
      out.push({
        id: componentId(el),
        name: componentLabel(el),
        role: el.getAttribute("role") || el.tagName.toLowerCase(),
        rect: {x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height)},
        style: {
          fontSize: style.fontSize,
          padding: style.padding,
          color: style.color,
          backgroundColor: style.backgroundColor,
        },
        selector,
        selectorCount: selectorCount(selector),
        className: typeof el.className === "string" ? el.className : "",
        cssVars: componentCssVars(el),
        layout: componentLayout(el),
        componentName: componentCodeName(el),
        // 静的な部品はindex.html、生成される部品はapp.jsにある目安
        sourceFile: el.id ? "index.html" : "app.js",
      });
    }
    return out;
  };
  // 状態記録（2026-12-25本人承認）: ボタンを押して出てきた小さい画面（目次・しおり等）や
  // 選択中タブ、開いているパネル、内側スクロールを記録し、場所を見るでその状態まで戻す。
  // 本の題名など利用者データは含めない（画面・パネルの名前だけ）。
  const FILTER_NAMES = {all: "すべての本", unread: "未読", reading: "読書中・履歴", bookmarked: "しおり付き"};
  const captureState = () => {
    const panel = document.querySelector("#readerPanel");
    const menu = document.querySelector("#readerMenu");
    const dialog = document.querySelector("#editDialog");
    const overlay = (panel && !panel.hidden) ? (document.querySelector("#panelTitle")?.textContent || "").trim()
      : (menu && !menu.hidden) ? "その他の操作"
      : (dialog && dialog.open) ? "本の設定" : "";
    const activeFilter = document.querySelector(".sidebar > button.active")?.dataset.filter || "";
    const expanded = [];
    if(!document.querySelector("#reader")?.hidden){
      if(!document.querySelector("#toolBar")?.hidden) expanded.push("ツールバー");
      if(!document.querySelector("#inkBar")?.hidden) expanded.push("ペンケース");
    }
    const innerScroll = [];
    for(const [id, sel] of [["readerPanel", "#readerPanel"], ["sidebar", ".sidebar"], ["toolBar", "#toolBar"], ["inkBar", "#inkBar"]]){
      const el = document.querySelector(sel);
      if(el && (el.scrollLeft || el.scrollTop)) innerScroll.push({id, x: Math.round(el.scrollLeft), y: Math.round(el.scrollTop)});
    }
    return {overlay, tab: FILTER_NAMES[activeFilter] || "", expanded, innerScroll};
  };
  const send = requestId => {
    if(!parentTarget) return;
    window.parent.postMessage({
      type: "mockup-lite:components", protocol: 1, requestId: requestId ?? null,
      app: appInfo(), viewport: {width: innerWidth, height: innerHeight}, components: collect(),
      state: captureState(),
    }, parentTarget);
  };
  // 画面移動（2026-12-25本人承認）: 要望の場所を見るため、本棚／読書の移動と
  // スクロール位置の復元だけを受け付ける。本の題名など利用者データは返さない。
  // 読書画面は、どの本か特定できないため本棚からは開けない（開いている時だけ成功）。
  const navigate = d => {
    const reply = ok => window.parent.postMessage({
      type: "mockup-lite:navigated", protocol: 1,
      requestId: typeof d.requestId === "string" ? d.requestId : null,
      ok, screen: appInfo().screen, state: captureState(),
    }, parentTarget);
    const num = v => (typeof v === "number" && Number.isFinite(v)) ? Math.max(0, v) : 0;
    const want = (d.state && typeof d.state === "object") ? d.state : null;
    const restoreInnerScroll = () => {
      if(!want || !Array.isArray(want.innerScroll)) return;
      const sels = {readerPanel: "#readerPanel", sidebar: ".sidebar", toolBar: "#toolBar", inkBar: "#inkBar"};
      for(const item of want.innerScroll){
        const el = item && sels[item.id] ? document.querySelector(sels[item.id]) : null;
        if(el){ el.scrollLeft = num(item.x); el.scrollTop = num(item.y); }
      }
    };
    // 戻せたかを正直に判定する: 画面と、指定があれば小さい画面・タブが一致した時だけ成功
    const judge = () => {
      if(appInfo().screen !== d.screen) return false;
      if(!want) return true;
      const now = captureState();
      if(typeof want.overlay === "string" && want.overlay !== now.overlay) return false;
      if(typeof want.tab === "string" && want.tab && d.screen === "本棚" && want.tab !== now.tab) return false;
      return true;
    };
    const finish = () => { restoreInnerScroll(); reply(judge()); };
    const closeOverlays = () => {
      const panel = document.querySelector("#readerPanel"); if(panel) panel.hidden = true;
      const menu = document.querySelector("#readerMenu"); if(menu) menu.hidden = true;
    };
    if(d.screen === "本棚"){
      if(!document.querySelector("#reader")?.hidden){
        document.querySelector("#closeReaderBtn")?.click(); // 既存の「← 本棚」と同じ経路
      }
      closeOverlays();
      if(want && typeof want.tab === "string" && want.tab){
        const key = Object.keys(FILTER_NAMES).find(k => FILTER_NAMES[k] === want.tab);
        if(key) document.querySelector(`.sidebar > button[data-filter="${key}"]`)?.click();
      }
      // 本の設定は、どの本か特定できないため開けない（judgeで不一致になりok:false）
      requestAnimationFrame(() => { scrollTo(num(d.scrollX), num(d.scrollY)); finish(); });
    }else if(d.screen === "読書"){
      if(appInfo().screen !== "読書"){ reply(false); return; } // 本を特定できないため本棚からは開けない
      const overlayBtn = {
        "目次・しおり": "#tocBtn", "ページ一覧": "#thumbBtn", "本文検索": "#textSearchBtn",
        "表示・書き込み設定": "#readerSettingsBtn", "表示設定": "#readerSettingsBtn", "設定": "#readerSettingsBtn",
      }[want?.overlay];
      if(want && Array.isArray(want.expanded)){
        if(want.expanded.includes("ペンケース") && document.querySelector("#inkBar")?.hidden){
          document.querySelector("#toolCollapseBtn")?.click();
        }else if(want.expanded.includes("ツールバー") && document.querySelector("#toolBar")?.hidden){
          document.querySelector("#toolHandle")?.click();
        }
      }
      if(overlayBtn){
        closeOverlays();
        document.querySelector(overlayBtn)?.click(); // 既存の開く経路（目次などは非同期で中身が入る）
        setTimeout(finish, 600);
      }else if(want?.overlay === "その他の操作"){
        const panel = document.querySelector("#readerPanel"); if(panel) panel.hidden = true;
        const menu = document.querySelector("#readerMenu"); if(menu) menu.hidden = false;
        requestAnimationFrame(finish);
      }else{
        if(want && typeof want.overlay === "string" && want.overlay === "") closeOverlays();
        requestAnimationFrame(finish);
      }
    }else{
      reply(false);
    }
  };
  addEventListener("message", e => {
    const d = e.data;
    if(!d || d.protocol !== 1) return;
    if(d.type !== "mockup-lite:request-components" && d.type !== "mockup-lite:navigate") return;
    if(allowed(e.origin)) parentTarget = e.origin;
    else if(opaque(e.origin)) parentTarget = "*"; // 例外形: 名前・位置・役割だけ
    else return;
    if(d.type === "mockup-lite:navigate") navigate(d);
    else send(typeof d.requestId === "string" ? d.requestId : null);
  });
  // 連携口があることの通知。親の素性が見えない環境でも届くよう"*"で送り、
  // 親のリスナー登録前に取りこぼされないよう読み込み完了時にも送り直す。
  const sendReady = () => window.parent.postMessage({
    type: "mockup-lite:ready", protocol: 1,
    app: {name: "ShelfBooks", version: appInfo().version},
  }, "*");
  sendReady();
  document.addEventListener("DOMContentLoaded", sendReady);
  addEventListener("load", sendReady);
  // 画面が変わったら一覧を送り直す（要求を受けた後だけ）
  let timer = null;
  const resend = () => { if(!parentTarget) return; clearTimeout(timer); timer = setTimeout(() => send(null), 500); };
  addEventListener("resize", resend);
  new MutationObserver(resend).observe(document.body, {childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "class"]});
})();
