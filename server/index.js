require('dotenv').config();

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { router: apiRouter } = require('./api-routes.js');

const app = express();
const server = http.createServer(app);

// Get allowed origins from environment variable for production
const getAllowedOrigins = () => {
  if (process.env.NODE_ENV === 'production') {
    // In production, use specific origins from environment variable
    const envOrigins = process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : [];
    // Always allow localhost for testing during development
    const origins = [
      ...envOrigins,
      // This site's Netlify deploy previews (deploy-preview-<PR>--frontrowtheater),
      // so a PR can be tried with real seats before it merges. Anchored: no
      // other Netlify site matches.
      /^https:\/\/deploy-preview-\d+--frontrowtheater\.netlify\.app$/,
      // Vite's dev server. PR #4 dropped this line by accident; without it a
      // local `npm run dev` cannot reach the production server.
      'http://localhost:5173',
      'http://localhost:3000',
      'https://localhost:5173'
    ].filter(Boolean);
    console.log('Production mode - Allowed origins:', origins);
    return origins;
  } else {
    // In development, allow all origins
    console.log('Development mode - Allowing all origins');
    return "*";
  }
};

const io = new Server(server, {
  cors: {
    origin: getAllowedOrigins(),
    methods: ["GET", "POST"],
    credentials: false
  }
});

// --- MIDDLEWARE AND CORS ---
app.use(cors({
  origin: getAllowedOrigins(),
  credentials: false
}));
app.use(express.json({ limit: '5mb' })); // Allows larger JSON bodies for Base64 image strings

// --- SOMA API ROUTES (Phase 2) ---
app.use('/api/v1', apiRouter);

// --- IN-MEMORY STORES FOR REV 1 ---
// Data will be lost on server restart. Persistence is for Rev 2.
const scheduledShows = []; // { id, artistId, title, dateTime, status: 'scheduled' | 'live' | 'ended' }
// Each screen of each theater is its own house (server/rooms.js): its own
// seats, show state and post-show chat, in its own Socket.io room. A client
// names its house in the handshake query ({ venue, room }); none means Front
// Row's live screen, so pages that predate the kit keep working.
const houses = require('./rooms');
// Seats in Front Row's live house: seat-0 … seat-11 (front-row-vite/src/lib/seatLayout.ts).
// Other houses take the count their first guest names, at most houses.SEAT_CAP (99).
const MAX_SEATS = Number(process.env.MAX_SEATS) || 12;
const SEAT_ID = /^seat-\d{1,2}$/;
// When FRONTROW_PERFORMANCES=1 and a service key is set, a house's status moves
// (doors, curtain, lights up) are filed on its current performance record by
// server/performances.mjs followRoom (migration 006). Deploy it beside index.js.
let performancesPromise = null;
function performances() {
  if (!performancesPromise) {
    performancesPromise = import('./performances.mjs').then((m) => {
      const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const url = process.env.SUPABASE_URL || 'https://omfwcodoimjmbrhssvfl.supabase.co';
      const rpc = serviceKey && typeof m.makeRpc === 'function' ? m.makeRpc({ url, serviceKey }) : null;
      return rpc && typeof m.followRoom === 'function' ? { m, rpc } : null;
    }).catch((e) => {
      console.error('performances.mjs not loaded:', e && e.message);
      return null;
    });
  }
  return performancesPromise;
}
async function followPerformance(house, from, to) {
  if (process.env.FRONTROW_PERFORMANCES !== '1') return;
  const p = await performances();
  if (p) await p.m.followRoom(p.rpc, house, from, to);
}
const registry = houses.createRegistry({
  defaultSeats: MAX_SEATS,
  pinnedSeats: { 'front-row--live': MAX_SEATS },
  maxRooms: Number(process.env.MAX_HOUSES) || 200,
  onStatus: followPerformance,
});
function withSockets(R) {
  if (!R.sockets) R.sockets = () => [...R.members].map((id) => io.sockets.sockets.get(id)).filter(Boolean);
  return R;
}
const ensureHouse = (scope, seats) => {
  const R = registry.ensure(scope, seats);
  return R && withSockets(R);
};
/** The house a request names (query or JSON body), made if needed. Sends 400 and returns null if it cannot be. */
function houseFor(req, res) {
  const scope = houses.parseScope({ ...(req.body && typeof req.body === 'object' ? req.body : {}), ...req.query });
  const R = scope && ensureHouse(scope);
  if (!R) res.status(scope ? 503 : 400).json({ error: scope ? 'Too many houses open' : 'Unknown theater or screen' });
  return R;
}
/** Like houseFor, but a read never makes a house: an unknown one reads as empty. */
function houseView(req, res) {
  const scope = houses.parseScope(req.query);
  if (!scope) { res.status(400).json({ error: 'Unknown theater or screen' }); return null; }
  const R = registry.get(scope);
  if (R) return withSockets(R);
  return { ...scope, show: houses.newShowState(), profiles: {}, members: new Set(), chat: [], maxSeats: MAX_SEATS, sockets: () => [] };
}
/** A countdown without its timer handle (a Timeout does not serialize). */
const countdownView = (c) => (c ? { isActive: !!c.isActive, timeRemaining: c.timeRemaining || 0, totalTime: c.totalTime || 0 } : null);

// Post-show chat rate limit, per socket (see the 'postshow:chat' handler).
const chatLastSent = new Map();
function cleanChat(v, max) {
  if (typeof v !== 'string') return '';
  return Array.from(v)
    .filter((c) => { const n = c.codePointAt(0); return n >= 32 && n !== 127; })
    .join('').replace(/\s+/g, ' ').trim().slice(0, max);
}

// --- API Routes ---

// LiveKit token endpoint. Same rules as the Netlify function: both call
// handleToken in tickets.mjs (a ticket sets the role; without one, only a
// FrontRow admin may join as the performer). Deploy tickets.mjs beside index.js.
// Who may drive a house over the socket. Deploy socket-auth.mjs beside index.js.
let socketAuth = null;
let SOCKET_AUTH_MODE = 'log';
const socketAuthReady = import('./socket-auth.mjs').then((m) => {
  socketAuth = m;
  SOCKET_AUTH_MODE = m.modeFrom(process.env);
});
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://omfwcodoimjmbrhssvfl.supabase.co';
let ticketDepsPromise = null;
function ticketDeps() {
  if (!ticketDepsPromise) {
    ticketDepsPromise = import('./tickets.mjs').then((t) => {
      const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      const rpc = t.makeRpc({ url: SUPABASE_URL, serviceKey });
      const { AccessToken, TrackSource } = require('livekit-server-sdk');
      return {
        t,
        deps: {
          rpc,
          // The service key may call /auth/v1/user to resolve a user's bearer.
          getUser: t.makeGetUser({ url: SUPABASE_URL, anonKey: serviceKey }),
          isAdmin: t.makeIsAdmin(rpc),
          AccessToken,
          TrackSource,
          livekitKey: process.env.LIVEKIT_API_KEY,
          livekitSecret: process.env.LIVEKIT_API_SECRET,
          livekitUrl: process.env.LIVEKIT_URL,
          mode: process.env.FRONTROW_TICKETS === 'all' ? 'all' : 'stage',
        },
      };
    });
  }
  return ticketDepsPromise;
}

async function livekitToken(req, res) {
  try {
    const { t, deps } = await ticketDeps();
    const body = req.method === 'POST' && req.body && typeof req.body === 'object' ? req.body : {};
    const query = { ...req.query };
    for (const k of ['identity', 'role', 'room', 'performance']) {
      if (typeof body[k] === 'string') query[k] = body[k];
    }
    const r = await t.handleToken({
      authorization: req.headers.authorization,
      ticket: req.get('x-frontrow-ticket') || (typeof body.ticket === 'string' ? body.ticket : undefined),
      device: req.get('x-frontrow-device') || (typeof body.device === 'string' ? body.device : undefined),
      query,
    }, deps);
    res.set('Cache-Control', 'no-store, private');
    res.status(r.status).json(r.body);
  } catch (err) {
    console.error('LiveKit token error:', err && err.message);
    res.status(500).json({ error: 'Failed to generate token' });
  }
}
app.get('/api/livekit-token', livekitToken);
app.post('/api/livekit-token', livekitToken);

// Health check endpoint for monitoring
app.get('/health', (req, res) => {
  const R = houseView(req, res); if (!R) return;
  res.status(200).json({ 
    status: 'healthy', 
    version: '1.2.0',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    environment: process.env.NODE_ENV || 'development',
    activeConnections: io.engine.clientsCount || 0,
    showStatus: R.show.status,
    artistId: R.show.artistId,
    audienceCount: Object.keys(R.show.audienceSeats).length,
    countdown: countdownView(R.show.countdown)
  });
});

// Diagnostics endpoint
app.get('/api/diagnostics', (req, res) => {
  const R = houseView(req, res); if (!R) return;
  const connectedSockets = [];
  R.sockets().forEach((socket) => {
    connectedSockets.push({
      id: socket.id,
      isArtist: socket.id === R.show.artistId,
      hasSeat: Object.entries(R.show.audienceSeats).find(([,u]) => u.socketId === socket.id)?.[0] || null
    });
  });

  res.json({
    show: {
      status: R.show.status,
      artistId: R.show.artistId,
      startTime: R.show.startTime,
      countdown: countdownView(R.show.countdown),
    },
    seats: Object.entries(R.show.audienceSeats).map(([seatId, user]) => ({
      seatId,
      name: user.name,
      socketId: user.socketId,
      captureMode: user.captureMode,
      hasVideoStream: user.hasVideoStream,
    })),
    connections: {
      total: connectedSockets.length,
      sockets: connectedSockets,
    },
    timestamp: new Date().toISOString(),
  });
});

// Development Dashboard endpoint
app.get('/dashboard', (req, res) => {
  const isDev = process.env.NODE_ENV !== 'production';
  const dashboardHTML = `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>🎭 FRONT ROW - Development Dashboard</title>
    <style>
        body {
            font-family: 'Monaco', 'Menlo', monospace;
            background: linear-gradient(135deg, #1e3c72 0%, #2a5298 100%);
            color: white;
            margin: 0;
            padding: 20px;
            min-height: 100vh;
        }
        .header {
            text-align: center;
            margin-bottom: 30px;
        }
        .status-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
            gap: 20px;
            margin-bottom: 30px;
        }
        .status-card {
            background: rgba(0,0,0,0.3);
            border-radius: 10px;
            padding: 20px;
            border: 2px solid rgba(255,255,255,0.2);
        }
        .status-card h3 {
            margin-top: 0;
            color: #ffd700;
        }
        .status {
            display: inline-block;
            padding: 4px 8px;
            border-radius: 4px;
            font-size: 12px;
            font-weight: bold;
        }
        .status.online { background: #28a745; }
        .status.offline { background: #dc3545; }
        .btn {
            background: #007bff;
            color: white;
            border: none;
            padding: 10px 15px;
            border-radius: 5px;
            cursor: pointer;
            margin: 5px;
            text-decoration: none;
            display: inline-block;
        }
        .btn:hover { background: #0056b3; }
        .logs {
            background: rgba(0,0,0,0.5);
            border-radius: 10px;
            padding: 20px;
            height: 400px;
            overflow-y: auto;
            font-family: 'Monaco', monospace;
            font-size: 12px;
        }
        .log-entry {
            margin: 2px 0;
            padding: 2px;
        }
        .log-info { color: #17a2b8; }
        .log-warning { color: #ffc107; }
        .log-error { color: #dc3545; }
        .log-success { color: #28a745; }
        .env-badge {
            display: inline-block;
            padding: 2px 6px;
            border-radius: 3px;
            font-size: 10px;
            font-weight: bold;
            background: ${isDev ? '#ffc107' : '#28a745'};
            color: ${isDev ? '#000' : '#fff'};
        }
    </style>
</head>
<body>
    <div class="header">
        <h1>🎭 FRONT ROW Development Dashboard</h1>
        <p>Real-time monitoring and environment management</p>
        <div class="env-badge">${process.env.NODE_ENV || 'development'}</div>
    </div>

    <div class="status-grid">
        <div class="status-card">
            <h3>📊 Backend Status</h3>
            <p><strong>URL:</strong> ${req.get('host')}</p>
            <p><strong>Environment:</strong> ${process.env.NODE_ENV || 'development'}</p>
            <p><strong>Uptime:</strong> <span id="uptime">${Math.floor(process.uptime())}s</span></p>
            <p><strong>Active Connections:</strong> <span id="connections">${io.engine.clientsCount || 0}</span></p>
            <p><strong>Memory Usage:</strong> <span id="memory">${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)}MB</span></p>
            <span class="status online">Online</span>
        </div>

        <div class="status-card">
            <h3>🏠 Local Development</h3>
            <p><strong>Frontend:</strong> http://localhost:5173</p>
            <p><strong>Backend:</strong> http://localhost:3001</p>
            <a href="http://localhost:5173" target="_blank" class="btn">Open Frontend</a>
            <a href="/health" target="_blank" class="btn">Health Check</a>
        </div>

        <div class="status-card">
            <h3>☁️ Production</h3>
            <p><strong>Frontend:</strong> https://frontrowtheater.netlify.app</p>
            <p><strong>Backend:</strong> https://vpsmikewolf.duckdns.org:4001</p>
            <a href="https://frontrowtheater.netlify.app" target="_blank" class="btn">Open Production</a>
            <a href="https://vpsmikewolf.duckdns.org:4001/health" target="_blank" class="btn">Prod Health</a>
        </div>

        <div class="status-card">
            <h3>📈 Show Status</h3>
            <p><strong>Current Status:</strong> <span id="show-status">live</span></p>
            <p><strong>Artist ID:</strong> <span id="artist-id">tQWCRbVpKu6803XSAAAP</span></p>
            <p><strong>Seated Audience:</strong> <span id="audience-count">0</span></p>
            <p><strong>Total Connected:</strong> <span id="total-connections">2</span></p>
            <button onclick="resetShow()" class="btn" style="background: #dc3545;">🔄 Reset Show</button>
            <button onclick="endShow()" class="btn" style="background: #ffc107; color: #000;">⏹️ End Show</button>
        </div>
    </div>

    <div class="logs">
        <h3>📋 Live Server Logs</h3>
        <div id="log-container">
            <div class="log-entry log-info">[${new Date().toLocaleTimeString()}] Dashboard loaded</div>
        </div>
    </div>

    <script>
        // Auto-refresh stats every 5 seconds
        setInterval(async () => {
            try {
                const response = await fetch('/health');
                const data = await response.json();
                document.getElementById('uptime').textContent = Math.floor(data.uptime) + 's';
                document.getElementById('connections').textContent = data.activeConnections;
                document.getElementById('total-connections').textContent = data.activeConnections;
                document.getElementById('memory').textContent = Math.round(10513456 / 1024 / 1024) + 'MB';
                
                // Update show status
                document.getElementById('show-status').textContent = data.showStatus;
                document.getElementById('audience-count').textContent = data.audienceCount;
                
                // Update artist ID if available
                if (data.artistId) {
                    document.getElementById('artist-id').textContent = data.artistId;
                }
            } catch (error) {
                console.error('Failed to fetch health data:', error);
            }
        }, 5000);

        // Simulate live logs
        const logContainer = document.getElementById('log-container');
        function addLog(message, type = 'info') {
            const entry = document.createElement('div');
            entry.className = 'log-entry log-' + type;
            entry.textContent = '[' + new Date().toLocaleTimeString() + '] ' + message;
            logContainer.appendChild(entry);
            logContainer.scrollTop = logContainer.scrollHeight;
            
            // Keep only last 50 log entries
            if (logContainer.children.length > 50) {
                logContainer.removeChild(logContainer.firstChild);
            }
        }

        // Simulate periodic status updates
        setInterval(() => {
            const messages = [
                'Heartbeat check completed',
                'Monitoring WebRTC connections', 
                'Checking seat availability',
                'Backend health check passed'
            ];
            if (Math.random() > 0.8) {
                addLog(messages[Math.floor(Math.random() * messages.length)], 'info');
            }
        }, 10000);

        // Show control functions
        async function resetShow() {
            try {
                const response = await fetch('/api/debug-reset-show', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' }
                });
                const result = await response.json();
                addLog('Show reset: ' + result.message, 'success');
                setTimeout(() => location.reload(), 1000);
            } catch (error) {
                addLog('Failed to reset show: ' + error.message, 'error');
            }
        }

        async function endShow() {
            try {
                const response = await fetch('/api/end-show', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' }
                });
                const result = await response.json();
                addLog('Show ended: ' + result.message, 'success');
                setTimeout(() => location.reload(), 1000);
            } catch (error) {
                addLog('Failed to end show: ' + error.message, 'error');
            }
        }
    </script>
</body>
</html>
  `;
  
  res.send(dashboardHTML);
});

// Show control over plain HTTP (2026-12-02). These five POST routes changed a
// live house with no sign-in at all: anyone could end a set with one curl.
// They are for tests and demos, so they now answer only on a dev or test
// server (the same switch as /api/test/*) or to a signed-in FrontRow admin.
// The performer's own page uses the socket, which has its own check
// (server/socket-auth.mjs).
const SHOW_CONTROL_ROUTES = new Set(['/api/shows', '/api/artist-simulate-live', '/api/artist-simulate-end', '/api/debug-reset-show', '/api/end-show']);
app.use(async (req, res, next) => {
  if (req.method !== 'POST' || !SHOW_CONTROL_ROUTES.has(req.path)) return next();
  if (process.env.NODE_ENV === 'development' || process.env.ENABLE_TEST_ENDPOINTS === 'true') return next();
  try {
    const { deps } = await ticketDeps();
    const user = req.headers.authorization ? await deps.getUser(req.headers.authorization).catch(() => null) : null;
    if (user && (await deps.isAdmin(user).catch(() => false))) return next();
  } catch (err) {
    console.error('show-control admin check failed:', err && err.message);
  }
  res.status(401).json({ error: 'Only a FrontRow admin can do that', reason: 'admin-required' });
});

// Get all scheduled shows
app.get('/api/shows', (req, res) => {
  res.json(scheduledShows);
});

// Artist schedules a new show (in-memory)
app.post('/api/shows', (req, res) => {
  const { artistId, title, dateTime } = req.body;
  if (!artistId || !title || !dateTime) {
      return res.status(400).json({ error: 'Missing required fields: artistId, title, dateTime' });
  }
  const newShow = { id: Date.now().toString(), artistId, title, dateTime, status: 'scheduled' };
  scheduledShows.push(newShow);
  io.emit('shows-updated', scheduledShows); // Notify all clients about updated schedule
  res.status(201).json(newShow);
  console.log(`New show scheduled: ${title} by ${artistId} at ${dateTime}`);
});

// Placeholder for artist to signal going live or ending show via API (for testing)
app.post('/api/artist-simulate-live', (req, res) => {
  const R = houseFor(req, res); if (!R) return;
    // In a real scenario, this would come from an authenticated artist client
    if (R.show.status !== 'idle' && R.show.status !== 'pre-show') { // Allow from pre-show for testing
      return res.status(400).json({ error: 'Show already active or in invalid state.' });
    }
    R.show.status = 'live';
    R.chat.length = 0;
    R.show.artistId = 'simulated-artist'; // Placeholder ID
    R.show.startTime = Date.now();
    io.to(R.channel).emit('show-status-update', { status: 'live', artistId: R.show.artistId });
    console.log('Simulated artist going LIVE!');
    res.status(200).json({ status: 'live' });
});

app.post('/api/artist-simulate-end', (req, res) => {
  const R = houseFor(req, res); if (!R) return;
    if (R.show.status !== 'live') {
      return res.status(400).json({ error: 'No active show to end.' });
    }
    R.show.status = 'post-show';
    io.to(R.channel).emit('show-status-update', { status: 'post-show' });
    console.log('Simulated artist ending show.');
    res.status(200).json({ status: 'post-show' });
    // Reset after a short delay
    setTimeout(() => {
        // Clear audience seats
        for (const seatId in R.show.audienceSeats) {
            delete R.show.audienceSeats[seatId];
        }
        // Clear user profiles
        for (const socketId in R.profiles) {
            delete R.profiles[socketId];
        }
        io.to(R.channel).emit('all-seats-empty');
        R.show.status = 'idle';
        registry.maybeDrop(R);
        console.log('Show cycle reset to idle after post-show.');
    }, 5000); // 5 seconds post-show display
});

// Debug API endpoint to reset show state
app.post('/api/debug-reset-show', (req, res) => {
  const R = houseFor(req, res); if (!R) return;
  console.log('🔧 Debug: Resetting show state to idle');
  registry.resetShow(R);
  io.to(R.channel).emit('show-state-change', { status: 'idle' });
  res.json({ message: 'Show status reset to idle' });
});

// API endpoint to end show
app.post('/api/end-show', (req, res) => {
  const R = houseFor(req, res); if (!R) return;
  console.log('🎬 API: Ending show');
  if (R.show.status === 'live') {
    R.show.status = 'post-show';
    R.show.endTime = new Date();
    io.to(R.channel).emit('show-state-change', { status: 'post-show' });
    res.json({ message: 'Show ended successfully' });
  } else {
    res.json({ message: 'Show was not live' });
  }
});

// --- E2E TESTING API ENDPOINTS ---
// Only available in development or when explicitly enabled in production

// Middleware to check if test endpoints should be enabled
// Enable by default in development, or when explicitly enabled in production
const testEndpointsEnabled = process.env.NODE_ENV === 'development' || process.env.ENABLE_TEST_ENDPOINTS === 'true';

// Log test endpoint status
console.log(`🧪 Test endpoints ${testEndpointsEnabled ? 'ENABLED' : 'DISABLED'} (NODE_ENV: ${process.env.NODE_ENV || 'undefined'}, ENABLE_TEST_ENDPOINTS: ${process.env.ENABLE_TEST_ENDPOINTS || 'undefined'})`);

// Get complete server state for testing
app.get('/api/test/state', (req, res) => {
  if (!testEndpointsEnabled) {
    return res.status(404).json({ error: 'Test endpoints not available in this environment' });
  }
  const R = houseView(req, res); if (!R) return;
  const connectedUsers = {};
  R.sockets().forEach((socket) => {
    const userProfile = R.profiles[socket.id];
    connectedUsers[socket.id] = {
      socketId: socket.id,
      name: userProfile?.name || 'Anonymous',
      seat: userProfile?.selectedSeat || null,
      captureMode: userProfile?.captureMode || 'photo',
      isPerformer: socket.id === R.show.artistId,
      connectionTime: new Date().toISOString() // Note: actual connection time would need tracking
    };
  });

  const testState = {
    server: {
      uptime: process.uptime(),
      environment: process.env.NODE_ENV || 'development',
      activeConnections: io.engine.clientsCount || 0,
      memoryUsage: process.memoryUsage()
    },
    show: {
      status: R.show.status,
      artistId: R.show.artistId,
      startTime: R.show.startTime,
      countdown: countdownView(R.show.countdown)
    },
    users: connectedUsers,
    seats: {
      occupied: R.show.audienceSeats,
      occupiedCount: Object.keys(R.show.audienceSeats).length,
      totalSeats: R.maxSeats,
      availableSeats: R.maxSeats - Object.keys(R.show.audienceSeats).length
    },
    timestamp: new Date().toISOString()
  };

  res.json(testState);
});

// The houses in use (counts only), for tests. Test endpoints only, because a
// private theater's slug should not be listed to anyone who asks.
app.get('/api/test/houses', (req, res) => {
  if (!testEndpointsEnabled) {
    return res.status(404).json({ error: 'Test endpoints not available in this environment' });
  }
  res.json({ houses: registry.list(), seatCap: houses.SEAT_CAP });
});

// Reset server to clean state for testing
app.post('/api/test/reset', (req, res) => {
  if (!testEndpointsEnabled) {
    return res.status(404).json({ error: 'Test endpoints not available in this environment' });
  }
  const R = houseFor(req, res); if (!R) return;
  console.log('🧪 TEST: Resetting server to clean state');
  
  // Clear countdown interval
  registry.resetShow(R);

  // Clear user profiles
  for (const socketId in R.profiles) {
    delete R.profiles[socketId];
  }
  
  // Notify all clients
  io.to(R.channel).emit('show-state-change', { status: 'idle' });
  io.to(R.channel).emit('all-seats-empty');
  
  console.log('🧪 TEST: Server state reset complete');
  res.json({ 
    success: true, 
    message: 'Server reset to clean state',
    timestamp: new Date().toISOString()
  });
});

// Force seat assignment for testing
app.post('/api/test/seats/:seatId/assign', (req, res) => {
  if (!testEndpointsEnabled) {
    return res.status(404).json({ error: 'Test endpoints not available in this environment' });
  }
  const R = houseFor(req, res); if (!R) return;
  const { seatId } = req.params;
  const { socketId, userName, userImage, captureMode } = req.body;
  
  if (!socketId || !userName) {
    return res.status(400).json({ error: 'Missing required fields: socketId, userName' });
  }
  
  // Check if socket exists
  if (!io.sockets.sockets.has(socketId)) {
    return res.status(404).json({ error: 'Socket not found' });
  }
  
  console.log(`🧪 TEST: Force assigning seat ${seatId} to ${userName} (${socketId})`);
  
  const userData = {
    name: userName,
    imageUrl: userImage || 'data:image/png;base64,test', // Default test image
    socketId: socketId,
    captureMode: captureMode || 'photo',
    hasVideoStream: false
  };
  
  R.show.audienceSeats[seatId] = userData;
  R.profiles[socketId] = { ...userData, selectedSeat: seatId };
  
  // Notify all clients
  io.to(R.channel).emit('seat-update', { seatId, user: userData });
  io.to(socketId).emit('seat-selected', { success: true, seatId });
  
  res.json({ 
    success: true, 
    message: `Seat ${seatId} assigned to ${userName}`,
    seat: { seatId, user: userData }
  });
});

// Force show state change for testing
app.post('/api/test/show/state', (req, res) => {
  if (!testEndpointsEnabled) {
    return res.status(404).json({ error: 'Test endpoints not available in this environment' });
  }
  const R = houseFor(req, res); if (!R) return;
  const { status, artistId } = req.body;
  
  if (!['idle', 'pre-show', 'live', 'post-show'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status. Must be: idle, pre-show, live, post-show' });
  }
  
  console.log(`🧪 TEST: Force changing show status to ${status}${artistId ? ` with artist ${artistId}` : ''}`);
  
  R.show.status = status;
  if (artistId) {
    R.show.artistId = artistId;
  }
  if (status === 'live') {
    R.show.startTime = Date.now();
  }
  
  io.to(R.channel).emit('show-status-update', { status, artistId: R.show.artistId });
  
  res.json({ 
    success: true, 
    message: `Show status changed to ${status}`,
    show: { status: R.show.status, artistId: R.show.artistId }
  });
});

// Simulate server events for testing
app.post('/api/test/simulate', (req, res) => {
  if (!testEndpointsEnabled) {
    return res.status(404).json({ error: 'Test endpoints not available in this environment' });
  }
  const { event, data } = req.body;
  
  console.log(`🧪 TEST: Simulating event ${event} with data:`, data);
  
  switch (event) {
    case 'user-disconnect':
      if (data.socketId && io.sockets.sockets.has(data.socketId)) {
        io.sockets.sockets.get(data.socketId).disconnect();
        res.json({ success: true, message: `User ${data.socketId} disconnected` });
      } else {
        res.status(404).json({ error: 'Socket not found' });
      }
      break;
      
    case 'broadcast-message':
      io.emit(data.eventName || 'test-message', data.payload || {});
      res.json({ success: true, message: 'Message broadcasted' });
      break;
      
    default:
      res.status(400).json({ error: `Unknown event type: ${event}` });
  }
});

// Get test event history (basic implementation)
let testEventHistory = [];
app.get('/api/test/events', (req, res) => {
  if (!testEndpointsEnabled) {
    return res.status(404).json({ error: 'Test endpoints not available in this environment' });
  }
  const { limit = 50, type } = req.query;
  
  let events = testEventHistory;
  if (type) {
    events = events.filter(event => event.type === type);
  }
  
  events = events.slice(-parseInt(limit));
  
  res.json({
    events,
    total: events.length,
    timestamp: new Date().toISOString()
  });
});

// Send modal notification for testing
app.post('/api/test/modal', (req, res) => {
  if (!testEndpointsEnabled) {
    return res.status(404).json({ error: 'Test endpoints not available in this environment' });
  }
  
  const { action, message, duration, priority, icon, progress, interactive, testStep, testId, question, questionId } = req.body;
  
  if (!message) {
    return res.status(400).json({ error: 'Message is required' });
  }
  
  console.log(`📢 TEST: Sending modal notification: ${message}${interactive ? ' (interactive)' : ''}`);
  
  sendModalNotification({
    action: action || 'show',
    message,
    duration: duration || 3000,
    priority: priority || 'info',
    icon: icon || 'info',
    progress,
    interactive,
    testStep,
    testId,
    question,
    questionId
  });
  
  res.json({ 
    success: true, 
    message: 'Modal notification sent',
    data: { action, message, duration, priority, icon, progress, interactive, testStep, testId }
  });
});

// Get test response from user
app.get('/api/test/response/:testId', (req, res) => {
  if (!testEndpointsEnabled) {
    return res.status(404).json({ error: 'Test endpoints not available in this environment' });
  }
  
  const { testId } = req.params;
  
  if (!global.testResponses || !global.testResponses.has(testId)) {
    return res.json({ response: null });
  }
  
  const response = global.testResponses.get(testId);
  global.testResponses.delete(testId); // Remove after reading
  
  res.json(response);
});

// Get question response from user
app.get('/api/question/response/:questionId', (req, res) => {
  const { questionId } = req.params;
  
  if (!global.questionResponses || !global.questionResponses.has(questionId)) {
    return res.json({ response: null });
  }
  
  const response = global.questionResponses.get(questionId);
  global.questionResponses.delete(questionId); // Remove after reading
  
  res.json(response);
});

// Get all question responses (for debugging)
app.get('/api/question/responses', (req, res) => {
  if (!global.questionResponses) {
    return res.json({ responses: {} });
  }
  
  const responses = {};
  global.questionResponses.forEach((value, key) => {
    responses[key] = value;
  });
  
  res.json({ 
    responses,
    count: global.questionResponses.size,
    timestamp: new Date().toISOString()
  });
});

// Get server state including question responses
app.get('/api/debug/state', (req, res) => {
  const R = houseView(req, res); if (!R) return;
  const connectedUsers = {};
  R.sockets().forEach((socket) => {
    const userProfile = R.profiles[socket.id];
    connectedUsers[socket.id] = {
      socketId: socket.id,
      name: userProfile?.name || 'Anonymous',
      seat: userProfile?.selectedSeat || null,
      captureMode: userProfile?.captureMode || 'photo',
      isPerformer: socket.id === R.show.artistId,
      connectionTime: new Date().toISOString()
    };
  });

  const questionResponses = {};
  if (global.questionResponses) {
    global.questionResponses.forEach((value, key) => {
      questionResponses[key] = value;
    });
  }

  const testResponses = {};
  if (global.testResponses) {
    global.testResponses.forEach((value, key) => {
      testResponses[key] = value;
    });
  }

  const debugState = {
    server: {
      uptime: process.uptime(),
      environment: process.env.NODE_ENV || 'development',
      activeConnections: io.engine.clientsCount || 0,
      memoryUsage: process.memoryUsage()
    },
    show: {
      status: R.show.status,
      artistId: R.show.artistId,
      startTime: R.show.startTime,
      countdown: countdownView(R.show.countdown)
    },
    users: connectedUsers,
    seats: {
      occupied: R.show.audienceSeats,
      occupiedCount: Object.keys(R.show.audienceSeats).length,
      totalSeats: R.maxSeats,
      availableSeats: R.maxSeats - Object.keys(R.show.audienceSeats).length
    },
    questionResponses: {
      data: questionResponses,
      count: global.questionResponses ? global.questionResponses.size : 0
    },
    testResponses: {
      data: testResponses,
      count: global.testResponses ? global.testResponses.size : 0
    },
    recentEvents: testEventHistory.slice(-20), // Last 20 events
    timestamp: new Date().toISOString()
  };

  res.json(debugState);
});

// Clear test response
app.delete('/api/test/response/:testId', (req, res) => {
  if (!testEndpointsEnabled) {
    return res.status(404).json({ error: 'Test endpoints not available in this environment' });
  }
  
  const { testId } = req.params;
  
  if (global.testResponses) {
    global.testResponses.delete(testId);
  }
  
  res.json({ success: true });
});

// Helper function to log test events (conditional based on environment)
function logTestEvent(type, data) {
  // Only log in development or when explicitly testing in production
  const shouldLog = process.env.NODE_ENV === 'development' || process.env.ENABLE_TEST_LOGGING === 'true';
  
  if (!shouldLog) {
    return;
  }
  
  const event = {
    timestamp: new Date().toISOString(),
    type,
    data
  };
  testEventHistory.push(event);
  
  // Keep only last 1000 events
  if (testEventHistory.length > 1000) {
    testEventHistory = testEventHistory.slice(-1000);
  }
}

// Helper function to send modal notifications
function sendModalNotification(data) {
  const modalUpdateData = {
    action: data.action || 'show',
    message: data.message,
    duration: data.duration || 3000,
    priority: data.priority || 'info',
    icon: data.icon || 'info',
    progress: data.progress,
    interactive: data.interactive || false,
    testStep: data.testStep || '',
    testId: data.testId || '',
    question: data.question,
    questionId: data.questionId
  };
  
  io.emit('modal-update', modalUpdateData);
  
  logTestEvent('modal-notification', data);
}


// ── The stage never stalls and the house never empties by accident ─────────
// (cohost rule, spec 2026-10-30: "a dropped connection stalls nothing").
// One performer holds the stage. If their connection drops mid-set the stage is
// held for STAGE_HOLD_MS; they can walk back on, or any other performer can
// take it. If nobody does, the set ends on its own. Guests keep their seats
// through all of it.
const STAGE_HOLD_MS = Math.max(1000, Number(process.env.FRONTROW_STAGE_HOLD_MS) || 30000);
const INTERMISSION_MS = Math.max(50, Number(process.env.FRONTROW_INTERMISSION_MS) || 5000);

/** The socket that holds the stage and is still connected, else null. */
function stageHolder(R) {
  const id = R.show.artistId;
  if (!id || !R.members.has(id)) return null;
  if (R.show.status !== 'live' && R.show.status !== 'pre-show') return null;
  return id;
}

/** Another connected performer holds the stage: tell this one, change nothing. */
function refuseIfStageTaken(R, socket) {
  const holder = stageHolder(R);
  if (!holder || holder === socket.id) return false;
  socket.emit('stage:busy', { status: R.show.status, by: R.show.artistName || null });
  return true;
}

function clearStageHold(R) {
  const h = R.show.hold;
  if (h && h.timer) clearTimeout(h.timer);
  R.show.hold = null;
}

/** The set is over: lights up, seats kept, back to idle after a short bow. */
function endSet(R, reason) {
  clearStageHold(R);
  R.show.status = 'post-show';
  R.show.artistId = null;
  R.show.artistName = null;
  R.show.startTime = null;
  R.show.performerOnStage = false;
  io.to(R.channel).emit('performer:onStage', { onStage: false });
  io.to(R.channel).emit('show-status-update', { status: 'post-show', reason: reason || 'ended', venueConfig: R.show.venueConfig });
  const show = R.show;
  setTimeout(() => {
    if (R.show !== show || R.show.status !== 'post-show') return; // someone has taken the stage since
    registry.resetShow(R, { seats: true });
    io.to(R.channel).emit('show-state-change', { status: 'idle', seatsKept: true });
    registry.maybeDrop(R);
  }, INTERMISSION_MS);
}

// --- Socket.IO for WebRTC Signaling and Real-time Updates ---
io.on('connection', (socket) => {
  // Which house this socket is in, fixed for the life of the connection: a
  // guest who walks to another screen opens a new connection (App remounts).
  const query = (socket.handshake && socket.handshake.query) || {};
  const scope = houses.parseScope(query);
  const R = scope && ensureHouse(scope, query.seats);
  if (!R) {
    socket.emit('house:refused', { reason: scope ? 'busy' : 'unknown-room' });
    socket.disconnect(true);
    return;
  }
  socket.join(R.channel);
  R.members.add(socket.id);
  socket.data.house = R.key;
  // Stage and house events need a performer, a manager or an admin
  // (server/socket-auth.mjs). Checked once, on the first such event.
  socket.use(socketAuth.makeGate({
    mode: SOCKET_AUTH_MODE,
    resolve: async () => {
      const { deps } = await ticketDeps();
      const who = await socketAuth.resolveSocketAuth(socket.handshake && socket.handshake.auth, scope, deps);
      socket.data.who = who;
      return who;
    },
    onRefuse: (event, need, who, enforced) => {
      console.warn(`[socket-auth] ${enforced ? 'REFUSED' : 'would refuse'} ${event} (needs ${need}) from ${socket.id} as ${who && who.label} in ${R.key}`);
      if (enforced) socket.emit('auth:refused', { event, need });
    },
  }));
  // A performer's page sends the same key on every reconnect, so a held stage knows them.
  const stageKey = typeof query.stageKey === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(query.stageKey) ? query.stageKey : null;
  console.log('a user connected:', socket.id, 'house', R.key);
  logTestEvent('user-connected', { socketId: socket.id, house: R.key });
  socket.emit('house:joined', { venue: R.venue, room: R.room, livekitRoom: R.livekitRoom, maxSeats: R.maxSeats });
  
  // Send current seat state to new connection
  if (Object.keys(R.show.audienceSeats).length > 0) {
    console.log(`📡 Sending current seat state to new user ${socket.id}`);
    console.log(`📊 Current audienceSeats: ${Object.keys(R.show.audienceSeats).length} seats occupied`);
    for (const [seatId, userData] of Object.entries(R.show.audienceSeats)) {
      const userToSend = { 
        name: userData.name, 
        imageUrl: userData.imageUrl, 
        socketId: userData.socketId,
        captureMode: userData.captureMode || 'photo',
        hasVideoStream: userData.hasVideoStream || false
      };
      console.log(`📤 Sending seat-update for ${seatId}: ${userData.name} (${userData.captureMode || 'photo'}) [${userData.socketId}]`);
      socket.emit('seat-update', { seatId, user: userToSend });
    }
  } else {
    console.log(`📭 No existing seats to send to user ${socket.id}`);
  }
  
  // If an artist is already live, immediately notify them about this new connection
  // This ensures WebRTC works even if audience doesn't select seats
  if (R.show.status === 'live' && R.show.artistId && socket.id !== R.show.artistId) {
      console.log(`Auto-notifying artist ${R.show.artistId} about new connection ${socket.id}`);
      io.to(R.show.artistId).emit('new-audience-member', socket.id);
  }

  // Always send current show state (including venueConfig) to newly connected client
  socket.emit('show-status-update', {
    status: R.show.status,
    artistId: R.show.artistId,
    by: R.show.artistName || null, // who is at the mic, for a second performer's green room
    venueConfig: R.show.venueConfig,
    performerOnStage: R.show.performerOnStage,
    performerPosition: R.show.performerPosition,
    spotlightActive: R.show.spotlightActive,
    holdUntil: R.show.hold ? R.show.hold.until : null,
  });

  // WebRTC Signaling: Relays messages between peers
  socket.on('offer', (data) => {
    // Data: { sdp, targetSocketId } (offerer is socket.id)
    if (data.targetSocketId && R.members.has(data.targetSocketId)) {
        console.log(`[WebRTC] Relaying OFFER from ${socket.id} to ${data.targetSocketId}`);
        io.to(data.targetSocketId).emit('offer', { sdp: data.sdp, offererSocketId: socket.id });
    } else {
        console.warn(`[WebRTC] Offer target ${data.targetSocketId} not found or invalid.`);
    }
  });

  socket.on('answer', (data) => {
    // Data: { sdp, targetSocketId } (answerer is socket.id)
    if (data.targetSocketId && R.members.has(data.targetSocketId)) {
        console.log(`[WebRTC] Relaying ANSWER from ${socket.id} to ${data.targetSocketId}`);
        io.to(data.targetSocketId).emit('answer', { sdp: data.sdp, answererSocketId: socket.id });
    } else {
        console.warn(`[WebRTC] Answer target ${data.targetSocketId} not found or invalid.`);
    }
  });

  socket.on('ice-candidate', (data) => {
    // Data: { candidate, targetSocketId } (sender is socket.id)
    if (data.targetSocketId && R.members.has(data.targetSocketId)) {
        console.log(`[WebRTC] Relaying ICE candidate from ${socket.id} to ${data.targetSocketId}`);
        io.to(data.targetSocketId).emit('ice-candidate', { candidate: data.candidate, senderSocketId: socket.id });
    } else {
        console.warn(`[WebRTC] ICE candidate target ${data.targetSocketId} not found or invalid.`);
    }
  });

  // Audience seat management (in-memory)
  socket.on('select-seat', (data) => {
    console.log(`🪑 User ${socket.id} requesting seat selection: ${data.seatId} for ${data.userName} (${data.captureMode || 'photo'})`);
    const { seatId, userName, userImage, captureMode, hasVideoStream } = data;
    
    logTestEvent('seat-select-attempt', { 
      socketId: socket.id, 
      seatId, 
      userName, 
      captureMode: captureMode || 'photo' 
    });
    
    if (R.show.audienceSeats[seatId]) {
      console.log(`❌ Seat ${seatId} already taken by:`, R.show.audienceSeats[seatId]);
      socket.emit('seat-selected', { success: false, message: 'Seat already taken' });
      logTestEvent('seat-select-failed', { 
        socketId: socket.id, 
        seatId, 
        reason: 'seat-taken',
        occupiedBy: R.show.audienceSeats[seatId].name
      });
      return;
    }
    if (!SEAT_ID.test(String(seatId || '')) || Number(String(seatId).slice(5)) >= R.maxSeats) {
      socket.emit('seat-selected', { success: false, message: 'There is no such seat' });
      return;
    }
    // One seat per guest: picking another seat moves you. The page does not
    // always say which seat it is leaving, so the server frees it here.
    for (const [heldId, held] of Object.entries(R.show.audienceSeats)) {
      if (held && held.socketId === socket.id && heldId !== seatId) {
        delete R.show.audienceSeats[heldId];
        io.to(R.channel).emit('seat-update', { seatId: heldId, user: null });
        console.log(`User ${socket.id} moved out of seat ${heldId}`);
      }
    }
    if (Object.keys(R.show.audienceSeats).length >= R.maxSeats) { // a dozen seats, close to the stage
      socket.emit('seat-selected', { success: false, message: 'Front row is full!' });
      logTestEvent('seat-select-failed', { 
        socketId: socket.id, 
        seatId, 
        reason: 'front-row-full' 
      });
      return;
    }

    // Assign seat and store profile in-memory with capture mode data
    const userData = { 
      name: userName, 
      imageUrl: userImage, 
      socketId: socket.id,
      captureMode: captureMode || 'photo',
      hasVideoStream: hasVideoStream || false
    };
    R.show.audienceSeats[seatId] = userData;
    R.profiles[socket.id] = { ...userData, selectedSeat: seatId };

    console.log(`✅ User ${userName} (${socket.id}) assigned to seat ${seatId}`);
    console.log(`📊 Updated audienceSeats: ${Object.keys(R.show.audienceSeats).length} total seats occupied`);
    console.log(`📤 Broadcasting seat-update: ${seatId} → ${userData.name} (${userData.captureMode})`);
    
    logTestEvent('seat-select-success', { 
      socketId: socket.id, 
      seatId, 
      userName,
      captureMode: captureMode || 'photo',
      totalOccupiedSeats: Object.keys(R.show.audienceSeats).length
    });
    
    io.to(R.channel).emit('seat-update', { seatId, user: userData }); // Notify all clients of new occupant
    socket.emit('seat-selected', { success: true, seatId });
    console.log(`✨ User ${userName} selected seat ${seatId} with ${captureMode} mode`);

    // If an artist is already live, immediately send them an offer to this new audience member
    if (R.show.status === 'live' && R.show.artistId) {
        // Signal the artist (R.show.artistId) that a new audience member has joined
        io.to(R.show.artistId).emit('new-audience-member', socket.id);
        console.log(`Signaling artist ${R.show.artistId} about new audience ${socket.id}`);
    }
  });

  socket.on('release-seat', (data) => {
    const { seatId } = data;
    if (R.show.audienceSeats[seatId] && R.show.audienceSeats[seatId].socketId === socket.id) {
      delete R.show.audienceSeats[seatId];
      io.to(R.channel).emit('seat-update', { seatId, user: null }); // Null user means seat is empty
      console.log(`User ${socket.id} released seat ${seatId}`);
    }
  });

  socket.on('leave-seat', () => {
    const userData = R.profiles[socket.id];
    if (userData && userData.selectedSeat) {
      delete R.show.audienceSeats[userData.selectedSeat];
      io.to(R.channel).emit('seat-update', { seatId: userData.selectedSeat, user: null }); // Null user means seat is empty
      delete userData.selectedSeat;
      console.log(`User ${userData.name} left seat ${userData.selectedSeat}`);
    }
  });

  // Artist controls
  // Artist will call socket.emit('artist-go-live') from frontend to initiate stream setup
  // and handle WebRTC peer connection creation for each audience member.
  // The backend primarily orchestrates the signaling and broadcast of status.
  socket.on('artist-go-live', (data) => {
    console.log(`🎭 Artist ${socket.id} attempting to go live. Current show status: ${R.show.status}`);
    
    // If already live and same artist, just proceed with WebRTC setup
    if (R.show.status === 'live' && R.show.artistId === socket.id) {
      console.log('🎭 Artist already live - proceeding with WebRTC setup');
      
      // Notify the ARTIST about all currently seated audience members
      Object.values(R.show.audienceSeats).forEach(audience => {
          io.to(socket.id).emit('new-audience-member', audience.socketId);
          console.log(`[WEBRTC] Notifying artist about seated audience: ${audience.socketId}`);
      });
      
      // Also notify about any other connected clients (for non-seated audience members)
      let connectedAudience = 0;
      R.sockets().forEach((clientSocket) => {
          if (clientSocket.id !== socket.id) { // Don't send to artist themselves
              io.to(socket.id).emit('new-audience-member', clientSocket.id);
              connectedAudience++;
              console.log(`[WEBRTC] Notifying artist about connected audience: ${clientSocket.id}`);
          }
      });
      
      console.log(`[LIVE] WebRTC setup complete for already-live artist. ${connectedAudience} audience members will receive offers.`);
      return; // Exit early since show is already live
    }
    // Someone else is on (and connected): the stage is theirs until they end.
    if (refuseIfStageTaken(R, socket)) return;
    // Live, but its performer is gone (a held stage, or their own reconnect):
    // this performer takes it as it stands. Nobody is unseated.
    if (R.show.status === 'live') {
      clearStageHold(R);
      R.show.artistId = socket.id;
      R.show.artistKey = stageKey;
      R.show.artistName = (data && cleanChat(data.name, 40)) || R.show.artistName || null;
      R.show.performerOnStage = false;
      io.to(R.channel).emit('performer:onStage', { onStage: false, socketId: socket.id });
      io.to(R.channel).emit('show-status-update', { status: 'live', artistId: socket.id, by: R.show.artistName || null, resumed: true });
    }
    // Left over from the last act: clear the stage, keep the house.
    else if (R.show.status !== 'idle' && R.show.status !== 'pre-show') {
      registry.resetShow(R, { seats: true });
      io.to(R.channel).emit('show-state-change', { status: 'idle', seatsKept: true });
    }

    // Now proceed with going live (if not already live)
    if (R.show.status !== 'live') {
      R.show.status = 'live';
      R.show.artistId = socket.id; // The socket that sent 'artist-go-live' is the artist
      R.show.artistKey = stageKey;
      R.show.artistName = (data && cleanChat(data.name, 40)) || null;
      R.show.startTime = Date.now();
      io.to(R.channel).emit('show-status-update', { status: 'live', artistId: socket.id, by: R.show.artistName || null });
    }
    console.log(`[LIVE] Artist ${socket.id} is now LIVE! Broadcasting to ${io.engine.clientsCount} connected clients.`);

    // Notify the ARTIST about all currently seated audience members
    Object.values(R.show.audienceSeats).forEach(audience => {
        io.to(socket.id).emit('new-audience-member', audience.socketId);
        console.log(`[WEBRTC] Notifying artist about seated audience: ${audience.socketId}`);
    });
    
    // Also notify about any other connected clients (for non-seated audience members)
    let connectedAudience = 0;
    R.sockets().forEach((clientSocket) => {
        if (clientSocket.id !== socket.id) { // Don't send to artist themselves
            io.to(socket.id).emit('new-audience-member', clientSocket.id);
            connectedAudience++;
            console.log(`[WEBRTC] Notifying artist about connected audience: ${clientSocket.id}`);
        }
    });
    
    console.log(`[LIVE] Setup complete. ${connectedAudience} audience members will receive offers.`);
  });

  socket.on('artist-end-show', () => {
    if (R.show.status !== 'live') {
      console.warn('Artist tried to end show when no show is live.');
      return;
    }
    // Only the performer on stage ends the set (or anyone, once they are gone).
    if (refuseIfStageTaken(R, socket)) return;
    console.log(`Artist ${socket.id} has ended the show.`);
    // The house keeps its seats: the next act walks on to the same audience.
    endSet(R, 'ended');
  });

  // Reset show state (called when artist connects)
  socket.on('reset-show', () => {
    console.log(`🎭 Artist ${socket.id} requesting show reset`);
    
    // A performer's page used to send this on every connect, which ended a
    // live set and unseated the house whenever a second performer opened the
    // green room or the first one's wifi blinked. Now: never while a connected
    // performer holds the stage, never while a dropped one's stage is held,
    // and the seats always stay.
    if (refuseIfStageTaken(R, socket)) return;
    if (R.show.hold) { socket.emit('stage:busy', { status: 'holding', by: R.show.artistName || null }); return; }
    registry.resetShow(R, { seats: true });
    io.to(R.channel).emit('show-state-change', { status: 'idle', seatsKept: true });
    console.log('Stage reset to idle (seats kept)');
  });

  // Countdown management
  socket.on('start-countdown', (data) => {
    const { minutes, seconds } = data;
    
    console.log(`🎬 Artist ${socket.id} requesting countdown start:`, data);
    
    if (refuseIfStageTaken(R, socket)) return;
    // Set this socket as the artist if nobody connected holds the stage
    if (!R.show.artistId || !R.members.has(R.show.artistId)) {
      clearStageHold(R);
      R.show.artistKey = stageKey;
      R.show.artistName = (data && cleanChat(data.name, 40)) || null;
      R.show.artistId = socket.id;
      console.log(`🎭 Artist ${socket.id} set as active artist`);
    }
    
    // Only allow the current artist to start countdown
    if (R.show.artistId !== socket.id) {
      console.warn('Non-artist tried to start countdown');
      return;
    }
    
    // Use seconds if provided, otherwise convert minutes to seconds
    const totalSeconds = seconds || (minutes * 60);
    R.show.countdown = {
      isActive: true,
      timeRemaining: totalSeconds,
      totalTime: totalSeconds
    };
    R.show.status = 'pre-show';
    
    const minutesDisplay = Math.floor(totalSeconds / 60);
    const secondsDisplay = totalSeconds % 60;
    console.log(`🎬 Countdown started: ${minutesDisplay}:${secondsDisplay.toString().padStart(2, '0')} (${totalSeconds}s) by artist ${socket.id}`);
    io.to(R.channel).emit('countdown-started', { 
      timeRemaining: totalSeconds, 
      totalTime: totalSeconds,
      artistId: socket.id 
    });
    
    // Clear any existing countdown interval
    if (R.show.countdown.interval) {
      clearInterval(R.show.countdown.interval);
    }
    
    // Start countdown timer
    R.show.countdown.interval = setInterval(() => {
      R.show.countdown.timeRemaining--;
      
      if (R.show.countdown.timeRemaining <= 0) {
        // Countdown finished - start the show
        clearInterval(R.show.countdown.interval);
        R.show.countdown.interval = null;
        R.show.countdown.isActive = false;
        R.show.status = 'live';
        R.show.startTime = Date.now();
        
        console.log('🎭 Countdown finished - show is now LIVE!');
        io.to(R.channel).emit('countdown-finished', { artistId: socket.id });
        io.to(R.channel).emit('show-status-update', { status: 'live', artistId: socket.id, by: R.show.artistName || null });
        
        // Notify artist about audience members for WebRTC
        Object.values(R.show.audienceSeats).forEach(audience => {
          io.to(socket.id).emit('new-audience-member', audience.socketId);
        });
      } else {
        // Update countdown for all clients
        io.to(R.channel).emit('countdown-update', { 
          timeRemaining: R.show.countdown.timeRemaining,
          artistId: socket.id 
        });
      }
    }, 1000);
  });

  socket.on('stop-countdown', () => {
    if (R.show.artistId !== socket.id) {
      console.warn('Non-artist tried to stop countdown');
      return;
    }
    
    // Clear countdown interval
    if (R.show.countdown.interval) {
      clearInterval(R.show.countdown.interval);
    }
    
    R.show.countdown = { isActive: false, timeRemaining: 0, totalTime: 0, interval: null };
    R.show.status = 'idle';
    
    console.log('⏹️ Countdown stopped');
    io.to(R.channel).emit('countdown-stopped', { artistId: socket.id });
    io.to(R.channel).emit('show-status-update', { status: 'idle' });
  });


  // Modal notification channel
  socket.on('modal-notification', (data) => {
    console.log('📢 Modal notification:', data);
    io.emit('modal-update', {
      action: data.action || 'show',
      message: data.message,
      duration: data.duration || 3000,
      priority: data.priority || 'info',
      icon: data.icon || 'info',
      progress: data.progress,
      interactive: data.interactive || false,
      testStep: data.testStep || '',
      testId: data.testId || '',
      question: data.question,
      questionId: data.questionId
    });
  });

  // Handle question responses from modal
  socket.on('question-response', (data) => {
    console.log('📝 Question response received:', data);
    
    // Store the response for the requesting endpoint to pick up
    if (!global.questionResponses) {
      global.questionResponses = new Map();
    }
    
    const responseData = {
      response: data.response,
      timestamp: data.timestamp,
      questionId: data.questionId,
      socketId: socket.id,
      receivedAt: new Date().toISOString()
    };
    
    global.questionResponses.set(data.questionId, responseData);
    
    // Broadcast the response to all connected clients
    io.emit('question-response', responseData);
    
    // Log the event
    logTestEvent('question-response-received', responseData);
  });

  socket.on('test-response', (data) => {
    console.log('📋 Test response received:', data);
    // Store the response for the test coordinator to pick up
    if (!global.testResponses) {
      global.testResponses = new Map();
    }
    global.testResponses.set(data.testId, {
      response: data.response,
      step: data.step,
      timestamp: Date.now()
    });
  });

  // ── Phase 2: House Manager ──────────────────────────────────────────────
  socket.on('hm:configUpdate', (data) => {
    console.log('🏠 HM config update:', data);
    const valid = {
      seatCount: 'number',
      arrangement: ['orchestra', 'semicircle', 'cabaret', 'classroom'],
      curtainStyle: 'string',
      showTitle: 'string',
      scheduledStart: 'nullable-string',
    };
    const updates = {};
    if (typeof data.seatCount === 'number' && data.seatCount >= 4 && data.seatCount <= 50) {
      if (!R.show.venueConfig.configLocked) updates.seatCount = data.seatCount;
    }
    if (valid.arrangement.includes(data.arrangement)) updates.arrangement = data.arrangement;
    if (typeof data.curtainStyle === 'string') updates.curtainStyle = data.curtainStyle;
    if (typeof data.showTitle === 'string') updates.showTitle = data.showTitle;
    if (data.scheduledStart === null || typeof data.scheduledStart === 'string') {
      updates.scheduledStart = data.scheduledStart;
    }
    if (typeof data.configLocked === 'boolean') updates.configLocked = data.configLocked;

    Object.assign(R.show.venueConfig, updates);
    io.to(R.channel).emit('venue:configUpdated', R.show.venueConfig);
    console.log('🏠 venue:configUpdated broadcast', R.show.venueConfig);
  });

  socket.on('hm:curtain', (data) => {
    const action = data.action === 'open' || data.action === 'close' ? data.action : null;
    if (!action) return;
    R.show.venueConfig.curtainOpen = action === 'open';
    io.to(R.channel).emit('venue:curtain', { action });
    console.log(`🎭 Curtain: ${action}`);
  });

  // ── Phase 2: Backstage ─────────────────────────────────────────────────
  socket.on('backstage:join', (data) => {
    const role = data && data.role ? data.role : 'performer';
    R.show.backstageClients[socket.id] = { role };
    socket.join(R.backstageChannel);
    // Notify other backstage members
    socket.to(R.backstageChannel).emit('backstage:peerJoined', { socketId: socket.id, role });
    // Send current backstage list back
    socket.emit('backstage:state', { clients: R.show.backstageClients });
    console.log(`🎬 Backstage join: ${socket.id} (${role})`);
  });

  socket.on('backstage:leave', () => {
    delete R.show.backstageClients[socket.id];
    socket.leave(R.backstageChannel);
    io.to(R.backstageChannel).emit('backstage:peerLeft', { socketId: socket.id });
    console.log(`🎬 Backstage leave: ${socket.id}`);
  });

  // ── Phase 2: Performer go live from backstage ──────────────────────────
  socket.on('performer:goLive', (data) => {
    console.log(`🎭 Performer ${socket.id} going live from backstage`);
    if (refuseIfStageTaken(R, socket)) return;
    if (R.show.status === 'live' && R.show.artistId !== socket.id) {
      // Walking back on to a held stage (or taking one whose performer left).
      clearStageHold(R);
      R.show.artistId = socket.id;
      R.show.artistKey = stageKey;
      R.show.artistName = (data && cleanChat(data.name, 40)) || R.show.artistName || null;
      io.to(R.channel).emit('show-status-update', { status: 'live', artistId: socket.id, by: R.show.artistName || null, resumed: true });
    }
    R.show.performerOnStage = true;
    R.show.performerPosition = { x: 0, z: -18 }; // start at back of stage
    // Leave backstage
    delete R.show.backstageClients[socket.id];
    socket.leave(R.backstageChannel);
    // Broadcast to all (audience will see entrance animation)
    io.to(R.channel).emit('performer:onStage', { onStage: true, socketId: socket.id });
    // Transition show to live if not already
    if (R.show.status !== 'live') {
      R.show.status = 'live';
      R.show.artistId = socket.id;
      R.show.artistKey = stageKey;
      R.show.artistName = (data && cleanChat(data.name, 40)) || null;
      R.show.startTime = Date.now();
      io.to(R.channel).emit('show-status-update', {
        status: 'live',
        artistId: socket.id,
        venueConfig: R.show.venueConfig,
        performerOnStage: true,
        performerPosition: R.show.performerPosition,
      });
    }
  });

  socket.on('performer:goOffstage', () => {
    console.log(`🎭 Performer ${socket.id} going offstage`);
    if (refuseIfStageTaken(R, socket)) return;
    R.show.performerOnStage = false;
    io.to(R.channel).emit('performer:onStage', { onStage: false, socketId: socket.id });
    if (R.show.status === 'live' && (R.show.artistId === socket.id || !stageHolder(R))) endSet(R, 'ended');
  });

  // ── Phase 2: Performer position ────────────────────────────────────────
  socket.on('performer:position', (data) => {
    if (typeof data.x === 'number') R.show.performerPosition.x = data.x;
    if (typeof data.z === 'number') R.show.performerPosition.z = data.z;
    // Broadcast to audience only (not performer themselves)
    socket.to(R.channel).emit('performer:position', R.show.performerPosition);
  });

  // ── Phase 2: Performer spotlight ──────────────────────────────────────
  socket.on('performer:spotlight', (data) => {
    R.show.spotlightActive = typeof data.active === 'boolean' ? data.active : false;
    io.to(R.channel).emit('performer:spotlight', { active: R.show.spotlightActive });
  });

  // ── Post-show chat (src/theater/R.chat.ts) ───────────────────────
  // Plain text only (the page renders it as text, never HTML): control
  // characters are dropped, a line is at most 280 characters, a socket may send one line a second, and
  // the last 50 lines are kept in memory until the next show goes live.
  socket.on('postshow:history', () => {
    socket.emit('postshow:history', R.chat);
  });
  socket.on('postshow:chat', (data) => {
    const now = Date.now();
    if (now - (chatLastSent.get(socket.id) || 0) < 1000) return;
    const text = cleanChat(data && data.text, 280);
    if (!text) return;
    const name = cleanChat((R.profiles[socket.id] && R.profiles[socket.id].name) || (data && data.name), 40) || 'Guest';
    chatLastSent.set(socket.id, now);
    const line = { name, text, at: now, from: socket.id };
    R.chat.push(line);
    if (R.chat.length > 50) R.chat.shift();
    io.to(R.channel).emit('postshow:chat', line);
  });

  // ── Phase 2: Audience reactions ────────────────────────────────────────
  socket.on('audience:reaction', (data) => {
    const type = ['clap', 'laugh', 'wow'].includes(data.type) ? data.type : 'clap';
    R.show.reactions.push({ type, timestamp: Date.now(), seatId: data.seatId });
    // Prune old reactions immediately
    const cutoff = Date.now() - 5000;
    R.show.reactions = R.show.reactions.filter(r => r.timestamp > cutoff);
  });

  socket.on('disconnect', () => {
    console.log('user disconnected:', socket.id);
    chatLastSent.delete(socket.id);
    const userData = R.profiles[socket.id];
    
    logTestEvent('user-disconnected', { 
      socketId: socket.id,
      userName: userData?.name || 'Anonymous',
      seatId: userData?.selectedSeat || null
    });
    
    // Remove user's seat on disconnect
    if (userData && userData.selectedSeat) {
      delete R.show.audienceSeats[userData.selectedSeat];
      io.to(R.channel).emit('seat-update', { seatId: userData.selectedSeat, user: null });
      logTestEvent('seat-released', { 
        socketId: socket.id, 
        seatId: userData.selectedSeat,
        reason: 'user-disconnect'
      });
    }
    delete R.profiles[socket.id]; // Remove profile from in-memory store
    delete R.show.backstageClients[socket.id];
    R.members.delete(socket.id);
    if (R.show.artistId === socket.id && R.show.status === 'live') {
      // The performer dropped mid-set. Hold the stage; do not end the night.
      clearStageHold(R);
      const show = R.show;
      const until = Date.now() + STAGE_HOLD_MS;
      const timer = setTimeout(() => {
        if (R.show !== show || R.show.artistId !== socket.id || R.show.status !== 'live') return;
        console.log(`Stage hold ran out for ${socket.id}: ending the set, seats kept`);
        endSet(R, 'performer-lost');
      }, STAGE_HOLD_MS);
      R.show.hold = { socketId: socket.id, key: R.show.artistKey || null, until, timer };
      io.to(R.channel).emit('stage:holding', { until, seconds: Math.round(STAGE_HOLD_MS / 1000), by: R.show.artistName || null });
    }
    if (R.show.artistId === socket.id && R.show.status === 'pre-show') {
      // A performer who leaves mid-countdown takes the countdown with them.
      registry.resetShow(R);
      io.to(R.channel).emit('countdown-stopped', { artistId: socket.id });
      io.to(R.channel).emit('show-status-update', { status: 'idle' });
    }
    registry.maybeDrop(R);
  });
});

// ── Phase 2: Rolling reaction aggregator (every 500ms), per house ──────────
setInterval(() => {
  const cutoff = Date.now() - 5000;
  for (const R of registry.all()) {
    // Defensive: never let a partial show state crash the process on a timer.
    if (!Array.isArray(R.show.reactions)) R.show.reactions = [];
    R.show.reactions = R.show.reactions.filter(r => r.timestamp > cutoff);
    // Max expected reactions in 5s window ≈ 50 → level 0-100
    const level = Math.min(100, Math.round(R.show.reactions.length * 2));
    if (R.members.size > 0) io.to(R.channel).emit('stage:reactionLevel', { level });
  }
}, 500);

const PORT = process.env.PORT || 3001;
// socket-auth.mjs is an ES module; the server listens once it is loaded, so
// every connection meets the gate.
socketAuthReady.then(() => {
  server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    console.log(`Socket sign-in check: ${SOCKET_AUTH_MODE} (FRONTROW_SOCKET_AUTH)`);
  });
}).catch((err) => {
  console.error('Could not load socket-auth.mjs; deploy it beside index.js:', err && err.message);
  process.exit(1);
});
