// A stand-in for Twilio's Messages API, for tests. Records texts; GET /__messages lists them.
const http = require('http');
const port = Number(process.argv[2] || 4700);
const SID = 'AC' + '0'.repeat(32), TOKEN = 'tw-secret';
const sent = [];
http.createServer((req, res) => {
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
    if (req.url === '/__messages') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(sent)); }
    if (req.method === 'POST' && req.url === `/2010-04-01/Accounts/${SID}/Messages.json`) {
      const auth = Buffer.from(String(req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
      if (auth !== `${SID}:${TOKEN}`) { res.statusCode = 401; return res.end(JSON.stringify({ code: 20003, message: 'Authenticate' })); }
      const f = new URLSearchParams(body);
      sent.push({ to: f.get('To'), from: f.get('From'), body: f.get('Body') });
      res.statusCode = 201; res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ sid: 'SM' + sent.length }));
    }
    res.statusCode = 404; res.end('{}');
  });
}).listen(port, '127.0.0.1');
