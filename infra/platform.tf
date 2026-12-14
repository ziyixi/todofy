# The authenticated runtime HTTPS API and Kubernetes TCP transport. Independent of the existing SSH tunnel.
# Credentials live only in the encrypted state and the owner's encrypted bootstrap artifact.
resource "cloudflare_zero_trust_access_service_token" "platform_deploy" {
  account_id = var.account_id
  name       = "Todofy namespace deployment"
  duration   = "forever"

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_policy" "platform_deploy" {
  account_id = var.account_id
  name       = "Todofy namespace deployment only"
  decision   = "non_identity"
  include = [{ service_token = {
    token_id = cloudflare_zero_trust_access_service_token.platform_deploy.id
  } }]

  lifecycle {
    prevent_destroy = true
  }
}

locals {
  platform_machine_hosts = {
    "runtime" = local.platform_runtime_hostname
  }
  platform_tunnel_hosts = {
    "runtime" = local.platform_runtime_hostname
    "k3s-api" = local.platform_k3s_api_hostname
  }
}

resource "cloudflare_zero_trust_access_application" "platform_machine" {
  for_each = local.platform_machine_hosts

  account_id                 = var.account_id
  name                       = "Todofy ${each.key} machine API"
  type                       = "self_hosted"
  domain                     = each.value
  destinations               = [{ type = "public", uri = each.value }]
  app_launcher_visible       = false
  auto_redirect_to_identity  = false
  enable_binding_cookie      = false
  http_only_cookie_attribute = true
  session_duration           = "24h"
  policies                   = [{ id = cloudflare_zero_trust_access_policy.platform_deploy.id, precedence = 1 }]

  lifecycle {
    prevent_destroy = true
  }
}

# The Kubernetes API's TCP transport has its own token, policy and application, and the tunnel rule below requires this
# application's audience. The deployment policy stays attached after this token's while the jobs that reach the API
# move to it (they use it once it is set, the deployment token until then).
resource "cloudflare_zero_trust_access_service_token" "k3s_api" {
  account_id = var.account_id
  name       = "Todofy cluster API transport"
  duration   = "forever"

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_policy" "k3s_api" {
  account_id = var.account_id
  name       = "Todofy cluster API transport only"
  decision   = "non_identity"
  include = [{ service_token = {
    token_id = cloudflare_zero_trust_access_service_token.k3s_api.id
  } }]

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_application" "k3s_api" {
  account_id                 = var.account_id
  name                       = "Todofy k3s-api machine API"
  type                       = "self_hosted"
  domain                     = local.platform_k3s_api_hostname
  destinations               = [{ type = "public", uri = local.platform_k3s_api_hostname }]
  app_launcher_visible       = false
  auto_redirect_to_identity  = false
  enable_binding_cookie      = false
  http_only_cookie_attribute = true
  session_duration           = "24h"
  policies = [
    { id = cloudflare_zero_trust_access_policy.k3s_api.id, precedence = 1 },
    { id = cloudflare_zero_trust_access_policy.platform_deploy.id, precedence = 2 },
  ]

  # The runtime application gives the hostname up first, in the same apply.
  depends_on = [cloudflare_zero_trust_access_application.platform_machine]

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_service_token" "codex_gateway" {
  account_id = var.account_id
  name       = "Codex inference only"
  duration   = "forever"

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_policy" "codex_gateway" {
  account_id = var.account_id
  name       = "Codex inference service only"
  decision   = "non_identity"
  include = [{ service_token = {
    token_id = cloudflare_zero_trust_access_service_token.codex_gateway.id
  } }]

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_application" "codex_gateway" {
  account_id = var.account_id
  name       = "Codex inference machine API"
  type       = "self_hosted"
  domain     = "${local.platform_runtime_hostname}/api/codex/v1/*"
  destinations = [
    { type = "public", uri = "${local.platform_runtime_hostname}/api/codex/v1/*" },
    { type = "public", uri = "${local.platform_services_hostname}/api/codex/v1/*" },
  ]
  app_launcher_visible       = false
  auto_redirect_to_identity  = false
  enable_binding_cookie      = false
  http_only_cookie_attribute = true
  session_duration           = "24h"
  policies                   = [{ id = cloudflare_zero_trust_access_policy.codex_gateway.id, precedence = 1 }]

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_service_token" "kv_store" {
  account_id = var.account_id
  name       = "KV store machine access"
  duration   = "forever"

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_policy" "kv_store" {
  account_id = var.account_id
  name       = "KV store machine service only"
  decision   = "non_identity"
  include = [{ service_token = {
    token_id = cloudflare_zero_trust_access_service_token.kv_store.id
  } }]

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_application" "kv_store" {
  account_id = var.account_id
  name       = "KV store machine API"
  type       = "self_hosted"
  domain     = "${local.platform_runtime_hostname}/api/kv/v1/*"
  destinations = [
    { type = "public", uri = "${local.platform_runtime_hostname}/api/kv/v1/*" },
    { type = "public", uri = "${local.platform_services_hostname}/api/kv/v1/*" },
  ]
  app_launcher_visible       = false
  auto_redirect_to_identity  = false
  enable_binding_cookie      = false
  http_only_cookie_attribute = true
  session_duration           = "24h"
  policies                   = [{ id = cloudflare_zero_trust_access_policy.kv_store.id, precedence = 1 }]

  lifecycle {
    prevent_destroy = true
  }
}

# Home's identity for the deployment daemon's operations path only. The daemon serves it on its own loopback port, as
# it serves the release API; the tunnel rule below requires this application's audience for the path, so neither the
# release credential nor any owner identity reaches it, and this token reaches nothing else.
resource "cloudflare_zero_trust_access_service_token" "platform_ops" {
  account_id = var.account_id
  name       = "Home platform operations"
  duration   = "forever"

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_policy" "platform_ops" {
  account_id = var.account_id
  name       = "Home platform operations only"
  decision   = "non_identity"
  include = [{ service_token = {
    token_id = cloudflare_zero_trust_access_service_token.platform_ops.id
  } }]

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_application" "platform_ops" {
  account_id                 = var.account_id
  name                       = "Platform operations machine API"
  type                       = "self_hosted"
  domain                     = "${local.platform_runtime_hostname}/api/ops/v1/*"
  destinations               = [{ type = "public", uri = "${local.platform_runtime_hostname}/api/ops/v1/*" }]
  app_launcher_visible       = false
  auto_redirect_to_identity  = false
  enable_binding_cookie      = false
  http_only_cookie_attribute = true
  session_duration           = "24h"
  policies                   = [{ id = cloudflare_zero_trust_access_policy.platform_ops.id, precedence = 1 }]

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_tunnel_cloudflared" "platform" {
  account_id = var.account_id
  name       = "todofy-private-platform"
  config_src = "cloudflare"

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_tunnel_cloudflared_config" "platform" {
  account_id = var.account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.platform.id
  config = {
    ingress = [
      {
        hostname = local.platform_runtime_hostname
        path     = "^/api/codex/v1/"
        service  = "http://127.0.0.1:18766"
        origin_request = {
          access = {
            required  = true
            aud_tag   = [cloudflare_zero_trust_access_application.codex_gateway.aud]
            team_name = local.platform_access_team
          }
        }
      },
      {
        hostname = local.platform_runtime_hostname
        path     = "^/api/kv/v1/"
        service  = "http://127.0.0.1:18768"
        origin_request = {
          access = {
            required  = true
            aud_tag   = [cloudflare_zero_trust_access_application.kv_store.aud]
            team_name = local.platform_access_team
          }
        }
      },
      # Newsletter's owner read API: the Newsletter console's own owner application (access.tf, its runtime
      # destination) admits the path, and the connector requires that application's audience too.
      {
        hostname = local.platform_runtime_hostname
        path     = "^/api/newsletter/v1/"
        service  = "http://127.0.0.1:18767"
        origin_request = {
          access = {
            required  = true
            aud_tag   = [cloudflare_zero_trust_access_application.owner["newsletter-console"].aud]
            team_name = local.platform_access_team
          }
        }
      },
      # The daemon's operations path: the same loopback daemon, but only with the operations application's audience.
      {
        hostname = local.platform_runtime_hostname
        path     = "^/api/ops/v1/"
        service  = "http://127.0.0.1:18765"
        origin_request = {
          access = {
            required  = true
            aud_tag   = [cloudflare_zero_trust_access_application.platform_ops.aud]
            team_name = local.platform_access_team
          }
        }
      },
      {
        hostname = local.platform_runtime_hostname
        service  = "http://127.0.0.1:18765"
        origin_request = {
          access = {
            required  = true
            aud_tag   = [cloudflare_zero_trust_access_application.platform_machine["runtime"].aud]
            team_name = local.platform_access_team
          }
        }
      },
      {
        hostname = local.platform_k3s_api_hostname
        service  = "tcp://127.0.0.1:6443"
        origin_request = {
          access = {
            required  = true
            aud_tag   = [cloudflare_zero_trust_access_application.k3s_api.aud]
            team_name = local.platform_access_team
          }
        }
      },
      { service = "http_status:404" },
    ]
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_dns_record" "platform" {
  for_each = local.platform_tunnel_hosts

  zone_id = local.platform_zone_id
  name    = each.value
  type    = "CNAME"
  content = "${cloudflare_zero_trust_tunnel_cloudflared.platform.id}.cfargotunnel.com"
  proxied = true
  ttl     = 1

  lifecycle {
    prevent_destroy = true
  }
}

# Data-plane K3s cloudflared tunnel (platform/k3s/services-tunnel): routes codex-gateway, kv-store and the Newsletter
# console read API directly to in-cluster ClusterIP Services with zero-downtime RollingUpdate, decoupled from the
# host-level control-plane systemd tunnel (platform).
resource "cloudflare_zero_trust_tunnel_cloudflared" "platform_services" {
  account_id = var.account_id
  name       = "todofy-platform-services"
  config_src = "cloudflare"

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_tunnel_cloudflared_config" "platform_services" {
  account_id = var.account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.platform_services.id
  config = {
    ingress = [
      {
        hostname = local.platform_services_hostname
        path     = "^/api/codex/v1/"
        service  = "http://codex-gateway.personal-cloud.svc.cluster.local:8080"
        origin_request = {
          access = {
            required  = true
            aud_tag   = [cloudflare_zero_trust_access_application.codex_gateway.aud]
            team_name = local.platform_access_team
          }
        }
      },
      {
        hostname = local.platform_services_hostname
        path     = "^/api/kv/v1/"
        service  = "http://kv-store.personal-cloud.svc.cluster.local:8080"
        origin_request = {
          access = {
            required  = true
            aud_tag   = [cloudflare_zero_trust_access_application.kv_store.aud]
            team_name = local.platform_access_team
          }
        }
      },
      {
        hostname = local.platform_services_hostname
        path     = "^/api/newsletter/v1/"
        service  = "http://newsletter.personal-cloud.svc.cluster.local:8081"
        origin_request = {
          access = {
            required  = true
            aud_tag   = [cloudflare_zero_trust_access_application.owner["newsletter-console"].aud]
            team_name = local.platform_access_team
          }
        }
      },
      { service = "http_status:404" },
    ]
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_dns_record" "platform_services" {
  zone_id = local.platform_zone_id
  name    = local.platform_services_hostname
  type    = "CNAME"
  content = "${cloudflare_zero_trust_tunnel_cloudflared.platform_services.id}.cfargotunnel.com"
  proxied = true
  ttl     = 1

  lifecycle {
    prevent_destroy = true
  }
}

# Never print this output. The private exporter encrypts it to the owner's HPKE recipient.
output "platform_services_bootstrap" {
  sensitive = true
  value = {
    tunnel_id = cloudflare_zero_trust_tunnel_cloudflared.platform_services.id
  }
}

# Never print this output. The private exporter encrypts it to a one-time owner certificate.
output "platform_bootstrap" {
  sensitive = true
  value = {
    client_id     = cloudflare_zero_trust_access_service_token.platform_deploy.client_id
    client_secret = cloudflare_zero_trust_access_service_token.platform_deploy.client_secret
    tunnel_id     = cloudflare_zero_trust_tunnel_cloudflared.platform.id
  }
}

output "codex_gateway_bootstrap" {
  sensitive = true
  value = {
    client_id     = cloudflare_zero_trust_access_service_token.codex_gateway.client_id
    client_secret = cloudflare_zero_trust_access_service_token.codex_gateway.client_secret
    app_id        = cloudflare_zero_trust_access_application.codex_gateway.id
    audience      = cloudflare_zero_trust_access_application.codex_gateway.aud
  }
}

# Public, never the ID itself: the SHA-256 of the inference token's client ID, which Access writes as an assertion's
# common_name. config/resources.toml records it (access_client_digests, compared on every plan by infra_state.py) and
# the Codex gateway's image bakes it, so the gateway admits that token's assertions alone.
output "codex_gateway_client_digest" {
  value = sha256(cloudflare_zero_trust_access_service_token.codex_gateway.client_id)
}

output "kv_store_bootstrap" {
  sensitive = true
  value = {
    client_id     = cloudflare_zero_trust_access_service_token.kv_store.client_id
    client_secret = cloudflare_zero_trust_access_service_token.kv_store.client_secret
    app_id        = cloudflare_zero_trust_access_application.kv_store.id
    audience      = cloudflare_zero_trust_access_application.kv_store.aud
  }
}

# Public, never the ID itself: the SHA-256 of the KV store service token's client ID, baked into the kv-store image
# once recorded in config/resources.toml [access_client_digests].
output "kv_store_client_digest" {
  value = sha256(cloudflare_zero_trust_access_service_token.kv_store.client_id)
}

output "platform_ops_bootstrap" {
  sensitive = true
  value = {
    client_id     = cloudflare_zero_trust_access_service_token.platform_ops.client_id
    client_secret = cloudflare_zero_trust_access_service_token.platform_ops.client_secret
    app_id        = cloudflare_zero_trust_access_application.platform_ops.id
    audience      = cloudflare_zero_trust_access_application.platform_ops.aud
  }
}

output "k3s_api_bootstrap" {
  sensitive = true
  value = {
    client_id     = cloudflare_zero_trust_access_service_token.k3s_api.client_id
    client_secret = cloudflare_zero_trust_access_service_token.k3s_api.client_secret
    app_id        = cloudflare_zero_trust_access_application.k3s_api.id
    audience      = cloudflare_zero_trust_access_application.k3s_api.aud
  }
}
