const socket = io();

const setupSection = document.getElementById("setup");
const lobbySection = document.getElementById("lobby");
const gameSection = document.getElementById("game");

const createNameInput = document.getElementById("createName");
const joinNameInput = document.getElementById("joinName");
const joinCodeInput = document.getElementById("joinCode");
const roundCountSelect = document.getElementById("roundCount");

const createBtn = document.getElementById("createBtn");
const joinBtn = document.getElementById("joinBtn");
const startBtn = document.getElementById("startBtn");
const copyCodeBtn = document.getElementById("copyCodeBtn");

const roomCodeLabel = document.getElementById("roomCodeLabel");
const hostHint = document.getElementById("hostHint");
const playersList = document.getElementById("playersList");

const roundLabel = document.getElementById("roundLabel");
const timerLabel = document.getElementById("timer");
const hintLabel = document.getElementById("hintLabel");
const streetViewFrame = document.getElementById("streetViewFrame");
const guessBtn = document.getElementById("guessBtn");
const nextRoundBtn = document.getElementById("nextRoundBtn");
const restartBtn = document.getElementById("restartBtn");
const resultsList = document.getElementById("resultsList");
const messageEl = document.getElementById("message");

let map;
let selectedMarker;
let revealMarker;
let missLine;
let selectedGuess = null;
let mySocketId = null;
let roomCode = null;
let isHost = false;
let currentRoomState = null;
let roundTimer = null;

function resizeMapSoon() {
  if (!map) {
    return;
  }

  requestAnimationFrame(() => map.invalidateSize());
  setTimeout(() => map.invalidateSize(), 120);
  setTimeout(() => map.invalidateSize(), 300);
}

function setStreetView(streetView, mapillaryImageId, panoramaProvider) {
  if (mapillaryImageId && /^\d+$/.test(String(mapillaryImageId))) {
    streetViewFrame.src = `https://www.mapillary.com/embed?image_key=${mapillaryImageId}`;
    return;
  }

  if (!streetView || typeof streetView.lat !== "number" || typeof streetView.lng !== "number") {
    streetViewFrame.src = "about:blank";
    return;
  }

  const heading = Number.isFinite(streetView.heading) ? streetView.heading : 0;
  const pitch = Number.isFinite(streetView.pitch) ? streetView.pitch : 0;

  if (panoramaProvider === "yandex") {
    const url =
      "https://yandex.ru/maps/?" +
      `panorama[point]=${streetView.lng},${streetView.lat}` +
      `&panorama[direction]=${heading},${pitch}` +
      "&panorama[full]=true" +
      "&l=stv" +
      "&output=embed";
    streetViewFrame.src = url;
    return;
  }

  const url =
    "https://www.google.com/maps?q=&layer=c" +
    `&cbll=${streetView.lat},${streetView.lng}` +
    `&cbp=12,${heading},0,${pitch},0` +
    "&z=1&output=svembed";
  streetViewFrame.src = url;
}

function normalizeLngDelta(fromLng, toLng) {
  let adjusted = toLng;
  while (adjusted - fromLng > 180) {
    adjusted -= 360;
  }
  while (adjusted - fromLng < -180) {
    adjusted += 360;
  }
  return adjusted;
}

function getShortestLinePoints(guess, actual) {
  const guessPoint = [guess.lat, guess.lng];
  const adjustedActualLng = normalizeLngDelta(guess.lng, actual.lng);
  const actualPoint = [actual.lat, adjustedActualLng];
  return { guessPoint, actualPoint };
}

function ensureMap() {
  if (map) {
    return;
  }

  map = L.map("guessMap", {
    worldCopyJump: true,
    zoomControl: true,
  }).setView([20, 0], 2);

  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap",
  }).addTo(map);

  map.on("click", (event) => {
    selectedGuess = {
      lat: Number(event.latlng.lat.toFixed(6)),
      lng: Number(event.latlng.lng.toFixed(6)),
    };

    if (selectedMarker) {
      selectedMarker.remove();
    }

    selectedMarker = L.marker([selectedGuess.lat, selectedGuess.lng]).addTo(map);
    guessBtn.disabled = false;
  });
}

function showMessage(text) {
  messageEl.textContent = text;
  messageEl.classList.remove("hidden");
  setTimeout(() => {
    messageEl.classList.add("hidden");
  }, 3000);
}

function resetGuessState() {
  selectedGuess = null;
  guessBtn.disabled = true;
  if (selectedMarker) {
    selectedMarker.remove();
    selectedMarker = null;
  }
  if (revealMarker) {
    revealMarker.remove();
    revealMarker = null;
  }
  if (missLine) {
    missLine.remove();
    missLine = null;
  }
}

function renderPlayers(players) {
  playersList.innerHTML = "";
  players
    .slice()
    .sort((a, b) => b.score - a.score)
    .forEach((player) => {
      const li = document.createElement("li");
      const role = player.socketId === currentRoomState.hostId ? " (host)" : "";
      const guessed = currentRoomState.status === "in_round" && player.hasGuessed ? " • guess" : "";
      li.innerHTML = `<span>${player.name}${role}${player.connected ? "" : " (offline)"}</span><span>${player.score}${guessed}</span>`;
      playersList.appendChild(li);
    });
}

function renderRoomState(state) {
  currentRoomState = state;
  isHost = mySocketId === state.hostId;

  roomCodeLabel.textContent = state.roomCode;
  renderPlayers(state.players);

  const canStart = isHost && state.status === "lobby" && state.players.length >= 1;
  startBtn.disabled = !canStart;

  hostHint.textContent = isHost
    ? "Вы хост: можете запускать игру и следующий раунд."
    : "Ожидайте запуска игры от хоста.";

  if (state.status === "lobby") {
    setupSection.classList.add("hidden");
    lobbySection.classList.remove("hidden");
    gameSection.classList.add("hidden");
    nextRoundBtn.classList.add("hidden");
    restartBtn.classList.add("hidden");
    return;
  }

  if (state.status === "in_round" || state.status === "between_rounds" || state.status === "game_over") {
    setupSection.classList.add("hidden");
    lobbySection.classList.remove("hidden");
    gameSection.classList.remove("hidden");
    resizeMapSoon();
  }

  if (state.status === "between_rounds") {
    nextRoundBtn.classList.toggle("hidden", !isHost);
  } else {
    nextRoundBtn.classList.add("hidden");
  }

  if (state.status === "game_over") {
    restartBtn.classList.toggle("hidden", !isHost);
  } else {
    restartBtn.classList.add("hidden");
  }
}

function startTimer(ms) {
  clearInterval(roundTimer);
  let left = Math.ceil(ms / 1000);
  timerLabel.textContent = String(left);

  roundTimer = setInterval(() => {
    left -= 1;
    timerLabel.textContent = String(Math.max(0, left));
    if (left <= 0) {
      clearInterval(roundTimer);
    }
  }, 1000);
}

createBtn.addEventListener("click", () => {
  const name = createNameInput.value.trim();
  const maxRounds = Number(roundCountSelect.value);
  socket.emit("create_room", { name, maxRounds });
});

joinBtn.addEventListener("click", () => {
  const name = joinNameInput.value.trim();
  const roomCodeInput = joinCodeInput.value.trim().toUpperCase();
  socket.emit("join_room", { name, roomCode: roomCodeInput });
});

startBtn.addEventListener("click", () => {
  if (!roomCode) {
    return;
  }
  socket.emit("start_game", { roomCode });
});

guessBtn.addEventListener("click", () => {
  if (!roomCode || !selectedGuess) {
    return;
  }
  socket.emit("submit_guess", {
    roomCode,
    lat: selectedGuess.lat,
    lng: selectedGuess.lng,
  });
  guessBtn.disabled = true;
});

nextRoundBtn.addEventListener("click", () => {
  if (!roomCode) {
    return;
  }
  socket.emit("next_round", { roomCode });
});

restartBtn.addEventListener("click", () => {
  if (!roomCode) {
    return;
  }
  resultsList.innerHTML = "";
  socket.emit("restart_game", { roomCode });
});

copyCodeBtn.addEventListener("click", async () => {
  if (!roomCode) {
    return;
  }

  try {
    await navigator.clipboard.writeText(roomCode);
    showMessage("Код комнаты скопирован");
  } catch {
    showMessage("Не удалось скопировать код");
  }
});

socket.on("room_joined", ({ socketId, roomCode: joinedCode, asHost }) => {
  mySocketId = socketId;
  roomCode = joinedCode;
  isHost = asHost;
  showMessage(`Подключено к комнате ${roomCode}`);
});

socket.on("room_state", (state) => {
  renderRoomState(state);
});

socket.on("round_started", ({ round, maxRounds, streetView, hint, roundTimeMs, mapillaryImageId, panoramaProvider }) => {
  ensureMap();
  resetGuessState();

  roundLabel.textContent = `Раунд ${round} / ${maxRounds}`;
  hintLabel.textContent = `Подсказка: ${hint}`;
  setStreetView(streetView, mapillaryImageId, panoramaProvider);
  resultsList.innerHTML = "";

  nextRoundBtn.classList.add("hidden");
  restartBtn.classList.add("hidden");

  resizeMapSoon();
  map.setView([20, 0], 2);

  startTimer(roundTimeMs);
});

socket.on("round_results", ({ actual, results }) => {
  clearInterval(roundTimer);
  timerLabel.textContent = "0";

  if (revealMarker) {
    revealMarker.remove();
  }
  revealMarker = L.circleMarker([actual.lat, actual.lng], {
    radius: 9,
    color: "#facc15",
    weight: 3,
    fillColor: "#f59e0b",
    fillOpacity: 0.55,
  })
    .addTo(map)
    .bindPopup(`Точка: ${actual.title}`)
    .openPopup();

  const myRow = results.find((row) => row.socketId === mySocketId);
  if (myRow && myRow.guess) {
    const { guessPoint, actualPoint } = getShortestLinePoints(myRow.guess, actual);

    missLine = L.polyline(
      [guessPoint, actualPoint],
      {
        color: "#fb7185",
        weight: 3,
        opacity: 0.9,
        dashArray: "8 6",
      }
    ).addTo(map);

    const bounds = L.latLngBounds(guessPoint, actualPoint);
    map.fitBounds(bounds.pad(0.4));
  }

  resultsList.innerHTML = "";
  results
    .slice()
    .sort((a, b) => b.points - a.points)
    .forEach((row) => {
      const li = document.createElement("li");
      const distance = row.distanceKm === null ? "без ответа" : `${row.distanceKm} км`;
      li.innerHTML = `<span>${row.name}: +${row.points}</span><span>${distance}</span>`;
      resultsList.appendChild(li);
    });
});

socket.on("game_over", ({ leaderboard }) => {
  resultsList.innerHTML = "";
  leaderboard.forEach((row, index) => {
    const li = document.createElement("li");
    li.innerHTML = `<span>#${index + 1} ${row.name}</span><span>${row.score}</span>`;
    resultsList.appendChild(li);
  });
  showMessage("Игра завершена");
});

socket.on("action_error", (msg) => {
  showMessage(msg);
});
