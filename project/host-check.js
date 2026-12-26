const net = require('node:net');

// Extra hostnames to accept, e.g. ALLOWED_HOSTS=my-mac.local,bookmarks.lan
const allowedHosts = new Set(
  (process.env.ALLOWED_HOSTS || '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean)
);
allowedHosts.add('localhost');

function isAllowedHost(header) {
  const match = /^(?:\[([^\]]+)\]|([^:]+))(?::\d+)?$/.exec(header || '');
  if (!match) return false;
  const hostname = (match[1] || match[2]).toLowerCase();
  return net.isIP(hostname) !== 0 || allowedHosts.has(hostname);
}

// Blocks DNS rebinding, where a malicious site points its own domain at this
// machine to get around the browser's same-origin policy. The attack needs a
// domain name, so IP addresses are safe to accept.
function hostCheck(req, res, next) {
  if (isAllowedHost(req.headers.host)) return next();
  res.status(403).json({ error: 'host not allowed; add it to ALLOWED_HOSTS to permit it' });
}

module.exports = hostCheck;
