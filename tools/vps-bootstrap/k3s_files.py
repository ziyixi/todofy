"""K3s's host files as the bundle carries them in units/: its service, configuration, firewall and node address."""

import json

import firewall
import node_address

SERVICE = (
    """[Unit]
Description=Personal cloud K3s server
Wants=network-online.target
After=network-online.target
"""
    + node_address.K3S_DEPENDENCY
    + """[Service]
Type=notify
ExecStartPre=-/usr/sbin/iptables -w 5 -D INPUT -j PCLOUD-K3S
ExecStartPre=/usr/sbin/iptables-restore --noflush --wait 5 /etc/rancher/k3s/firewall.v4
ExecStartPre=-/usr/sbin/ip6tables -w 5 -D INPUT -j PCLOUD-K3S
ExecStartPre=/usr/sbin/ip6tables-restore --noflush --wait 5 /etc/rancher/k3s/firewall.v6
ExecStart=/usr/local/bin/k3s server --config /etc/rancher/k3s/config.yaml
Restart=always
RestartSec=5
Delegate=yes
KillMode=process
LimitNOFILE=1048576
TasksMax=infinity
[Install]
WantedBy=multi-user.target
"""
)


def configuration(node_name: str) -> str:
    return (
        json.dumps(
            {
                "disable": ["traefik", "servicelb"],
                "secrets-encryption": True,
                "write-kubeconfig-mode": "0600",
                "node-name": node_name,
                "cluster-cidr": "10.42.0.0/16",
                "bind-address": "0.0.0.0",
                # Never DHCP: K3s would freeze the default route's address at startup, and CoreDNS
                # the DNS servers the host had when its Pod was created.
                **node_address.SETTINGS,
            },
            indent=2,
        )
        + "\n"
    )


def files(node_name: str) -> dict[str, bytes]:
    """Each file's name in units/ and its content; cluster.start and node_address.install put them on the host."""
    texts = {
        "k3s.service": SERVICE,
        "k3s-config.yaml": configuration(node_name),
        node_address.UNIT: node_address.UNIT_TEXT,
        node_address.NETWORK_MANAGER: node_address.NETWORK_MANAGER_TEXT,
        node_address.RESOLV_CONF: node_address.RESOLV_CONF_TEXT,
    }
    return {name: text.encode() for name, text in texts.items()} | {
        "firewall.v4": firewall.rules(ipv6=False, include_jump=True),
        "firewall.v6": firewall.rules(ipv6=True, include_jump=True),
    }
