const fs = require("fs");
const path = require("path");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 3000;
const MAPILLARY_TOKEN = process.env.MAPILLARY_TOKEN || "";
const PANORAMA_PROVIDER = (process.env.PANORAMA_PROVIDER || "google").toLowerCase();
const MAPILLARY_SEARCH_RADIUS_M = 1000;
const ROUND_TIME_MS = 45_000;
const DEFAULT_ROUNDS = 5;
const MAX_CODE_ATTEMPTS = 30;

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, "..", "public")));

const locationsPath = path.join(__dirname, "..", "data", "locations.json");
const locations = JSON.parse(fs.readFileSync(locationsPath, "utf8"));

if (!Array.isArray(locations) || locations.length < 5) {
  throw new Error("Need at least 5 locations in data/locations.json");
}

async function findMapillaryImageId(lat, lng) {
  if (!MAPILLARY_TOKEN) return null;
  try {
    const url =
      `https://graph.mapillary.com/images?fields=id` +
      `&closeto=${lng},${lat}` +
      `&radius=${MAPILLARY_SEARCH_RADIUS_M}` +
      `&limit=1`;
    const res = await fetch(url, {
      headers: { Authorization: `OAuth ${MAPILLARY_TOKEN}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.data?.[0]?.id ?? null;
  } catch {
    return null;
  }
}

const rooms = new Map();

function pickRandomLocation(usedIndexes) {
  const available = locations
    .map((_, index) => index)
    .filter((index) => !usedIndexes.has(index));

  const source = available.length > 0 ? available : locations.map((_, index) => index);
  const selected = source[Math.floor(Math.random() * source.length)];
  return { index: selected, location: locations[selected] };
}

function makeRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 5; i += 1) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function createUniqueRoomCode() {
  for (let i = 0; i < MAX_CODE_ATTEMPTS; i += 1) {
    const candidate = makeRoomCode();
    if (!rooms.has(candidate)) {
      return candidate;
    }
  }
  throw new Error("Could not generate unique room code");
}

function roomPublicState(room) {
  return {
    roomCode: room.code,
    hostId: room.hostSocketId,
    status: room.status,
    round: room.round,
    maxRounds: room.maxRounds,
    players: Array.from(room.players.values()).map((player) => ({
      socketId: player.socketId,
      name: player.name,
      score: player.score,
      connected: player.connected,
      hasGuessed: room.currentGuesses.has(player.socketId),
    })),
  };
}

function emitRoomState(room) {
  io.to(room.code).emit("room_state", roomPublicState(room));
}

function clearRoundTimer(room) {
  if (room.roundTimer) {
    clearTimeout(room.roundTimer);
    room.roundTimer = null;
  }
}

function scoreByDistance(distanceKm) {
  const raw = 5000 * Math.exp(-distanceKm / 1200);
  return Math.max(0, Math.round(raw));
}

function haversineKm(a, b) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const earthKm = 6371;
  const latDiff = toRad(b.lat - a.lat);
  const lngDiff = toRad(b.lng - a.lng);
  const h =
    Math.sin(latDiff / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(lngDiff / 2) ** 2;
  return 2 * earthKm * Math.asin(Math.sqrt(h));
}

function activePlayers(room) {
  return Array.from(room.players.values()).filter((player) => player.connected);
}

async function startRound(room) {
  clearRoundTimer(room);

  const { index, location } = pickRandomLocation(room.usedLocationIndexes);
  room.usedLocationIndexes.add(index);
  room.currentLocation = location;
  room.currentGuesses = new Map();
  room.status = "in_round";

  const streetViewPoint = location.streetView || location.coordinates;
  const heading = Number.isFinite(streetViewPoint.heading)
    ? streetViewPoint.heading
    : Math.floor(Math.random() * 360);
  const pitch = Number.isFinite(streetViewPoint.pitch) ? streetViewPoint.pitch : 0;

  const mapillaryImageId = await findMapillaryImageId(streetViewPoint.lat, streetViewPoint.lng);

  io.to(room.code).emit("round_started", {
    round: room.round,
    maxRounds: room.maxRounds,
    streetView: {
      lat: streetViewPoint.lat,
      lng: streetViewPoint.lng,
      heading,
      pitch,
    },
    mapillaryImageId,
    panoramaProvider: PANORAMA_PROVIDER,
    hint: location.hint,
    roundTimeMs: ROUND_TIME_MS,
  });

  emitRoomState(room);

  room.roundTimer = setTimeout(() => {
    finishRound(room);
  }, ROUND_TIME_MS);
}

function finishRound(room) {
  if (room.status !== "in_round" || !room.currentLocation) {
    return;
  }

  clearRoundTimer(room);
  room.status = "between_rounds";

  const target = room.currentLocation.coordinates;
  const results = [];

  room.players.forEach((player) => {
    const guess = room.currentGuesses.get(player.socketId);
    if (!guess) {
      results.push({
        socketId: player.socketId,
        name: player.name,
        points: 0,
        distanceKm: null,
        guess: null,
      });
      return;
    }

    const distanceKm = haversineKm(guess, target);
    const points = scoreByDistance(distanceKm);
    player.score += points;

    results.push({
      socketId: player.socketId,
      name: player.name,
      points,
      distanceKm: Number(distanceKm.toFixed(1)),
      guess,
    });
  });

  io.to(room.code).emit("round_results", {
    round: room.round,
    maxRounds: room.maxRounds,
    actual: {
      lat: target.lat,
      lng: target.lng,
      title: room.currentLocation.title,
    },
    results,
  });

  emitRoomState(room);

  const isFinalRound = room.round >= room.maxRounds;
  if (isFinalRound) {
    room.status = "game_over";
    io.to(room.code).emit("game_over", {
      leaderboard: Array.from(room.players.values())
        .map((p) => ({ name: p.name, score: p.score, socketId: p.socketId }))
        .sort((a, b) => b.score - a.score),
    });
    emitRoomState(room);
    return;
  }

  room.round += 1;
}

function createRoom(socket, playerName, maxRounds) {
  const code = createUniqueRoomCode();
  const trimmedName = playerName.trim();

  const players = new Map();
  players.set(socket.id, {
    socketId: socket.id,
    name: trimmedName,
    score: 0,
    connected: true,
  });

  const room = {
    code,
    hostSocketId: socket.id,
    maxRounds,
    round: 1,
    status: "lobby",
    players,
    currentLocation: null,
    currentGuesses: new Map(),
    roundTimer: null,
    usedLocationIndexes: new Set(),
  };

  rooms.set(code, room);
  socket.join(code);

  socket.emit("room_joined", {
    socketId: socket.id,
    roomCode: code,
    asHost: true,
  });

  emitRoomState(room);
}

function joinRoom(socket, roomCode, playerName) {
  const room = rooms.get(roomCode);
  if (!room) {
    socket.emit("action_error", "Room not found");
    return;
  }

  if (room.status !== "lobby") {
    socket.emit("action_error", "Game already started in this room");
    return;
  }

  const trimmedName = playerName.trim();
  const duplicateName = Array.from(room.players.values()).some(
    (p) => p.name.toLowerCase() === trimmedName.toLowerCase()
  );

  if (duplicateName) {
    socket.emit("action_error", "Name already taken in this room");
    return;
  }

  room.players.set(socket.id, {
    socketId: socket.id,
    name: trimmedName,
    score: 0,
    connected: true,
  });

  socket.join(roomCode);
  socket.emit("room_joined", {
    socketId: socket.id,
    roomCode,
    asHost: socket.id === room.hostSocketId,
  });

  emitRoomState(room);
}

function tryCleanupRoom(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) {
    return;
  }

  const hasConnectedPlayers = Array.from(room.players.values()).some((p) => p.connected);
  if (!hasConnectedPlayers) {
    clearRoundTimer(room);
    rooms.delete(roomCode);
  }
}

io.on("connection", (socket) => {
  socket.on("create_room", ({ name, maxRounds }) => {
    if (typeof name !== "string" || name.trim().length < 2) {
      socket.emit("action_error", "Enter a name of at least 2 characters");
      return;
    }

    const normalizedRounds = Number.isInteger(maxRounds)
      ? Math.min(Math.max(maxRounds, 3), 10)
      : DEFAULT_ROUNDS;

    createRoom(socket, name, normalizedRounds);
  });

  socket.on("join_room", ({ roomCode, name }) => {
    if (typeof name !== "string" || name.trim().length < 2) {
      socket.emit("action_error", "Enter a name of at least 2 characters");
      return;
    }

    if (typeof roomCode !== "string" || roomCode.trim().length !== 5) {
      socket.emit("action_error", "Enter a valid 5-character room code");
      return;
    }

    joinRoom(socket, roomCode.trim().toUpperCase(), name);
  });

  socket.on("start_game", ({ roomCode }) => {
    const room = rooms.get(roomCode);
    if (!room) {
      socket.emit("action_error", "Room not found");
      return;
    }

    if (room.hostSocketId !== socket.id) {
      socket.emit("action_error", "Only host can start the game");
      return;
    }

    if (room.status !== "lobby") {
      socket.emit("action_error", "Game is already running");
      return;
    }

    startRound(room).catch(console.error);
  });

  socket.on("submit_guess", ({ roomCode, lat, lng }) => {
    const room = rooms.get(roomCode);
    if (!room || room.status !== "in_round") {
      return;
    }

    if (typeof lat !== "number" || typeof lng !== "number") {
      socket.emit("action_error", "Invalid guess coordinates");
      return;
    }

    room.currentGuesses.set(socket.id, { lat, lng });
    emitRoomState(room);

    const needed = activePlayers(room).length;
    if (room.currentGuesses.size >= needed) {
      finishRound(room);
    }
  });

  socket.on("next_round", ({ roomCode }) => {
    const room = rooms.get(roomCode);
    if (!room) {
      return;
    }

    if (socket.id !== room.hostSocketId) {
      socket.emit("action_error", "Only host can start the next round");
      return;
    }

    if (room.status !== "between_rounds") {
      return;
    }

    startRound(room).catch(console.error);
  });

  socket.on("restart_game", ({ roomCode }) => {
    const room = rooms.get(roomCode);
    if (!room) {
      return;
    }

    if (socket.id !== room.hostSocketId) {
      socket.emit("action_error", "Only host can restart the game");
      return;
    }

    room.players.forEach((player) => {
      player.score = 0;
    });
    room.status = "lobby";
    room.round = 1;
    room.currentLocation = null;
    room.currentGuesses = new Map();
    room.usedLocationIndexes.clear();
    clearRoundTimer(room);

    emitRoomState(room);
  });

  socket.on("disconnect", () => {
    rooms.forEach((room) => {
      if (!room.players.has(socket.id)) {
        return;
      }

      room.players.get(socket.id).connected = false;

      if (room.hostSocketId === socket.id) {
        const replacement = activePlayers(room)[0];
        if (replacement) {
          room.hostSocketId = replacement.socketId;
        }
      }

      if (room.status === "in_round") {
        const needed = activePlayers(room).length;
        if (room.currentGuesses.size >= needed) {
          finishRound(room);
        }
      }

      emitRoomState(room);
      tryCleanupRoom(room.code);
    });
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`GeoLAN server running on http://0.0.0.0:${PORT}`);
});
