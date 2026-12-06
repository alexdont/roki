defmodule Roki.Repo.Migrations.EpisodeLog do
  use Ecto.Migration

  # Every episode an account has watched — which, and on what day — kept from laev's own per-mark
  # times (`Roki.EpisodeLog`). One row an episode: the first time it was finished. `watched_at` is
  # nil for one that came in an import (no real day).
  def change do
    create table(:roki_episode_log, primary_key: false) do
      add :user_uuid, :binary_id, null: false
      add :show_id, :integer, null: false
      add :mal_id, :integer, null: false, default: 0
      add :season, :integer, null: false, default: 0
      add :episode, :integer, null: false
      add :watched_at, :naive_datetime
      add :how, :text, null: false, default: "marked"
    end

    create unique_index(:roki_episode_log, [:user_uuid, :show_id, :mal_id, :season, :episode])
    create index(:roki_episode_log, [:user_uuid, :watched_at])
  end
end
