const express = require('express');
const http = require('http');
const cors = require('cors');
const path = require('path');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;

const app = express();
app.use(cors());

// Serve client build in production
if (process.env.NODE_ENV === 'production') {
  const clientDist = path.resolve(__dirname, '..', 'client', 'dist');
  app.use(express.static(clientDist));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

// Simple health check
app.get('/', (_req, res) => res.json({ ok: true }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
  },
});

// In-memory state
let nextSentenceId = 1;
const sockets = new Map(); // socketId -> { name, sentenceId? }
const names = new Map(); // name -> count (for uniquifying)
const sentences = new Map(); // sentenceId -> { id, text?, image?, authorName }

function getAllParticipants() {
  return Array.from(sockets.values()).map((p) => p.name);
}

function getAllSentences() {
  return Array.from(sentences.values()).map(({ id, text, image }) => ({ id, text, image }));
}

function broadcastState() {
  const payload = {
    sentences: getAllSentences(),
    participants: getAllParticipants(),
  };
  io.emit('state', payload);
}

function uniquifyName(base) {
  const key = base.trim() || 'Player';
  const count = names.get(key) || 0;
  const newCount = count + 1;
  names.set(key, newCount);
  if (count === 0) return key;
  return `${key} (${newCount})`;
}

io.on('connection', (socket) => {
  // Send initial state
  socket.emit('state', {
    sentences: getAllSentences(),
    participants: getAllParticipants(),
  });

  socket.on('register', (proposedName, ack) => {
    try {
      const finalName = uniquifyName(String(proposedName || '').slice(0, 40));
      sockets.set(socket.id, { name: finalName });
      if (typeof ack === 'function') ack({ ok: true, name: finalName });
      broadcastState();
    } catch (e) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Registration failed' });
    }
  });

  socket.on('submit_sentence', (payload, ack) => {
    const player = sockets.get(socket.id);
    if (!player) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Not registered' });
      return;
    }
    if (player.sentenceId) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Sentence already submitted' });
      return;
    }
    let input = payload;
    let text = '';
    let image = '';
    if (typeof input === 'string') {
      text = input;
    } else if (input && typeof input === 'object') {
      text = input.text || '';
      image = input.image || '';
    }

    const trimmed = String(text || '').trim();
    const hasText = trimmed.length > 0;
    const hasImage = typeof image === 'string' && /^data:image\//i.test(image);
    if (!hasText && !hasImage) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Provide text and/or an image' });
      return;
    }
    // one-sentence guard on text
    const single = hasText ? trimmed.replace(/\s+/g, ' ').slice(0, 200) : '';
    // Enforce 10MB max image size (base64 payload)
    if (hasImage) {
      try {
        const comma = image.indexOf(',');
        const b64 = comma >= 0 ? image.slice(comma + 1) : '';
        const bytes = Buffer.from(b64, 'base64').length;
        if (bytes > 10 * 1024 * 1024) {
          if (typeof ack === 'function') ack({ ok: false, error: 'Image exceeds 10MB' });
          return;
        }
      } catch (e) {
        if (typeof ack === 'function') ack({ ok: false, error: 'Invalid image data' });
        return;
      }
    }
    const id = nextSentenceId++;
    sentences.set(id, { id, text: single, image: hasImage ? image : undefined, authorName: player.name });
    player.sentenceId = id;
    sockets.set(socket.id, player);
    broadcastState();
    if (typeof ack === 'function') ack({ ok: true, id });
  });

  socket.on('guess_author', (payload, ack) => {
    const { sentenceId, guessName } = payload || {};
    const item = sentences.get(Number(sentenceId));
    if (!item) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Unknown sentence' });
      return;
    }
    const correct = item.authorName === guessName;
    if (typeof ack === 'function') ack({ ok: true, correct });
  });

  socket.on('reveal_author', (sentenceId, ack) => {
    const item = sentences.get(Number(sentenceId));
    if (!item) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Unknown sentence' });
      return;
    }
    if (typeof ack === 'function') ack({ ok: true, authorName: item.authorName });
  });

  socket.on('disconnect', () => {
    // We keep sentences even if the author disconnects
    const info = sockets.get(socket.id);
    if (info && info.sentenceId) {
      sentences.delete(info.sentenceId);
    }
    sockets.delete(socket.id);
    if (info && info.name) {
      // Reduce count for the name (best-effort); avoids growth but keeps uniqueness mostly sane
      const c = names.get(info.name);
      if (typeof c === 'number') {
        if (c <= 1) names.delete(info.name);
        else names.set(info.name, c - 1);
      }
    }
    broadcastState();
  });
});

server.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
});
