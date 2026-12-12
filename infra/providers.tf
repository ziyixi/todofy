# The token comes only from the CLOUDFLARE_API_TOKEN environment variable (never a file or a variable here):
# CF_API_TOKEN in the reconcile and infra-apply.yml, and the admin helper's token file for the local bootstrap.
provider "cloudflare" {}
