defmodule Roki.Repo.Migrations.ProfileShape do
  use Ecto.Migration

  # The shape the profile's watched posters make behind the page (sphere, heart, ring, star, cycle, off).
  def change do
    alter table(:roki_profiles) do
      add :shape, :text
    end
  end
end
