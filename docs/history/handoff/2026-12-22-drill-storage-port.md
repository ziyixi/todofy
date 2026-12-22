# The clean-host drill's own storage port

Branch: claude/drill-port-1797949800
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The clean-host drill's storage stand-in listens on port 9443, and two NAT rules on the disposable host hand it what is
  sent to port 443 of the node address, from pods and from the host. The backup code accepts an https origin only
  without a port, so the address it asks stays as it was.
- Why: some hosted runners have a program of their own on port 443. The drill then ended with
  `DRILL_STAND_INS_FAILED` and `EADDRINUSE` before it installed anything: at least three of the eleven failures of
  2026-12-22, two of them in the last three runs. The error line named the program, `outbound-proxy`.

## Evidence

- Local: `//tools/vps-bootstrap/drill/tests:test_drill` passes. In a network namespace with another program on port 443,
  the host and a pod behind a virtual link both reach the stand-in at the node address's port 443, and 127.0.0.1:443
  still reaches the other program.
- The branch changes the drill, so its own run of the drill checks the rest.

## After the merge

Nothing to do. One other failure of that day had a cause outside the repository: the install reads Newsletter's content
configuration from GitHub without signing in, and the runner's shared address had used up GitHub's hourly limit
(`CONFIG_GITHUB_ACCESS_OR_RATE_LIMIT`).
