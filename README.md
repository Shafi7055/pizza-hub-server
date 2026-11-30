# PizzaHub Server

REST API for the PizzaHub application.

## Run

```bash
npm install
cp .env.example .env
npm run dev
```

The API listens on `http://localhost:3002` by default. Set `CLIENT_ORIGIN` to the Next.js origin. When `MONGODB_URI` is set, Better Auth serves sessions from `/api/better-auth`, with user and session records stored in MongoDB; the app's menu, order, and dashboard state is stored there too. Without MongoDB configured, the API uses the local JSON store and its existing email/password token auth for development; Better Auth and Google sign-in are disabled in that mode.

Copy `.env.example` to `.env` and replace the example secrets with unique values. Keep `.env` out of version control. The Google OAuth callback URL is `http://localhost:3002/api/better-auth/callback/google`; add it to the Google OAuth client's authorized redirect URIs. Set both Google variables to enable the Google sign-in button. `JWT_SECRET` is retained for the seeded demo-account flow; new email/password and Google sign-ins use Better Auth sessions.

Set `NEXT_PUBLIC_API_URL=http://localhost:3002` in the client environment (see the client `.env.example`). ImgBB and SMTP settings are optional integrations.

## Deploying the API to Vercel

Deploy this repository with its root directory set to the repository root. Vercel detects the Express app exported from `src/index.js` and serves all API routes through one function. Configure these environment variables in the server's Vercel project:

- `MONGODB_URI` — the production MongoDB connection string.
- `BETTER_AUTH_SECRET` — a private random secret of at least 32 characters.
- `BETTER_AUTH_URL` — the client's stable public HTTPS origin, without a trailing slash. The client proxies `/api/*` to this server so auth cookies remain first-party.
- `CLIENT_ORIGIN` — the client's public HTTPS origin, without a trailing slash.
- `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` — the Google OAuth web-client credentials.
- `JWT_SECRET` — a separate private random secret for the demo-account tokens.

Set `NEXT_PUBLIC_API_URL` in the client Vercel project to this server's public origin. In Google Cloud, add the client origin as an authorized JavaScript origin and `${BETTER_AUTH_URL}/api/better-auth/callback/google` as an authorized redirect URI. Ensure Vercel Deployment Protection does not block public requests to the API origin.

## Stripe payments

Set these values in the server `.env`:

- `STRIPE_SECRET_KEY` — use an `sk_test_...` key while developing.
- `STRIPE_WEBHOOK_SECRET` — the signing secret for the webhook endpoint.

Food orders use Stripe Checkout for one-time USD card payments; item names, quantities, and prices are validated and calculated by the API. Orders are created only after the signed webhook confirms payment. `STRIPE_PRICE_ID` is only needed for the vendor Premium subscription; create a recurring USD `$19/month` price and set its Price ID to enable that feature.

For local development, forward Stripe events to the API with the Stripe CLI:

```bash
stripe listen --forward-to localhost:3002/api/stripe/webhook --events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,checkout.session.expired,customer.subscription.created,customer.subscription.updated,customer.subscription.deleted,invoice.paid,invoice.payment_failed
```

Copy the `whsec_...` value printed by the CLI into `STRIPE_WEBHOOK_SECRET`, then restart the API. In production, register `https://<your-api-domain>/api/stripe/webhook` in Stripe and subscribe it to the same events. Food orders and Premium access are updated only by verified Stripe webhooks; the success page alone never records a paid order or activates a plan.

For profile image uploads, set a valid `IMGBB_API_KEY` in the server `.env` (never in a `NEXT_PUBLIC_` client variable) and restart the API after changing it. The API reports ImgBB's rejection reason when an upload fails.

## Local seed accounts

When `MONGODB_URI` is unset, the local file-store seed accounts use password `password`:

- `admin@pizzahub.example` / admin
- `hello@littleoven.example` / vendor
- `jamie@example.com` / customer

## Main endpoints

- `GET /api/health`
- `POST /api/auth/register`
- `POST /api/auth/login`
- `GET /api/auth/me`
- `GET /api/menu`
- `GET /api/menu/:id`
- `GET|POST|PATCH|DELETE /api/vendor/menu...`
- `GET|PATCH /api/admin/menu...`
- `GET|POST|PATCH|DELETE /api/orders...`
- `GET|PATCH /api/admin/users...`
- `GET /api/admin/transactions`
- `PATCH /api/auth/profile`
- `POST /api/vendor/profile/image` (multipart field `image`, PNG/JPEG/GIF/WebP, 5 MB max; requires `IMGBB_API_KEY`)
- `GET|POST|DELETE /api/favorites...`
- `GET|POST /api/reviews/:itemId`

Send authenticated requests as `Authorization: Bearer <token>`.
