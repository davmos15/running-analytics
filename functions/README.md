# Cloud Functions — LLM training plan generation

These functions exist for one reason: **the LLM API keys must never reach the browser.**

Create React App inlines every `REACT_APP_*` variable into the public bundle, so a key
shipped that way is readable by anyone who opens devtools. Instead the client calls
authenticated callable functions, and the keys live in Google Secret Manager, readable
only by the function runtime.

## Functions

| Function | Purpose | `maxTokens` |
| --- | --- | --- |
| `generateWorkout` | Generate or regenerate a single day's workout | 1,000 |
| `generateTrainingPlan` | Generate a full periodised plan | 8,000 |

Both require Firebase Auth **and** an allowlisted email address. Unauthenticated calls are
rejected with `unauthenticated`; authenticated but non-allowlisted calls with
`permission-denied`.

## One-time setup

Deploying functions requires the project to be on the **Blaze** plan.

> **The LLM keys do not go in GitHub Actions secrets.** They live in Google
> Secret Manager. CI never sees their values — it only deploys code that
> references them by name. Putting them in GitHub as well would be a second
> copy of a secret to leak and rotate, for no benefit. (The `REACT_APP_*`
> Firebase config is different: it is compiled into the browser bundle, so it
> genuinely does need to be available at build time.)

```bash
# At least one provider key. Configure only the ones you intend to use.
firebase functions:secrets:set GEMINI_API_KEY
firebase functions:secrets:set ANTHROPIC_API_KEY

# Comma-separated list of email addresses permitted to call the AI functions.
firebase functions:secrets:set AI_ALLOWED_EMAILS
```

Then enable **Google** as a sign-in provider in Firebase Console → Authentication, and add
your hosting domain under Authorized domains.

With no provider key configured the app still works exactly as before: the callables
return `failed-precondition` and the client falls back to the rule-based generator.

> **Set a hard monthly spend limit in the Anthropic Console.** The rate limits and token
> caps in this code reduce accidental spend, but only billing limits protect you from a
> leaked or abused key.

## Provider selection

Resolution order, first match wins:

1. `aiProvider` on the user's settings document (`users/{userId}/settings/ai`) — `'gemini'` or `'claude'`
2. `AI_PROVIDER` environment variable on the function
3. `'gemini'`

Switching providers is a Firestore write from the Settings page. No redeploy.

Model IDs are configurable so a provider release does not require a code change:

| Env var | Default | Notes |
| --- | --- | --- |
| `GEMINI_MODEL` | `gemini-3.7-flash` | Current free-tier Flash model. `gemini-2.5-flash` is the conservative fallback if the newer model is not free-tier on your account. |
| `CLAUDE_MODEL` | `claude-haiku-4-5` | Cheapest current Haiku. $1.00 / $5.00 per million input / output tokens. |

## Cost controls

- Context sent to the model is a compact server-built summary (~1,500 tokens), never raw
  activity history.
- Rate limits per user: **20** single-workout calls per hour, **5** full plans per day.
  Exceeding either returns `resource-exhausted` with a message naming the limit.
- Every call writes `{ userId, feature, provider, model, inputTokens, outputTokens,
  estimatedCostUsd, createdAt }` to the `aiUsage` collection.
- Anthropic prompt caching is enabled on the system prompt block. Note that Haiku 4.5 has a
  **4,096-token minimum cacheable prefix** and the coaching prompt is well under that, so
  the cache breakpoint is currently inert — it costs nothing and starts working if the
  system prompt grows past the minimum.

Rough per-call cost on Haiku: **~$0.004** for a single workout, **~$0.022** for a full
plan. Gemini free-tier calls are logged at $0.

## Local development

```bash
cd functions
npm install
npm test                      # unit tests, no network, no credentials needed
npm run serve                 # emulator
```

### Verifying the providers for real

Unit tests stub the model. To confirm the configured model IDs are current, that
structured output really does come back schema-valid, and what a call actually
costs:

```bash
cd functions
GEMINI_API_KEY=... ANTHROPIC_API_KEY=... npm run verify:providers
```

It generates one real workout per configured provider and prints the tokens,
estimated cost and the resulting session. It also lists the Gemini Flash models
your key can use and flags a mismatch with `GEMINI_MODEL`, so the ID can be
pinned from the live list rather than from documentation.
