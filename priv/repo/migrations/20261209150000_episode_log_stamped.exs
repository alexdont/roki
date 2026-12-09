defmodule Roki.Repo.Migrations.EpisodeLogStamped do
  use Ecto.Migration

  # A watch the owner moved to another day (the history's backdating) keeps laev's own stamp of
  # the mark here, so the next sync sees the same mark and not a rewatch made long after the day
  # it now says.
  def change do
    alter table(:roki_episode_log) do
      add :stamped_at, :naive_datetime
    end
  end
end
