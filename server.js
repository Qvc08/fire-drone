// server.js – Backend nhận dữ liệu drone, phát hiện điểm nóng và trả dữ liệu cho frontend
const express = require('express');
const crypto = require('crypto');
const path = require('path');

// ===== 1. CẤU HÌNH (đổi bằng biến môi trường) =====
const PORT = process.env.PORT || 3000;
const WARN_TEMP = Number(process.env.WARN_TEMP || 60);   // Ngưỡng cảnh báo (°C)
const CRIT_TEMP = Number(process.env.CRIT_TEMP || 100);  // Ngưỡng nguy hiểm (°C)
const DEVICE_KEY = process.env.DEVICE_KEY || '';         // Khóa bí mật của drone
const SIMULATE = process.env.SIMULATE !== 'false';       // false = chỉ dùng drone thật
const SIM_SPEED = Number(process.env.SIM_SPEED || 1);    // Tốc độ mô phỏng (số nguyên)
const FOV_H = Number(process.env.FOV_H || 55);           // Góc nhìn ngang của cảm biến (độ)
const FOV_V = Number(process.env.FOV_V || 35);           // Góc nhìn dọc của cảm biến (độ)
const MERGE_DISTANCE = 40;   // Hai điểm nóng gần hơn 40 m được coi là một
const MAX_PATH = 1000, MAX_ALERTS = 50, MAX_HOTSPOTS = 200;

// ===== 2. TRẠNG THÁI (lưu trong RAM, mất khi khởi động lại) =====
const emptyState = (mode) => ({
  mode, drone: null, thermal: null, path: [], hotspots: [], alerts: [], receivedAt: 0,
});
let state = emptyState(SIMULATE ? 'simulation' : 'real');
let nextId = 1;

// ===== 3. HÀM TÍNH TỌA ĐỘ =====
const rad = (deg) => (deg * Math.PI) / 180;

// Dịch một tọa độ đi east/north mét
function offset(origin, east, north) {
  return {
    lat: origin.lat + north / 111320,
    lng: origin.lng + east / (111320 * Math.cos(rad(origin.lat))),
  };
}

// Khoảng cách gần đúng giữa hai tọa độ (mét)
function distance(a, b) {
  const north = (a.lat - b.lat) * 111320;
  const east = (a.lng - b.lng) * 111320 * Math.cos(rad(a.lat));
  return Math.hypot(north, east);
}

// Đổi điểm ảnh nhiệt thành độ lệch mặt đất (mét).
// Giả định: camera hướng thẳng xuống, cạnh trên của ảnh trùng hướng mũi drone.
function pixelOffset(col, row, width, height, altitude, heading) {
  const right = ((col + 0.5) / width - 0.5) * 2 * altitude * Math.tan(rad(FOV_H / 2));
  const forward = (0.5 - (row + 0.5) / height) * 2 * altitude * Math.tan(rad(FOV_V / 2));
  const h = rad(heading);
  return {
    east: right * Math.cos(h) + forward * Math.sin(h),
    north: -right * Math.sin(h) + forward * Math.cos(h),
  };
}

// ===== 4. PHÁT HIỆN ĐIỂM NÓNG =====
// Gom các điểm ảnh liền kề vượt ngưỡng thành cụm, trả về điểm nóng nhất mỗi cụm
function findClusters({ width, height, data }) {
  const seen = new Set();
  const peaks = [];
  for (let start = 0; start < data.length; start++) {
    if (seen.has(start) || data[start] < WARN_TEMP) continue;
    let peak = start;
    const stack = [start];
    seen.add(start);
    while (stack.length) {
      const i = stack.pop();
      if (data[i] > data[peak]) peak = i;
      const col = i % width, row = Math.floor(i / width);
      const neighbors = [];
      if (col > 0) neighbors.push(i - 1);
      if (col < width - 1) neighbors.push(i + 1);
      if (row > 0) neighbors.push(i - width);
      if (row < height - 1) neighbors.push(i + width);
      for (const n of neighbors) {
        if (!seen.has(n) && data[n] >= WARN_TEMP) { seen.add(n); stack.push(n); }
      }
    }
    peaks.push({ col: peak % width, row: Math.floor(peak / width), temp: data[peak] });
  }
  return peaks;
}

function detect(drone, thermal, time) {
  for (const p of findClusters(thermal)) {
    const o = pixelOffset(p.col, p.row, thermal.width, thermal.height, drone.altitude, drone.heading);
    const position = offset(drone.position, o.east, o.north);
    const level = p.temp >= CRIT_TEMP ? 'critical' : 'warning';
    let spot = state.hotspots.find((h) => distance(h.position, position) < MERGE_DISTANCE);
    // Chỉ cảnh báo khi có điểm mới hoặc điểm cũ tăng lên mức nguy hiểm
    const shouldAlert = !spot || (spot.level === 'warning' && level === 'critical');

    if (!spot) {
      spot = { id: nextId++, position, temp: p.temp, level, lastSeen: time };
      state.hotspots.push(spot);
      if (state.hotspots.length > MAX_HOTSPOTS) state.hotspots.shift();
    } else {
      if (p.temp > spot.temp) { spot.temp = p.temp; spot.position = position; }
      if (level === 'critical') spot.level = level;
      spot.lastSeen = time;
    }
    if (shouldAlert) {
      state.alerts.unshift({ id: nextId++, level, temp: p.temp, position, time });
      state.alerts.length = Math.min(state.alerts.length, MAX_ALERTS);
    }
  }
}

// ===== 5. KIỂM TRA VÀ XỬ LÝ GÓI DỮ LIỆU (dùng chung cho drone thật và mô phỏng) =====
const inRange = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const validPos = (p) => !!p && inRange(p.lat, -90, 90) && inRange(p.lng, -180, 180);

function validate(d) {
  if (!d || typeof d !== 'object') return 'Body phải là JSON';
  if (!inRange(d.battery, 0, 100)) return 'battery phải từ 0 đến 100';
  if (!inRange(d.flightTimeLeft, 0, 1440)) return 'flightTimeLeft (phút) không hợp lệ';
  if (!inRange(d.altitude, -100, 10000)) return 'altitude (m) không hợp lệ';
  if (!validPos(d.position)) return 'position cần có lat và lng hợp lệ';
  if (d.home != null && !validPos(d.home)) return 'home không hợp lệ';
  if (d.heading != null && !inRange(d.heading, 0, 360)) return 'heading phải từ 0 đến 360';
  if (d.speed != null && !inRange(d.speed, 0, 200)) return 'speed (m/s) không hợp lệ';
  if (d.thermal != null) {
    const t = d.thermal;
    if (!Number.isInteger(t.width) || !Number.isInteger(t.height) || t.width < 1 || t.height < 1
      || t.width * t.height > 20000) return 'Kích thước thermal không hợp lệ';
    if (!Array.isArray(t.data) || t.data.length !== t.width * t.height
      || !t.data.every((v) => inRange(v, -100, 2000))) return 'thermal.data phải có width × height số';
  }
  return null;
}

function ingest(d) {
  const time = new Date().toISOString();
  const previous = state.drone;
  const drone = {
    id: String(d.droneId || 'DRONE-01').slice(0, 40),
    status: String(d.status || 'Đang hoạt động').slice(0, 40),
    battery: d.battery,
    flightTimeLeft: d.flightTimeLeft,
    altitude: d.altitude,
    speed: d.speed ?? 0,
    heading: d.heading ?? 0,
    position: { lat: d.position.lat, lng: d.position.lng },
    // Nếu drone không gửi home, dùng vị trí đầu tiên nhận được
    home: d.home || previous?.home || { lat: d.position.lat, lng: d.position.lng },
  };
  // Cất cánh lại thì bắt đầu đường bay mới
  if (previous && previous.altitude < 2 && drone.altitude >= 2) state.path = [];
  const last = state.path[state.path.length - 1];
  if (!last || distance(last, drone.position) > 2) state.path.push(drone.position);
  if (state.path.length > MAX_PATH) state.path.shift();

  state.drone = drone;
  state.receivedAt = Date.now();
  state.thermal = d.thermal
    ? { width: d.thermal.width, height: d.thermal.height, data: d.thermal.data } : null;
  // Bỏ qua khi drone ở sát mặt đất để tránh báo nhầm
  if (state.thermal && drone.altitude > 5) detect(drone, state.thermal, time);
}

// ===== 6. BỘ MÔ PHỎNG =====
const HOME = { lat: 9.225, lng: 104.96 };  // Tọa độ minh họa, hãy đổi theo khu vực của bạn
const AMBIENT = 30;
// Đám cháy giả: vị trí (m so với home), nhiệt độ ban đầu, tốc độ tăng °C/giây, bán kính
const FIRES = [
  { east: 220, north: 40, temp: 75, rate: 0.12, radius: 9 },
  { east: 480, north: 205, temp: 130, rate: 0.05, radius: 14 },
  { east: 130, north: 350, temp: 68, rate: 0.03, radius: 8 },
];
// Đường bay quét zíc-zắc 600 × 400 m, các làn cách nhau 80 m
const WAYPOINTS = [];
for (let lane = 0; lane <= 5; lane++) {
  const xs = lane % 2 ? [600, 0] : [0, 600];
  xs.forEach((x) => WAYPOINTS.push({ east: x, north: 30 + lane * 80 }));
}
const sim = { east: 0, north: 0, alt: 0, heading: 0, battery: 100, phase: 'fly', wp: 0, clock: 0 };

function moveTo(target, step) {
  const de = target.east - sim.east, dn = target.north - sim.north;
  const dist = Math.hypot(de, dn);
  if (dist > 0.1) sim.heading = ((Math.atan2(de, dn) * 180) / Math.PI + 360) % 360;
  if (dist <= step) { sim.east = target.east; sim.north = target.north; return true; }
  sim.east += (de / dist) * step;
  sim.north += (dn / dist) * step;
  return false;
}

function simStep() {
  sim.clock++;
  let speed = 0, status = 'Đang sạc';
  if (sim.phase === 'charge') {
    sim.battery = Math.min(100, sim.battery + 2);   // Sạc nhanh để demo
    if (sim.battery === 100) { sim.phase = 'fly'; sim.wp = 0; }
  } else {
    sim.battery = Math.max(0, sim.battery - 100 / 1500);   // Đầy pin bay được 25 phút
    if (sim.battery < 25) sim.phase = 'return';
    if (sim.phase === 'fly') {
      status = 'Đang tuần tra';
      if (sim.alt < 100) sim.alt = Math.min(100, sim.alt + 10);
      else {
        speed = 12;
        if (moveTo(WAYPOINTS[sim.wp], speed)) sim.wp = (sim.wp + 1) % WAYPOINTS.length;
      }
    } else {
      status = 'Đang quay về';
      speed = 12;
      if (moveTo({ east: 0, north: 0 }, speed)) {
        speed = 0;
        sim.alt = Math.max(0, sim.alt - 5);
        if (sim.alt === 0) sim.phase = 'charge';
      }
    }
  }

  // Tạo ảnh nhiệt 32 × 24 điểm ảnh
  const width = 32, height = 24, data = [];
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      let temp = AMBIENT + Math.random() * 3;
      const o = pixelOffset(col, row, width, height, sim.alt, sim.heading);
      if (sim.alt > 5) for (const f of FIRES) {
        const d2 = (sim.east + o.east - f.east) ** 2 + (sim.north + o.north - f.north) ** 2;
        const peak = Math.min(250, f.temp + f.rate * sim.clock);
        temp += (peak - AMBIENT) * Math.exp(-d2 / (2 * f.radius ** 2));
      }
      data.push(Math.round(temp * 10) / 10);
    }
  }
  return {
    droneId: 'SIM-01', status, speed, heading: sim.heading, altitude: sim.alt,
    battery: Math.round(sim.battery * 10) / 10,
    flightTimeLeft: Math.round(sim.battery * 0.25 * 10) / 10,
    position: offset(HOME, sim.east, sim.north), home: HOME,
    thermal: { width, height, data },
  };
}

let simTimer = null;
if (SIMULATE) {
  simTimer = setInterval(() => {
    for (let i = 0; i < SIM_SPEED; i++) ingest(simStep());
  }, 1000);
}

// ===== 7. API =====
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use('/api', (req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');  // Cho phép frontend ở GitHub Pages đọc dữ liệu
  res.set('Cache-Control', 'no-store');
  next();
});

app.get('/api/health', (req, res) => res.json({ ok: true }));

// Frontend gọi endpoint này mỗi 2 giây
app.get('/api/state', (req, res) => {
  const { receivedAt, ...data } = state;
  res.json({
    ...data,
    ageMs: receivedAt ? Date.now() - receivedAt : null,
    thresholds: { warning: WARN_TEMP, critical: CRIT_TEMP },
  });
});

// So sánh khóa theo cách chống dò thời gian
function keyMatches(input) {
  const hash = (s) => crypto.createHash('sha256').update(String(s || '')).digest();
  return crypto.timingSafeEqual(hash(input), hash(DEVICE_KEY));
}

// Drone thật gửi dữ liệu vào endpoint này
app.post('/api/telemetry', (req, res) => {
  if (!DEVICE_KEY && process.env.NODE_ENV === 'production') {
    return res.status(503).json({ error: 'Máy chủ chưa cấu hình DEVICE_KEY' });
  }
  if (DEVICE_KEY && !keyMatches(req.get('x-device-key'))) {
    return res.status(401).json({ error: 'Sai x-device-key' });
  }
  const error = validate(req.body);
  if (error) return res.status(400).json({ error });

  // Có dữ liệu thật: dừng mô phỏng và xóa toàn bộ dữ liệu giả
  if (state.mode === 'simulation') {
    clearInterval(simTimer);
    state = emptyState('real');
  }
  ingest(req.body);
  res.status(201).json({ ok: true });
});

// Phục vụ luôn giao diện web trong thư mục docs
app.use(express.static(path.join(__dirname, 'docs')));

app.listen(PORT, () => console.log(`Máy chủ chạy tại http://localhost:${PORT}`));
