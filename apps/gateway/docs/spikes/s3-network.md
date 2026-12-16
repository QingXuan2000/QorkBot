# S3 Bubblewrap Network Boundary Probe

Date: 2026-12-11  
Host: Ubuntu 26.04.1 on WSL2; see [S1 environment report](s1-wsl-environment.md).  
Runner: `apps/gateway/native/spikes/s3-network/run.mjs`

## Reproduction

```sh
cd /mnt/c/Users/QingXuanJun/Documents/Projects/JSProjects/QorkBot
node apps/gateway/native/spikes/s3-network/run.mjs
```

The probe starts ephemeral TCP and filesystem Unix-socket canaries on the host. From a minimal Bubblewrap root using `--unshare-all`, it attempts direct and proxy-routed TCP access to the host canary, direct TCP to `1.1.1.1:80`, and access to the host Unix socket under `/tmp`. It also keeps a synthetic file descriptor open in the parent and checks the target's `/proc/self/fd/3` both when the descriptor is not forwarded and when it is explicitly mapped to child FD 3. The sandbox environment is cleared before assigning only `PATH` and any synthetic proxy variables.

## Result and limits

The WSL probe passed its network and default-launch checks: host loopback was unreachable directly and through the configured proxy, direct TCP to the external IP failed, the Unix socket was hidden by the sandbox root, the default spawn did not forward the parent's descriptor, and both canaries recorded zero connections. Using `--connect-only` makes the network test depend on connection establishment instead of HTTP status or TLS certificate behavior. Explicitly mapping the parent descriptor to child FD 3 made it visible inside the sandbox. Therefore the production launcher must not forward arbitrary descriptors; this probe does not establish a safe explicit-FD policy. This supports a Bubblewrap `network=none` candidate in this WSL environment and checks that the tested proxy route does not fall back to host networking.

This does not establish a production sandbox policy or prove isolation from every host socket, descriptor, DNS route, kernel interface, or future Bubblewrap configuration. It does not replace the intended Ubuntu reference-host probe or adversarial tests. Native capabilities remain disabled pending the complete S2/S3 execution-path evidence.
