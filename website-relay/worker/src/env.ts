/** The relay's variables (../../wrangler.toml) and its one secret. It holds no Notion credential: Actions reads Notion. */
export interface Env {
  readonly GITHUB_DISPATCH_TOKEN?: string;
  readonly GITHUB_REPOSITORY: string;
  readonly RELEASE_WORKFLOW: string;
  readonly CANONICAL_HOST: string;
  readonly DAILY_SYNC_CRON: string;
}
