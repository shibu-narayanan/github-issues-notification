const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const SLACK_WEBHOOK_URL = process.env.SLACK_WEBHOOK_URL;
const GITHUB_SECRET = process.env.GITHUB_SECRET;
const MAX_BODY_BYTES = 1024 * 1024;

function verifySignature(payload, signature) {
  if (!GITHUB_SECRET) return true;
  if (!signature || typeof signature !== 'string') return false;

  const digest = 'sha256=' + crypto.createHmac('sha256', GITHUB_SECRET).update(payload).digest('hex');
  const expected = Buffer.from(digest);
  const received = Buffer.from(signature);
  if (expected.length !== received.length) return false;
  return crypto.timingSafeEqual(expected, received);
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(body);
}

function escapeMrkdwn(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/healthz' || req.url === '/healthz/')) {
    return send(res, 200, 'OK');
  }

  const path = (req.url || '').split('?')[0];
  if (req.method !== 'POST' || path !== '/webhook') {
    return send(res, 404, 'Not Found');
  }

  const chunks = [];
  let size = 0;
  let tooLarge = false;

  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      tooLarge = true;
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  req.on('error', (err) => {
    console.error('Request error:', err);
    if (!res.headersSent) send(res, 400, 'Bad Request');
  });

  req.on('end', async () => {
    if (tooLarge) return send(res, 413, 'Payload Too Large');
    if (res.headersSent) return;

    const body = Buffer.concat(chunks);

    try {
      const signature = req.headers['x-hub-signature-256'];
      if (!verifySignature(body, signature)) {
        return send(res, 401, 'Invalid signature');
      }

      const event = req.headers['x-github-event'];
      const data = JSON.parse(body.toString('utf8'));

      if (event === 'ping') {
        console.log('Received GitHub ping');
      }

      if (event === 'issues' && data.action === 'opened') {
        if (!SLACK_WEBHOOK_URL) {
          console.error('SLACK_WEBHOOK_URL is not set');
          return send(res, 500, 'Internal Server Error');
        }

        const repo = data.repository || {};
        const issue = data.issue || {};
        const login = data.sender && data.sender.login;

        const slackPayload = {
          text: `🚨 New Issue in ${repo.full_name}: ${issue.title}`,
          blocks: [
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: [
                  `🚨 *New Issue in <${repo.html_url}|${escapeMrkdwn(repo.full_name)}>*`,
                  `*<${issue.html_url}|#${issue.number} ${escapeMrkdwn(issue.title)}>*`,
                  `Opened by \`${escapeMrkdwn(login)}\``,
                ].join('\n'),
              },
            },
          ],
        };

        const slackRes = await fetch(SLACK_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(slackPayload),
        });

        if (!slackRes.ok) {
          const detail = await slackRes.text();
          console.error('Slack webhook failed:', slackRes.status, detail.slice(0, 500));
          return send(res, 502, 'Bad Gateway');
        }
      }

      return send(res, 200, 'OK');
    } catch (err) {
      console.error('Webhook error:', err);
      if (!res.headersSent) return send(res, 500, 'Internal Server Error');
    }
  });
});

server.listen(PORT, () => {
  console.log(`Listening on port ${PORT}`);
  if (!GITHUB_SECRET) {
    console.warn('GITHUB_SECRET is not set; signature verification is disabled');
  }
  if (!SLACK_WEBHOOK_URL) {
    console.warn('SLACK_WEBHOOK_URL is not set; opened-issue events will fail');
  }
});
