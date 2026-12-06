import Config
config :phoenix_kit, repo: Roki.Repo

# The test database, sandbox pool and server: false are configured in
# config/runtime.exs from the container environment. Keeping them there is
# what stops the dev server's PHX_SERVER/PORT leaking into the test run.

# In test we don't send emails
config :roki, Roki.Mailer, adapter: Swoosh.Adapters.Test

# Disable swoosh api client as it is only required for production adapters
config :swoosh, :api_client, false

# Print only warnings and errors during test
config :logger, level: :warning
# The watch trace (Roki.Watch.Trace) writes nowhere in tests.
config :roki, watch_trace: nil

# Initialize plugs at runtime for faster test compilation
config :phoenix, :plug_init_mode, :runtime

# Enable helpful, but potentially expensive runtime checks
config :phoenix_live_view,
  enable_expensive_runtime_checks: true

# Sort query params output of verified routes for robust url comparisons
config :phoenix,
  sort_verified_routes_query_params: true

# Nuvio reads its committed manifest snapshot and fetches no provider source (no GitHub).
config :roki, nuvio_offline: true, aniskip_offline: true, pencari_offline: true

# Nuvio is off on the running site (see config/config.exs); the suite still exercises it, since
# its tests are the record of how the collection works.
config :roki, nuvio_enabled: true

# No Oban in the suite. Its plugins and queues are global processes that query the repo
# outside the SQL sandbox's owner; a crash there restarts the app's supervisor and cascaded
# into hundreds of unrelated failures. Nothing in the suite asserts a background job.
config :roki, Oban, false

# The suite registers a throwaway user per test; PhoenixKits

# The suite registers a throwaway user per test; PhoenixKit's registration rate limit
# (3 per hour per address, 10 per IP) is meant for production and would fail them partway.
config :phoenix_kit, PhoenixKit.Users.RateLimiter,
  registration_limit: 100_000,
  registration_ip_limit: 100_000
