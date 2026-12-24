/* Kru Narin Cash - Client Application */

const state = {
  user: null,
  activeTab: 'wallet',
  walletTx: [],
  walletFilter: 'all',
  adminUsers: [],
  adminTx: [],
  lastSeenTxId: null,
  pollTimer: null,
  scanner: null,
  scannerRunning: false,
  selectedRecipient: null,
  currentSlip: null,
  currentQrTarget: null,
};

// -------------------- Utilities --------------------

const $ = (id) => document.getElementById(id);

function formatBaht(value) {
  const num = Number(value || 0);
  return '฿ ' + num.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatDateTime(isoStr) {
  if (!isoStr) return '-';
  try {
    const d = new Date(isoStr);
    return new Intl.DateTimeFormat('th-TH', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(d);
  } catch {
    return isoStr;
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(message, type = 'info') {
  const container = $('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type === 'success' ? 'toast-success' : type === 'error' ? 'toast-error' : ''}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s';
    setTimeout(() => el.remove(), 260);
  }, 3800);
}

function playIncomingChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(990, ctx.currentTime + 0.14);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.35);
  } catch {
    // Ignore audio restrictions before user gesture
  }
}

async function copyText(text, successMsg = 'คัดลอกเรียบร้อยแล้ว') {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    showToast(successMsg, 'success');
  } catch {
    showToast('ไม่สามารถคัดลอกได้ กรุณาคัดลอกด้วยตนเอง', 'error');
  }
}

async function apiFetch(url, options = {}) {
  const opts = {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  };
  const res = await fetch(url, opts);
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (!res.ok) {
    if (res.status === 401 && url !== '/api/auth/login' && url !== '/api/auth/me') {
      handleSessionExpired();
    }
    throw new Error(data.error || `เกิดข้อผิดพลาด (${res.status})`);
  }
  return data;
}

function setAlert(elId, msg) {
  const el = $(elId);
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
  } else {
    el.textContent = msg;
    el.classList.remove('hidden');
  }
}

function openModal(modalId) {
  $(modalId).classList.remove('hidden');
}

function closeModal(modalId) {
  $(modalId).classList.add('hidden');
}

// -------------------- Auth & Navigation --------------------

function handleSessionExpired() {
  stopPolling();
  state.user = null;
  state.lastSeenTxId = null;
  $('app-view').classList.add('hidden');
  $('login-view').classList.remove('hidden');
}

async function bootstrap() {
  try {
    const data = await apiFetch('/api/auth/me');
    if (data.user) {
      onLoginSuccess(data.user);
    } else {
      $('login-view').classList.remove('hidden');
    }
  } catch {
    $('login-view').classList.remove('hidden');
  }
}

function onLoginSuccess(user) {
  state.user = user;
  state.lastSeenTxId = null;
  $('login-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');

  $('topbar-user-label').textContent = `${user.display_name} (@${user.username})`;
  const adminBtn = $('tab-btn-admin');
  if (user.role === 'admin') {
    adminBtn.classList.remove('hidden');
    switchTab('admin');
  } else {
    adminBtn.classList.add('hidden');
    switchTab('wallet');
  }

  refreshWallet(true);
  startPolling();
}

function switchTab(tab) {
  state.activeTab = tab;
  $('tab-btn-wallet').classList.toggle('active', tab === 'wallet');
  $('tab-btn-admin').classList.toggle('active', tab === 'admin');
  $('wallet-section').classList.toggle('hidden', tab !== 'wallet');
  $('admin-section').classList.toggle('hidden', tab !== 'admin');

  if (tab === 'wallet') {
    refreshWallet(false);
  } else if (tab === 'admin' && state.user?.role === 'admin') {
    refreshAdminAll();
  }
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(() => {
    if (!state.user || document.hidden) return;
    refreshWallet(false, true);
    if (state.activeTab === 'admin' && state.user.role === 'admin') {
      refreshAdminOverviewAndTx();
    }
  }, 3500);
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

// -------------------- Wallet Rendering --------------------

async function refreshWallet(isInitial = false, silent = false) {
  if (!state.user) return;
  try {
    const data = await apiFetch('/api/wallet/summary');
    const prevLatestId = state.lastSeenTxId;
    state.user = data.user;
    state.walletTx = data.transactions || [];

    const latestTx = state.walletTx[0];
    if (latestTx) {
      if (!isInitial && prevLatestId !== null && latestTx.id > prevLatestId) {
        // Notify if incoming money arrived
        if (latestTx.to_user_id === state.user.id) {
          const sender = latestTx.from_name || 'ผู้ดูแลระบบ';
          showToast(`เงินเข้า ${formatBaht(latestTx.amount)} จาก ${sender}`, 'success');
          playIncomingChime();
        }
      }
      state.lastSeenTxId = latestTx.id;
    } else if (isInitial) {
      state.lastSeenTxId = 0;
    }

    renderWallet();
  } catch (err) {
    if (!silent) showToast(err.message, 'error');
  }
}

function renderWallet() {
  const u = state.user;
  if (!u) return;
  $('wallet-display-name').textContent = u.display_name;
  $('wallet-account-code').textContent = u.account_code;
  $('wallet-balance').textContent = formatBaht(u.balance);
  $('topbar-user-label').textContent = `${u.display_name} (@${u.username})`;

  const listEl = $('wallet-tx-list');
  const filtered = state.walletTx.filter((tx) => {
    const isIncoming = tx.to_user_id === u.id;
    if (state.walletFilter === 'in') return isIncoming;
    if (state.walletFilter === 'out') return !isIncoming;
    return true;
  });

  if (!filtered.length) {
    listEl.innerHTML = '<div class="empty-state">ยังไม่มีรายการในหมวดหมู่นี้</div>';
    return;
  }

  listEl.innerHTML = filtered
    .map((tx) => {
      const isIncoming = tx.to_user_id === u.id;
      let title = '';
      let iconText = '';
      let iconClass = '';

      if (tx.tx_type === 'topup') {
        title = `รับเติมเงินจาก ${tx.from_name || 'แอดมิน'}`;
        iconText = '+';
        iconClass = 'tx-badge-topup';
      } else if (tx.tx_type === 'deduct') {
        title = `ปรับลดยอดโดย ${tx.to_name || 'แอดมิน'}`;
        iconText = '−';
        iconClass = 'tx-badge-out';
      } else if (isIncoming) {
        title = `รับโอนจาก ${tx.from_name || '-'}`;
        iconText = '↓';
        iconClass = 'tx-badge-in';
      } else {
        title = `จ่ายเงินให้ ${tx.to_name || '-'}`;
        iconText = '↑';
        iconClass = 'tx-badge-out';
      }

      const sign = isIncoming ? '+' : '-';
      const amtClass = isIncoming ? 'positive' : 'negative';
      const notePart = tx.note ? ` • ${escapeHtml(tx.note)}` : '';

      return `
        <div class="tx-item" data-tx-ref="${escapeHtml(tx.ref_code)}">
          <div class="tx-left">
            <div class="tx-badge-icon ${iconClass}">${iconText}</div>
            <div style="min-width:0">
              <div class="tx-title">${escapeHtml(title)}</div>
              <div class="tx-meta">${escapeHtml(formatDateTime(tx.created_at))}${notePart}</div>
            </div>
          </div>
          <div class="tx-right">
            <div class="tx-amount ${amtClass}">${sign}${formatBaht(tx.amount)}</div>
            <div class="tx-ref-sm mono">${escapeHtml(tx.ref_code)}</div>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.tx-item').forEach((row) => {
    row.addEventListener('click', () => {
      const ref = row.dataset.txRef;
      const found = state.walletTx.find((t) => t.ref_code === ref);
      if (found) showSlipModal(found);
    });
  });
}

// -------------------- QR Code Display & Poster Download --------------------

function openQrModalForUser(targetUser, title = 'QR Code รับเงิน') {
  state.currentQrTarget = targetUser;
  $('qr-modal-title').textContent = title;
  $('qr-poster-name').textContent = targetUser.display_name;
  $('qr-poster-code').textContent = targetUser.account_code;

  const box = $('qr-code-box');
  box.innerHTML = '';
  const payload = targetUser.qr_payload || `KNC:${targetUser.account_code}`;

  if (typeof QRCode !== 'undefined') {
    new QRCode(box, {
      text: payload,
      width: 210,
      height: 210,
      colorDark: '#0f172a',
      colorLight: '#ffffff',
      correctLevel: QRCode.CorrectLevel.H,
    });
  } else {
    box.innerHTML = `<div class="alert alert-error">ไม่สามารถโหลดไลบรารีสร้าง QR Code ได้</div>`;
  }

  openModal('modal-qr');
}

function downloadQrPoster() {
  const target = state.currentQrTarget;
  if (!target) return;
  const qrCanvas = $('qr-code-box').querySelector('canvas');
  const qrImg = $('qr-code-box').querySelector('img');

  const canvas = document.createElement('canvas');
  canvas.width = 600;
  canvas.height = 760;
  const ctx = canvas.getContext('2d');

  // White background
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Header banner
  const grad = ctx.createLinearGradient(0, 0, 600, 140);
  grad.addColorStop(0, '#0f766e');
  grad.addColorStop(1, '#0d9488');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 600, 140);

  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.font = 'bold 34px Prompt, sans-serif';
  ctx.fillText('Kru Narin Cash', 300, 68);
  ctx.font = '22px Prompt, sans-serif';
  ctx.fillText('สแกน QR Code เพื่อจ่ายเงิน', 300, 108);

  const finishDraw = (source) => {
    // Draw QR centered
    if (source) {
      ctx.drawImage(source, 120, 185, 360, 360);
    }
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 30px Prompt, sans-serif';
    ctx.fillText(target.display_name, 300, 605);

    ctx.fillStyle = '#0f766e';
    ctx.font = 'bold 26px Prompt, sans-serif';
    ctx.fillText(target.account_code, 300, 648);

    ctx.fillStyle = '#64748b';
    ctx.font = '18px Prompt, sans-serif';
    ctx.fillText('QR บัญชีเปล่า • ผู้จ่ายกรอกจำนวนเงินเองหลังสแกน', 300, 695);

    const link = document.createElement('a');
    link.download = `QR-${target.account_code}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
    showToast('ดาวน์โหลดรูป QR Code เรียบร้อย', 'success');
  };

  if (qrCanvas) {
    finishDraw(qrCanvas);
  } else if (qrImg && qrImg.complete) {
    finishDraw(qrImg);
  } else if (qrImg) {
    qrImg.onload = () => finishDraw(qrImg);
  }
}

// -------------------- QR Scanner & Payment Flow --------------------

async function openScanModal() {
  state.selectedRecipient = null;
  setAlert('scan-error', '');
  setAlert('pay-error', '');
  setAlert('camera-fallback-notice', '');
  $('manual-code-input').value = '';
  $('pay-amount-input').value = '';
  $('pay-note-input').value = '';
  $('pay-remaining-preview').textContent = '';

  $('scan-step-1').classList.remove('hidden');
  $('scan-step-2').classList.add('hidden');
  $('scan-modal-title').textContent = 'สแกน QR Code เพื่อจ่ายเงิน';
  openModal('modal-scan');

  await startCameraScanner();
}

async function stopCameraScanner() {
  if (state.scanner && state.scannerRunning) {
    try {
      await state.scanner.stop();
    } catch {
      // Ignore stop errors
    }
    state.scannerRunning = false;
  }
  if (state.scanner) {
    try {
      state.scanner.clear();
    } catch {
      // Ignore clear errors
    }
  }
}

async function startCameraScanner() {
  await stopCameraScanner();
  const noticeEl = $('camera-fallback-notice');
  noticeEl.classList.add('hidden');

  if (typeof Html5Qrcode === 'undefined') {
    noticeEl.textContent = 'ไม่พบโมดูลสแกนกล้อง กรุณาใช้การกรอกรหัสบัญชีด้านล่าง';
    noticeEl.classList.remove('hidden');
    return;
  }

  // Browser camera API requires HTTPS or localhost
  const isSecure = window.isSecureContext || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if (!isSecure || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    noticeEl.innerHTML =
      'เบราว์เซอร์จำกัดกล้องสดเมื่อเปิดผ่าน HTTP ในวงแลน — สามารถกดปุ่ม <strong>"ถ่ายรูป / เลือกรูป QR Code"</strong> ด้านล่าง หรือกรอกรหัสบัญชีได้ทันที';
    noticeEl.classList.remove('hidden');
    return;
  }

  try {
    state.scanner = new Html5Qrcode('qr-reader');
    await state.scanner.start(
      { facingMode: 'environment' },
      { fps: 10, qrbox: { width: 220, height: 220 } },
      async (decodedText) => {
        await stopCameraScanner();
        await lookupRecipient(decodedText);
      },
      () => {
        // Ignore frame decode misses
      }
    );
    state.scannerRunning = true;
  } catch (err) {
    noticeEl.innerHTML =
      'ไม่สามารถเปิดกล้องสดได้ (อาจยังไม่อนุญาตสิทธิ์กล้องหรือเครื่องไม่มีกล้อง) — ใช้ปุ่ม <strong>"ถ่ายรูป / เลือกรูป QR Code"</strong> หรือกรอกรหัสแทนได้ครับ';
    noticeEl.classList.remove('hidden');
  }
}

async function handleQrImageUpload(file) {
  if (!file) return;
  setAlert('scan-error', '');
  await stopCameraScanner();
  try {
    const tempScanner = new Html5Qrcode('qr-reader');
    const decodedText = await tempScanner.scanFile(file, true);
    try { tempScanner.clear(); } catch {}
    await lookupRecipient(decodedText);
  } catch {
    setAlert('scan-error', 'ไม่พบ QR Code ที่ชัดเจนในรูปภาพนี้ กรุณาลองถ่ายใหม่ให้ชัดขึ้น');
  } finally {
    $('qr-file-input').value = '';
  }
}

async function lookupRecipient(rawQuery) {
  setAlert('scan-error', '');
  const q = (rawQuery || '').trim();
  if (!q) {
    setAlert('scan-error', 'กรุณาสแกน QR Code หรือกรอกรหัสบัญชี');
    return;
  }

  try {
    const data = await apiFetch(`/api/users/lookup?q=${encodeURIComponent(q)}`);
    state.selectedRecipient = data.recipient;
    showPayConfirmStep();
  } catch (err) {
    setAlert('scan-error', err.message);
  }
}

function showPayConfirmStep() {
  const rec = state.selectedRecipient;
  if (!rec) return;
  $('scan-modal-title').textContent = 'ระบุจำนวนเงินที่ต้องการจ่าย';
  $('pay-recipient-avatar').textContent = (rec.display_name || '?').trim().charAt(0).toUpperCase();
  $('pay-recipient-name').textContent = rec.display_name;
  $('pay-recipient-code').textContent = `${rec.account_code} (@${rec.username})`;
  $('pay-current-balance').textContent = formatBaht(state.user?.balance || 0);
  $('pay-amount-input').value = '';
  $('pay-note-input').value = '';
  setAlert('pay-error', '');
  updateRemainingPreview();

  $('scan-step-1').classList.add('hidden');
  $('scan-step-2').classList.remove('hidden');
  setTimeout(() => $('pay-amount-input').focus(), 80);
}

function updateRemainingPreview() {
  const preview = $('pay-remaining-preview');
  const val = parseFloat($('pay-amount-input').value);
  const current = Number(state.user?.balance || 0);
  if (!val || val <= 0) {
    preview.textContent = '';
    preview.className = 'helper-text';
    return;
  }
  const remain = current - val;
  if (remain < 0) {
    preview.textContent = `ยอดเงินไม่พอ ขาดอีก ${formatBaht(Math.abs(remain))}`;
    preview.className = 'helper-text text-danger';
  } else {
    preview.textContent = `หลังจ่ายเงิน จะมียอดคงเหลือ ${formatBaht(remain)}`;
    preview.className = 'helper-text text-emerald';
  }
}

async function submitPayment(e) {
  e.preventDefault();
  setAlert('pay-error', '');
  if (!state.selectedRecipient) return;

  const amountStr = $('pay-amount-input').value.trim();
  const note = $('pay-note-input').value.trim();
  const btn = $('btn-confirm-pay');

  btn.disabled = true;
  btn.textContent = 'กำลังทำรายการ...';

  try {
    const data = await apiFetch('/api/transfer', {
      method: 'POST',
      body: JSON.stringify({
        recipient_code: state.selectedRecipient.account_code,
        amount: amountStr,
        note,
      }),
    });

    state.user = data.user;
    closeModal('modal-scan');
    await refreshWallet(false, true);
    if (state.activeTab === 'admin') {
      refreshAdminAll();
    }
    showToast(`จ่ายเงิน ${formatBaht(data.transaction.amount)} สำเร็จ!`, 'success');
    showSlipModal(data.transaction);
  } catch (err) {
    setAlert('pay-error', err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'ยืนยันจ่ายเงิน';
  }
}

// -------------------- E-Slip Modal & PNG Export --------------------

function showSlipModal(tx) {
  state.currentSlip = tx;
  const titles = {
    transfer: 'โอนจ่ายผ่าน QR สำเร็จ',
    topup: 'เติมเงินเข้าบัญชีสำเร็จ',
    deduct: 'ปรับลดยอดเงินสำเร็จ',
  };
  $('slip-title').textContent = titles[tx.tx_type] || 'ทำรายการสำเร็จ';
  $('slip-datetime').textContent = formatDateTime(tx.created_at);
  $('slip-amount').textContent = formatBaht(tx.amount);
  $('slip-from-name').textContent = tx.from_name || '-';
  $('slip-from-code').textContent = tx.from_code || '-';
  $('slip-to-name').textContent = tx.to_name || '-';
  $('slip-to-code').textContent = tx.to_code || '-';
  $('slip-ref').textContent = tx.ref_code;

  if (tx.note) {
    $('slip-note').textContent = tx.note;
    $('slip-note-row').classList.remove('hidden');
  } else {
    $('slip-note-row').classList.add('hidden');
  }

  openModal('modal-slip');
}

function downloadSlipImage() {
  const tx = state.currentSlip;
  if (!tx) return;

  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 760;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Top tint
  const grad = ctx.createLinearGradient(0, 0, 0, 220);
  grad.addColorStop(0, '#ccfbf1');
  grad.addColorStop(1, '#ffffff');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, canvas.width, 220);

  // Brand
  ctx.textAlign = 'center';
  ctx.fillStyle = '#0f766e';
  ctx.font = 'bold 26px Prompt, sans-serif';
  ctx.fillText('Kru Narin Cash', 320, 56);

  // Check circle
  ctx.beginPath();
  ctx.arc(320, 120, 34, 0, Math.PI * 2);
  ctx.fillStyle = '#059669';
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 34px sans-serif';
  ctx.fillText('✓', 320, 132);

  // Title & Date
  ctx.fillStyle = '#059669';
  ctx.font = 'bold 26px Prompt, sans-serif';
  ctx.fillText($('slip-title').textContent, 320, 195);

  ctx.fillStyle = '#64748b';
  ctx.font = '19px Prompt, sans-serif';
  ctx.fillText(formatDateTime(tx.created_at), 320, 228);

  // Amount
  ctx.fillStyle = '#0f172a';
  ctx.font = 'bold 46px Prompt, sans-serif';
  ctx.fillText(formatBaht(tx.amount), 320, 295);

  // Dashed divider
  ctx.setLineDash([8, 8]);
  ctx.strokeStyle = '#cbd5e1';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(48, 336);
  ctx.lineTo(592, 336);
  ctx.stroke();
  ctx.setLineDash([]);

  // Rows
  const drawRow = (y, label, val, sub = '') => {
    ctx.textAlign = 'left';
    ctx.fillStyle = '#64748b';
    ctx.font = '20px Prompt, sans-serif';
    ctx.fillText(label, 52, y);

    ctx.textAlign = 'right';
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 22px Prompt, sans-serif';
    ctx.fillText(val, 588, y);

    if (sub) {
      ctx.fillStyle = '#64748b';
      ctx.font = '18px Prompt, sans-serif';
      ctx.fillText(sub, 588, y + 26);
    }
  };

  drawRow(392, 'จากบัญชี', tx.from_name || '-', tx.from_code || '');
  drawRow(475, 'ไปยังบัญชี', tx.to_name || '-', tx.to_code || '');
  drawRow(560, 'เลขที่อ้างอิง', tx.ref_code);
  if (tx.note) {
    drawRow(620, 'หมายเหตุ', tx.note.slice(0, 34));
  }

  ctx.textAlign = 'center';
  ctx.fillStyle = '#94a3b8';
  ctx.font = '16px Prompt, sans-serif';
  ctx.fillText('เอกสารยืนยันการทำรายการจำลอง • Kru Narin Cash', 320, 718);

  const link = document.createElement('a');
  link.download = `Slip-${tx.ref_code}.png`;
  link.href = canvas.toDataURL('image/png');
  link.click();
  showToast('บันทึกรูปสลิปเรียบร้อย', 'success');
}

// -------------------- Admin Dashboard --------------------

async function refreshAdminAll() {
  await Promise.all([refreshAdminOverview(), refreshAdminUsers(), refreshAdminTransactions()]);
}

async function refreshAdminOverviewAndTx() {
  await Promise.all([refreshAdminOverview(), refreshAdminTransactions()]);
}

async function refreshAdminOverview() {
  try {
    const data = await apiFetch('/api/admin/overview');
    const s = data.stats;
    $('stat-total-balance').textContent = formatBaht(s.total_balance);
    $('stat-total-users').textContent = s.total_users.toLocaleString('th-TH');
    $('stat-active-users').textContent = `ใช้งานอยู่ ${s.active_users} บัญชี`;
    $('stat-transfer-volume').textContent = formatBaht(s.transfer_volume);
    $('stat-transfer-count').textContent = `ทั้งหมด ${s.transfer_count} รายการ`;
    $('stat-topup-volume').textContent = formatBaht(s.topup_volume);
    $('stat-total-tx').textContent = `ธุรกรรมรวม ${s.total_transactions} รายการ`;
  } catch {
    // Silent
  }
}

async function refreshAdminUsers() {
  const search = $('admin-user-search').value.trim();
  try {
    const data = await apiFetch(`/api/admin/users?search=${encodeURIComponent(search)}`);
    state.adminUsers = data.users || [];
    renderAdminUsers();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function renderAdminUsers() {
  const tbody = $('admin-users-tbody');
  if (!state.adminUsers.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">ไม่พบผู้ใช้งานที่ค้นหา</td></tr>';
    return;
  }

  tbody.innerHTML = state.adminUsers
    .map((u) => {
      const roleBadge =
        u.role === 'admin'
          ? '<span class="pill-badge badge-admin">Admin</span>'
          : '<span class="pill-badge badge-user">User</span>';
      const statusBadge = u.is_active
        ? '<span class="pill-badge badge-active">ปกติ</span>'
        : '<span class="pill-badge badge-inactive">ระงับ</span>';
      const isSelf = state.user && u.id === state.user.id;

      return `
        <tr>
          <td><strong>${escapeHtml(u.display_name)}</strong></td>
          <td class="mono">${escapeHtml(u.username)}</td>
          <td class="mono">${escapeHtml(u.account_code)}</td>
          <td>${roleBadge}</td>
          <td>${statusBadge}</td>
          <td class="text-right"><strong class="text-emerald">${formatBaht(u.balance)}</strong></td>
          <td>
            <div class="table-actions">
              <button type="button" class="btn btn-success btn-xs" data-act="balance" data-uid="${u.id}">+ เติม/ปรับยอด</button>
              <button type="button" class="btn btn-secondary btn-xs" data-act="qr" data-uid="${u.id}">QR</button>
              <button type="button" class="btn btn-secondary btn-xs" data-act="edit" data-uid="${u.id}">แก้ไข</button>
              ${isSelf ? '' : `<button type="button" class="btn btn-outline-danger btn-xs" data-act="delete" data-uid="${u.id}">ลบ</button>`}
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  tbody.querySelectorAll('button[data-act]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const uid = Number(btn.dataset.uid);
      const target = state.adminUsers.find((u) => u.id === uid);
      if (!target) return;
      const act = btn.dataset.act;
      if (act === 'balance') openBalanceModal(target);
      else if (act === 'qr') openQrModalForUser(target, `QR รับเงิน — ${target.display_name}`);
      else if (act === 'edit') openEditUserModal(target);
      else if (act === 'delete') confirmDeleteUser(target);
    });
  });
}

async function refreshAdminTransactions() {
  const txType = $('admin-tx-type').value;
  const search = $('admin-tx-search').value.trim();
  try {
    const data = await apiFetch(
      `/api/admin/transactions?type=${encodeURIComponent(txType)}&search=${encodeURIComponent(search)}&limit=100`
    );
    state.adminTx = data.transactions || [];
    renderAdminTransactions();
  } catch {
    // Silent
  }
}

function renderAdminTransactions() {
  const tbody = $('admin-tx-tbody');
  if (!state.adminTx.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">ยังไม่มีรายการธุรกรรม</td></tr>';
    return;
  }

  const badgeMap = {
    transfer: '<span class="pill-badge badge-transfer">โอนจ่าย QR</span>',
    topup: '<span class="pill-badge badge-topup">เติมเงิน</span>',
    deduct: '<span class="pill-badge badge-deduct">หักเงิน</span>',
  };

  tbody.innerHTML = state.adminTx
    .map(
      (tx) => `
      <tr class="clickable-row" data-tx-ref="${escapeHtml(tx.ref_code)}">
        <td style="white-space:nowrap">${escapeHtml(formatDateTime(tx.created_at))}</td>
        <td class="mono">${escapeHtml(tx.ref_code)}</td>
        <td>${badgeMap[tx.tx_type] || tx.tx_type}</td>
        <td>${escapeHtml(tx.from_name || '-')} <small class="text-muted">(${escapeHtml(tx.from_code || '-')})</small></td>
        <td>${escapeHtml(tx.to_name || '-')} <small class="text-muted">(${escapeHtml(tx.to_code || '-')})</small></td>
        <td class="text-right"><strong>${formatBaht(tx.amount)}</strong></td>
        <td>${escapeHtml(tx.note || '-')}</td>
      </tr>
    `
    )
    .join('');

  tbody.querySelectorAll('tr[data-tx-ref]').forEach((row) => {
    row.addEventListener('click', () => {
      const tx = state.adminTx.find((t) => t.ref_code === row.dataset.txRef);
      if (tx) showSlipModal(tx);
    });
  });
}

// -------------------- Admin Modals --------------------

function openBalanceModal(target) {
  $('bal-user-id').value = target.id;
  $('bal-avatar').textContent = (target.display_name || '?').trim().charAt(0).toUpperCase();
  $('bal-name').textContent = target.display_name;
  $('bal-meta').textContent = `${target.account_code} • @${target.username}`;
  $('bal-current').textContent = formatBaht(target.balance);
  $('bal-amount').value = '';
  $('bal-note').value = '';
  document.querySelector('input[name="bal-action"][value="topup"]').checked = true;
  $('bal-submit-btn').textContent = 'ยืนยันเพิ่มยอดเงิน';
  setAlert('bal-error', '');
  openModal('modal-balance');
  setTimeout(() => $('bal-amount').focus(), 80);
}

function openEditUserModal(target) {
  $('eu-id').value = target.id;
  $('eu-readonly-meta').value = `@${target.username} (${target.account_code})`;
  $('eu-display-name').value = target.display_name;
  $('eu-role').value = target.role;
  $('eu-active').value = target.is_active ? '1' : '0';
  $('eu-password').value = '';
  setAlert('eu-error', '');
  openModal('modal-edit-user');
}

async function confirmDeleteUser(target) {
  const ok = window.confirm(
    `ยืนยันลบบัญชี "${target.display_name}" (@${target.username})?\n(ประวัติธุรกรรมย้อนหลังจะยังคงถูกเก็บไว้)`
  );
  if (!ok) return;
  try {
    await apiFetch(`/api/admin/users/${target.id}`, { method: 'DELETE' });
    showToast(`ลบบัญชี ${target.display_name} เรียบร้อยแล้ว`, 'success');
    await refreshAdminAll();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function generateRandomPassword() {
  const chars = '23456789abcdefghjkmnpqrstuvwxyz';
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

// -------------------- Event Bindings --------------------

document.addEventListener('DOMContentLoaded', () => {
  // Login form
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert('login-error', '');
    const btn = $('login-submit-btn');
    btn.disabled = true;
    btn.textContent = 'กำลังเข้าสู่ระบบ...';
    try {
      const data = await apiFetch('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          username: $('login-username').value.trim(),
          password: $('login-password').value,
        }),
      });
      $('login-password').value = '';
      onLoginSuccess(data.user);
    } catch (err) {
      setAlert('login-error', err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'เข้าสู่ระบบ';
    }
  });

  $('toggle-login-pw').addEventListener('click', () => {
    const inp = $('login-password');
    const isPw = inp.type === 'password';
    inp.type = isPw ? 'text' : 'password';
    $('toggle-login-pw').textContent = isPw ? 'ซ่อน' : 'แสดง';
  });

  document.querySelectorAll('[data-fill-user]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('login-username').value = btn.dataset.fillUser;
      $('login-password').value = btn.dataset.fillPass;
    });
  });

  // Topbar navigation & logout
  $('tab-btn-wallet').addEventListener('click', () => switchTab('wallet'));
  $('tab-btn-admin').addEventListener('click', () => switchTab('admin'));

  $('btn-logout').addEventListener('click', async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {}
    handleSessionExpired();
    showToast('ออกจากระบบเรียบร้อยแล้ว');
  });

  // Change own password
  $('btn-change-pw').addEventListener('click', () => {
    $('cpw-current').value = '';
    $('cpw-new').value = '';
    setAlert('cpw-error', '');
    openModal('modal-change-pw');
  });

  $('change-pw-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert('cpw-error', '');
    try {
      await apiFetch('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({
          current_password: $('cpw-current').value,
          new_password: $('cpw-new').value,
        }),
      });
      closeModal('modal-change-pw');
      showToast('เปลี่ยนรหัสผ่านเรียบร้อยแล้ว', 'success');
    } catch (err) {
      setAlert('cpw-error', err.message);
    }
  });

  // Wallet actions
  $('btn-copy-my-code').addEventListener('click', () => {
    if (state.user) copyText(state.user.account_code, `คัดลอกรหัส ${state.user.account_code} แล้ว`);
  });
  $('btn-open-my-qr').addEventListener('click', () => {
    if (state.user) openQrModalForUser(state.user, 'QR Code รับเงินของฉัน');
  });
  $('btn-open-scan').addEventListener('click', openScanModal);
  $('btn-refresh-wallet').addEventListener('click', () => {
    refreshWallet(false);
    showToast('อัปเดตยอดเงินล่าสุดแล้ว');
  });

  $('wallet-tx-filters').querySelectorAll('.filter-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      $('wallet-tx-filters').querySelectorAll('.filter-chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      state.walletFilter = chip.dataset.filter;
      renderWallet();
    });
  });

  // QR Modal actions
  $('btn-download-qr').addEventListener('click', downloadQrPoster);
  $('btn-copy-qr-code').addEventListener('click', () => {
    if (state.currentQrTarget) {
      copyText(state.currentQrTarget.account_code, `คัดลอกรหัส ${state.currentQrTarget.account_code} แล้ว`);
    }
  });

  // Scan & Pay modal
  $('btn-close-scan').addEventListener('click', async () => {
    await stopCameraScanner();
    closeModal('modal-scan');
  });

  $('qr-file-input').addEventListener('change', (e) => {
    if (e.target.files && e.target.files[0]) {
      handleQrImageUpload(e.target.files[0]);
    }
  });

  $('manual-lookup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await stopCameraScanner();
    await lookupRecipient($('manual-code-input').value);
  });

  $('btn-back-to-scan').addEventListener('click', async () => {
    $('scan-step-2').classList.add('hidden');
    $('scan-step-1').classList.remove('hidden');
    $('scan-modal-title').textContent = 'สแกน QR Code เพื่อจ่ายเงิน';
    await startCameraScanner();
  });

  $('pay-amount-input').addEventListener('input', updateRemainingPreview);
  $('pay-quick-amounts').querySelectorAll('.chip-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('pay-amount-input').value = btn.dataset.amt;
      updateRemainingPreview();
    });
  });
  $('confirm-pay-form').addEventListener('submit', submitPayment);

  // Slip modal
  $('btn-download-slip').addEventListener('click', downloadSlipImage);

  // Admin: Create User
  $('btn-open-create-user').addEventListener('click', () => {
    $('create-user-form').reset();
    $('cu-initial-balance').value = '0';
    setAlert('cu-error', '');
    openModal('modal-create-user');
    setTimeout(() => $('cu-display-name').focus(), 80);
  });

  $('btn-gen-pw').addEventListener('click', () => {
    $('cu-password').value = generateRandomPassword();
  });

  $('create-user-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert('cu-error', '');
    const btn = $('cu-submit-btn');
    btn.disabled = true;
    try {
      const data = await apiFetch('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          display_name: $('cu-display-name').value.trim(),
          username: $('cu-username').value.trim(),
          password: $('cu-password').value,
          role: $('cu-role').value,
          initial_balance: $('cu-initial-balance').value || 0,
        }),
      });
      closeModal('modal-create-user');
      showToast(`สร้างบัญชี ${data.user.display_name} (${data.user.account_code}) สำเร็จ`, 'success');
      await refreshAdminAll();
    } catch (err) {
      setAlert('cu-error', err.message);
    } finally {
      btn.disabled = false;
    }
  });

  // Admin: Edit User
  $('edit-user-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert('eu-error', '');
    const uid = $('eu-id').value;
    const payload = {
      display_name: $('eu-display-name').value.trim(),
      role: $('eu-role').value,
      is_active: $('eu-active').value === '1',
    };
    const newPw = $('eu-password').value;
    if (newPw) payload.password = newPw;

    try {
      await apiFetch(`/api/admin/users/${uid}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      closeModal('modal-edit-user');
      showToast('บันทึกการแก้ไขข้อมูลผู้ใช้แล้ว', 'success');
      await refreshAdminAll();
    } catch (err) {
      setAlert('eu-error', err.message);
    }
  });

  // Admin: Balance Top-up / Deduct
  document.querySelectorAll('input[name="bal-action"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      $('bal-submit-btn').textContent =
        radio.value === 'topup' ? 'ยืนยันเพิ่มยอดเงิน' : 'ยืนยันหักยอดเงิน';
    });
  });

  $('bal-quick-amounts').querySelectorAll('.chip-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('bal-amount').value = btn.dataset.amt;
    });
  });

  $('balance-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert('bal-error', '');
    const uid = $('bal-user-id').value;
    const action = document.querySelector('input[name="bal-action"]:checked').value;
    const btn = $('bal-submit-btn');
    btn.disabled = true;

    try {
      const data = await apiFetch(`/api/admin/users/${uid}/balance`, {
        method: 'POST',
        body: JSON.stringify({
          action,
          amount: $('bal-amount').value,
          note: $('bal-note').value.trim(),
        }),
      });
      closeModal('modal-balance');
      const verb = action === 'topup' ? 'เติมเงินให้' : 'หักเงินจาก';
      showToast(
        `${verb} ${data.user.display_name} จำนวน ${formatBaht(data.transaction.amount)} สำเร็จ`,
        'success'
      );
      await refreshAdminAll();
      if (state.user && data.user.id === state.user.id) {
        refreshWallet(false, true);
      }
    } catch (err) {
      setAlert('bal-error', err.message);
    } finally {
      btn.disabled = false;
    }
  });

  // Admin filters
  let userSearchTimer = null;
  $('admin-user-search').addEventListener('input', () => {
    clearTimeout(userSearchTimer);
    userSearchTimer = setTimeout(refreshAdminUsers, 220);
  });

  let txSearchTimer = null;
  $('admin-tx-search').addEventListener('input', () => {
    clearTimeout(txSearchTimer);
    txSearchTimer = setTimeout(refreshAdminTransactions, 220);
  });
  $('admin-tx-type').addEventListener('change', refreshAdminTransactions);

  // Generic modal close buttons
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });

  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', async (e) => {
      if (e.target === backdrop) {
        if (backdrop.id === 'modal-scan') await stopCameraScanner();
        backdrop.classList.add('hidden');
      }
    });
  });

  bootstrap();
});
