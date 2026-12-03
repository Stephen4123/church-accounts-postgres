// WhatsApp Web Automation Client (1-Click QR & Image Sender)

let waPollInterval = null;

function getWhatsAppApiUrl(path) {
  if (!path) return '';
  if (path.startsWith('http')) return path;
  let base = '';
  if (typeof window !== 'undefined' && window.CHURCH_API_BASE) {
    base = window.CHURCH_API_BASE;
  } else if (typeof window !== 'undefined' && window.location.hostname.includes('onrender.com')) {
    base = '';
  } else if (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
    base = window.location.port === '5000' ? '' : 'http://localhost:5000';
  } else {
    base = 'https://church-accounts-portal.onrender.com';
  }
  const cleanBase = base.endsWith('/') ? base.slice(0, -1) : base;
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}
window.getWhatsAppApiUrl = getWhatsAppApiUrl;

async function safeFetchJson(url, options = {}) {
  const fullUrl = getWhatsAppApiUrl(url);
  const token = (typeof localStorage !== 'undefined') ? localStorage.getItem('church_token') : null;
  const headers = { ...(options.headers || {}) };
  if (token && !headers['Authorization'] && !headers['authorization']) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(fullUrl, { ...options, headers });
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch (_) {}
  }
  if (!res.ok) {
    let errorMsg = (json && json.message) || (text && text.length < 200 ? text : null);
    if (!errorMsg) {
      if (res.status === 502 || res.status === 503) {
        errorMsg = 'Server is currently restarting or deploying. Please wait 10-15 seconds and try again.';
      } else if (res.status === 405) {
        errorMsg = 'Method not allowed (405). Please verify backend connectivity to ' + fullUrl;
      } else {
        errorMsg = `Server error ${res.status}: ${res.statusText || 'Unable to connect'}`;
      }
    }
    throw new Error(errorMsg);
  }
  return json || {};
}

async function getWhatsAppStatusSafe() {
  try {
    const fullUrl = getWhatsAppApiUrl('/api/whatsapp/status');
    const token = (typeof localStorage !== 'undefined') ? localStorage.getItem('church_token') : null;
    const headers = { 'Cache-Control': 'no-cache' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await fetch(fullUrl, { headers });
    if (!res.ok) throw new Error('Status HTTP ' + res.status);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  } catch (e) {
    console.warn('[WhatsApp] Status fetch failed:', e);
    return null;
  }
}

async function loadWhatsAppSettingsStatus() {
  const dot = document.getElementById('waStatusDot');
  const text = document.getElementById('waStatusText');
  const qrPlaceholder = document.getElementById('waQrPlaceholder');
  const qrImg = document.getElementById('waQrImage');
  const connectedState = document.getElementById('waConnectedState');
  const connectedName = document.getElementById('waConnectedName');
  const connectedPhone = document.getElementById('waConnectedPhone');
  const btnConnect = document.getElementById('btnConnectWA');
  const btnDisconnect = document.getElementById('btnDisconnectWA');

  const res = await getWhatsAppStatusSafe();

  if (!res || !res.success) {
    if (text) text.innerText = 'Service Standby';
    if (dot) dot.style.background = '#f59e0b';
    if (qrPlaceholder) {
      qrPlaceholder.style.display = 'block';
      qrPlaceholder.innerHTML = '<div style="font-size:2.2rem;margin-bottom:8px;">📷</div>Click <strong>"Connect WhatsApp"</strong> below to generate a QR Code.';
    }
    if (qrImg) qrImg.style.display = 'none';
    if (connectedState) connectedState.style.display = 'none';
    return;
  }

  if (res.status === 'connected') {
    if (dot) dot.style.background = '#22c55e';
    if (text) text.innerText = `Connected: ${res.connectedPhone || 'WhatsApp Web'}`;
    if (qrPlaceholder) qrPlaceholder.style.display = 'none';
    if (qrImg) qrImg.style.display = 'none';
    if (connectedState) connectedState.style.display = 'flex';
    if (connectedName) connectedName.innerText = res.connectedName || 'Connected WhatsApp Account';
    if (connectedPhone) connectedPhone.innerText = res.connectedPhone || '';
    if (btnConnect) btnConnect.style.display = 'none';
    if (btnDisconnect) btnDisconnect.style.display = 'inline-flex';

    if (waPollInterval) {
      clearInterval(waPollInterval);
      waPollInterval = null;
    }
  } else if (res.status === 'qr_ready' && res.qrCodeDataUrl) {
    if (dot) dot.style.background = '#f59e0b';
    if (text) text.innerText = 'Scan QR Code with Phone';
    if (qrPlaceholder) qrPlaceholder.style.display = 'none';
    if (connectedState) connectedState.style.display = 'none';
    if (qrImg) {
      if (qrImg.src !== res.qrCodeDataUrl) {
        qrImg.src = res.qrCodeDataUrl;
      }
      qrImg.style.display = 'block';
    }
    if (btnConnect) {
      btnConnect.style.display = 'inline-flex';
      btnConnect.innerHTML = '<span>🔄</span> Refresh QR';
    }
    if (btnDisconnect) btnDisconnect.style.display = 'none';

    // Poll every 2.5 seconds to auto-detect when phone scans it
    if (!waPollInterval) {
      waPollInterval = setInterval(loadWhatsAppSettingsStatus, 2500);
    }
  } else if (res.status === 'connecting') {
    if (dot) dot.style.background = '#3b82f6';
    if (text) text.innerText = 'Generating QR Code...';
    // If we already have a QR image visible, keep showing it while connecting
    if (!qrImg || !qrImg.src || !qrImg.src.startsWith('data:image')) {
      if (qrPlaceholder) {
        qrPlaceholder.style.display = 'block';
        qrPlaceholder.innerHTML = '<div style="font-size:2rem;margin-bottom:8px;">⏳</div>Generating QR Code... Please wait.';
      }
      if (qrImg) qrImg.style.display = 'none';
    }
    if (connectedState) connectedState.style.display = 'none';
    if (btnConnect) btnConnect.style.display = 'none';
    if (btnDisconnect) btnDisconnect.style.display = 'none';

    if (!waPollInterval) {
      waPollInterval = setInterval(loadWhatsAppSettingsStatus, 2000);
    }
  } else {
    // Disconnected
    if (dot) dot.style.background = '#94a3b8';
    if (text) text.innerText = res.lastError ? 'Connection Error' : 'Not Connected';
    if (qrPlaceholder) {
      qrPlaceholder.style.display = 'block';
      qrPlaceholder.innerHTML = res.lastError
        ? `<div style="font-size:2rem;margin-bottom:8px;">⚠️</div><div style="color:#dc2626;font-weight:700;margin-bottom:4px;">Unable to generate QR</div><div style="font-size:0.78rem;color:#64748b;">${res.lastError}</div>`
        : '<div style="font-size:2.2rem;margin-bottom:8px;">📷</div>Click <strong>"Connect WhatsApp"</strong> below to generate a QR Code.';
    }
    if (qrImg) {
      qrImg.src = '';
      qrImg.style.display = 'none';
    }
    if (connectedState) connectedState.style.display = 'none';
    if (btnConnect) {
      btnConnect.style.display = 'inline-flex';
      btnConnect.innerHTML = '<span>🔄</span> Connect WhatsApp';
    }
    if (btnDisconnect) btnDisconnect.style.display = 'none';

    if (waPollInterval) {
      clearInterval(waPollInterval);
      waPollInterval = null;
    }
  }
}

async function triggerWhatsAppConnect() {
  const btnConnect = document.getElementById('btnConnectWA');
  const qrPlaceholder = document.getElementById('waQrPlaceholder');
  const qrImg = document.getElementById('waQrImage');
  const text = document.getElementById('waStatusText');
  const dot = document.getElementById('waStatusDot');

  if (btnConnect) {
    btnConnect.disabled = true;
    btnConnect.innerHTML = '<span>⏳</span> Generating QR...';
  }
  if (qrPlaceholder) {
    qrPlaceholder.style.display = 'block';
    qrPlaceholder.innerHTML = '<div style="font-size:2rem;margin-bottom:8px;">⏳</div>Starting WhatsApp Web session & generating QR...';
  }
  if (qrImg) qrImg.style.display = 'none';
  if (dot) dot.style.background = '#3b82f6';
  if (text) text.innerText = 'Generating QR Code...';

  try {
    const data = await safeFetchJson('/api/whatsapp/connect?fresh=1', { method: 'POST' });
    if (data && data.qrCodeDataUrl) {
      if (qrImg) {
        qrImg.src = data.qrCodeDataUrl;
        qrImg.style.display = 'block';
      }
      if (qrPlaceholder) qrPlaceholder.style.display = 'none';
      if (dot) dot.style.background = '#f59e0b';
      if (text) text.innerText = 'Scan QR Code with Phone';
    } else if (data && data.status === 'connected') {
      loadWhatsAppSettingsStatus();
      return;
    } else if (data && data.status === 'disconnected' && data.lastError) {
      if (dot) dot.style.background = '#ef4444';
      if (text) text.innerText = 'Connection Error';
      if (qrPlaceholder) {
        qrPlaceholder.style.display = 'block';
        qrPlaceholder.innerHTML = `<div style="font-size:2rem;margin-bottom:8px;">⚠️</div><div style="color:#dc2626;font-weight:700;margin-bottom:4px;">QR Generation Failed</div><div style="font-size:0.78rem;color:#64748b;">${data.lastError}</div>`;
      }
      return;
    }
    if (!waPollInterval) {
      waPollInterval = setInterval(loadWhatsAppSettingsStatus, 2500);
    }
  } catch (err) {
    console.error('Connect failed:', err);
    alert('Failed to connect: ' + (err.message || err));
    loadWhatsAppSettingsStatus();
  } finally {
    if (btnConnect) {
      btnConnect.disabled = false;
      btnConnect.innerHTML = '<span>🔄</span> Refresh QR';
    }
  }
}

async function triggerWhatsAppDisconnect() {
  if (!confirm('Are you sure you want to disconnect this WhatsApp Web account?')) return;
  const btnDisconnect = document.getElementById('btnDisconnectWA');
  if (btnDisconnect) {
    btnDisconnect.disabled = true;
    btnDisconnect.innerHTML = '<span>⏳</span> Logging out...';
  }
  try {
    await safeFetchJson('/api/whatsapp/disconnect', { method: 'POST' });
    alert('WhatsApp disconnected successfully.');
    loadWhatsAppSettingsStatus();
  } catch (err) {
    alert('Failed to disconnect: ' + (err.message || err));
  } finally {
    if (btnDisconnect) btnDisconnect.disabled = false;
  }
}

async function sendWhatsAppTestMessage() {
  const phoneInput = document.getElementById('waTestPhone');
  const btn = document.getElementById('btnSendTestWA');
  if (!phoneInput || !phoneInput.value.trim()) {
    alert('Please enter a valid mobile number for testing.');
    return;
  }

  const phone = phoneInput.value.trim();
  if (btn) {
    btn.disabled = true;
    btn.innerText = 'Sending...';
  }

  try {
    const res = await safeFetchJson('/api/whatsapp/send-text', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: phone,
        text: '샬롬! IPC Horeb Church Accounts WhatsApp Automation test message successfully delivered! 🕊️'
      })
    });
    if (res && res.success) {
      alert(`✅ Test message successfully sent to ${phone}!`);
      phoneInput.value = '';
    } else {
      alert(`Failed to send test: ${res?.message || 'Unknown error'}`);
    }
  } catch (err) {
    alert('Error sending test message: ' + (err.message || err));
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = 'Send Test';
    }
  }
}

window.loadWhatsAppSettingsStatus = loadWhatsAppSettingsStatus;
window.triggerWhatsAppConnect = triggerWhatsAppConnect;
window.triggerWhatsAppDisconnect = triggerWhatsAppDisconnect;
window.sendWhatsAppTestMessage = sendWhatsAppTestMessage;

// Auto-check on page load
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', loadWhatsAppSettingsStatus);
} else {
  setTimeout(loadWhatsAppSettingsStatus, 500);
}
