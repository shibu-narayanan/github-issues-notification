# GitHub organization issue alerts to Slack

Lightweight Node.js service that receives a GitHub organization webhook, checks the `X-Hub-Signature-256` HMAC, and posts a Slack message when an issue is opened (`issues` + `action === "opened"`). Ping events and every other event return `200` without calling Slack.

## Slack app

1. Open [api.slack.com/apps](https://api.slack.com/apps) and choose **Create New App > From scratch**.
2. Name the app (for example `GitHub Org Alerts`), pick the workspace, and create it.
3. Open **Incoming Webhooks** and turn **Activate Incoming Webhooks** on.
4. Choose **Add New Webhook to Workspace**, pick the channel, and allow access.
5. Copy the webhook URL (`https://hooks.slack.com/services/...`).

## Run locally

Requires Node.js 22 (global `fetch`).

```bash
cp .env.example .env
# edit SLACK_WEBHOOK_URL and GITHUB_SECRET

export $(grep -v '^#' .env | xargs)
node server.js
```

`GET /healthz` returns `200 OK`. `POST /webhook` is the GitHub endpoint.

Leave `GITHUB_SECRET` unset only on a machine that is not reachable from the internet. Without it, signature checks are skipped.

## Build and push to ECR

```bash
aws ecr create-repository --repository-name github-slack-notifier --region <REGION>

aws ecr get-login-password --region <REGION> \
  | docker login --username AWS --password-stdin <YOUR_AWS_ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com

docker build -t github-slack-notifier .
docker tag github-slack-notifier:latest \
  <YOUR_AWS_ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com/github-slack-notifier:latest
docker push \
  <YOUR_AWS_ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com/github-slack-notifier:latest
```

## Deploy to EKS

Edit `k8s/deployment.yaml`:

- `SLACK_WEBHOOK_URL` — the Slack incoming webhook
- `GITHUB_SECRET` — a long random string (this same value goes in the GitHub webhook)
- `image` — the ECR URI you pushed

Do not commit real secret values. Prefer creating the Secret out of band and removing the Secret document from the applied file:

```bash
kubectl create secret generic github-slack-secrets \
  --from-literal=SLACK_WEBHOOK_URL='https://hooks.slack.com/services/...' \
  --from-literal=GITHUB_SECRET='your-random-secret-string'
```

Apply the workload:

```bash
kubectl apply -f k8s/deployment.yaml
```

Expose it with your existing ALB Ingress Controller. `k8s/ingress.yaml` is a starting point: set the hostname and ACM certificate ARN, then apply it. The Service listens on port 80 and forwards to container port 3000. The ALB health check path is `/healthz` because `/` returns 404.

```bash
kubectl apply -f k8s/ingress.yaml
```

## GitHub organization webhook

In the organization: **Settings > Webhooks > Add webhook**.

| Field | Value |
| --- | --- |
| Payload URL | `https://webhooks.yourdomain.com/webhook` |
| Content type | `application/json` |
| Secret | the same string as `GITHUB_SECRET` |
| Events | **Let me select individual events**, uncheck **Pushes**, check **Issues** |
| Active | checked |

GitHub sends a `ping` after you save. **Recent Deliveries** should show `200`. Opening an issue in any repo in the organization posts to Slack. Other issue actions (closed, edited, labeled) are ignored.
