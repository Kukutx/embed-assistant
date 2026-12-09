# Deploy from GitHub Actions over SSH

The [Deploy workflow](../../.github/workflows/deploy.yml) upgrades your own server after each release (and when you run it by hand), with no machine of yours in between. The [Operations workflow](../../.github/workflows/operations.yml) runs everyday tasks the same way: `status` (version and health, containers, memory, disk, latest backups) and `backup` (a database backup now). It logs in with a key that can do one thing on the server: run the actions you put in `/etc/deploy-gate/`. A leaked key cannot open a shell, copy files or forward ports. One server can host several apps, each with its own action.

## On the server (once, as root)

```bash
useradd --create-home --shell /bin/bash deploy
curl -fsSL https://raw.githubusercontent.com/Kukutx/m-ai-a/main/deploy/ssh-deploy/deploy-gate.sh -o /usr/local/bin/deploy-gate
chmod 755 /usr/local/bin/deploy-gate
install -d -m 755 /etc/deploy-gate
echo 'deploy ALL=(root) NOPASSWD: /etc/deploy-gate/*' > /etc/sudoers.d/deploy-gate && chmod 440 /etc/sudoers.d/deploy-gate

# The actions for this app (single-server install): upgrade, plus status and backup for the Operations workflow.
printf '#!/bin/sh\nexec /opt/m-ai-a/upgrade.sh "$@"\n' > /etc/deploy-gate/m-ai-a
printf '#!/bin/sh\nexec /opt/m-ai-a/status.sh\n' > /etc/deploy-gate/m-ai-a-status
printf '#!/bin/sh\nexec /opt/m-ai-a/backup.sh\n' > /etc/deploy-gate/m-ai-a-backup
chmod 755 /etc/deploy-gate/m-ai-a*

# A new key, allowed to run the gate only, and through it only these actions:
ssh-keygen -t ed25519 -N '' -C github-deploy -f /root/github-deploy
install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
echo "command=\"/usr/local/bin/deploy-gate m-ai-a m-ai-a-status m-ai-a-backup\",restrict $(cat /root/github-deploy.pub)" > /home/deploy/.ssh/authorized_keys
chown deploy:deploy /home/deploy/.ssh/authorized_keys && chmod 600 /home/deploy/.ssh/authorized_keys
```

Then copy `/root/github-deploy` (the private key) into the repository secret below and delete both key files from the server.

## In the repository (Settings, Secrets and variables, Actions)

| Name | Kind | Value |
| --- | --- | --- |
| `DEPLOY_HOST` | variable | the server's name or IP; the workflow does nothing while it is unset |
| `DEPLOY_KNOWN_HOSTS` | variable | the server's host key line, from `ssh-keyscan -t ed25519 <host>` run where you trust the network |
| `DEPLOY_SSH_KEY` | secret | the private key made above |
| `DEPLOY_USER` | variable, optional | default `deploy` |
| `DEPLOY_ACTION` | variable, optional | default `m-ai-a`; Operations runs `<action>-status` and `<action>-backup` |

The workflow runs `ssh deploy@<host> m-ai-a <version>`, which runs [`upgrade.sh`](../single-server/upgrade.sh): it pulls that version, waits until the server is ready, checks the version it reports and then runs `after-upgrade.sh` when you have one (for example an evaluation suite). The workflow's log is visible to everyone who can see the repository, so keep that script's output free of private data.

Another app on the same server gets its own `/etc/deploy-gate/<name>` and its own key, whose `authorized_keys` line names only that action (`command="/usr/local/bin/deploy-gate <name>",restrict ...`); its workflow runs `ssh deploy@<host> <name> [argument]`. A key can run only the actions its line lists.

For a second safeguard, put the secret in a GitHub environment (Settings, Environments) instead of the repository, limited to the `main` branch or with required reviewers, and add `environment: <name>` to the job.

### Set up before 1.0.45

Servers set up before 1.0.45 have the actions `embed-assistant`, `embed-assistant-status` and `embed-assistant-backup`, and their deploy key may run only those. Nothing has to change: without `DEPLOY_ACTION`, the workflows ask for `m-ai-a` first and, when the key may not run it, for `embed-assistant` (until 1.0.48). Running [`install.sh`](../single-server/install.sh) again adds the `m-ai-a` actions and makes the old ones aliases of them. To move the key to the new names, replace the three old names with `m-ai-a m-ai-a-status m-ai-a-backup` in the key's `command=` line in `/home/deploy/.ssh/authorized_keys`.

Going back to a version before 1.0.45 with the workflow (version `1.0.44`) is safe once `install.sh` has been run again: the server's `upgrade.sh` then moves the stored secrets back first. With an `upgrade.sh` from before 1.0.45, follow [these steps](../single-server/README.md#going-back-to-a-version-before-1045) on the server instead.
