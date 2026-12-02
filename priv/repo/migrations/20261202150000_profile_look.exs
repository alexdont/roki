defmodule Roki.Repo.Migrations.ProfileLook do
  use Ecto.Migration

  # How the profile's page looks, the owner's choices: the background mesh, the name's effect and
  # its ground (`%{"mesh" => "pastel", "namefx" => "dither", "nameground" => "glass"}`).
  def change do
    alter table(:roki_profiles) do
      add :look, :map, default: %{}
    end
  end
end
