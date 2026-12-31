# lianshu-backup

Back up posts from your personal Facebook profile using Facebook Login and the Graph API. Each post gets a JSON file and its downloadable attachments. The JSON includes comments and replies that Facebook makes available to your app. Some videos only expose a preview image, and other people’s comments may require their authorization. See [Meta’s post reference](https://developers.facebook.com/docs/graph-api/reference/post/) and [comment access rules](https://developers.facebook.com/docs/graph-api/reference/object/comments/).

## Set up

1. Use Node.js 24+ and pnpm. Run `pnpm install --frozen-lockfile` and `pnpm build`.
2. Create a Meta app with Facebook Login, configure access to `user_posts`, and use a Facebook account with a role in the app while it is in development mode. Use the app’s Facebook App ID and App Secret.
3. Copy `.env.example` to `.env` and fill in `FACEBOOK_APP_ID` and `FACEBOOK_APP_SECRET`.
4. Install `cloudflared` for Quick Tunnel login, then run the command below. Add the exact HTTPS callback URL the CLI prints to **Facebook Login → Settings → Valid OAuth Redirect URIs**, press Enter, and open the authorization URL.

```sh
node dist/cli.js --account personal
```

`personal` is a local alias of your choice. The first login ties that alias to the authenticated Facebook profile. Credentials are saved in `.credentials/<alias>.json`. To use a stable callback, set `FACEBOOK_REDIRECT_URI` to your HTTPS URL ending in `/oauth/callback` and route it to the local port in `.env`. You can also set `CLOUDFLARED_TUNNEL` to let the CLI manage your named tunnel.

## Backup modes

- The default backs up new posts until it reaches an existing backup. Omit `--account` to run for all saved accounts.
- `--resume` walks all pages and fills in missing posts without re-fetching comments on saved posts. Use it to retry a run with failed posts.
- `--until <unix>` starts the posts listing at that unix timestamp so you can skip newer pages after a rate-limit stop. When a run is rate limited, the CLI prints a `Next:` command that includes this value and keeps `--full-backup` or `--refresh-comments` if you used them. Run that command later to continue from where the backup stopped.
- `--refresh-comments` walks all pages and refreshes comments on already saved posts.
- `--full-backup` re-fetches every post and its media.
- `--auth --account personal` signs in again and then backs up. Use this if Facebook revokes a previously saved login.
- `--backup-folder <path>` changes the destination from `backups`.

Files are saved under `backups/<alias>/<UTC year>/<UTC timestamp>-<post ID>/`. The CLI writes the post JSON after its downloads succeed.

Run `pnpm check`, `pnpm test`, and `pnpm build` to verify the project locally.
