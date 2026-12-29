# Cloudflare Access for the monorepo apps only. Every other Access application in the account (self-hosted
# services, the Warp login app) is outside the monorepo and is neither declared nor read here.
#
# Changing an application in a way that replaces it issues a new AUD, which every Worker's ACCESS_AUDIENCE
# (and the backup collector) would reject: an outage. Hence prevent_destroy on every application.

# --- Reusable policies -------------------------------------------------------------------------------
# Both policies are ALSO attached to Access applications outside the monorepo (self-hosted services).
# Any change here changes who can reach those too. This prototype never changes their identity rules:
# the include/require values come from sensitive variables holding the live values.

resource "cloudflare_zero_trust_access_policy" "owner" {
  account_id = var.account_id
  name       = "Mail Hero owner"
  decision   = "allow"
  include    = [for email in var.access_owner_emails : { email = { email = email } }]

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_policy" "github_owner" {
  account_id = var.account_id
  name       = "Mail Hero GitHub owner"
  decision   = "allow"
  include    = [for email in var.access_github_owner_emails : { email = { email = email } }]
  require    = [{ login_method = { id = local.github_idp } }]

  lifecycle {
    prevent_destroy = true
  }
}

# --- Owner-facing applications -----------------------------------------------------------------------
# Hostnames are the Workers Custom Domains declared in each app's wrangler.toml (wrangler owns the
# domains and their DNS; Access only gates them). The links app gates only its launcher and owner API under /_/ on
# its host; the rest of s.ziyixi.science (the short links) stays outside Access on purpose (links/docs/design.md).
# The watch app's application exists before its Worker's first deploy (W2, watch/docs/design.md section 11): created
# here first, its AUD is then committed as watch/wrangler.toml's ACCESS_AUDIENCE with the Custom Domain (README.md
# "Adding an app"). It gates the whole host, like the other owner apps.
#
# mailsort's application ("mailsort", sort.ziyixi.science) is created the same way, ahead of its Worker's first deploy:
# the apply creates it, then its AUD goes into config/resources.toml (tools/cloud-config/generate.py writes it into
# mailsort/wrangler.toml) and its id into ids.tf before enabling the application root release target.
#
# recall's application ("recall", recall.ziyixi.science) is created the same way (recall/docs/design.md section 11),
# with the Bypass application of its upload route below.

# The key is the Worker's name, which is also the key of the access_aud output (outputs.tf). `domain` is the first
# destination; `more` lists any further destinations (the links app also gates the exact path /_).
locals {
  owner_apps = {
    # BEGIN service-catalog owner
    "api"                = { name = "api", domain = "api.ziyixi.science", more = [], session = "24h" }
    "books"              = { name = "books", domain = "books.ziyixi.science", more = [], session = "168h" }
    "home"               = { name = "Home", domain = "home.ziyixi.science", more = [], session = "168h" }
    "fleet"              = { name = "Fleet", domain = "fleet.ziyixi.science", more = [], session = "168h" }
    "flows"              = { name = "flows", domain = "flows.ziyixi.science", more = [], session = "168h" }
    "links"              = { name = "links", domain = "s.ziyixi.science/_/*", more = ["s.ziyixi.science/_"], session = "168h" }
    "mail-hero"          = { name = "Mail Hero", domain = "mail-hero.ziyixi.science", more = [], session = "168h" }
    "mailsort"           = { name = "mailsort", domain = "sort.ziyixi.science", more = [], session = "168h" }
    "memory"             = { name = "memory", domain = "memory.ziyixi.science", more = [], session = "168h" }
    "model-router"       = { name = "Model Router", domain = "models.ziyixi.science", more = [], session = "168h" }
    "money"              = { name = "money", domain = "money.ziyixi.science", more = [], session = "168h" }
    "newsletter-console" = { name = "Newsletter", domain = "news.ziyixi.science", more = ["platform-services.ziyixi.science/api/newsletter/v1/*"], session = "168h" }
    "personal-mcp"       = { name = "Personal MCP", domain = "mcp.ziyixi.science", more = [], session = "24h" }
    "piano"              = { name = "piano", domain = "piano.ziyixi.science", more = [], session = "168h" }
    "recall"             = { name = "recall", domain = "recall.ziyixi.science", more = [], session = "168h" }
    "storage"            = { name = "Storage", domain = "storage.ziyixi.science", more = [], session = "168h" }
    "tasks"              = { name = "tasks", domain = "tasks.ziyixi.science", more = [], session = "168h" }
    "todofy"             = { name = "Todofy", domain = "todofy.ziyixi.science", more = [], session = "168h" }
    "ui"                 = { name = "UI kit", domain = "ui.ziyixi.science", more = [], session = "168h" }
    "watch"              = { name = "watch", domain = "watch.ziyixi.science", more = [], session = "168h" }
    # END service-catalog owner
  }
}

resource "cloudflare_zero_trust_access_application" "owner" {
  for_each = local.owner_apps

  # GitHub is the only provider, so its page with one button is skipped. Personal MCP's clients sign in through OAuth.
  account_id                 = var.account_id
  name                       = each.value.name
  type                       = "self_hosted"
  domain                     = each.value.domain
  destinations               = [for uri in concat([each.value.domain], each.value.more) : { type = "public", uri = uri }]
  allowed_idps               = [local.github_idp]
  app_launcher_visible       = true
  auto_redirect_to_identity  = each.key != "personal-mcp"
  enable_binding_cookie      = false
  http_only_cookie_attribute = true
  options_preflight_bypass   = false
  session_duration           = each.value.session

  # Only Personal MCP uses Managed OAuth here. Without RFC 9207 issuer identification, ChatGPT
  # registers a callback per connector. Allow subpaths only under its dedicated HTTPS callback path.
  oauth_configuration = each.key == "personal-mcp" ? {
    enabled = true
    dynamic_client_registration = {
      enabled                = true
      allow_any_on_localhost = false
      allow_any_on_loopback  = false
      allowed_uris = [
        "https://claude.ai/api/mcp/auth_callback",
        "https://chatgpt.com/connector_platform_oauth_redirect",
        "https://chatgpt.com/connector/oauth/*",
      ]
    }
    grant = {
      access_token_lifetime = "2h"
      # The owner's scheduled assistant reads and ops rounds connect through hosted OAuth, which cannot
      # re-authenticate unattended. Access evaluates the application's policies again at every refresh.
      session_duration = "8760h"
    }
  } : null

  # The shared GitHub owner policy: a GitHub login of the owner's address (the shared email policy stays declared above
  # for the applications outside this repository); Tasks also admits its Mac app's own service token, and Personal MCP
  # admits its narrow unattended automation service token. Every page but Personal MCP's admits the owner's agent (below).
  policies = concat(
    [
      { id = cloudflare_zero_trust_access_policy.github_owner.id, precedence = 1 },
    ],
    each.key == "tasks" ? [{ id = cloudflare_zero_trust_access_policy.tasks_mac.id, precedence = 2 }] : [],
    each.key == "personal-mcp" ? [{ id = cloudflare_zero_trust_access_policy.personal_mcp_automation.id, precedence = 2 }] : [],
    each.key == "personal-mcp" ? [] : [
      for index, network in keys(local.owner_agent_networks) :
      { id = cloudflare_zero_trust_access_policy.owner_agent[network].id, precedence = 3 + index }
    ],
  )

  lifecycle {
    prevent_destroy = true
  }
}

# The owner's agent: the owner's Claude in the cloud, which opens the owner's pages without the owner's login. Access
# admits its token on every owner application but Personal MCP's (which it reaches as a connector), and only from the
# networks its requests come from; the Workers accept it only while its client ID stands in ACCESS_AGENT_TOKENS, and refuse
# it what only the owner does in person (packages/edge-auth/SPEC.md section 5.4). Its credentials leave only through the
# encrypted one-time handoff (owner_agent_bootstrap). To stop it at once, disable or delete the token in Zero Trust: Access
# checks a service token on every request.
locals {
  # The published outbound addresses of Claude's own infrastructure (platform.claude.com, "IP addresses"), which every
  # user of Claude shares: a second lock beside the token, never the only one. A requirement holds for all of its rules
  # together, so each network has a policy of its own.
  owner_agent_networks = {
    "claude"   = "160.79.104.0/21"
    "claude-2" = "153.61.208.0/20"
  }
}

resource "cloudflare_zero_trust_access_service_token" "owner_agent" {
  account_id = var.account_id
  name       = "Owner agent"
  duration   = "forever"

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_policy" "owner_agent" {
  for_each = local.owner_agent_networks

  account_id = var.account_id
  name       = "Owner agent from ${each.value}"
  decision   = "non_identity"
  include = [{ service_token = {
    token_id = cloudflare_zero_trust_access_service_token.owner_agent.id
  } }]
  require = [{ ip = { ip = each.value } }]
  # The agent sends its token with every request, so a login it was given need not last.
  session_duration = "1h"

  lifecycle {
    prevent_destroy = true
  }
}

# Never print this output. The private exporter encrypts it to a one-time owner certificate.
output "owner_agent_bootstrap" {
  sensitive = true
  value = {
    client_id     = cloudflare_zero_trust_access_service_token.owner_agent.client_id
    client_secret = cloudflare_zero_trust_access_service_token.owner_agent.client_secret
    app_id        = cloudflare_zero_trust_access_application.owner["home"].id
    audience      = cloudflare_zero_trust_access_application.owner["home"].aud
  }
}

# The Tasks Mac app's machine identity: the owner's own client signs in with it instead of a browser session, so it
# never needs a periodic sign-in. Access admits it on Tasks only; the Tasks Worker accepts it only while its client ID
# is listed in ACCESS_SERVICE_TOKENS. Its credentials leave only through the encrypted one-time handoff
# (tasks_mac_bootstrap), as the other machine identities' do.
resource "cloudflare_zero_trust_access_service_token" "tasks_mac" {
  account_id = var.account_id
  name       = "Tasks Mac app"
  duration   = "forever"

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_policy" "tasks_mac" {
  account_id = var.account_id
  name       = "Tasks Mac app only"
  decision   = "non_identity"
  include = [{ service_token = {
    token_id = cloudflare_zero_trust_access_service_token.tasks_mac.id
  } }]

  lifecycle {
    prevent_destroy = true
  }
}

# Never print this output. The private exporter encrypts it to a one-time owner certificate.
output "tasks_mac_bootstrap" {
  sensitive = true
  value = {
    client_id     = cloudflare_zero_trust_access_service_token.tasks_mac.client_id
    client_secret = cloudflare_zero_trust_access_service_token.tasks_mac.client_secret
    app_id        = cloudflare_zero_trust_access_application.owner["tasks"].id
    audience      = cloudflare_zero_trust_access_application.owner["tasks"].aud
  }
}

# Personal MCP's unattended maintenance runner identity: admitted on the main Personal MCP application only, where the
# Worker restricts any listed AUTOMATION_ACCESS_SERVICE_TOKENS caller to run_report, inbox_*, graph_review_*, and
# read-only cloud status (never Mail, Tasks, Notes, Watch, Recall, Work, or /owner/restore).
resource "cloudflare_zero_trust_access_service_token" "personal_mcp_automation" {
  account_id = var.account_id
  name       = "Personal MCP automation runner"
  duration   = "forever"

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_policy" "personal_mcp_automation" {
  account_id = var.account_id
  name       = "Personal MCP automation runner only"
  decision   = "non_identity"
  include = [{ service_token = {
    token_id = cloudflare_zero_trust_access_service_token.personal_mcp_automation.id
  } }]

  lifecycle {
    prevent_destroy = true
  }
}

# Never print this output. The private exporter encrypts it to a one-time owner certificate.
output "personal_mcp_automation_bootstrap" {
  sensitive = true
  value = {
    client_id     = cloudflare_zero_trust_access_service_token.personal_mcp_automation.client_id
    client_secret = cloudflare_zero_trust_access_service_token.personal_mcp_automation.client_secret
    app_id        = cloudflare_zero_trust_access_application.owner["personal-mcp"].id
    audience      = cloudflare_zero_trust_access_application.owner["personal-mcp"].aud
  }
}

# --- Personal MCP operations connections -------------------------------------------------------------
# Two more hosts of the personal MCP Worker, one whole-host application each, so every connection has its own audience
# and grant and the Worker can match each by its exact audience: the operations agent's connection and the owner's.
# The keys are those of the access_aud output (outputs.tf). They stay outside the generated owner_apps, which keys an
# application by its Worker's name; these share the personal-mcp Worker. The map below is generated from
# personal-mcp/app.toml's [[access]] rules of kind "connection" (tools/service-catalog), whose hosts are further Custom
# Domains of that Worker. Both use the same hosted Claude and ChatGPT redirects as Personal MCP.
# Localhost and loopback clients stay disabled. Neither connection needs a launcher tile.
locals {
  personal_mcp_ops_apps = {
    # BEGIN service-catalog connections
    "personal-mcp-ops"       = { name = "Personal MCP operations", domain = "mcp-ops.ziyixi.science", session = "24h" }
    "personal-mcp-ops-owner" = { name = "Personal MCP owner operations", domain = "mcp-owner.ziyixi.science", session = "24h" }
    # END service-catalog connections
  }
}

resource "cloudflare_zero_trust_access_application" "personal_mcp_ops" {
  for_each = local.personal_mcp_ops_apps

  account_id                 = var.account_id
  name                       = each.value.name
  type                       = "self_hosted"
  domain                     = each.value.domain
  destinations               = [{ type = "public", uri = each.value.domain }]
  allowed_idps               = [local.github_idp]
  app_launcher_visible       = false
  auto_redirect_to_identity  = false
  enable_binding_cookie      = false
  http_only_cookie_attribute = true
  options_preflight_bypass   = false
  session_duration           = each.value.session

  oauth_configuration = {
    enabled = true
    dynamic_client_registration = {
      enabled                = true
      allow_any_on_localhost = false
      allow_any_on_loopback  = false
      allowed_uris = [
        "https://claude.ai/api/mcp/auth_callback",
        "https://chatgpt.com/connector_platform_oauth_redirect",
        "https://chatgpt.com/connector/oauth/*",
      ]
    }
    grant = {
      access_token_lifetime = "2h"
      # As the personal-mcp application's grant: scheduled reads and rounds connect through hosted OAuth.
      # Access evaluates the application's policies again at every refresh.
      session_duration = "8760h"
    }
  }

  # The shared GitHub owner policy on both; personal-mcp-ops also admits the operations agent's own service token
  # (never personal-mcp-ops-owner, which stays owner-only).
  policies = concat(
    [
      { id = cloudflare_zero_trust_access_policy.github_owner.id, precedence = 1 },
    ],
    each.key == "personal-mcp-ops" ? [{ id = cloudflare_zero_trust_access_policy.personal_mcp_ops.id, precedence = 2 }] : [],
  )

  lifecycle {
    prevent_destroy = true
  }
}

# The operations agent's machine identity, as the Codex inference token is (platform.tf): its credentials live only in
# the encrypted state and the encrypted one-time handoff (personal_mcp_ops_bootstrap), never an owner identity. Attached
# to personal-mcp-ops only (never personal-mcp-ops-owner) so unattended fix runs authenticate without interactive OAuth.
resource "cloudflare_zero_trust_access_service_token" "personal_mcp_ops" {
  account_id = var.account_id
  name       = "Personal MCP operations agent"
  duration   = "forever"

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_policy" "personal_mcp_ops" {
  account_id = var.account_id
  name       = "Personal MCP operations agent only"
  decision   = "non_identity"
  include = [{ service_token = {
    token_id = cloudflare_zero_trust_access_service_token.personal_mcp_ops.id
  } }]

  lifecycle {
    prevent_destroy = true
  }
}

# Never print this output. The private exporter encrypts it to a one-time owner certificate.
output "personal_mcp_ops_bootstrap" {
  sensitive = true
  value = {
    client_id     = cloudflare_zero_trust_access_service_token.personal_mcp_ops.client_id
    client_secret = cloudflare_zero_trust_access_service_token.personal_mcp_ops.client_secret
    app_id        = cloudflare_zero_trust_access_application.personal_mcp_ops["personal-mcp-ops"].id
    audience      = cloudflare_zero_trust_access_application.personal_mcp_ops["personal-mcp-ops"].aud
  }
}

# --- Fleet machine receipt ---------------------------------------------------------------------------
# The receipt path (and, as Access matches paths, any path under it) bypasses interactive Access. The Worker
# routes only the exact path to the content-free signed POST receipt, verified independently; any other path meets
# the owner check, so no owner API is bypassed.
resource "cloudflare_zero_trust_access_policy" "fleet_receipt" {
  account_id = var.account_id
  name       = "Fleet signed receipt only"
  decision   = "bypass"
  include    = [{ everyone = {} }]

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_application" "fleet_receipt" {
  account_id                  = var.account_id
  name                        = "Fleet machine receipt"
  type                        = "self_hosted"
  domain                      = "${local.fleet_hostname}/api/internal/fleet/v1/receipt"
  destinations                = [{ type = "public", uri = "${local.fleet_hostname}/api/internal/fleet/v1/receipt" }]
  allow_authenticate_via_warp = false
  app_launcher_visible        = false
  auto_redirect_to_identity   = false
  enable_binding_cookie       = false
  http_only_cookie_attribute  = true
  options_preflight_bypass    = false
  session_duration            = "24h"
  policies                    = [{ id = cloudflare_zero_trust_access_policy.fleet_receipt.id, precedence = 1 }]

  lifecycle {
    prevent_destroy = true
  }
}

# --- recall machine routes ---------------------------------------------------------------------------
# Only the browser extension's uploads bypass interactive Access (recall/docs/design.md section 2.1); the archive
# export routes stay behind the application "recall" with the owner API and the UI. The route has its own bearer
# token, which the Worker compares by its SHA-256 digest before anything else, answering every other method and path
# under /api/machine/ itself (404, 405). Access lets the paths under the route through too; the Worker routes the exact
# path and answers any other 404.
resource "cloudflare_zero_trust_access_policy" "recall_machine" {
  account_id = var.account_id
  name       = "recall machine routes only"
  decision   = "bypass"
  include    = [{ everyone = {} }]

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_application" "recall_machine" {
  account_id = var.account_id
  name       = "recall machine routes"
  type       = "self_hosted"
  domain     = "recall.ziyixi.science/api/machine/v1/batches"
  destinations = [
    { type = "public", uri = "recall.ziyixi.science/api/machine/v1/batches" },
  ]
  allow_authenticate_via_warp = false
  app_launcher_visible        = false
  auto_redirect_to_identity   = false
  enable_binding_cookie       = false
  http_only_cookie_attribute  = true
  options_preflight_bypass    = false
  session_duration            = "24h"
  policies                    = [{ id = cloudflare_zero_trust_access_policy.recall_machine.id, precedence = 1 }]

  lifecycle {
    prevent_destroy = true
  }
}

# Storage's three bearer-authenticated operations are the complete machine surface. Access lets the paths under
# them through too; the Worker refuses a key it does not hold before its Durable Object and routes exact paths.
# Owner settings and the Dropbox callback remain under the owner application.
resource "cloudflare_zero_trust_access_policy" "storage_machine" {
  account_id = var.account_id
  name       = "Storage machine routes only"
  decision   = "bypass"
  include    = [{ everyone = {} }]

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_application" "storage_machine" {
  account_id = var.account_id
  name       = "Storage machine routes"
  type       = "self_hosted"
  domain     = "storage.${local.platform_zone}/api/storage/v1/stat"
  destinations = [
    { type = "public", uri = "storage.${local.platform_zone}/api/storage/v1/stat" },
    { type = "public", uri = "storage.${local.platform_zone}/api/storage/v1/list" },
    { type = "public", uri = "storage.${local.platform_zone}/api/storage/v1/content" },
  ]
  allow_authenticate_via_warp = false
  app_launcher_visible        = false
  auto_redirect_to_identity   = false
  enable_binding_cookie       = false
  http_only_cookie_attribute  = true
  options_preflight_bypass    = false
  session_duration            = "24h"
  policies                    = [{ id = cloudflare_zero_trust_access_policy.storage_machine.id, precedence = 1 }]

  lifecycle {
    prevent_destroy = true
  }
}

# The addresses programs call (api/README.md): each one answers to a program's own key, which the Worker checks before
# anything else, and to no login. The page that makes the keys, and its API, stay under the owner application.
resource "cloudflare_zero_trust_access_policy" "api_programs" {
  account_id = var.account_id
  name       = "programs with a key only"
  decision   = "bypass"
  include    = [{ everyone = {} }]

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_application" "api_programs" {
  account_id = var.account_id
  name       = "programs"
  type       = "self_hosted"
  domain     = "api.${local.platform_zone}/call"
  destinations = [
    { type = "public", uri = "api.${local.platform_zone}/call" },
    { type = "public", uri = "api.${local.platform_zone}/openapi" },
    { type = "public", uri = "api.${local.platform_zone}/directory" },
    { type = "public", uri = "api.${local.platform_zone}/mcp" },
  ]
  allow_authenticate_via_warp = false
  app_launcher_visible        = false
  auto_redirect_to_identity   = false
  enable_binding_cookie       = false
  http_only_cookie_attribute  = true
  options_preflight_bypass    = false
  session_duration            = "24h"
  policies                    = [{ id = cloudflare_zero_trust_access_policy.api_programs.id, precedence = 1 }]

  lifecycle {
    prevent_destroy = true
  }
}

# The reading app's converter on the VPS: its API carries a token of its own on every request, which the Worker checks
# before anything else. The page, the books and the owner's API stay under the owner application.
resource "cloudflare_zero_trust_access_policy" "books_convert" {
  account_id = var.account_id
  name       = "books converter only"
  decision   = "bypass"
  include    = [{ everyone = {} }]

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_application" "books_convert" {
  account_id = var.account_id
  name       = "books converter"
  type       = "self_hosted"
  domain     = "books.${local.platform_zone}/api/convert/v1"
  destinations = [
    { type = "public", uri = "books.${local.platform_zone}/api/convert/v1" },
  ]
  allow_authenticate_via_warp = false
  app_launcher_visible        = false
  auto_redirect_to_identity   = false
  enable_binding_cookie       = false
  http_only_cookie_attribute  = true
  options_preflight_bypass    = false
  session_duration            = "24h"
  policies                    = [{ id = cloudflare_zero_trust_access_policy.books_convert.id, precedence = 1 }]

  lifecycle {
    prevent_destroy = true
  }
}

# --- Model Router external inference -----------------------------------------------------------------
locals {
  model_router_hostname = "models.${local.platform_zone}"
}
# Only the public ModelService paths bypass interactive Access. The Worker independently authenticates the
# Newsletter Bearer identity; owner request history, usage, session and static assets remain owner-only.
resource "cloudflare_zero_trust_access_policy" "model_router_inference" {
  account_id = var.account_id
  name       = "Model Router inference token only"
  decision   = "bypass"
  include    = [{ everyone = {} }]
  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_zero_trust_access_application" "model_router_inference" {
  account_id = var.account_id
  name       = "Model Router external inference"
  type       = "self_hosted"
  domain     = "${local.model_router_hostname}/api/model/v1/models"
  destinations = [
    { type = "public", uri = "${local.model_router_hostname}/api/model/v1/models" },
    { type = "public", uri = "${local.model_router_hostname}/api/model/v1/generations:generate" },
    { type = "public", uri = "${local.model_router_hostname}/api/model/v1/embeddings:embed" },
    { type = "public", uri = "${local.model_router_hostname}/api/model/v1/conversations" },
    { type = "public", uri = "${local.model_router_hostname}/api/model/v1/conversations/*" },
  ]
  allow_authenticate_via_warp = false
  app_launcher_visible        = false
  auto_redirect_to_identity   = false
  enable_binding_cookie       = false
  http_only_cookie_attribute  = true
  options_preflight_bypass    = false
  session_duration            = "24h"
  policies                    = [{ id = cloudflare_zero_trust_access_policy.model_router_inference.id, precedence = 1 }]
  lifecycle {
    prevent_destroy = true
  }
}

# --- Mail Hero backup API ----------------------------------------------------------------------------
# A path-scoped application in front of /api/internal/backup/* for the backup collector's machine
# identity (mail-hero/AGENTS.md §7). Its only policy is application-scoped (not reusable) and includes a
# service token. Neither that policy's rules nor the service token are managed here: a token created or
# replaced by OpenTofu would put its client secret in state, and replacing it silently breaks backups.

resource "cloudflare_zero_trust_access_application" "mail_hero_backup" {
  count                       = var.legacy_mail_hero_backup ? 1 : 0
  account_id                  = var.account_id
  name                        = "Mail Hero backup API"
  type                        = "self_hosted"
  domain                      = "mail-hero.ziyixi.science/api/internal/backup/*"
  destinations                = [{ type = "public", uri = "mail-hero.ziyixi.science/api/internal/backup/*" }]
  allow_authenticate_via_warp = false
  app_launcher_visible        = false
  auto_redirect_to_identity   = false
  enable_binding_cookie       = false
  http_only_cookie_attribute  = true
  options_preflight_bypass    = false
  session_duration            = "24h"

  # The application-scoped policy "Mail Hero backup collector only" (decision non_identity, includes the
  # backup collector's service token). The provider reads application-scoped policies back as an id
  # reference only, so the reference is what OpenTofu tracks; the policy's rules and the service token
  # are not managed here (README.md "Import notes").
  policies = [
    { id = "e97edddb-7b26-4712-b8ee-67483bc59e70", precedence = 1 },
  ]

  lifecycle {
    prevent_destroy = true
  }
}

# A state-address change only. Existing account policy/credentials stay frozen.
moved {
  from = cloudflare_zero_trust_access_application.mail_hero_backup
  to   = cloudflare_zero_trust_access_application.mail_hero_backup[0]
}
