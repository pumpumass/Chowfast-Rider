// Rider-specific API helpers
const riderApi = {
  getToken() { return localStorage.getItem('cf_rider_token'); },
  getRider() { const r = localStorage.getItem('cf_rider'); return r ? JSON.parse(r) : null; },
  async request(path, options = {}) {
    const headers = { 'Content-Type': 'application/json' };
    const token = this.getToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch(`http://localhost:5000/api${path}`, { ...options, headers });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Error');
    return data;
  },
  get(path) { return this.request(path); },
  post(path, body) { return this.request(path, { method: 'POST', body: JSON.stringify(body) }); },
  put(path, body) { return this.request(path, { method: 'PUT', body: JSON.stringify(body) }); },
};

let isOnline = false;
let activeOrder = null;
let locationInterval = null;
let socket = null;

// Guard: redirect if not logged in
if (!riderApi.getToken()) window.location.href = 'login.html';

function logout() {
  localStorage.removeItem('cf_rider_token');
  localStorage.removeItem('cf_rider');
  window.location.href = 'login.html';
}

// ===== INIT =====
async function init() {
  const rider = riderApi.getRider();
  if (!rider) return logout();

  document.getElementById('riderName').textContent = rider.name?.split(' ')[0] || 'Rider';

  // Load full profile
  try {
    const profile = await riderApi.get('/riders/profile');
    document.getElementById('statDeliveries').textContent = profile.totalDeliveries || 0;
    document.getElementById('statEarnings').textContent = '₦' + (profile.earnings || 0).toLocaleString();
    document.getElementById('statRating').textContent = profile.rating > 0 ? Number(profile.rating).toFixed(1) + '⭐' : '—';
    isOnline = profile.isOnline;
    activeOrder = profile.currentOrder;
    updateOnlineUI();
  } catch (err) { console.error(err); }

  connectSocket();
  if (activeOrder) loadActiveOrder();
  loadDeliveryHistory();
}

// ===== SOCKET =====
function connectSocket() {
  socket = io('https://chowfast-backend-production.up.railway.app');
  const rider = riderApi.getRider();
  socket.emit('rider:join', rider.id);

  // New order available for pickup
  socket.on('order:newPickup', (data) => {
    if (!isOnline || activeOrder) return;
    showNewOrderAlert(data);
    loadAvailableOrders();
  });
}

// ===== ONLINE TOGGLE =====
async function toggleOnline() {
  try {
    const result = await riderApi.put('/riders/toggle-online', {});
    isOnline = result.isOnline;
    updateOnlineUI();

    if (isOnline) {
      showToast('You are now online 🟢', 'success');
      loadAvailableOrders();
      startLocationSharing();
    } else {
      showToast('You are now offline', 'error');
      stopLocationSharing();
      document.getElementById('availableOrders').innerHTML = `
        <div class="offline-notice" id="offlineNotice">
          <span>📴</span><p>You're offline. Go online to see available orders.</p>
        </div>`;
    }
  } catch (err) { showToast(err.message, 'error'); }
}

function updateOnlineUI() {
  const toggle = document.getElementById('onlineToggle');
  const label = document.getElementById('onlineLabel');
  const pill = document.getElementById('statusPill');
  const pillText = document.getElementById('statusText');

  if (isOnline) {
    toggle.classList.add('is-online');
    label.textContent = 'Online';
    pill.classList.add('online');
    pillText.textContent = 'Online';
  } else {
    toggle.classList.remove('is-online');
    label.textContent = 'Go Online';
    pill.classList.remove('online');
    pillText.textContent = 'Offline';
  }
}

// ===== LOCATION SHARING =====
function startLocationSharing() {
  if (!navigator.geolocation) return;
  locationInterval = setInterval(() => {
    navigator.geolocation.getCurrentPosition(async (pos) => {
      const { latitude: lat, longitude: lng } = pos.coords;
      try {
        await riderApi.put('/riders/location', { lat, lng });
        if (activeOrder && socket) {
          socket.emit('rider:location', { orderId: activeOrder, location: { lat, lng } });
        }
      } catch {}
    });
  }, 10000); // every 10 seconds
}

function stopLocationSharing() {
  clearInterval(locationInterval);
  locationInterval = null;
}

// ===== AVAILABLE ORDERS =====
async function loadAvailableOrders() {
  if (!isOnline) return;
  const container = document.getElementById('availableOrders');
  container.innerHTML = '<div class="flex-center" style="padding:32px"><div class="spinner"></div></div>';

  try {
    const orders = await riderApi.get('/riders/orders/available');
    if (orders.length === 0) {
      container.innerHTML = `
        <div class="offline-notice">
          <span>🔍</span><p>No orders available right now. Check back in a moment.</p>
        </div>`;
      return;
    }

    container.innerHTML = orders.map(order => `
      <div class="available-card" id="avail-${order._id}">
        <div class="available-card-top">
          <div>
            <div class="available-restaurant">${order.restaurant?.name || 'Restaurant'}</div>
            <div class="available-address">📍 ${order.restaurant?.address?.street || order.restaurant?.address?.city || 'Abuja'}</div>
          </div>
          <div class="order-pay">+₦500</div>
        </div>
        <div class="available-meta">
          <span>🛒 ${order.items?.length} item(s)</span>
          <span>💰 ₦${order.total?.toLocaleString()}</span>
          <span>📦 ${order.deliveryAddress?.city}</span>
        </div>
        <button class="accept-btn" onclick="acceptOrder('${order._id}', this)">
          Accept Delivery
        </button>
      </div>
    `).join('');
  } catch (err) {
    container.innerHTML = `<p style="color:var(--text-muted);text-align:center">${err.message}</p>`;
  }
}

// ===== ACCEPT ORDER =====
async function acceptOrder(orderId, btn) {
  btn.disabled = true;
  btn.textContent = 'Accepting...';
  try {
    const order = await riderApi.put(`/riders/orders/${orderId}/accept`, {});
    activeOrder = order._id;
    showToast('Order accepted! Head to the restaurant 🛵', 'success');
    document.getElementById('availableSection').style.display = 'none';
    loadActiveOrder(order);
  } catch (err) {
    showToast(err.message, 'error');
    btn.disabled = false;
    btn.textContent = 'Accept Delivery';
  }
}

// ===== ACTIVE ORDER =====
async function loadActiveOrder(order) {
  if (!order) {
    // Fetch from server
    try {
      const profile = await riderApi.get('/riders/profile');
      if (!profile.currentOrder) return;
      // Get order details via general orders endpoint isn't exposed for rider
      // so we just show from stored data
    } catch {}
  }

  const section = document.getElementById('activeOrderSection');
  section.style.display = 'block';

  if (!order) {
    section.innerHTML = `<h2 class="section-heading">🔥 Active Delivery</h2>
      <div class="active-order-card">
        <p style="color:var(--text-muted);text-align:center">Loading active order...</p>
      </div>`;
    return;
  }

  document.getElementById('activeOrderCard').innerHTML = `
    <div class="active-order-header">
      <div>
        <div class="active-order-id">#${order._id.slice(-8).toUpperCase()}</div>
        <div class="active-order-status">🛵 On the way to customer</div>
      </div>
      <span class="badge badge-amber">In Progress</span>
    </div>

    <button class="share-location-btn" onclick="shareLocation()">
      📍 Share my location with customer
    </button>

    <div class="active-order-route">
      <div class="route-point">
        <div class="route-label">Pick up from</div>
        <div class="route-value">${order.restaurant?.name || 'Restaurant'}</div>
        <div style="font-size:0.78rem;color:var(--text-muted);margin-top:2px">${order.restaurant?.address?.street || ''}</div>
      </div>
      <div class="route-arrow">→</div>
      <div class="route-point">
        <div class="route-label">Deliver to</div>
        <div class="route-value">${order.deliveryAddress?.address || 'Customer'}</div>
        <div style="font-size:0.78rem;color:var(--text-muted);margin-top:2px">${order.deliveryAddress?.city || ''}</div>
      </div>
    </div>

    <div class="active-order-actions">
      <button class="call-customer-btn" onclick="window.location.href='tel:${order.user?.phone || ''}'">
        📞 Call Customer
      </button>
      <button class="deliver-btn" onclick="confirmDelivery('${order._id}')">
        ✅ Mark as Delivered
      </button>
    </div>
  `;
}

function shareLocation() {
  if (!navigator.geolocation) return showToast('Location not supported', 'error');
  navigator.geolocation.getCurrentPosition(async (pos) => {
    const { latitude: lat, longitude: lng } = pos.coords;
    try {
      await riderApi.put('/riders/location', { lat, lng });
      if (activeOrder && socket) {
        socket.emit('rider:location', { orderId: activeOrder, location: { lat, lng } });
      }
      showToast('Location shared ✅', 'success');
    } catch { showToast('Failed to share location', 'error'); }
  });
}

async function confirmDelivery(orderId) {
  if (!confirm('Confirm this order has been delivered?')) return;
  try {
    await riderApi.put(`/riders/orders/${orderId}/complete`, {});
    activeOrder = null;
    showToast('Delivery confirmed! ₦500 earned 🎉', 'success');
    document.getElementById('activeOrderSection').style.display = 'none';
    document.getElementById('availableSection').style.display = 'block';
    loadAvailableOrders();
    loadDeliveryHistory();

    // Refresh stats
    const profile = await riderApi.get('/riders/profile');
    document.getElementById('statDeliveries').textContent = profile.totalDeliveries || 0;
    document.getElementById('statEarnings').textContent = '₦' + (profile.earnings || 0).toLocaleString();
  } catch (err) { showToast(err.message, 'error'); }
}

// ===== HISTORY =====
async function loadDeliveryHistory() {
  const container = document.getElementById('deliveryHistory');
  try {
    const orders = await riderApi.get('/riders/orders/history');
    if (orders.length === 0) {
      container.innerHTML = `<p style="color:var(--text-muted);text-align:center;padding:24px">No deliveries yet</p>`;
      return;
    }
    container.innerHTML = orders.slice(0, 10).map(order => `
      <div class="history-item">
        <div class="history-item-left">
          <div class="history-icon">✅</div>
          <div>
            <div class="history-restaurant">${order.restaurant?.name || 'Restaurant'}</div>
            <div class="history-date">${timeAgo(order.updatedAt)}</div>
          </div>
        </div>
        <div class="history-earn">+₦500</div>
      </div>
    `).join('');
  } catch {
    container.innerHTML = '';
  }
}

// ===== ALERT =====
function showNewOrderAlert(data) {
  const alert = document.getElementById('orderAlert');
  document.getElementById('orderAlertInner').innerHTML = `
    <div style="font-size:1.5rem;margin-bottom:8px">🔔</div>
    <div style="font-family:var(--font-display);font-size:1rem;font-weight:700;margin-bottom:4px">New Pickup Available!</div>
    <div style="font-size:0.85rem;color:var(--text-muted);margin-bottom:16px">${data.restaurant?.name || 'A restaurant'} has a ready order</div>
    <button class="btn btn-full" style="background:var(--accent);color:var(--dark);font-weight:700" onclick="document.getElementById('orderAlert').style.display='none';loadAvailableOrders()">
      View Order
    </button>
  `;
  alert.style.display = 'block';
  setTimeout(() => { alert.style.display = 'none'; }, 15000);
}

function showToast(message, type = 'success') {
  const existing = document.querySelector('.cf-toast');
  if (existing) existing.remove();
  const toast = document.createElement('div');
  toast.className = `cf-toast cf-toast--${type}`;
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => toast.classList.add('cf-toast--show'), 10);
  setTimeout(() => { toast.classList.remove('cf-toast--show'); setTimeout(() => toast.remove(), 300); }, 3000);
}

function timeAgo(date) {
  const diff = Math.floor((Date.now() - new Date(date)) / 1000);
  if (diff < 60) return 'Just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return new Date(date).toLocaleDateString();
}

init();
