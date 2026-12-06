defmodule Roki.ByMonthTest do
  # A show's listing as the months it was watched in (`Profile.by_month/3`).
  use ExUnit.Case, async: true

  alias Roki.Profile

  defp at(date), do: date |> DateTime.new!(~T[20:00:00], "Etc/UTC") |> DateTime.to_unix()
  defp ep(s, e, date), do: %{mal_id: 0, season: s, episode: e, at: date && at(date)}

  defp show(extra \\ %{}),
    do:
      Map.merge(
        %{
          key: "tv:1",
          type: "tv",
          id: 1,
          title: "Show",
          at: 0,
          dated?: false,
          status: "progress"
        },
        extra
      )

  test "three episodes one month, three the next: two listings, and a later month never changes the first" do
    log = %{
      1 => [
        ep(1, 1, ~D[2026-11-02]),
        ep(1, 2, ~D[2026-11-03]),
        ep(1, 3, ~D[2026-11-05]),
        ep(1, 4, ~D[2026-12-01]),
        ep(1, 5, ~D[2026-12-02]),
        ep(1, 6, ~D[2026-12-04])
      ]
    }

    assert [%{range: "S1 E4–6", month: "2026-12"}, %{range: "S1 E1–3", month: "2026-11", at: nov}] =
             Profile.by_month([show()], log)

    assert nov == at(~D[2026-11-05])
  end

  test "watching more in the same month moves that month's listing along, no second one" do
    log = %{1 => [ep(1, 1, ~D[2026-12-01]), ep(1, 2, ~D[2026-12-09]), ep(1, 3, ~D[2026-12-20])]}
    assert [%{range: "S1 E1–3", at: at}] = Profile.by_month([show()], log)
    assert at == at(~D[2026-12-20])
  end

  test "the month it was finished (or caught up) carries the tick" do
    log = %{1 => [ep(1, 1, ~D[2026-11-02]), ep(1, 2, ~D[2026-12-03]), ep(2, 1, ~D[2026-12-04])]}

    assert [%{range: "S1 E2 – S2 E1 ✓"}, %{range: "S1 E1"}] =
             Profile.by_month([show(%{status: "finished"})], log)
  end

  test "imported episodes stay on the show's own listing — joining its month when it has one" do
    imported = [ep(1, 1, nil), ep(1, 2, nil)]
    own = show(%{dated?: true, at: at(~D[2026-11-20])})

    assert [%{range: "S1 E1–3"}] =
             Profile.by_month([own], %{1 => imported ++ [ep(1, 3, ~D[2026-11-21])]})

    assert [%{range: "S1 E3"}, %{range: "S1 E1–2"}] =
             Profile.by_month([own], %{1 => imported ++ [ep(1, 3, ~D[2026-12-21])]})
  end

  test "an anime entry counts its own episodes; films and shows with no log are as they were" do
    anime = show(%{key: "mal:7", mal_id: 7})

    log = %{
      1 => [
        %{mal_id: 7, season: 0, episode: 4, at: at(~D[2026-11-02])},
        %{mal_id: 0, season: 2, episode: 1, at: at(~D[2026-11-02])}
      ]
    }

    assert [%{range: "E4"}] = Profile.by_month([anime], log)

    film = %{key: "movie:2", type: "movie", id: 2, at: 5, dated?: true}

    assert [^film, plain] = Profile.by_month([film, show(%{id: 9})], %{})
    assert plain[:range] == nil
  end
end
