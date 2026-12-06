defmodule Roki.EpisodeLog do
  @moduledoc """
  Every episode an account has watched, and on what day — one row an episode, the first time it
  was finished (`roki_episode_log`). Kept from laev's own per-mark times (`sync.json`'s
  `positions`, each stamped when it changed), so marks from the site, the player and the
  terminal app all land here the same way, and an episode taken off again leaves the log.

  A second that stamped marks of more than three titles at once was an import or a sync, not
  someone watching (2026-10-01 stamped 12,224 marks): those episodes are logged without a day.

  An anime's episodes are marked per MyAnimeList entry (`mal-<id>-e<n>`); they are logged under
  the TMDB show the entry belongs to, with the entry kept (`mal_id`), numbered as the entry
  numbers them.
  """

  alias Roki.Repo

  @doc "Bring the log in line with laev's marks for this account. `:ok` (also when laev has none)."
  def sync(uuid) when is_binary(uuid) do
    with path when is_binary(path) <- sync_path(uuid),
         {:ok, bin} <- File.read(path),
         {:ok, %{"positions" => %{} = marks}} <- Jason.decode(bin) do
      write(uuid, rows_from(marks, anime_shows(uuid)))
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
  # The episodes laev calls watched, as `{show_id, mal_id, season, episode, at | nil}`.
  def rows_from(marks, anime_shows) do
    seen =
      for {name, %{"deleted" => false, "data" => "seen", "updated_at" => at}} <- marks,
          is_integer(at),
          key = episode_key(name, anime_shows),
          key != nil,
          do: {key, at}

    # Seconds that stamped many titles at once: an import or a sync, not a day of watching.
    busy =
      seen
      |> Enum.group_by(&elem(&1, 1), fn {{show, mal, _s, _e}, _at} -> {show, mal} end)
      |> Enum.filter(fn {_at, titles} -> titles |> Enum.uniq() |> length() > 3 end)
      |> MapSet.new(&elem(&1, 0))

    for {{show, mal, season, episode}, at} <- seen do
      {show, mal, season, episode, if(MapSet.member?(busy, at), do: nil, else: at)}
    end
  end

  # "tv-1396-s1e2" → {1396, 0, 1, 2}; "mal-61990-e3" → {105248, 61990, 0, 3} (its TMDB show).
  defp episode_key(name, anime_shows) do
    case Regex.run(~r/^(?:tv-(\d+)-s(\d+)e(\d+)|mal-(\d+)-e(\d+))$/, name) do
      [_, tv, s, e] ->
        {String.to_integer(tv), 0, String.to_integer(s), String.to_integer(e)}

      [_, "", "", "", mal, e] ->
        with show when is_integer(show) <- anime_shows[String.to_integer(mal)],
             do: {show, String.to_integer(mal), 0, String.to_integer(e)}

      _ ->
        nil
    end
  end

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

  # New episodes in (the first finish is the one kept), taken-off ones out.
  defp write(uuid, rows) do
    {:ok, bin} = Ecto.UUID.dump(uuid)
    {shows, mals, seasons, eps, ats, hows} = columns(rows)

    Repo.query!(
      """
      insert into roki_episode_log (user_uuid, show_id, mal_id, season, episode, watched_at, how)
      select $1, * from unnest($2::int[], $3::int[], $4::int[], $5::int[], $6::timestamp[], $7::text[])
      on conflict (user_uuid, show_id, mal_id, season, episode) do nothing
      """,
      [bin, shows, mals, seasons, eps, ats, hows]
    )

    Repo.query!(
      """
      delete from roki_episode_log l where l.user_uuid = $1 and not exists (
        select 1 from unnest($2::int[], $3::int[], $4::int[], $5::int[]) as k(show_id, mal_id, season, episode)
        where k.show_id = l.show_id and k.mal_id = l.mal_id and k.season = l.season and k.episode = l.episode)
      """,
      [bin, shows, mals, seasons, eps]
    )
  end

  defp columns(rows) do
    Enum.reduce(Enum.reverse(rows), {[], [], [], [], [], []}, fn {show, mal, s, e, at},
                                                                 {a, b, c, d, f, g} ->
      day = at && DateTime.from_unix!(at) |> DateTime.to_naive()

      {[show | a], [mal | b], [s | c], [e | d], [day | f],
       [if(at, do: "marked", else: "imported") | g]}
    end)
  end

  @doc """
  An account's log, grouped by show: `%{show_id => [%{mal_id, season, episode, at}]}` (`at`: unix
  seconds, nil for an imported episode), each list in the order watched.
  """
  def by_show(uuid) when is_binary(uuid) do
    {:ok, bin} = Ecto.UUID.dump(uuid)

    %{rows: rows} =
      Repo.query!(
        "select show_id, mal_id, season, episode, watched_at from roki_episode_log where user_uuid = $1 order by watched_at nulls first, season, episode",
        [bin]
      )

    Enum.group_by(rows, &hd/1, fn [_show, mal, s, e, at] ->
      %{
        mal_id: mal,
        season: s,
        episode: e,
        at: at && at |> DateTime.from_naive!("Etc/UTC") |> DateTime.to_unix()
      }
    end)
  rescue
    _ -> %{}
  end
end
