defmodule Roki.Repo.Migrations.EpisodeLogRewatches do
  use Ecto.Migration

  # Films join the log (`type`), and every watch is kept, numbered (`n`: 1 the first, 2 the first
  # rewatch…) — for the history only; hours and counts stay laev's.
  def change do
    alter table(:roki_episode_log) do
      add :type, :text, null: false, default: "tv"
      add :n, :integer, null: false, default: 1
    end

    drop unique_index(:roki_episode_log, [:user_uuid, :show_id, :mal_id, :season, :episode])

    create unique_index(
             :roki_episode_log,
             [:user_uuid, :type, :show_id, :mal_id, :season, :episode, :n],
             name: :roki_episode_log_watch
           )
  end
end
