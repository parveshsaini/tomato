---
name: deploy
description: How to release, check and roll back the live site, add a setting to it, and find out what went wrong there. Use it when something must go live or come back, when a deploy job is red, when code needs a new environment variable, or before touching anything in deploy/ or on the server.
---

# Deploy

A merge into `main` is the release. `.github/workflows/ci.yml` tests the code, starts the images the way the server does, releases them, and runs the contract tests against the live site. If they fail, the version before comes back and the run is red.

On the server, as root:

| Where | What |
|---|---|
| `/srv/tomato` | This repository, at the commit that is live. Never edit files here |
| `/etc/tomato.env` | Settings and secrets. Not in Git, so nothing else has a copy |
| `docker compose --project-name tomato-production ...` | `ps` shows the services, `logs --since 10m gateway` what one said |

## Add a setting

The Compose file refuses to start without a setting it marks with `:?`, and a service stops if one it needs is missing. So add it to the server **before** the merge. Otherwise the release fails, and the old version comes back.

1. `deploy/compose.yaml`: pass it only to the services that read it. A name without a value is passed on if it is set, and left out if it isn't.
2. `.env.example` and the settings check in the service's `main.ts`.
3. `.github/workflows/ci.yml`: a harmless value, where it writes `/etc/tomato.env`.
4. The server's `/etc/tomato.env`, typed there by whoever owns the secret.

## Switch between the fake LLM and the real ones

While `MOCK_PROVIDER_URL` is in `/etc/tomato.env`, the gateway answers with the fake LLM. Without it, the gateway needs `OPENAI_API_KEY`, `GEMINI_API_KEY` and `ANTHROPIC_API_KEY`, and doesn't start if one is missing. Run `/srv/tomato/deploy/start.sh` after a change, then the contract tests below, once with each `--model`.

## What strangers can do

The live site is a demo, open to everyone: `OPEN_DASHBOARD=true` lets every visitor use the dashboard and change any team. Without that line in `/etc/tomato.env`, the dashboard asks for `ADMIN_PASSWORD`. Run `deploy/start.sh` after a change.

| Spent through | Limited by |
|---|---|
| The test endpoints | `EVAL_DAILY_CAP_USD` for all test teams together, 5 dollars a day if it isn't set |
| The refund agent | The monthly budget of its team |
| A team made on the dashboard | Its own budget. If it has none, only what the providers let us spend |

## Check

```sh
pnpm contract https://tomato.parveshsaini.com                                    # what callers get
ssh root@tomato.parveshsaini.com git -C /srv/tomato log --oneline -1             # what is live
ssh root@tomato.parveshsaini.com docker compose --project-name tomato-production ps
```

## Roll back

```sh
ssh root@tomato.parveshsaini.com /srv/tomato/deploy/release.sh <full commit hash>
```

It takes any commit on `main` that was live before, and needs a few seconds. The next merge goes live as usual, so also revert the bad commit through a pull request.

The database doesn't go back. So a migration may only add things: the version before must still work with the new tables. Remove an old column one release after the last code that used it.

## Traps

- **Never run `docker compose down --volumes` there.** It deletes the database and the HTTPS certificate, and Let's Encrypt gives out only five a week for one hostname.
- **Never publish a port except Caddy's.** Docker opens published ports to the internet, past the server's own firewall.
- **Don't add `flush_interval -1` to the Caddyfile.** Many guides suggest it for streams, but then Caddy no longer tells us that a caller has left.
- **Once the test teams' daily budget is used up, a release fails.** Its contract tests get a 429 with the code `daily_cap_reached`, and the version before comes back. Wait until midnight in India, or raise `EVAL_DAILY_CAP_USD`.
- **A red `deploy` job doesn't always mean a broken site.** Read which step failed: after "Go back to the version before", the old version is live.
