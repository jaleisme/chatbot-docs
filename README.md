# Document Chat

A React and Vite document chat interface with a Python FastAPI backend. Supabase provides Auth, private file storage, PostgreSQL, vector search, and Realtime updates. Gemini API generates embeddings and answers questions grounded in the uploaded document.

## Supabase setup

1. Open the Supabase project and go to **Storage → New bucket**.
2. Create a private bucket named <code>documents</code>.
3. Set the maximum file size to 10 MB. Allow PDF, DOCX, TXT, and Markdown:
   - <code>application/pdf</code>
   - <code>application/vnd.openxmlformats-officedocument.wordprocessingml.document</code>
   - <code>text/plain</code>
   - <code>text/markdown</code>
4. Open **SQL Editor → New query** and run <code>supabase/migrations/001_init.sql</code>. It creates the app tables, RLS policies, vector search function, storage policies, and Realtime publication entries.
5. In **Authentication → Sign In / Providers**, enable Email. Email confirmation can stay on; new users will need to follow the confirmation link before signing in.
6. In **Project Settings → API Keys**, copy the project URL, publishable/anon key, and secret/service-role key. Keep the secret/service-role key server-side.
7. After the first Vercel deployment, open **Authentication → URL Configuration**. Set **Site URL** to the deployed production URL (for example, <code>https://your-app.vercel.app</code>) and add <code>http://localhost:8443/**</code> plus the exact production URL to **Redirect URLs**. Add a Preview URL only if you plan to test sign-up confirmation there.

## Gemini API setup

1. Create an API key in [Google AI Studio](https://aistudio.google.com/app/apikey).
2. The configured models are <code>gemini-3.8-flash</code> for answers, <code>gemini-3.5-flash-lite</code> as a fallback during temporary provider errors, and <code>gemini-embedding-001</code> for embeddings.
3. Google currently lists a free tier for these models. Its free-tier terms say submitted content may be used to improve Google products. Use documents that are safe to send to that service.

## Local environment

Install Node.js and Python 3.12 or newer first. In this workspace Node.js is available, but Python is not installed or launchable yet. On Windows, install Python from the official installer, enable **Add python.exe to PATH**, open a new PowerShell window, and confirm `python --version` works before starting the API.

Copy <code>frontend/.env.example</code> to <code>frontend/.env.local</code> and fill in the Supabase URL and publishable/anon key.

Copy <code>backend/.env.example</code> to <code>backend/.env</code> and fill in the Supabase URL, publishable/anon key, secret/service-role key, and Gemini API key. The root <code>.gitignore</code> excludes environment files.

Start the API in one PowerShell terminal:

~~~powershell
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
uvicorn main:app --port 8000
~~~

Start the frontend in another terminal:

~~~powershell
cd frontend
npm install
npm run dev
~~~

Vite proxies <code>/api/*</code> to FastAPI on port 8000. Open the URL printed by Vite, create an account, upload a document, and ask a question.

## Deploy to Vercel

The root <code>vercel.json</code> defines the <code>frontend/</code> and <code>backend/</code> services, routes <code>/api/*</code> to FastAPI, and sends the other paths to the React app. Vercel Services are currently in beta and available on all plans. This workspace is not connected to a Git repository yet: push the project to GitHub without any <code>.env</code> files, then import that repository into Vercel from its root directory.

In **Project Settings → Environment Variables**, add these values for Preview and Production:

| Variable | Used by | Value |
| --- | --- | --- |
| <code>VITE_SUPABASE_URL</code> | Frontend | Supabase project URL |
| <code>VITE_SUPABASE_ANON_KEY</code> | Frontend | Publishable/anon key |
| <code>SUPABASE_URL</code> | Backend | Supabase project URL |
| <code>SUPABASE_ANON_KEY</code> | Backend | Publishable/anon key, used to verify Auth sessions |
| <code>SUPABASE_SECRET_KEY</code> | Backend | Secret/service-role key |
| <code>GEMINI_API_KEY</code> | Backend | Google AI Studio API key |
| <code>GEMINI_CHAT_MODEL</code> | Backend | Optional; defaults to <code>gemini-3.8-flash</code> |
| <code>GEMINI_FALLBACK_CHAT_MODEL</code> | Backend | Optional; defaults to <code>gemini-3.5-flash-lite</code> |
| <code>GEMINI_EMBEDDING_MODEL</code> | Backend | Optional; defaults to <code>gemini-embedding-001</code> |

Redeploy after adding or changing variables. Test the Preview deployment first, then promote the same configuration to Production.

## Free-tier notes

- Supabase currently offers a free plan with 500 MB database storage and 1 GB file storage. Free projects pause after a week of inactivity.
- Vercel Hobby is free and includes usage limits; check its current plan page before a larger rollout.
- Gemini free-tier availability and request limits can depend on the project. The API can return rate-limit errors; the app displays those errors so a request can be retried.
