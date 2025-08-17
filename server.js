// server.js
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const multer = require("multer");
const path = require("path");
const cors = require("cors");
const fs = require("fs");

const app = express();
app.use(cors());
app.use(express.json());

// dossier uploads
const UPLOAD_DIR = path.join(__dirname, "uploads");
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR);

// storage multer
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const unique = Date.now() + "-" + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname) || ".mp4";
    cb(null, `${unique}${ext}`);
  }
});

// filtre simple : n'accepter que les vidéos (mime)
function fileFilter(req, file, cb) {
  if (file.mimetype && file.mimetype.startsWith("video/")) cb(null, true);
  else cb(new Error("Seuls les fichiers vidéo sont acceptés"), false);
}

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 200 * 1024 * 1024 } // 200MB max (ajuste si besoin)
});

// servir statique
app.use("/uploads", express.static(UPLOAD_DIR));
app.get("/", (req, res) => res.send("StopGame backend ok"));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "http://localhost:3000", methods: ["GET", "POST"] }
});

/**
 * rooms in-memory
 * rooms[code] = {
 *   host: socketId,
 *   players: [{id,name,ready}],
 *   videos: [ {id,filename,url,originalName,uploader,cropStart,cropEnd,stopTime,uploadedAt} ],
 *   scores: {},
 *   game: { started, currentVideoIndex, turnIndex, turnOrder }
 * }
 */
const rooms = {};

function generateRoomCode() {
  return Math.random().toString(36).substring(2, 8).toUpperCase();
}

function emitRoomData(roomCode) {
  const room = rooms[roomCode];
  if (!room) return;
  io.to(roomCode).emit("roomData", {
    roomCode,
    hostId: room.host,
    players: room.players,
    videos: room.videos,
    game: room.game || null
  });
}

/* Upload endpoint */
app.post("/uploadVideo", upload.single("file"), (req, res) => {
  try {
    const { roomCode, uploaderName, cropStart, cropEnd, stopTime } = req.body;
    const file = req.file;
    if (!file) return res.status(400).json({ ok: false, error: "Pas de fichier uploadé" });

    const room = rooms[roomCode];
    if (!room) {
      // supprimer le fichier uploadé si la salle n'existe pas
      try { fs.unlinkSync(file.path); } catch (e) {}
      return res.status(400).json({ ok: false, error: "Salle introuvable" });
    }

    const videoEntry = {
      id: Date.now().toString(36) + "-" + Math.round(Math.random()*1e6),
      filename: file.filename,
      url: `/uploads/${file.filename}`,
      originalName: file.originalname,
      uploader: uploaderName || "Anonyme",
      cropStart: parseFloat(cropStart) || 0,
      cropEnd: (cropEnd === undefined || cropEnd === null || cropEnd === "" ) ? null : parseFloat(cropEnd),
      stopTime: parseFloat(stopTime) || 0, // **relatif** au cropStart, en secondes
      uploadedAt: Date.now()
    };

    room.videos.push(videoEntry);
    console.log(`[info] Vidéo ajoutée à la salle ${roomCode}:`, videoEntry);
    console.log(`[info] Liste des vidéos dans la salle ${roomCode}:`, room.videos);
    emitRoomData(roomCode);
    return res.json({ ok: true, video: videoEntry });
  } catch (err) {
    console.error("uploadVideo error:", err);
    return res.status(500).json({ ok: false, error: "Erreur serveur" });
  }
});

/* SOCKET.IO */
io.on("connection", (socket) => {
  console.log("[info] Nouveau client connecté:", socket.id);

  socket.on("createRoom", ({ name }) => {
    const code = generateRoomCode();
    rooms[code] = {
      host: socket.id,
      players: [{ id: socket.id, name: name || "Anonyme", ready: false }],
      videos: [],
      scores: {},
      game: null
    };
    console.log("[info] Room créée:", code);
    socket.join(code);
    console.log(`[info] ${socket.id} a rejoint la room ${code}`);
    socket.emit("roomCreated", code);
    emitRoomData(code);
  });

  socket.on("joinRoom", ({ roomCode, name }) => {
    const room = rooms[roomCode];
    if (!room) {
      console.error("[error] Tentative de rejoindre une salle inexistante:", roomCode);
      socket.emit("errorMessage", "Salle introuvable");
      return;
    }
    if (!room.players.find(p => p.id === socket.id)) {
      room.players.push({ id: socket.id, name: name || "Anonyme", ready: false });
      console.log(`[info] ${socket.id} a rejoint la room ${roomCode}`);
      socket.join(roomCode);
    }
    emitRoomData(roomCode);
  });

  socket.on("setReady", ({ roomCode, ready }) => {
    const room = rooms[roomCode];
    if (!room) return;
    const p = room.players.find(pl => pl.id === socket.id);
    if (p) {
      p.ready = !!ready;
      console.log(`[info] ${p.name} (${socket.id}) est maintenant ${ready ? "prêt" : "pas prêt"} dans la room ${roomCode}`);
      emitRoomData(roomCode);
    }
  });

  socket.on("getGameState", ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || !room.game) return;
    const video = room.videos[room.game.currentVideoIndex];
    io.to(socket.id).emit("gameStarted", {
      video,
      turnOrder: room.game.turnOrder,
      turnIndex: room.game.turnIndex
    });
  });

  socket.on("getRoomData", ({ roomCode }) => {
    emitRoomData(roomCode);
  });

  socket.on("startGame", ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room) {
      console.error("[error] Tentative de démarrer une partie dans une salle inexistante:", roomCode);
      socket.emit("errorMessage", "Salle introuvable");
      return;
    }
    if (socket.id !== room.host) {
      console.error("[error] Tentative de démarrer la partie par un non-host:", socket.id);
      socket.emit("errorMessage", "Seul l'host peut démarrer la partie");
      return;
    }
    if (!room.videos || room.videos.length === 0) {
      console.error("[error] Tentative de démarrer la partie sans vidéos:", roomCode);
      socket.emit("errorMessage", "Ajoutez au moins une vidéo pour démarrer");
      return;
    }
    const allReady = room.players.length > 0 && room.players.every(p => p.ready);
    if (!allReady) {
      console.error("[error] Tentative de démarrer la partie sans tous les joueurs prêts:", roomCode);
      socket.emit("errorMessage", "Tous les joueurs doivent être prêts");
      return;
    }
    console.log(`[info] Démarrage de la partie dans la salle ${roomCode}`);
    // choix aléatoire d'une vidéo
    const vidIndex = Math.floor(Math.random() * room.videos.length);
    console.log(`[info] Vidéo choisie pour démarrer la partie: ${room.videos[vidIndex].originalName}`);
    // ordre des joueurs (ici ordre actuel)
    const turnOrder = room.players.map(p => p.id);
    room.game = {
      started: true,
      currentVideoIndex: vidIndex,
      turnIndex: 0,
      turnOrder
    };

    // reset ready flags
    room.players.forEach(p => p.ready = false);

    console.log(`[info] Partie démarrée dans la room ${roomCode} avec les joueurs:`, turnOrder);
    // envoie gameStarted avec la metadata vidéo (y compris crop/stop)
    io.to(roomCode).emit("gameStarted", {
      video: room.videos[vidIndex],
      turnOrder,
      turnIndex: 0
    });

    emitRoomData(roomCode);
  });

  socket.on("startObservation", ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || !room.game) return;
    // Seul l'host peut lancer l'observation
    if (socket.id !== room.host) return;
    io.to(roomCode).emit("startObservation");
  });

  // Quand la phase d'observation est terminée
  socket.on("observationDone", ({ roomCode }) => {
    const room = rooms[roomCode];
    console.log(`[info] Observation terminée pour la room ${roomCode}`);
    if (!room || !room.game) return;
    // Commence le tour du premier joueur
    console.log(`[info] Démarrage du tour pour le joueur ${room.game.turnOrder[0]} dans la room ${roomCode}`);
    io.to(roomCode).emit("startTurn", { turnIndex: room.game.turnIndex, syncAt: Date.now() + 1000 });
  });

  // Quand un joueur tente de stopper la vidéo
  socket.on("stopVideo", ({ roomCode, time }) => {
    const room = rooms[roomCode];
    if (!room || !room.game) return;
    const video = room.videos[room.game.currentVideoIndex];
    const playerId = room.game.turnOrder[room.game.turnIndex];
    if (socket.id !== playerId) return;

     io.to(roomCode).emit("forcePauseVideo");
    const target = (video.cropStart || 0) + (video.stopTime || 0);
    const diff = Math.abs(time - target);

    if (!room.scores) room.scores = {};
    if (!room.scores[playerId]) room.scores[playerId] = [];
    room.scores[playerId].push({ time, diff }); // <-- stocke un objet avec le temps réel et l'écart
    room.scores[playerId].push(diff);

    io.to(roomCode).emit("roundResult", {
      player: room.players.find(p => p.id === playerId)?.name || playerId,
      playerId,
      time: time.toFixed(2),
      diff: diff.toFixed(2)
  });

  setTimeout(() => {
    room.game.turnIndex += 1;

    // Si tous les joueurs ont joué sur cette vidéo
    if (room.game.turnIndex >= room.game.turnOrder.length) {
      // Passe à la vidéo suivante
      // === CALCUL DES POINTS POUR CETTE VIDEO ===
      const video = room.videos[room.game.currentVideoIndex];
      const stopTarget = (video.cropStart || 0) + (video.stopTime || 0);

      const essais = room.game.turnOrder.map(playerId => {
        const playerDiffs = room.scores[playerId] || [];
        const lastDiff = playerDiffs[playerDiffs.length - 1];
        return {
          playerId,
          diff: Math.abs(lastDiff),
          time: lastDiff.time
        };
      });

      const triesSorted = essais
        .map(e => ({ ...e }))
        .sort((a, b) => a.diff - b.diff);

      const nbPlayers = room.game.turnOrder.length;
      triesSorted.forEach((essai, idx) => {
        let points = nbPlayers - idx;
        // Si le joueur s'arrête APRÈS le stop (pas pile, mais au-delà), il perd 1 point
        if (essai.time > 0 && essai.time > stopTarget) points -= 1;
        if (points < 0) points = 0;
        if (!room.scoresPoints) room.scoresPoints = {};
        if (!room.scoresPoints[essai.playerId]) room.scoresPoints[essai.playerId] = 0;
        room.scoresPoints[essai.playerId] += points;
      });

      room.game.currentVideoIndex += 1;
      room.game.turnIndex = 0;

      if (room.game.currentVideoIndex >= room.videos.length) {
        io.to(roomCode).emit("gameOver", {
          scores: room.scores,
          players: room.players,
          points: room.scoresPoints
        });
        room.game = null;
      } else {
        io.to(roomCode).emit("observePhase");
        io.to(roomCode).emit("gameStarted", {
          video: room.videos[room.game.currentVideoIndex],
          turnOrder: room.game.turnOrder,
          turnIndex: 0
        });
      }
    } else {
      io.to(roomCode).emit("newRound", { turnIndex: room.game.turnIndex, syncAt: Date.now() + 1000 });
    }
  }, 2000);
});

  socket.on("playAttempt", ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room || !room.game) return;
    // Seul le joueur courant peut lancer
    if (socket.id !== room.game.turnOrder[room.game.turnIndex]) return;
    io.to(roomCode).emit("playAttempt");
  });

  socket.on("leaveRoom", ({ roomCode }) => {
    const room = rooms[roomCode];
    if (!room) return;
    room.players = room.players.filter(p => p.id !== socket.id);
    console.log(`[info] ${socket.id} a quitté la room ${roomCode}`);
    socket.leave(roomCode);
    if (room.players.length === 0) {
      delete rooms[roomCode];
      console.log(`[info] Room supprimée (vide): ${roomCode}`);
    } else {
      if (room.host === socket.id) room.host = room.players[0].id;
      emitRoomData(roomCode);
    }
  });

  socket.on("disconnect", () => {
    console.log(`[info] Déconnecté: ${socket.id}`);
    for (const code of Object.keys(rooms)) {
      const room = rooms[code];
      const idx = room.players.findIndex(p => p.id === socket.id);
      if (idx !== -1) {
        room.players.splice(idx, 1);
        socket.leave(code);
        if (room.players.length === 0) {
          delete rooms[code];
          console.log(`[info] Room supprimée (vide): ${code}`);
        } else {
          if (room.host === socket.id) room.host = room.players[0].id;
          emitRoomData(code);
        }
      }
    }
  });
});

const PORT = 3001;
server.listen(PORT, () => console.log(`Serveur lancé sur http://localhost:${PORT}`));
