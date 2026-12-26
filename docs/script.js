// script.js – Lấy dữ liệu từ backend và cập nhật giao diện
const CONFIG = window.APP_CONFIG;
const $ = (id) => document.getElementById(id);
const COLORS = { warning: '#ffb020', critical: '#ff5247' };
const LEVELS = { warning: 'Cảnh báo', critical: 'NGUY HIỂM' };
const fmt = (n, digits = 1) => Number(n).toLocaleString('vi-VN', { maximumFractionDigits: digits });
const coord = (p) => `${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}`;

// ===== 1. BẢN ĐỒ =====
let map = null;         // Bộ điều khiển bản đồ (Leaflet hoặc Google)
let latest = null;      // Dữ liệu mới nhất

function createLeafletMap(center) {
  const m = L.map('map').setView([center.lat, center.lng], 16);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; OpenStreetMap contributors',
  }).addTo(m);
  const icon = (emoji) => L.divIcon({ html: emoji, className: 'map-icon', iconSize: [32, 32] });
  const point = [center.lat, center.lng];
  const home = L.marker(point, { icon: icon('🏠') }).addTo(m).bindPopup('Điểm cất cánh');
  const drone = L.marker(point, { icon: icon('🚁'), zIndexOffset: 1000 }).addTo(m).bindPopup('Drone');
  const line = L.polyline([], { color: '#2684ff', weight: 3 }).addTo(m);
  const spots = L.layerGroup().addTo(m);

  return {
    update(s, follow) {
      home.setLatLng(s.drone.home);
      drone.setLatLng(s.drone.position);
      line.setLatLngs(s.path);
      spots.clearLayers();
      s.hotspots.forEach((h) => {
        L.circle(h.position, { radius: 20, color: COLORS[h.level], fillOpacity: 0.45 })
          .bindTooltip(`${fmt(h.temp)}°C`).addTo(spots);
      });
      if (follow) m.panTo(s.drone.position);
    },
    destroy() { m.remove(); },
  };
}

function createGoogleMap(center) {
  const m = new google.maps.Map($('map'), {
    center, zoom: 16, mapTypeId: 'hybrid', streetViewControl: false,
    mapId: 'DEMO_MAP_ID',   // Dùng để thử nghiệm; nên tạo Map ID riêng khi chạy thật
  });
  const marker = (emoji, title) => {
    const content = document.createElement('div');
    content.className = 'map-icon';
    content.textContent = emoji;
    return new google.maps.marker.AdvancedMarkerElement({ map: m, position: center, content, title });
  };
  const home = marker('🏠', 'Điểm cất cánh');
  const drone = marker('🚁', 'Drone');
  const line = new google.maps.Polyline({ map: m, strokeColor: '#2684ff', strokeWeight: 3 });
  let circles = [];

  return {
    update(s, follow) {
      home.position = s.drone.home;
      drone.position = s.drone.position;
      line.setPath(s.path);
      circles.forEach((c) => c.setMap(null));
      circles = s.hotspots.map((h) => new google.maps.Circle({
        map: m, center: h.position, radius: 20,
        strokeColor: COLORS[h.level], fillColor: COLORS[h.level], fillOpacity: 0.45,
      }));
      if (follow) m.panTo(s.drone.position);
    },
    destroy() { $('map').replaceChildren(); },
  };
}

// Tải Google Maps khi có API key
function loadGoogle() {
  return new Promise((resolve, reject) => {
    window.onGoogleReady = resolve;
    const script = document.createElement('script');
    script.src = 'https://maps.googleapis.com/maps/api/js?key='
      + encodeURIComponent(CONFIG.GOOGLE_MAPS_API_KEY)
      + '&loading=async&libraries=marker&language=vi&callback=onGoogleReady';
    script.onerror = () => reject(new Error('Không tải được Google Maps'));
    document.head.appendChild(script);
  });
}

let useGoogle = Boolean(CONFIG.GOOGLE_MAPS_API_KEY);

function drawMap() {
  if (!latest?.drone) return;
  if (!map) map = (useGoogle ? createGoogleMap : createLeafletMap)(latest.drone.position);
  map.update(latest, $('follow').checked);
}

// Google gọi hàm này khi key sai hoặc bị chặn: tự chuyển sang Leaflet
window.gm_authFailure = () => {
  console.warn('Google Maps API key không hợp lệ, chuyển sang Leaflet');
  useGoogle = false;
  map?.destroy();
  map = null;
  drawMap();
};

// ===== 2. BẢN ĐỒ NHIỆT =====
const PALETTE = [[10, 5, 40], [110, 20, 130], [220, 60, 60], [255, 170, 30], [255, 255, 220]];

// Đổi nhiệt độ (20–150°C) thành màu
function heatColor(temp) {
  const x = Math.min(1, Math.max(0, (temp - 20) / 130)) * (PALETTE.length - 1);
  const i = Math.min(PALETTE.length - 2, Math.floor(x));
  return PALETTE[i].map((v, k) => v + (PALETTE[i + 1][k] - v) * (x - i));
}

function drawHeatmap(thermal, thresholds) {
  const canvas = $('heatmap');
  const ctx = canvas.getContext('2d');
  if (!thermal) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    $('maxTemp').textContent = '–';
    $('thermalInfo').textContent = 'Chưa có dữ liệu nhiệt';
    return;
  }
  const { width, height, data } = thermal;
  // Vẽ ảnh gốc nhỏ rồi phóng to để màu chuyển mượt
  const small = document.createElement('canvas');
  small.width = width;
  small.height = height;
  const smallCtx = small.getContext('2d');
  const image = smallCtx.createImageData(width, height);
  let hot = 0, sum = 0;
  data.forEach((temp, i) => {
    image.data.set([...heatColor(temp), 255], i * 4);
    if (temp > data[hot]) hot = i;
    sum += temp;
  });
  smallCtx.putImageData(image, 0, 0);
  canvas.height = Math.round((canvas.width * height) / width);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(small, 0, 0, canvas.width, canvas.height);

  // Khoanh điểm nóng nhất
  const x = ((hot % width) + 0.5) * (canvas.width / width);
  const y = (Math.floor(hot / width) + 0.5) * (canvas.height / height);
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(x, y, 18, 0, Math.PI * 2);
  ctx.stroke();

  $('maxTemp').textContent = `Cao nhất ${fmt(data[hot])}°C`;
  $('maxTemp').style.color = data[hot] >= thresholds.critical ? COLORS.critical
    : data[hot] >= thresholds.warning ? COLORS.warning : '';
  $('thermalInfo').textContent = `Trung bình ${fmt(sum / data.length)}°C · Ngưỡng cảnh báo `
    + `${thresholds.warning}°C · Nguy hiểm ${thresholds.critical}°C`;
}

// ===== 3. THÔNG SỐ DRONE =====
function drawStats(d) {
  $('battery').textContent = `${fmt(d.battery)}%`;
  $('batteryBar').style.width = `${d.battery}%`;
  $('batteryBar').classList.toggle('low', d.battery < 25);
  $('flightTime').textContent = `${fmt(d.flightTimeLeft)} phút`;
  $('altitude').textContent = `${fmt(d.altitude)} m`;
  $('speed').textContent = `${fmt(d.speed)} m/s`;
  $('position').textContent = coord(d.position);
  $('home').textContent = coord(d.home);
}

// ===== 4. CẢNH BÁO =====
let knownAlerts = null;   // null = lần tải đầu tiên, chưa phát âm báo
let bannerTimer = null;
let audio = null;

$('soundBtn').addEventListener('click', () => {
  // Trình duyệt chỉ cho phát âm thanh sau khi người dùng bấm nút
  if (audio) { audio.close(); audio = null; } else { audio = new AudioContext(); beep(); }
  $('soundBtn').textContent = audio ? '🔊 Tắt âm báo' : '🔇 Bật âm báo';
  $('soundBtn').setAttribute('aria-pressed', String(Boolean(audio)));
});

function beep() {
  if (!audio) return;
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.frequency.value = 880;
  gain.gain.value = 0.15;
  osc.connect(gain).connect(audio.destination);
  osc.start();
  osc.stop(audio.currentTime + 0.4);
}

function drawAlerts(alerts) {
  $('alertCount').textContent = alerts.length;
  const items = alerts.map((a) => {
    const li = document.createElement('li');
    li.className = a.level;
    const title = document.createElement('strong');
    title.textContent = `${LEVELS[a.level]}: ${fmt(a.temp)}°C`;
    const time = document.createElement('small');
    time.textContent = new Date(a.time).toLocaleString('vi-VN');
    const place = document.createElement('small');
    place.textContent = `Tọa độ: ${coord(a.position)}`;
    li.append(title, time, place);
    return li;
  });
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'Chưa có cảnh báo';
    items.push(li);
  }
  $('alerts').replaceChildren(...items);

  // Hiện banner và phát âm báo cho cảnh báo mới
  const fresh = knownAlerts ? alerts.filter((a) => !knownAlerts.has(a.id)) : [];
  knownAlerts = new Set(alerts.map((a) => a.id));
  if (fresh.length) {
    const a = fresh.find((x) => x.level === 'critical') || fresh[0];
    $('banner').textContent = `${LEVELS[a.level]}: phát hiện ${fmt(a.temp)}°C tại ${coord(a.position)}`;
    $('banner').className = a.level;
    $('banner').hidden = false;
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => { $('banner').hidden = true; }, 10000);
    beep();
  }
}

// ===== 5. CẬP NHẬT TỰ ĐỘNG =====
function setConnection(text, type) {
  $('connection').textContent = text;
  $('connection').className = `badge ${type}`;
}

async function poll() {
  try {
    const res = await fetch(`${CONFIG.API_BASE}/api/state`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    latest = await res.json();
    const source = latest.mode === 'simulation' ? 'DỮ LIỆU MÔ PHỎNG' : 'Dữ liệu drone thật';
    if (!latest.drone) {
      setConnection('Chờ drone', '');
      $('subtitle').textContent = `${source} · Chưa nhận được dữ liệu`;
    } else {
      // Quá 10 giây không có gói mới: số liệu trên màn hình đã cũ
      const stale = latest.ageMs > 10000;
      setConnection(stale ? 'Mất tín hiệu drone' : 'Trực tuyến', stale ? 'error' : 'ok');
      $('subtitle').textContent = `${source} · ${latest.drone.id} · ${latest.drone.status}`;
      drawStats(latest.drone);
    }
    drawHeatmap(latest.thermal, latest.thresholds);
    drawAlerts(latest.alerts);
    drawMap();
  } catch (err) {
    console.error(err);
    setConnection('Mất kết nối máy chủ', 'error');
  } finally {
    setTimeout(poll, CONFIG.POLL_MS);   // Chờ xong mới gọi tiếp, tránh dồn yêu cầu
  }
}

async function start() {
  if (useGoogle) {
    try { await loadGoogle(); } catch (err) { console.warn(err.message); useGoogle = false; }
  }
  poll();
}
start();
