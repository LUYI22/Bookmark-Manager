const path = require('node:path');
const http = require('node:http');
const express = require('express');
const hostCheck = require('../host-check');

// Loopback only by default: the app has no login. Set HOST to opt in to network access.
const HOST = process.env.HOST || '127.0.0.1';
const PORT = 8080;
const BACKEND_HOST = '127.0.0.1';
const BACKEND_PORT = 3001;
const app = express();

// Must run before the proxy, which replaces the Host header.
app.use(hostCheck);

app.use('/api', (req, res) => {
  const proxyReq = http.request(
    {
      host: BACKEND_HOST,
      port: BACKEND_PORT,
      path: req.originalUrl,
      method: req.method,
      headers: { ...req.headers, host: `${BACKEND_HOST}:${BACKEND_PORT}` },
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode, proxyRes.headers);
      proxyRes.pipe(res);
    }
  );
  proxyReq.on('error', () => {
    res.status(502).json({ error: 'Backend unavailable' });
  });
  req.pipe(proxyReq);
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`Bookmark frontend listening on http://${HOST}:${PORT}`);
});
