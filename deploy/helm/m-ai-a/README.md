# Helm chart

How to install it and its settings: [docs/operations.md](../../../docs/operations.md) and [`values.yaml`](values.yaml).

## Releases installed before 1.0.45

Before 1.0.45 the chart was named `embed-assistant`. That name is part of every resource name and of the Deployments' selector, which cannot change. Upgrade such a release with `--set nameOverride=embed-assistant`, and keep the value in its values file: its resources keep their names. Without it, `helm upgrade` stops before changing anything and says so. Tools that render the chart without a cluster (`helm template`, Argo CD) do not stop: add the value before the first sync.

## Going back to a version before 1.0.45

Ten minutes after they start, 1.0.45 pods move the stored secrets (model connection API keys, action, MCP server and knowledge source headers, webhook and widget identity secrets, the single sign-on client secret) to a key that earlier versions cannot read. Before going back, move them back with the 1.0.45 image while no 1.0.45 pod runs, in this order (add `-n <namespace>`; `<name>` is the release's full name, such as `ga-m-ai-a`):

1. Stop the 1.0.45 pods, and wait until none is left:

   ```sh
   kubectl scale deploy/<name> deploy/<name>-worker --replicas=0   # -worker only with worker.separate
   kubectl wait --for=delete pod -l app.kubernetes.io/instance=<release> --timeout=5m
   ```

2. Move the secrets back, with the release's Secret (`existingSecret`, or `<name>` when the values hold `secrets`):

   ```sh
   kubectl run m-ai-a-secrets-back --restart=Never --image=ghcr.io/kukutx/m-ai-a:1.0.45 --overrides='{"spec":{"containers":[{"name":"m-ai-a-secrets-back","image":"ghcr.io/kukutx/m-ai-a:1.0.45","command":["node","dist/cli/rotateSecrets.js","--before-1.0.45"],"envFrom":[{"secretRef":{"name":"<Secret>"}}],"securityContext":{"runAsNonRoot":true,"runAsUser":1000,"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]},"seccompProfile":{"type":"RuntimeDefault"}}}]}}'
   kubectl wait --for=jsonpath='{.status.phase}'=Succeeded pod/m-ai-a-secrets-back --timeout=5m
   kubectl logs pod/m-ai-a-secrets-back   # ends with "Done."
   kubectl delete pod/m-ai-a-secrets-back
   ```

3. Go back, and start the pods again when `autoscaling.enabled` is on (the rollback keeps the 0 replicas of step 1 then):

   ```sh
   helm rollback <release> <revision>
   kubectl scale deploy/<name> --replicas=<autoscaling.minReplicas>
   ```

The order matters: a 1.0.45 pod still running would move the secrets forward again. An earlier version started without step 2 answers, but cannot use those secrets: its log and the console's *Overview → Health and forecast* list them, and nothing is lost. Do not rotate or re-enter these secrets on the earlier version: it says the widget's identity secret must be rotated, and rotating it breaks every site backend that signs user tokens with it. Do steps 1 and 2, then start its pods again.
