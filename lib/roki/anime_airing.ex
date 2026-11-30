defmodule Roki.AnimeAiring do
  @moduledoc """
  When an anime's episodes really air, from AniList (by MyAnimeList id).

  TMDB's dates for a simulcast can be days off — Overgeared's were five days late for every
  episode (episode 10 aired 2026-11-29, TMDB said 12-04), so the episode list called an episode
  that every fansub group had released "not out yet". `Roki.Watch.episodes/3` lays these dates
  over TMDB's for the MAL entries of an anime season.

  Kept six hours in `Roki.TTLCache` (a failure is not kept); 60 asks a minute site-wide.
  Off with `config :roki, anilist_offline: true` (the tests).
  """

  alias Roki.TTLCache

  @ttl :timer.hours(6)
  @query """
  query($id:Int){Media(idMal:$id,type:ANIME){status episodes
    airingSchedule(perPage:50){nodes{episode airingAt}}}}
  """

  @doc """
  `{:ok, %{status:, dates: %{episode => Date}}}` for a MAL entry (episodes numbered as in that
  entry), or `:error` when AniList could not say.
  """
  def schedule(mal_id) when is_integer(mal_id) do
    if Application.get_env(:roki, :anilist_offline, false) do
      :error
    else
      TTLCache.fetch({:anime_airing, mal_id}, @ttl, fn -> fetch(mal_id) end)
    end
  end

  def schedule(_mal_id), do: :error

  defp fetch(mal_id) do
    with :ok <- budget(),
         {:ok, %{status: 200, body: %{"data" => %{"Media" => %{} = media}}}} <-
           Req.post("https://graphql.anilist.co",
             json: %{query: @query, variables: %{id: mal_id}},
             retry: false,
             receive_timeout: 6_000
           ) do
      dates =
        for %{"episode" => n, "airingAt" => at} <-
              get_in(media, ["airingSchedule", "nodes"]) || [],
            is_integer(n) and is_integer(at),
            into: %{},
            do: {n, at |> DateTime.from_unix!() |> DateTime.to_date()}

      {:ok, %{status: media["status"], dates: dates}}
    else
      _ -> {:error, :anilist}
    end
  end

  defp budget do
    Roki.RateLimit.check(:anilist_airing, :all, 60, :timer.minutes(1))
  end

  @doc """
  TMDB's episodes of an anime season with AniList's dates laid over them: `parts` is
  `[{mal_id, count}]` in order (`Laev.Anime.Parts.parts/2`), each entry's episodes following the
  last. An episode AniList has no date for keeps TMDB's; a finished entry's episodes are all out.
  """
  def overlay(episodes, parts, today \\ Date.utc_today(), lookup \\ &schedule/1)

  def overlay(episodes, [], _today, _lookup), do: episodes

  def overlay(episodes, parts, today, lookup) do
    {by_number, _offset} =
      Enum.reduce(parts, {%{}, 0}, fn {mal, count}, {acc, offset} ->
        acc =
          case lookup.(mal) do
            {:ok, %{status: status, dates: dates}} ->
              acc =
                Enum.reduce(dates, acc, fn {n, d}, acc -> Map.put(acc, offset + n, {:date, d}) end)

              # A finished entry: everything it holds is out, dated or not.
              if status == "FINISHED" and is_integer(count),
                do: Enum.reduce(1..count//1, acc, &Map.put_new(&2, offset + &1, :out)),
                else: acc

            _ ->
              acc
          end

        {acc, offset + (count || 0)}
      end)

    Enum.map(episodes, fn e ->
      case Map.get(by_number, e.number) do
        {:date, d} ->
          %{e | air_date: Date.to_iso8601(d)} |> Map.put(:aired?, Date.compare(d, today) != :gt)

        :out ->
          Map.put(e, :aired?, true)

        nil ->
          e
      end
    end)
  end
end
