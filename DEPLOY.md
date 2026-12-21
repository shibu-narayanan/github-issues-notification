# Deploy and production test

The source is in [shibu-narayanan/github-issues-notification](https://github.com/shibu-narayanan/github-issues-notification). This document is the remaining work: publish an image, run it on Kubernetes, point the GitHub organization webhook at it, and confirm production behavior.

Do not commit the Slack webhook URL, the GitHub webhook secret, or a `.env` file. The repository is public.

## 1. Collect these values

| Item | Where it comes from |
| --- | --- |
| Kubernetes cluster and namespace | The cluster that will run the notifier |
| Container registry | The registry those nodes can pull from |
| Public hostname | For example `webhooks.example.com` |
| TLS certificate | The certificate the Ingress will serve |
| Slack channel | The channel that should receive new-issue alerts |
| GitHub organization | The organization whose opened issues should notify Slack |

The manifests in `k8s/` assume Amazon EKS, Amazon ECR, and the AWS Load Balancer Controller. If the cluster is a different Kubernetes distribution, keep the Deployment and Service, and replace the image name and Ingress with the registry and ingress controller that cluster already uses.

## 2. Create the Slack incoming webhook

1. Open [api.slack.com/apps](https://api.slack.com/apps) and choose **Create New App**, then **From scratch**.
2. Name the app, select the workspace, and create it.
3. Open **Incoming Webhooks** and turn **Activate Incoming Webhooks** on.
4. Choose **Add New Webhook to Workspace**, select the channel, and allow access.
5. Copy the webhook URL. It looks like `https://hooks.slack.com/services/...`.

Treat that URL as a secret.

## 3. Create the GitHub webhook secret

Generate a long random string and store it with the Slack URL. The same string is used in two places:

- Kubernetes Secret `github-slack-secrets`, key `GITHUB_SECRET`
- GitHub organization webhook **Secret**

The current service skips signature checks when `GITHUB_SECRET` is empty. Set the secret before the endpoint is reachable from the internet.

```bash
openssl rand -hex 32
```

## 4. Build and publish the image

From the repository root, build the image and tag it with the git commit. A commit tag makes the running version obvious and gives you a rollback target.

```bash
git rev-parse --short HEAD
docker build -t github-slack-notifier:$(git rev-parse --short HEAD) .
```

Push that tag to the registry the cluster uses.

Amazon ECR, when the cluster is EKS:

```bash
export AWS_REGION=<REGION>
export AWS_ACCOUNT_ID=<ACCOUNT_ID>
export IMAGE_TAG=$(git rev-parse --short HEAD)
export IMAGE_URI=$AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com/github-slack-notifier:$IMAGE_TAG

aws ecr create-repository --repository-name github-slack-notifier --region "$AWS_REGION"
aws ecr get-login-password --region "$AWS_REGION" \
  | docker login --username AWS --password-stdin "$AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com"

docker tag github-slack-notifier:$IMAGE_TAG "$IMAGE_URI"
docker push "$IMAGE_URI"
```

Docker Hub, when the cluster pulls from Docker Hub:

```bash
export IMAGE_TAG=$(git rev-parse --short HEAD)
docker tag github-slack-notifier:$IMAGE_TAG <DOCKERHUB_USER>/github-slack-notifier:$IMAGE_TAG
docker push <DOCKERHUB_USER>/github-slack-notifier:$IMAGE_TAG
```

A private registry needs an image pull secret on the cluster. The image itself contains no Slack or GitHub secrets.

## 5. Deploy to Kubernetes

Point `kubectl` at the target cluster and confirm it answers:

```bash
kubectl config current-context
kubectl get nodes
```

Create the Secret directly in the cluster. Do not put the real values in `k8s/deployment.yaml`, and do not apply the placeholder Secret at the top of that file. A later apply of those placeholders would overwrite the real Secret.

```bash
kubectl create secret generic github-slack-secrets \
  --from-literal=SLACK_WEBHOOK_URL='https://hooks.slack.com/services/...' \
  --from-literal=GITHUB_SECRET='the-random-string-from-step-3'
```

Edit the Deployment image in `k8s/deployment.yaml` to the tag you pushed. Then apply only the Deployment and the Service. One way to do that is to apply the file after the Secret already exists, with the placeholder Secret removed from the file you apply.

```bash
kubectl apply -f k8s/deployment.yaml
kubectl rollout status deployment/github-slack-notifier
kubectl get pods -l app=github-slack-notifier
```

The pod is ready when it is `Running` and the readiness probe on `/healthz` succeeds.

If you change the Secret later, restart the Deployment. The process reads those values only at startup.

```bash
kubectl rollout restart deployment/github-slack-notifier
```

## 6. Publish an HTTPS URL

GitHub organization webhooks require a public HTTPS URL. The Service listens on port 80 and forwards to container port 3000. The load balancer health check must use `/healthz`, because `/` returns 404.

For EKS with the AWS Load Balancer Controller:

1. Confirm the controller and an IngressClass named `alb` exist.
2. Issue or select an ACM certificate for the public hostname.
3. Edit `k8s/ingress.yaml`: set `spec.ingressClassName: alb`, the hostname, and the certificate ARN.
4. Apply the Ingress and wait until it has an address.

```bash
kubectl apply -f k8s/ingress.yaml
kubectl get ingress github-slack-notifier
```

5. Create a DNS record from the hostname to that load balancer address.
6. Confirm TLS from outside the cluster:

```bash
curl -i https://<your-host>/healthz
```

Expect `HTTP/2 200` and body `OK`.

For another ingress controller, route `https://<your-host>/webhook` and `https://<your-host>/healthz` to Service `github-slack-notifier` port 80, and use `/healthz` as the health-check path.

## 7. Add the GitHub organization webhook

In the GitHub organization: **Settings → Webhooks → Add webhook**.

| Field | Value |
| --- | --- |
| Payload URL | `https://<your-host>/webhook` |
| Content type | `application/json` |
| Secret | The same string stored as `GITHUB_SECRET` |
| SSL verification | Enabled |
| Events | **Let me select individual events**. Clear **Pushes**. Select **Issues**. |
| Active | Checked |

Save the webhook. GitHub immediately sends a `ping` delivery.

## 8. Production test

Run these checks against the public hostname, in this order.

### Endpoint checks

```bash
curl -i https://<your-host>/healthz
curl -i -X POST https://<your-host>/webhook \
  -H 'Content-Type: application/json' \
  -H 'X-GitHub-Event: ping' \
  -d '{}'
```

- `/healthz` returns `200` and `OK`.
- The unsigned `POST` returns `401` and `Invalid signature`.

### GitHub delivery checks

In the organization webhook, open **Recent Deliveries**.

- The `ping` delivery shows `200`.
- Redeliver that ping. It stays `200`, and Slack receives nothing.

A `401` means the GitHub secret and `GITHUB_SECRET` differ. A timeout, `404`, or `502` means DNS, TLS, the Ingress, or the pod is not serving `/webhook`.

### Issue checks

Use one repository in the organization and a clearly marked test issue.

1. Open the issue. GitHub records `200`, and Slack shows one message with the repository, issue number, title, link, and opener.
2. Edit or close that issue. GitHub records `200`, and Slack receives no second message.
3. Open a pull request in the same repository. This service notifies on `issues` with `action === "opened"`, so the pull request should not create a Slack alert.

### If a check fails

```bash
kubectl get pods -l app=github-slack-notifier
kubectl logs deployment/github-slack-notifier
kubectl describe ingress github-slack-notifier
```

Look for `Invalid signature`, `Slack webhook failed`, or `Webhook error`. A GitHub `200` with no Slack message means the event was not an opened issue, or Slack rejected the webhook URL.

## 9. Done when

- `https://<your-host>/healthz` returns `200`.
- An unsigned webhook `POST` returns `401`.
- The GitHub `ping` delivery returns `200`.
- One opened test issue produces exactly one Slack message.
- Closing or editing that issue produces no Slack message.

## Current manifest placeholders

Replace these before the first production apply:

- `k8s/deployment.yaml`: the Secret values, and the `image` field
- `k8s/ingress.yaml`: `webhooks.yourdomain.com`, the ACM certificate ARN, and the ingress class if the cluster does not use the AWS Load Balancer Controller
