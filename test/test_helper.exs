ExUnit.start(exclude: [:external])
Ecto.Adapters.SQL.Sandbox.mode(Roki.Repo, :manual)
# The episode list must not ask AniList for real air dates (Roki.AnimeAiring).
Application.put_env(:roki, :anilist_offline, true)
