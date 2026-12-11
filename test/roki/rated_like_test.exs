defmodule Roki.RatedLikeTest do
  use Roki.DataCase, async: true

  alias Roki.Profile

  # A finished title in the history, watched `days` ago (nil: an undated import).
  defp watched(id, days, type \\ "movie") do
    at = if days, do: System.os_time(:second) - days * 86_400, else: 0
    %{type: type, id: id, title: "T#{id}", at: at, dated?: days != nil, status: "finished"}
  end

  test "the shelf of each score: most recently watched first, six at most, this title left out, with cards" do
    uuid = Ecto.UUID.generate()

    Roki.Titles.remember([
      %{type: "movie", id: 1, title: "Heat", year: "1995", poster: "/heat.jpg"},
      %{type: "movie", id: 2, title: "Ronin", year: "1998"}
    ])

    # Film n watched n days ago; 20 watched long ago (a backlog), 21 an undated import, 22 not
    # in the history at all.
    Profile.replace_watched(
      uuid,
      Enum.map(1..8, &watched(&1, &1)) ++
        [watched(20, 4000), watched(21, nil), watched(9, 1, "tv")]
    )

    # Rated in another order than watched: the backlog last, i.e. most recently.
    for id <- [8, 7, 6, 5, 4, 3, 2, 1, 21, 22, 20],
        do: Profile.note_rating(uuid, {"movie", id}, 8.0)

    Profile.note_rating(uuid, {"movie", 8}, 8.5)
    Profile.note_rating(uuid, {"tv", 9}, 8.0)

    shelf = Profile.rated_like(uuid, "movie", 3)
    assert Map.keys(shelf) |> Enum.sort() == ["8", "8.5"]
    # By the day watched, newest first; 3 is the one being rated; six at most.
    assert Enum.map(shelf["8"], & &1.id) == [1, 2, 4, 5, 6, 7]
    assert [%{id: 8}] = shelf["8.5"]
    refute Enum.any?(shelf["8"], &(&1.type == "tv"))

    [%{id: 1, title: "Heat", year: "1995", poster: poster} | _] =
      Profile.rated_like(uuid, "movie")["8"]

    assert poster =~ "/heat.jpg"

    # The backlog comes after everything watched since; the undated and the unwatched never.
    all = Enum.map(Profile.rated_like(uuid, "movie", nil, 20)["8"], & &1.id)
    assert all == [1, 2, 3, 4, 5, 6, 7, 20]
  end

  test "score keys are the slider's" do
    assert Profile.score_key(8) == "8"
    assert Profile.score_key(8.0) == "8"
    assert Profile.score_key(8.5) == "8.5"
    assert Profile.score_key(10.0) == "10"
  end
end
