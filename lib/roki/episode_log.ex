defmodule Roki.EpisodeLog do
  @moduledoc """
  Every watch of every episode and film, and on what day (`roki_episode_log`): the first time
  each was finished (`n` 1) and every time it was finished again after (`n` 2, 3… — rewatches).
  Kept from laev's own per-mark times (`sync.json`'s `positions`, each stamped when its value
  changes), so marks from the site, the player and the terminal app all land here the same way. A
  watch is a mark of "seen" (ticked) or "done" (played to the end).

  For the history only: hours, counts and stats stay laev's own, which a rewatch does not touch.

  * **A rewatch** is a "watched" mark stamped again more than six hours after the last watch
    logged: finishing something again turns its mark from a play position back to "watched", and
    that re-stamps it.
  * **Taken off** — a mark deleted or cleared — takes every watch of it off the log. A mark that
    is a play position (being watched again right now) is not taken off: the history stays.
  * **A second that stamped marks of more than three titles** at once was an import or a sync,
    not someone watching (2026-10-01 stamped 12,224 marks): those are logged without a day, and
    never count as a rewatch.
  * An anime's episodes are marked per MyAnimeList entry (`mal-<id>-e<n>`); they are logged under
    the TMDB show the entry belongs to, with the entry kept (`mal_id`), numbered as it numbers them.
  """

  alias Roki.Repo

  # Finished again this long after the last watch logged is a rewatch, not the same watch re-stamped.
  @rewatch_gap_s 6 * 3600

  @doc "Bring the log in line with laev's marks for this account. `:ok` (also when laev has none)."
  def sync(uuid) when is_binary(uuid) do
    with path when is_binary(path) <- sync_path(uuid),
         {:ok, bin} <- File.read(path),
         {:ok, %{"positions" => %{} = marks}} <- Jason.decode(bin) do
      {seen, gone} = read_marks(marks, anime_shows(uuid))
      write(uuid, seen, gone)
    end

    :ok
  rescue
    _ -> :ok
  end

  defp sync_path(uuid) do
    if Roki.Laev.connected?(uuid),
      do: Roki.Laev.run(uuid, fn -> Path.join(Laev.Scope.dir(), "sync.json") end)
  end

  @doc false
  # `{seen, gone}`: the marks that say watched, as `{key, at | nil}`, and the keys taken off
  # (deleted or cleared). A key is `{type, show_id, mal_id, season, episode}`.
  def read_marks(marks, anime_shows) do
    parsed = for {name, v} <- marks, key = key_of(name, anime_shows), key != nil, do: {key, v}

    # Watched: "seen" (marked by hand) or "done" (the player reached the end — laev's own word for
    # it; an episode watched through, never ticked, was missing from the history: ALEX, Overgeared
    # e11 on 2026-12-08).
    seen =
      for {key, %{"deleted" => false, "data" => data, "updated_at" => at}} <- parsed,
          data in ["seen", "done"],
          is_integer(at),
          do: {key, at}

    gone =
      for {key, v} <- parsed,
          v["deleted"] == true or v["data"] in ["", nil],
          into: MapSet.new(),
          do: key

    # Seconds that stamped many titles at once: an import or a sync, not a day of watching.
    busy =
      seen
      |> Enum.group_by(&elem(&1, 1), fn {{type, show, mal, _s, _e}, _at} -> {type, show, mal} end)
      |> Enum.filter(fn {_at, titles} -> titles |> Enum.uniq() |> length() > 3 end)
      |> MapSet.new(&elem(&1, 0))

    {for({key, at} <- seen, do: {key, if(MapSet.member?(busy, at), do: nil, else: at)}), gone}
  end

  # "tv-1396-s1e2" → {"tv", 1396, 0, 1, 2}; "mal-61990-e3" → {"tv", 105248, 61990, 0, 3} (its
  # TMDB show); "movie-603" → {"movie", 603, 0, 0, 0}.
  defp key_of(name, anime_shows) do
    case Regex.run(~r/^(?:tv-(\d+)-s(\d+)e(\d+)|mal-(\d+)-e(\d+)|movie-(\d+))$/, name) do
      [_, tv, s, e] ->
        {"tv", int(tv), 0, int(s), int(e)}

      [_, "", "", "", mal, e] ->
        with show when is_integer(show) <- anime_shows[int(mal)],
             do: {"tv", show, int(mal), 0, int(e)}

      [_, "", "", "", "", "", movie] ->
        {"movie", int(movie), 0, 0, 0}

      _ ->
        nil
    end
  end

  defp int(s), do: String.to_integer(s)

  # Each MyAnimeList entry's TMDB show, from the site's copy of the history.
  defp anime_shows(uuid) do
    {:ok, bin} = Ecto.UUID.dump(uuid)

    %{rows: rows} =
      Repo.query!(
        "select id, tmdb_id from roki_watched where user_uuid = $1 and type = 'mal' and tmdb_type = 'tv' and tmdb_id is not null",
        [bin]
      )

    Map.new(rows, fn [mal, show] -> {mal, show} end)
  end

  defp write(uuid, seen, gone) do
    {:ok, bin} = Ecto.UUID.dump(uuid)
    have = last_watches(bin)

    # A mark not logged yet is a first watch; one stamped again well after its last watch is a
    # rewatch (an import's stamp never is); anything else is already in.
    new =
      Enum.flat_map(seen, fn {key, at} ->
        case have[key] do
          nil ->
            [{key, 1, at, if(at, do: "marked", else: "imported")}]

          {n, last} when is_integer(at) and (is_nil(last) or at > last + @rewatch_gap_s) ->
            [{key, n + 1, at, "rewatch"}]

          _ ->
            []
        end
      end)

    insert(bin, new)
    delete(bin, Enum.filter(gone, &Map.has_key?(have, &1)))
  end

  # `%{key => {last n, its watched_at in unix | nil}}`.
  @doc """
  The owner put these titles on another day (the history's backdating, `Profile.set_watched_at/3`):
  their first watches move there too — the month-by-month history is made of them, and a show
  backdated to 2015 was still listed under the month its episodes were marked (Oban Star-Racers,
  2026-12-09). Laev's own stamp is kept in `stamped_at`, so the next sync does not take the same
  mark for a rewatch. `dated`: `[{type, id, %DateTime{}}]` as the history names titles
  (`"movie"`, `"tv"` a TMDB show, `"mal"` an anime entry). Rewatches keep their days.
  """
  def move_first_watches(uuid, dated) when is_binary(uuid) and is_list(dated) do
    {:ok, bin} = Ecto.UUID.dump(uuid)

    for {type, id, at} <- dated, is_integer(id) do
      at = at |> DateTime.to_naive() |> NaiveDateTime.truncate(:second)

      where =
        case type do
          "movie" -> "type = 'movie' and show_id = $2"
          "tv" -> "type = 'tv' and show_id = $2 and mal_id = 0"
          "mal" -> "type = 'tv' and mal_id = $2"
          _ -> nil
        end

      if where do
        Repo.query!(
          "update roki_episode_log set stamped_at = coalesce(stamped_at, watched_at), watched_at = $3 where user_uuid = $1 and n = 1 and " <>
            where,
          [bin, id, at]
        )
      end
    end

    :ok
  end

  defp last_watches(bin) do
    %{rows: rows} =
      Repo.query!(
        # a watch moved to another day by its owner is compared by laev's stamp of it
        "select distinct on (type, show_id, mal_id, season, episode) type, show_id, mal_id, season, episode, n, coalesce(stamped_at, watched_at) from roki_episode_log where user_uuid = $1 order by type, show_id, mal_id, season, episode, n desc",
        [bin]
      )

    Map.new(rows, fn [t, show, mal, s, e, n, at] ->
      {{t, show, mal, s, e}, {n, at && unix(at)}}
    end)
  end

  defp insert(_bin, []), do: :ok

  defp insert(bin, rows) do
    cols =
      Enum.reduce(Enum.reverse(rows), List.duplicate([], 8), fn {{t, show, mal, s, e}, n, at, how},
                                                                [a, b, c, d, f, g, h, i] ->
        [
          [t | a],
          [show | b],
          [mal | c],
          [s | d],
          [e | f],
          [n | g],
          [at && DateTime.from_unix!(at) |> DateTime.to_naive() | h],
          [how | i]
        ]
      end)

    Repo.query!(
      """
      insert into roki_episode_log (user_uuid, type, show_id, mal_id, season, episode, n, watched_at, how)
      select $1, * from unnest($2::text[], $3::int[], $4::int[], $5::int[], $6::int[], $7::int[], $8::timestamp[], $9::text[])
      on conflict do nothing
      """,
      [bin | cols]
    )

    :ok
  end

  defp delete(_bin, []), do: :ok

  defp delete(bin, keys) do
    [ts, shows, mals, ss, es] =
      Enum.reduce(keys, [[], [], [], [], []], fn {t, show, mal, s, e}, [a, b, c, d, f] ->
        [[t | a], [show | b], [mal | c], [s | d], [e | f]]
      end)

    Repo.query!(
      """
      delete from roki_episode_log l using unnest($2::text[], $3::int[], $4::int[], $5::int[], $6::int[]) as k(type, show_id, mal_id, season, episode)
      where l.user_uuid = $1 and l.type = k.type and l.show_id = k.show_id and l.mal_id = k.mal_id and l.season = k.season and l.episode = k.episode
      """,
      [bin, ts, shows, mals, ss, es]
    )

    :ok
  end

  defp unix(naive), do: naive |> DateTime.from_naive!("Etc/UTC") |> DateTime.to_unix()

  @doc """
  An account's log by title: `%{{type, id} => [%{mal_id, season, episode, n, at}]}` (`at`: unix
  seconds, nil for one that came in an import; `n` 1 the first watch, more for a rewatch), each
  list in the order watched.
  """
  def by_show(uuid) when is_binary(uuid) do
    {:ok, bin} = Ecto.UUID.dump(uuid)

    %{rows: rows} =
      Repo.query!(
        "select type, show_id, mal_id, season, episode, n, watched_at from roki_episode_log where user_uuid = $1 order by watched_at nulls first, season, episode",
        [bin]
      )

    Enum.group_by(rows, fn [t, show | _] -> {t, show} end, fn [_t, _show, mal, s, e, n, at] ->
      %{mal_id: mal, season: s, episode: e, n: n, at: at && unix(at)}
    end)
  rescue
    _ -> %{}
  end
end
