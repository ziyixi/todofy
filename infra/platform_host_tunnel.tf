# The host's connector, which no hostname points at any more: it stays until the host's cloudflared is removed.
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
    ingress = [{ service = "http_status:404" }]
  }

  # The hostnames move to the cluster's connector before their routes here go.
  depends_on = [cloudflare_dns_record.platform]

  lifecycle {
    prevent_destroy = true
  }
}
