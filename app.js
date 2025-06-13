const baseLoadInput = document.getElementById("baseLoad");
const solarCapInput = document.getElementById("solarCap");
const windCapInput = document.getElementById("windCap");
const batteryCapInput = document.getElementById("batteryCap");
const modeSelect = document.getElementById("mode");
const pauseBtn = document.getElementById("pause");
const spikeBtn = document.getElementById("spike");
const resetBtn = document.getElementById("reset");
const metricsEl = document.getElementById("metrics");

const chartCanvas = document.getElementById("chart");
const chartCtx = chartCanvas.getContext("2d");
const socCanvas = document.getElementById("soc");
const socCtx = socCanvas.getContext("2d");

let running = true;
let hour = 0;
let battery = 140;
let demandSpike = 0;

let history = [];
let unmetTotal = 0;
let curtailTotal = 0;
let emissionsProxy = 0;
let costProxy = 0;

function updateLabels() {
  document.getElementById("baseLoadValue").textContent = `${baseLoadInput.value} MW`;
  document.getElementById("solarCapValue").textContent = `${solarCapInput.value} MW`;
  document.getElementById("windCapValue").textContent = `${windCapInput.value} MW`;
  document.getElementById("batteryCapValue").textContent = `${batteryCapInput.value} MWh`;
}

function resize(canvas, ctx) {
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.floor(rect.width * dpr);
  canvas.height = Math.floor(rect.height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function resetState() {
  hour = 0;
  battery = Number(batteryCapInput.value) * 0.52;
  history = [];
  unmetTotal = 0;
  curtailTotal = 0;
  emissionsProxy = 0;
  costProxy = 0;
  demandSpike = 0;
}

function solarOutput(h) {
  const cap = Number(solarCapInput.value);
  const daylight = Math.max(0, Math.sin(((h - 6) / 12) * Math.PI));
  const cloud = 0.75 + Math.sin(h * 0.62 + 1.4) * 0.17 + Math.cos(h * 0.31) * 0.08;
  return Math.max(0, cap * daylight * Math.max(0.2, cloud));
}

function windOutput(h) {
  const cap = Number(windCapInput.value);
  const gust = 0.55 + Math.sin(h * 0.45 + 0.7) * 0.23 + Math.cos(h * 0.18 + 2.1) * 0.19;
  return cap * Math.max(0.08, Math.min(1, gust));
}

function demand(h) {
  const base = Number(baseLoadInput.value);
  const morning = Math.exp(-((h - 8) ** 2) / 11) * 0.35;
  const evening = Math.exp(-((h - 19) ** 2) / 13) * 0.56;
  const randomPulse = 0.06 * Math.sin(h * 0.9 + 3) + 0.04 * Math.cos(h * 1.7 + 0.5);
  return base * (0.72 + morning + evening + randomPulse) + demandSpike;
}

function reserveTarget(h, cap) {
  const nightRisk = h >= 17 || h <= 6 ? 0.62 : 0.28;
  return cap * nightRisk;
}

function dispatch(row) {
  const cap = Number(batteryCapInput.value);
  const maxChargeRate = cap * 0.23;
  const maxDischargeRate = cap * 0.27;

  let net = row.renewables - row.load;
  let charge = 0;
  let discharge = 0;
  let gas = 0;
  let unmet = 0;
  let curtail = 0;

  if (modeSelect.value === "greedy") {
    if (net >= 0) {
      charge = Math.min(net, maxChargeRate, cap - battery);
      battery += charge;
      curtail = Math.max(0, net - charge);
    } else {
      const needed = -net;
      discharge = Math.min(needed, maxDischargeRate, battery);
      battery -= discharge;
      const remaining = needed - discharge;
      gas = Math.min(remaining, Number(baseLoadInput.value) * 0.52);
      unmet = Math.max(0, remaining - gas);
    }
  } else {
    const reserve = reserveTarget(hour, cap);
    if (net >= 0) {
      const desired = Math.max(0, reserve - battery);
      charge = Math.min(net, maxChargeRate, cap - battery, desired + maxChargeRate * 0.6);
      battery += charge;
      curtail = Math.max(0, net - charge);
    } else {
      const needed = -net;
      const safeDischarge = Math.max(0, battery - reserve * 0.45);
      discharge = Math.min(needed, maxDischargeRate, safeDischarge);
      battery -= discharge;
      const remaining = needed - discharge;
      gas = Math.min(remaining, Number(baseLoadInput.value) * 0.7);
      unmet = Math.max(0, remaining - gas);
    }
  }

  emissionsProxy += gas * 0.65;
  costProxy += gas * 70 + unmet * 900 + curtail * 18;
  unmetTotal += unmet;
  curtailTotal += curtail;

  return { charge, discharge, gas, unmet, curtail };
}

function tick(dt) {
  hour += dt * 2.4;
  if (hour >= 24) hour -= 24;

  demandSpike *= 0.965;

  const load = demand(hour);
  const solar = solarOutput(hour);
  const wind = windOutput(hour);
  const renewables = solar + wind;

  const dispatchResult = dispatch({ load, renewables });

  history.push({
    h: hour,
    load,
    solar,
    wind,
    renewables,
    battery,
    ...dispatchResult
  });

  if (history.length > 360) history.shift();
}

function drawMainChart() {
  resize(chartCanvas, chartCtx);
  const w = chartCanvas.clientWidth;
  const h = chartCanvas.clientHeight;
  const pad = { t: 24, r: 20, b: 30, l: 56 };

  chartCtx.fillStyle = "#08111a";
  chartCtx.fillRect(0, 0, w, h);

  if (!history.length) return;

  const maxY = Math.max(120, ...history.map((x) => Math.max(x.load, x.renewables + x.gas)));
  const minY = 0;
  const rangeY = maxY - minY;

  function xPos(i) {
    return pad.l + (i / Math.max(1, history.length - 1)) * (w - pad.l - pad.r);
  }

  function yPos(v) {
    return h - pad.b - ((v - minY) / rangeY) * (h - pad.t - pad.b);
  }

  chartCtx.strokeStyle = "#1f3752";
  for (let i = 0; i <= 5; i += 1) {
    const y = pad.t + (i / 5) * (h - pad.t - pad.b);
    chartCtx.beginPath();
    chartCtx.moveTo(pad.l, y);
    chartCtx.lineTo(w - pad.r, y);
    chartCtx.stroke();
  }

  const lines = [
    ["load", "#ff8f70", 2.2],
    ["solar", "#f3d77b", 1.7],
    ["wind", "#74d3ff", 1.7],
    ["renewables", "#7ff0c4", 1.9],
    ["gas", "#c4a5ff", 1.4]
  ];

  lines.forEach(([key, color, width]) => {
    chartCtx.beginPath();
    history.forEach((row, i) => {
      const x = xPos(i);
      const y = yPos(row[key]);
      if (i === 0) chartCtx.moveTo(x, y);
      else chartCtx.lineTo(x, y);
    });
    chartCtx.strokeStyle = color;
    chartCtx.lineWidth = width;
    chartCtx.stroke();
  });

  chartCtx.fillStyle = "#d4e3f7";
  chartCtx.font = "12px Space Grotesk, sans-serif";
  chartCtx.fillText(`Now ${hour.toFixed(2)}h`, w - 90, 18);
  chartCtx.fillText("MW", 10, 18);
}

function drawSocChart() {
  resize(socCanvas, socCtx);
  const w = socCanvas.clientWidth;
  const h = socCanvas.clientHeight;
  const pad = { t: 18, r: 20, b: 24, l: 56 };

  socCtx.fillStyle = "#09121c";
  socCtx.fillRect(0, 0, w, h);

  if (!history.length) return;

  const cap = Number(batteryCapInput.value);

  function xPos(i) {
    return pad.l + (i / Math.max(1, history.length - 1)) * (w - pad.l - pad.r);
  }

  function yPos(v) {
    return h - pad.b - (v / cap) * (h - pad.t - pad.b);
  }

  socCtx.strokeStyle = "#203751";
  for (let i = 0; i <= 4; i += 1) {
    const y = pad.t + (i / 4) * (h - pad.t - pad.b);
    socCtx.beginPath();
    socCtx.moveTo(pad.l, y);
    socCtx.lineTo(w - pad.r, y);
    socCtx.stroke();
  }

  socCtx.beginPath();
  history.forEach((row, i) => {
    const x = xPos(i);
    const y = yPos(row.battery);
    if (i === 0) socCtx.moveTo(x, y);
    else socCtx.lineTo(x, y);
  });
  socCtx.strokeStyle = "#7ff0c4";
  socCtx.lineWidth = 2;
  socCtx.stroke();

  socCtx.fillStyle = "#d4e3f7";
  socCtx.font = "12px Space Grotesk, sans-serif";
  socCtx.fillText(`Battery SoC (${cap} MWh cap)`, 10, 14);
}

function updateMetrics() {
  const latest = history[history.length - 1];
  if (!latest) return;

  const renewableShare = (latest.renewables / Math.max(1, latest.load)) * 100;
  metricsEl.innerHTML = [
    `<strong>Load:</strong> ${latest.load.toFixed(1)} MW | <strong>Renewables:</strong> ${latest.renewables.toFixed(1)} MW`,
    `<strong>Battery:</strong> ${latest.battery.toFixed(1)} MWh`,
    `<strong>Instant RE Share:</strong> ${renewableShare.toFixed(1)}%`,
    `<strong>Unmet Energy (day):</strong> ${unmetTotal.toFixed(1)} MWh`,
    `<strong>Curtailment (day):</strong> ${curtailTotal.toFixed(1)} MWh`,
    `<strong>Cost Proxy:</strong> $${costProxy.toFixed(0)} | <strong>Emission Proxy:</strong> ${emissionsProxy.toFixed(1)}`
  ].join("<br>");
}

let last = performance.now();
function frame(ts) {
  const dt = Math.min(0.05, (ts - last) / 1000);
  last = ts;

  if (running) tick(dt);

  drawMainChart();
  drawSocChart();
  updateMetrics();

  requestAnimationFrame(frame);
}

[baseLoadInput, solarCapInput, windCapInput, batteryCapInput].forEach((el) => {
  el.addEventListener("input", updateLabels);
});

batteryCapInput.addEventListener("change", () => {
  battery = Math.min(battery, Number(batteryCapInput.value));
});

pauseBtn.addEventListener("click", () => {
  running = !running;
  pauseBtn.textContent = running ? "Pause" : "Resume";
});

spikeBtn.addEventListener("click", () => {
  demandSpike += Number(baseLoadInput.value) * 0.35;
});

resetBtn.addEventListener("click", resetState);
window.addEventListener("resize", () => {
  drawMainChart();
  drawSocChart();
});

updateLabels();
resetState();
requestAnimationFrame((ts) => {
  last = ts;
  requestAnimationFrame(frame);
});
