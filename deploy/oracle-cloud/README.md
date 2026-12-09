# Oracle Cloud (Always Free)

Creates an Arm VM (`VM.Standard.A1.Flex`, 1 OCPU and 6 GB by default, inside the
Always Free allowance) and installs the server on it with
[`single-server/install.sh`](../single-server/).

1. Open **Cloud Shell** in the Oracle Cloud console (the `>_` icon at the top).
2. Run, with the SSH public key that should be able to log in:

   ```bash
   bash <(curl -fsSL https://raw.githubusercontent.com/Kukutx/m-ai-a/main/deploy/oracle-cloud/create-vm.sh) "ssh-ed25519 AAAA..."
   ```

   It creates a VCN with ports 22, 80 and 443 open, launches the VM and retries
   every minute while the region reports "Out of host capacity" (up to 3 hours,
   `RETRY_MINUTES`). It prints the public IP at the end.
3. About five minutes later the console is at `https://<ip-with-dashes>.sslip.io/admin/`.
   The first admin key is in `/opt/m-ai-a/first-run.txt` on the VM.
4. Add model keys: copy a file with `KEY=value` lines to the VM and run the
   installer again (it keeps the database and merges the keys):

   ```bash
   scp keys.env ubuntu@<ip>:/tmp/keys.env
   ssh ubuntu@<ip> 'sudo KEYS_FILE=/tmp/keys.env bash /root/install.sh && rm /tmp/keys.env'
   ```

Settings: `NAME`, `OCPUS`, `MEMORY_GB`, `RETRY_MINUTES`, `COMPARTMENT_ID`
(default: the tenancy root). Running it again reuses the network and does
nothing if the instance exists. `NAME` is `m-ai-a`; a VM or network made before
1.0.45 is named `embed-assistant`, and both scripts find it under that name
(the bucket `embed-assistant-backups` too) until 1.0.48.
The VM runs the [single-server kit](../single-server/): to go back to a version
before 1.0.45, follow [its steps](../single-server/README.md#going-back-to-a-version-before-1045).

## Off-site backups

The VM keeps 14 daily backups on its own disk. To also keep a copy in Object
Storage (free up to 20 GB), run in Cloud Shell:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/Kukutx/m-ai-a/main/deploy/oracle-cloud/offsite-backup.sh)
```

It creates a private bucket `m-ai-a-backups` and a write-only
pre-authenticated request for it, and stores that URL in the VM's instance
metadata, where the daily `backup.sh` finds it. Nothing has to be copied to the
VM. The upload URL can add files but cannot read, list or delete them. A bucket
lifecycle rule deletes copies older than 35 days (`KEEP_DAYS`), so data you
erase does not live on in old backups; it adds the IAM policy Object Storage
needs to run that rule.
