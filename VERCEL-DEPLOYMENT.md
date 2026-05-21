# Vercel Deployment

This project can run on Vercel with:

- Firebase Authentication on the client
- Firebase Admin token verification in the API
- Neon Postgres for the shared database

## Architecture

- `lib-mgmt` builds as a static Vite app
- `server/index.js` runs locally with `app.listen(...)`
- `api/index.js` and `api/[...route].js` expose the same Express app as Vercel Functions
- In production, the browser client defaults to same-origin `/api`

## Required Vercel Environment Variables

Frontend:

- `VITE_FIREBASE_API_KEY`
- `VITE_FIREBASE_AUTH_DOMAIN`
- `VITE_FIREBASE_PROJECT_ID`
- `VITE_FIREBASE_APP_ID`
- `VITE_ENABLE_SOCIAL_LOGIN=true` if you want the Google button enabled

Backend:

- `NEON_DATABASE_URL` or `DATABASE_URL`
- `FIREBASE_SERVICE_ACCOUNT_JSON`

## Neon Notes

- Use a Neon connection string with `sslmode=require`
- If you install Neon through the Vercel Marketplace, Vercel injects database environment variables into the project
- Keep the database in a region close to the Vercel Function region

## Local Development

- `npm run dev` starts Vite plus the local API server
- `VITE_API_BASE_URL` should stay `http://localhost:5001/api` locally
- For Vercel-local parity, use `vercel dev`
