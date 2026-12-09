defmodule Roki.Watch do
  @moduledoc """
  Everything between a poster and a playing video, composed from laev.

  Laev's terminal app does this inside its CLI (private functions); every piece it uses
  is public, so this is the same flow for a web page, in four steps:

    1. **Title** — TMDB details, normalised, and the names to search and accept
       (`title/3`, `episodes/4`).
    2. **Sources** — torrents for a film or an episode: Torrentio and ThePirateBay by IMDb
       id and name; Nyaa/Torrentio for anime. Public data, so one search is shared and
       cached (`sources/4`); the user's own debrid library is added per user
       (`with_library/3`).
    3. **Probe** — `Laev.Providers.probe_sources/2` asks Real-Debrid / TorBox which of them
       actually play, using that user's keys. Not shared: it is their account.
    4. **Play** — `start/4` remuxes the chosen release to HLS (ffmpeg) or hands over a
       direct link, and records where the user is (`Laev.Resume`, `Laev.Playback.progress`)
       so watching here updates history, stats and the shelf, and syncs to the terminal app.

  Functions that need a user's keys take `uuid` and run in that user's laev scope.
  """

  alias Laev.{Sources, Tmdb}
  alias Roki.TTLCache

  @episodes_ttl 6 * 60 * 60
  @few_sources 12
  @sources_ttl 10 * 60

  # How many releases one probe round checks (laev's own page size).
  @probe_page 8
  # The most the server re-encodes: a 4K re-encode on software never keeps up with playing.
  @transcode_cap "1080p"
  # The most a browser is handed when it decodes the video itself.
  @browser_cap "2160p"
  @max_encoders 2

  # ── 1. the title ───────────────────────────────────────────────────

  @doc """
  `{:ok, title}` for a film or show, from the site's own copy (`Roki.Titles`) when it has
  one: TMDB is read once, and again behind the page when a copy of a running show is two
  weeks old. Shared (it is public data).

  `title.search` is what to look for and `title.accept` every name a release may carry
  (laev's rule: accepting is free, searching costs a request per name).
  """
  def title(type, id, uuid \\ nil) when type in ~w(movie tv) and is_integer(id) do
    case Roki.Titles.get(type, id) do
      {:ok, title, true} when is_map_key(title, :budget) ->
        {:ok, title}

      {:ok, title, false} when is_map_key(title, :budget) ->
        refresh_title(type, id, uuid)
        {:ok, title}

      # None, or a copy from before the budget and takings were kept: read once more.
      # One read at a time, and the answer kept a little while in memory: a burst of visitors
      # to a new title is one request.
      _ ->
        TTLCache.fetch({:title, 3, type, id}, 600, fn -> read_title(type, id, uuid) end)
    end
  end

  # TMDB's answer, kept for everyone.
  defp read_title(type, id, uuid) do
    Roki.Laev.public(uuid, fn ->
      case fetch_details(type, id) do
        {:ok, d} ->
          Laev.AnimeMap.ensure()
          title = normalize(type, d)
          Roki.Titles.put(title)
          {:ok, title}

        # TMDB has no such title (removed there, or an id that never was).
        {:error, {:tmdb, 404, _}} = error ->
          Roki.Titles.mark_gone(type, id)
          error

        error ->
          error
      end
    end)
  end

  @doc """
  Take a title TMDB no longer has off this account entirely: its watched marks, its place on the
  Watchlist and History, the saved list and a hold — what a "no longer on TMDB" page offers. The
  change is synced, so the other devices drop it too.
  """
  def forget_gone(uuid, type, id) when type in ["movie", "tv"] and is_integer(id) do
    Roki.Laev.run(uuid, fn ->
      Laev.Position.forget(type, id)
      Laev.Resume.delete(type, id)
      Laev.Watchlist.remove(type, id)
      if Laev.Holds.held?(type, id), do: Laev.Holds.toggle(type, id)
    end)

    Roki.Laev.forget_shelf(uuid)
    library_changed(uuid)
  end

  # An old copy is read again behind the page, once an hour at most.
  defp refresh_title(type, id, uuid) do
    key = {:title_refresh, type, id}

    unless TTLCache.cached?(key) do
      TTLCache.fetch(key, 3600, fn -> {:ok, :queued} end)
      Task.start(fn -> read_title(type, id, uuid) end)
    end

    :ok
  end

  defp fetch_details("movie", id), do: Tmdb.movie(id)
  defp fetch_details("tv", id), do: Tmdb.tv(id)

  defp normalize(type, d) do
    date = d["release_date"] || d["first_air_date"]

    %{
      type: type,
      id: d["id"],
      title: d["title"] || d["name"],
      original_title: d["original_title"] || d["original_name"],
      tagline: blank(d["tagline"]),
      overview: blank(d["overview"]),
      year: Tmdb.year(date),
      date: date,
      poster: Tmdb.poster_url(d["poster_path"], "w500"),
      poster_path: d["poster_path"],
      backdrop: Tmdb.poster_url(d["backdrop_path"], "w1280"),
      vote: d["vote_average"],
      minutes: d["runtime"] || List.first(d["episode_run_time"] || []),
      genres: for(g <- d["genres"] || [], do: g["name"]),
      status: d["status"],
      imdb_id: Tmdb.imdb_id(d),
      language: d["original_language"],
      seasons: seasons(d),
      anime?: Laev.AnimeMap.anime?(type, d["id"]),
      vote_count: d["vote_count"],
      countries: for(c <- d["production_countries"] || [], do: c["name"]),
      studios: for(c <- d["production_companies"] || [], do: c["name"]),
      networks: for(n <- d["networks"] || [], do: n["name"]),
      spoken: for(l <- d["spoken_languages"] || [], do: l["english_name"] || l["name"]),
      episodes_total: d["number_of_episodes"],
      last_air_date: d["last_air_date"],
      # A film's budget and takings in dollars (TMDB has none for a show, and 0 means unknown).
      budget: amount(d["budget"]),
      revenue: amount(d["revenue"]),
      search: title_variants(d)
    }
  end

  defp amount(n) when is_integer(n) and n > 0, do: n
  defp amount(_), do: nil

  defp seasons(%{"seasons" => seasons}) when is_list(seasons) do
    list =
      for s <- seasons, is_integer(s["season_number"]) do
        %{
          number: s["season_number"],
          name: s["name"],
          episodes: s["episode_count"] || 0,
          air_date: s["air_date"]
        }
      end

    # Specials (season 0) only when there is nothing else.
    case Enum.reject(list, &(&1.number == 0)) do
      [] -> list
      regular -> regular
    end
  end

  defp seasons(_), do: []

  defp blank(v) when v in [nil, ""], do: nil
  defp blank(v), do: v

  # What to search for and what to accept — laev's rule, ported from its CLI.
  defp title_variants(d) do
    primary = d["title"] || d["name"]
    original = d["original_title"] || d["original_name"]
    regional = regional_titles(d)

    accept =
      primary
      |> Sources.acceptable_titles([original | Enum.map(regional, &elem(&1, 1))])
      |> clean_titles(primary)

    %{
      search: clean_titles([primary, second_query(primary, original, regional, accept)], primary),
      accept: accept
    }
  end

  defp regional_titles(d) do
    case d["alternative_titles"] do
      %{"titles" => titles} when is_list(titles) ->
        Enum.map(titles, &{&1["iso_3166_1"], &1["title"]})

      %{"results" => titles} when is_list(titles) ->
        Enum.map(titles, &{&1["iso_3166_1"], &1["title"]})

      _ ->
        []
    end
  end

  # The one other name worth a request: the original title, or a romanised alias when that
  # is in another script (an indexer's releases are ASCII).
  defp second_query(primary, original, regional, accept) do
    usable = fn t -> is_binary(t) and t in accept and t != primary and latin?(t) end

    cond do
      usable.(original) ->
        original

      alias_ =
          Enum.find_value(regional, fn {iso, t} -> iso in ["US", "GB"] and usable.(t) and t end) ->
        alias_

      true ->
        Enum.find_value(regional, fn {_iso, t} -> usable.(t) and t end)
    end
  end

  defp latin?(t) when is_binary(t), do: Sources.query_title(t) =~ ~r/[a-z]/i
  defp latin?(_), do: false

  defp clean_titles(titles, fallback) do
    case titles |> Enum.reject(&(is_nil(&1) or &1 == "")) |> Enum.uniq_by(&String.downcase/1) do
      [] -> [fallback]
      cleaned -> cleaned
    end
  end

  # ── the user's library: watched, saved for later, on hold ─────────────

  @doc """
  Where this title stands for this user: `%{saved?, held?, hold?, watched?, all_watched?}`.
  `watched?` is for a film; `all_watched?` for a series (every episode out so far has a mark).
  An anime's hold is its MyAnimeList status (any of its entries `on_hold`), so `hold?` — whether
  a hold can be set at all — needs a MyAnimeList login for anime; films and shows always can.
  """
  def library(uuid, title) do
    Roki.Laev.run(uuid, fn ->
      ctx = build_ctx(title, nil, nil)

      %{
        saved?: Laev.Watchlist.has?(title.type, title.id),
        # Anything that keeps it on the shelf as being watched: a place left (the resume record), a
        # film's saved spot, or a show's watched episodes. What "Remove watch progress" takes away.
        progress?: progress?(title, ctx),
        held?:
          if(title.anime?, do: anime_held?(title), else: Laev.Holds.held?(title.type, title.id)),
        hold?: not title.anime? or Laev.MAL.authenticated?(),
        watched?: title.type == "movie" and Laev.Position.finished?(ctx),
        # "Completed": the series' own mark, which is what puts it in the Completed section.
        # Every episode watched without it is "caught up" — still on the watchlist.
        all_watched?: title.type == "tv" and completed?(title)
      }
    end)
    |> then(fn lib ->
      # A series' eye also says where you are when it is not completed: caught up with everything
      # out (laev's own rule), or started with more to see.
      caught? = title.type == "tv" and not lib.all_watched? and caught_up?(uuid, title)
      Map.merge(lib, %{caught_up?: caught?, started?: title.type == "tv" and lib.progress?})
    end)
  end

  # Laev's rule (`Laev.Shelf`'s season note): every season that has aired is fully watched, counted
  # against the episodes that are out. Anime are marked per MyAnimeList entry, so for them it is
  # what laev's shelf already says of each entry (the site's copy): all caught up or finished.
  defp caught_up?(uuid, %{anime?: true} = title) do
    rows = Roki.Profile.watched_rows(uuid, "tv", title.id)

    rows != [] and Enum.all?(rows, &(&1.status in ["up_to_date", "finished"])) and
      Enum.any?(rows, &(&1.status == "up_to_date"))
  rescue
    _ -> false
  end

  defp caught_up?(uuid, title) do
    marks =
      Roki.Laev.run(uuid, fn -> Map.get(Laev.Position.episode_marks(), {"tv", title.id}, %{}) end)

    aired = aired_seasons(title)

    aired != [] and
      Enum.all?(aired, fn s ->
        total = Laev.Seasons.aired(title.id, s.number) || s[:episodes] || 0
        total > 0 and Map.get(marks, s.number, 0) >= total
      end)
  rescue
    _ -> false
  end

  defp progress?(title, ctx) do
    Laev.Resume.get(title.type, title.id) != nil or
      case title.type do
        "movie" ->
          Laev.Position.saved_position(ctx) != nil

        _ ->
          Map.get(Laev.Position.episode_marks(), {"tv", title.id}, %{}) |> map_size() > 0 or
            Enum.any?(
              Laev.AnimeMap.mal_ids("tv", title.id),
              &(Map.get(Laev.Position.anime_marks(), &1, 0) > 0)
            )
      end
  end

  # What makes a series completed, as laev keeps it: a mark on the show itself — separate from
  # its episodes, which only say what was watched — and for anime one on each MyAnimeList entry
  # (the entry is what the Completed list shows). A season MyAnimeList has no entry for gets the
  # show's mark as well, so the show cannot be completed with that season left out.
  defp title_marks(%{type: "tv"} = title) do
    show = %{type: "tv", tmdb_id: title.id, season: nil, episode: nil}

    if title.anime? do
      entries = for mal <- Laev.AnimeMap.mal_ids("tv", title.id), do: %{mal_id: mal}

      unmapped? =
        Enum.any?(aired_seasons(title), &(Laev.Anime.Parts.parts(title.id, &1.number) == []))

      if unmapped? or entries == [], do: [show | entries], else: entries
    else
      [show]
    end
  end

  defp title_marks(_title), do: []

  defp completed?(title) do
    case title_marks(title) do
      [] -> false
      marks -> Enum.all?(marks, &Laev.Position.finished?/1)
    end
  end

  @doc false
  def set_completed(uuid, title, completed?) do
    Roki.Laev.run(uuid, fn ->
      for mark <- title_marks(title), do: Laev.Position.set_watched(mark, completed?)
    end)
  end

  # Unmarking an episode takes the series out of Completed; marking the last episode of an anime
  # entry completes that entry, as finishing it in the terminal does.
  defp follow_episodes(uuid, title, ctxs, true) do
    # A new show that has had its season is caught up, not completed: more is likely to come.
    # Only one that has been quiet for long is completed by finishing it (`settled?/1`); any
    # other is completed by the person pressing "Mark as completed".
    if settled?(title) do
      Roki.Laev.run(uuid, fn ->
        marks = Laev.Position.anime_marks()

        for mal <- ctxs |> Enum.map(& &1[:mal_id]) |> Enum.filter(&is_integer/1) |> Enum.uniq(),
            total = Laev.Anime.episodes(mal),
            is_integer(total) and total > 0 and Map.get(marks, mal, 0) >= total,
            do: Laev.Position.set_watched(%{mal_id: mal}, true)
      end)
    end

    :ok
  end

  defp follow_episodes(uuid, title, _ctxs, false), do: set_completed(uuid, title, false)

  # How long a show has to be quiet before finishing it counts as completing it by itself.
  @settled_after_days 2 * 365

  @doc """
  Is this show old enough news that finishing it completes it? TMDB calls it ended or cancelled
  and nothing has aired for two years. A newer one — whatever its status says, TMDB files a
  show as Ended the week it finishes — is only ever caught up until the person says otherwise.
  """
  def settled?(title) do
    title[:status] in ["Ended", "Canceled"] and
      case Date.from_iso8601(to_string(title[:last_air_date])) do
        {:ok, last} -> Date.diff(Date.utc_today(), last) > @settled_after_days
        _ -> false
      end
  end

  @doc """
  The button under the poster: completed or not. Completing marks every episode that is out as
  well; taking it back only takes the mark off the show — the episodes stay watched (caught up).
  """
  # Completing a series from its eye marks everything that is out. What that click added — the
  # episodes not watched before, and the seasons it gave a day to — is kept, so taking the mark off
  # again puts things back as they were instead of leaving every episode marked (or clearing ones
  # that were really watched). Without a kept note (completed some other way) only the show's own
  # mark comes off, as before.
  def toggle_completed(uuid, title, true, opts) do
    remember_completing(uuid, title)
    set_series_watched(uuid, title, true, opts)
  end

  def toggle_completed(uuid, title, false, opts) do
    key = undo_key(uuid, title)

    case kept_undo(key) do
      {:ok, %{} = undo, _} ->
        pairs = for [s, e] <- undo[:pairs] || undo["pairs"] || [], do: {s, e}

        if pairs != [],
          do: set_many_watched(uuid, title, pairs, false, Keyword.take(opts, [:solo]))

        before = MapSet.new(undo[:dated] || undo["dated"] || [])

        for {{"tv", id, season}, _at} <- Roki.Profile.season_dates(uuid),
            id == title.id,
            not MapSet.member?(before, season),
            do: Roki.Profile.set_season_date(uuid, "tv", id, season, nil)

        Roki.Kept.delete("complete_undo", key)

      _ ->
        :ok
    end

    set_completed(uuid, title, false)
    library_changed(uuid)
  end

  defp undo_key(uuid, title), do: "#{uuid}:#{title.type}:#{title.id}"

  # The kept note, or none (also when the store cannot be read: the mark still comes off).
  defp kept_undo(key) do
    Roki.Kept.get("complete_undo", key)
  rescue
    _ -> :none
  end

  defp remember_completing(uuid, title) do
    pairs =
      for s <- aired_seasons(title),
          {:ok, eps} <- [episodes(title.id, s.number, uuid)],
          e <- eps,
          e.aired?,
          do: {s.number, e.number}

    fresh =
      Roki.Laev.run(uuid, fn ->
        Enum.reject(pairs, fn {s, e} -> Laev.Position.finished?(build_ctx(title, s, e)) end)
      end)

    dated =
      for {{"tv", id, season}, _} <- Roki.Profile.season_dates(uuid), id == title.id, do: season

    Roki.Kept.put("complete_undo", undo_key(uuid, title), %{
      pairs: Enum.map(fresh, &Tuple.to_list/1),
      dated: dated
    })
  rescue
    _ -> :ok
  end

  defp aired_seasons(title) do
    today = Date.utc_today()

    Enum.filter(title.seasons, fn s ->
      s.number > 0 and is_binary(s.air_date) and
        match?({:ok, d} when d != nil, Date.from_iso8601(s.air_date)) and
        Date.compare(Date.from_iso8601!(s.air_date), today) != :gt
    end)
  end

  @doc """
  Where a title is rated; `entry` is the MyAnimeList entry of the season on screen (MAL rates
  by season, TMDB by show).

  Where a title is rated. Anime goes to MyAnimeList while an account is connected (the entry
  is the title's first season, or the film itself) and to TMDB otherwise; everything else is
  TMDB's. Call inside `Roki.Laev.run/2`: the answer depends on the user's own keys.

  `{:mal, mal_id}` or `:tmdb`.
  """
  def rating_target(title, entry \\ nil) do
    mal =
      if title.anime? and Laev.MAL.authenticated?() do
        case title.type do
          _ when is_integer(entry) ->
            entry

          # A season with no MyAnimeList entry: rated on TMDB, not under the first season's.
          _ when entry == :none ->
            nil

          "movie" ->
            Laev.AnimeMap.mal_id("movie", title.id, nil)

          _ ->
            Laev.Anime.Parts.first_entry(title.id)
        end
      end

    if is_integer(mal), do: {:mal, mal}, else: :tmdb
  end

  @doc """
  Your own rating of a title: `{provider, {:ok, 8.5 | nil}}` with `provider` `:tmdb` or `:mal`
  (MyAnimeList scores are whole numbers), or `{:roki, {:ok, 8.5 | nil}}` when no TMDB account is
  linked in laev (ratings are sent with a TMDB session, which laev holds): the rating then
  lives on Roki alone.
  """
  def my_rating(uuid, title, entry \\ nil) do
    Roki.Laev.run(uuid, fn ->
      target = rating_target(title, entry)

      key =
        case target do
          {:mal, mal} -> {"mal", mal}
          :tmdb -> {title.type, title.id}
        end

      provider =
        cond do
          match?({:mal, _}, target) -> :mal
          Laev.Tmdb.account?() -> :tmdb
          true -> :roki
        end

      # The site's own copy of the ratings answers first: a rating it has, or none when the
      # copy was made lately (an hour's worth of lag at most against a rating made elsewhere).
      case Roki.Profile.rating(uuid, key) do
        {:ok, score} ->
          {provider, {:ok, score}}

        :none ->
          {provider, {:ok, nil}}

        :unknown ->
          case target do
            {:mal, mal} ->
              case Laev.MAL.list_status(mal) do
                %{score: n} when is_integer(n) and n > 0 ->
                  # Asked of the source, so the site's copy is behind: note it, and the lists
                  # that draw ratings under the posters have it too.
                  Roki.Profile.note_rating(uuid, key, n * 1.0)
                  {:mal, {:ok, n * 1.0}}

                _ ->
                  {:mal, {:ok, nil}}
              end

            :tmdb ->
              if provider == :tmdb do
                rating =
                  if(title.type == "movie",
                    do: Laev.Tmdb.movie_rating(title.id),
                    else: Laev.Tmdb.tv_rating(title.id)
                  )

                if is_number(rating) and rating > 0,
                  do: Roki.Profile.note_rating(uuid, key, rating)

                {:tmdb, {:ok, rating}}
              else
                {:roki, {:ok, nil}}
              end
          end
      end
    end)
  end

  @doc """
  Rate a title (TMDB: 0.5–10 in half steps; MyAnimeList: 1–10): `{:ok, rating}` or
  `{:error, why}`. Rating something is having watched it: a film, or a show not yet marked
  as watched through, is marked so.
  """
  def rate(uuid, title, value, entry \\ nil) do
    result =
      Roki.Laev.run(uuid, fn ->
        case rating_target(title, entry) do
          {:mal, mal} ->
            score = value |> round() |> max(1) |> min(10)

            case Laev.MAL.rate(mal, score) do
              :ok ->
                Roki.Profile.note_rating(uuid, {"mal", mal}, score)
                {:ok, score * 1.0}

              other ->
                {:error, other}
            end

          :tmdb ->
            if Laev.Tmdb.account?() do
              result =
                if title.type == "movie",
                  do: Laev.Tmdb.rate_movie(title.id, value),
                  else: Laev.Tmdb.rate_tv(title.id, value)

              with {:ok, rating} <- result,
                   do: Roki.Profile.note_rating(uuid, {title.type, title.id}, rating)

              result
            else
              # No TMDB account to send it to: the rating is kept on Roki, in TMDB's half steps.
              rating = (value * 2) |> round() |> max(1) |> min(20) |> Kernel./(2)
              Roki.Profile.note_rating(uuid, {title.type, title.id}, rating, local: true)
              {:ok, rating}
            end
        end
      end)

    with {:ok, rating} <- result do
      # Before the film is marked watched (rating it marks it): one piece of news, the rating.
      if is_number(rating) and title.type in ["movie", "tv"] do
        Task.start(fn ->
          Roki.Social.friend_activity(uuid, :rated, title.type, title.id, title.title, rating)
        end)

        Roki.Activity.rated(uuid, title, rating)
      end

      watched_by_rating(uuid, title)
    end

    result
  end

  # What is rated has been seen: the film, or — for a show nothing of which is marked yet — every
  # aired episode. A show with episodes or a season already watched keeps exactly those: its
  # rating is a judgement from what was watched, not a claim to have seen the rest (rating
  # Invasion after its third season must not mark the first two). The show itself is only marked
  # completed once it is over and long quiet (`settled?/1`): a rating is not a promise that
  # nothing more is coming.
  defp watched_by_rating(uuid, title) do
    lib = library(uuid, title)

    cond do
      title.type == "movie" and not lib.watched? ->
        set_watched(uuid, title, nil, nil, true)

      title.type == "tv" and not lib.all_watched? and not lib.progress? ->
        set_series_watched(uuid, title, true, only_if_over: true)

      true ->
        :ok
    end

    :ok
  rescue
    _ -> :ok
  end

  @doc """
  Rate one season of a show on Roki (TMDB cannot): `{:ok, score}`. It is told to the feed and to
  friends as "rated Show season 2", and the season counts as watched (every episode of it that is
  out and not yet marked) — a judgement of it, like the whole show's rating.
  """
  def rate_season(uuid, title, season, value) when is_integer(season) do
    {:ok, score} = Roki.Profile.put_season_rating(uuid, title.id, season, value)

    Roki.Activity.rated(uuid, Map.put(title, :season, season), score)

    Task.start(fn ->
      Roki.Social.friend_activity(
        uuid,
        :rated,
        title.type,
        title.id,
        "#{title.title} season #{season}",
        score
      )
    end)

    watched_by_season_rating(uuid, title, season)
    {:ok, score}
  end

  # The aired episodes of the season that are not marked yet.
  defp watched_by_season_rating(uuid, title, season) do
    with {:ok, eps} <- episodes(title.id, season, uuid) do
      aired = Enum.filter(eps, & &1.aired?)
      done = watched_episodes(uuid, title, season, aired)
      todo = for e <- aired, not MapSet.member?(done, e.number), do: {season, e.number}
      if todo != [], do: set_many_watched(uuid, title, todo, true)
    end

    :ok
  rescue
    _ -> :ok
  end

  @doc "Take a season's rating back (the show's own stays); it reads as the show's again."
  def clear_season_rating(uuid, title, season) do
    Roki.Profile.clear_season_rating(uuid, title.id, season)
    Roki.Activity.retract_rated(uuid, title.type, title.id, season)
    :ok
  end

  @doc "Take your rating back: `:ok` or `{:error, why}`."
  def clear_rating(uuid, title, entry \\ nil) do
    Roki.Laev.run(uuid, fn ->
      case rating_target(title, entry) do
        {:mal, mal} ->
          case Laev.MAL.rate(mal, 0) do
            :ok ->
              Roki.Profile.note_rating(uuid, {"mal", mal}, nil)
              :ok

            other ->
              {:error, other}
          end

        :tmdb ->
          result =
            cond do
              not Laev.Tmdb.account?() -> :ok
              title.type == "movie" -> Laev.Tmdb.clear_movie_rating(title.id)
              true -> Laev.Tmdb.clear_tv_rating(title.id)
            end

          if result == :ok do
            Roki.Profile.note_rating(uuid, {title.type, title.id}, nil)
            Roki.Activity.retract_rated(uuid, title.type, title.id)
          end

          result
      end
    end)
  end

  @doc "Save for later (the watchlist's saved list), or take it off. `:added | :removed`."
  def toggle_saved(uuid, title) do
    result =
      Roki.Laev.run(uuid, fn ->
        Laev.Watchlist.toggle(%{
          type: title.type,
          id: title.id,
          title: title.title,
          year: title.year,
          # Laev keeps a full image address here (it draws the poster from it), not TMDB's path.
          poster: title.poster_path && "https://image.tmdb.org/t/p/w342" <> title.poster_path
        })
      end)

    # Saving is something to tell the feed about; taking it off is not.
    if result == :added, do: Roki.Activity.saved(uuid, title)
    if result == :removed, do: Roki.Activity.retract(uuid, title.type, title.id, ["saved"])

    library_changed(uuid)
    result
  end

  @doc "Take a title off the saved-for-later list."
  def unsave(uuid, type, id) do
    Roki.Laev.run(uuid, fn -> Laev.Watchlist.remove(type, id) end)
    if type in ["movie", "tv"], do: Roki.Activity.retract(uuid, type, id, ["saved"])
    library_changed(uuid)
  end

  @doc """
  Take several titles (`[%{type, id}]`) off the saved-for-later list in one go — the Saved
  tab's "Remove watched" — and tell the shelf once. Returns how many were asked.
  """
  def unsave_many(uuid, items) when is_list(items) do
    Roki.Laev.run(uuid, fn ->
      Enum.each(items, &Laev.Watchlist.remove(&1.type, &1.id))
    end)

    for %{type: type, id: id} <- items,
        type in ["movie", "tv"],
        do: Roki.Activity.retract(uuid, type, id, ["saved"])

    if items != [], do: library_changed(uuid)
    length(items)
  end

  @doc """
  Take a title's watch progress away, so it leaves what the shelf shows as being watched (Watchlist
  and History): where it was left (the resume record) and, for a title not finished, what was
  played of it — a film's saved spot, a show's watched episodes (and a season of anime by its
  MyAnimeList entry), which also leaves the time they added to the stats. A film that has been
  watched to the end keeps its mark: only its place in History goes. Sent to the user's other
  devices.
  """
  def forget_progress(uuid, type, id) when type in ["movie", "tv"] and is_integer(id) do
    Roki.Laev.run(uuid, fn ->
      finished? = type == "movie" and Laev.Position.finished?(%{type: "movie", tmdb_id: id})
      Laev.Resume.delete(type, id)

      unless finished? do
        Laev.Position.forget(type, id)
        for mal <- Laev.AnimeMap.mal_ids(type, id), do: Laev.Position.forget("mal", mal)
      end
    end)

    Roki.Laev.forget_shelf(uuid)
    library_changed(uuid)
  end

  @doc """
  Put on hold (on the shelf's On hold row), or take it off. `:held | :released`. An anime is
  held on MyAnimeList: every entry of it on the person's list and not finished or dropped there
  goes `on_hold` — the shelf lists an anime by whichever entry has marks and is unfinished, so all
  of them must say it — but an entry never added is not put on the list (with none, the first); taking it off puts every held entry back to `watching`. Without a
  MyAnimeList login nothing changes (`:released`). The shelf's copy is forgotten either way,
  so the corner moves the title at once.
  """
  def toggle_hold(uuid, %{anime?: true} = title) do
    result =
      Roki.Laev.run(uuid, fn ->
        entries = anime_entries(title)
        held = Enum.filter(entries, &(anime_status(&1) == "on_hold"))

        cond do
          not Laev.MAL.authenticated?() ->
            :released

          held != [] ->
            Enum.each(held, &set_anime_status(&1, "watching"))
            :released

          true ->
            targets = hold_targets(title, entries)
            Enum.each(targets, &set_anime_status(&1, "on_hold"))
            if targets == [], do: :released, else: :held
        end
      end)

    Roki.Laev.forget_shelf(uuid)
    library_changed(uuid)
    result
  end

  def toggle_hold(uuid, title) do
    result = Roki.Laev.run(uuid, fn -> Laev.Holds.toggle(title.type, title.id) end)
    Roki.Laev.forget_shelf(uuid)
    library_changed(uuid)
    result
  end

  # What a hold puts on hold: the entry being watched — the one the resume points at (a season
  # just started may not be on the person's MyAnimeList list yet; it is the row the corner shows),
  # and the entries open on their list (watching / plan to watch) that are not watched through. A
  # season with every episode marked is not held, even when MyAnimeList still says "watching" —
  # and an entry never started (a special, a later season) is not put on the list by a hold.
  # Nothing of that, the first entry.
  @doc false
  def hold_targets(title, entries) do
    current =
      case Laev.Resume.get(title.type, title.id) do
        %{} = r -> r[:mal_id] || r["mal_id"]
        _ -> nil
      end

    marks = Laev.Position.anime_marks()

    through? = fn mal ->
      total = Laev.Anime.episodes(mal)
      is_integer(total) and total > 0 and Map.get(marks, mal, 0) >= total
    end

    open =
      Enum.filter(entries, fn mal ->
        mal == current or
          (anime_status(mal) in ["watching", "plan_to_watch"] and not through?.(mal))
      end)

    if open == [], do: Enum.take(entries, 1), else: open
  end

  # The MyAnimeList entries of an anime (a show's seasons, a film's one), in laev's scope.
  defp anime_entries(title), do: Laev.AnimeMap.mal_ids(title.type, title.id)

  defp anime_held?(title), do: Enum.any?(anime_entries(title), &(anime_status(&1) == "on_hold"))

  # The status laev's copy of the list has for an entry ("watching", "on_hold", …), or nil.
  defp anime_status(mal) do
    case Laev.Anime.get(mal) do
      %{status: status} -> status
      _ -> nil
    end
  end

  # Told to MyAnimeList, then written to laev's copy so the page is right at once (an entry laev
  # has not met yet — not on the list before — is learnt first, so the copy has a row to update).
  # `Laev.Anime.set_status/2` also stamps the entry as watched now — what dates it in the history
  # and orders the watchlist — and putting something on hold (or taking it off) is not watching
  # it, so the entry keeps the time it had (ALEX-125).
  @doc false
  def set_anime_status(mal, status) do
    Laev.MAL.set_status(mal, status)
    if Laev.Anime.get(mal) == nil, do: Laev.Anime.learn(mal)
    before = Laev.Anime.get(mal)
    Laev.Anime.set_status(mal, status)

    case {before, Laev.Anime.get(mal)} do
      {%{} = was, %{} = now} ->
        Laev.Anime.put_many(%{mal => Map.put(now, :updated, was[:updated])})

      _ ->
        :ok
    end
  end

  @doc "Mark a film or one episode watched, or clear the mark. Sent to the user's other devices."
  def set_watched(uuid, title, season, episode, watched?, opts \\ []) do
    {ctx, fresh} =
      Roki.Laev.run(uuid, fn ->
        ctx = build_ctx(title, season, episode)
        fresh = if watched?, do: fresh_marks([ctx]), else: []
        Laev.Position.set_watched(ctx, watched?)
        {ctx, fresh}
      end)

    if watched? do
      scrobble(uuid, [ctx], Enum.map(fresh, &elem(&1, 0)))
      add_marked_time(uuid, title, fresh)
      # One film or episode marked on its own (after an external player, say) is a finish.
      Roki.Activity.record(uuid, ctx, "finished")
    else
      # Unmarked: it was not watched after all, so the feed should not say it was.
      Roki.Activity.retract(
        uuid,
        title.type,
        title.id,
        ["finished", "backdated"],
        season,
        episode
      )

      if title.type == "tv", do: undate_unwatched_seasons(uuid, title, [season])
    end

    if title.type == "tv", do: follow_episodes(uuid, title, [ctx], watched?)

    if watched? and title.type == "tv" and is_integer(season) and is_integer(episode),
      do: Roki.Link.mirror(uuid, title.id, [{season, episode}], opts)

    library_changed(uuid)
  end

  @doc """
  Mark several episodes (`[{season, episode}]`) at once. They are carried to the people this show's
  progress is linked with (`Roki.Link`) unless `solo: true` or `mirrored: true` is given.
  """
  def set_many_watched(uuid, title, pairs, watched?, opts \\ []) do
    {ctxs, fresh} =
      Roki.Laev.run(uuid, fn ->
        ctxs = for {s, e} <- pairs, do: build_ctx(title, s, e)
        fresh = if watched?, do: fresh_marks(ctxs), else: []
        for ctx <- ctxs, do: Laev.Position.set_watched(ctx, watched?)
        {ctxs, fresh}
      end)

    if watched? do
      scrobble(uuid, ctxs, Enum.map(fresh, &elem(&1, 0)))
      add_marked_time(uuid, title, fresh)
    else
      for {s, e} <- pairs,
          do: Roki.Activity.retract(uuid, title.type, title.id, ["finished", "backdated"], s, e)

      if title.type == "tv",
        do: undate_unwatched_seasons(uuid, title, Enum.map(pairs, &elem(&1, 0)))
    end

    if title.type == "tv", do: follow_episodes(uuid, title, ctxs, watched?)
    if watched? and title.type == "tv", do: Roki.Link.mirror(uuid, title.id, pairs, opts)

    library_changed(uuid)
  end

  # A season with no episode left marked was not watched after all: the day kept for it goes too,
  # or the watch history goes on listing it (Hijack S2: dated by a rating's marks, then unmarked).
  # (Not for anime: its episodes are marked under MyAnimeList entries, never under the show, so
  # the show's own marks would always read as none and every season's date would go.)
  defp undate_unwatched_seasons(_uuid, %{anime?: true}, _seasons), do: :ok

  defp undate_unwatched_seasons(uuid, title, seasons) do
    left =
      Roki.Laev.run(uuid, fn -> Map.get(Laev.Position.episode_marks(), {"tv", title.id}, %{}) end)

    for s <- Enum.uniq(seasons),
        is_integer(s),
        Map.get(left, s, 0) == 0,
        do: Roki.Profile.set_season_date(uuid, "tv", title.id, s, nil)

    :ok
  rescue
    _ -> :ok
  end

  # ── marked time on the day ──────────────────────────────────────────

  # A mark made by hand is watching done today (an external player, a TV, a cinema): its running
  # time goes into the day log the heatmap, the weekday chart and the streaks are made of — less
  # whatever playback already put there. Only marks that are new count, and a marking worth more
  # than half a day is history being caught up, not today, and adds nothing to the day.
  @marked_day_cap 12 * 3600

  # Before marking (inside the scope): the ones not watched yet, with what playback already logged.
  defp fresh_marks(ctxs) do
    for ctx <- ctxs, not Laev.Position.finished?(ctx) do
      {ctx, (Laev.Position.played(ctx) || %{})[:watched] || 0}
    end
  end

  defp add_marked_time(_uuid, _title, []), do: :ok

  defp add_marked_time(uuid, title, fresh) do
    Task.start(fn ->
      lengths = mark_lengths(uuid, title, Enum.map(fresh, &elem(&1, 0)))

      seconds =
        marked_seconds(Enum.zip_with(lengths, fresh, fn len, {_ctx, played} -> {len, played} end))

      if seconds > 0 do
        Roki.Laev.run(uuid, fn ->
          File.write(Laev.Position.log_file(), "#{Laev.Days.today()} #{seconds}\n", [:append])
          Roki.Laev.serial(&Laev.Sync.live_push/0)
        end)

        Roki.Stats.forget(uuid)
      end
    end)

    :ok
  rescue
    _ -> :ok
  end

  @doc false
  # `[{length, already_played}]` in seconds → what goes on today: the unplayed rest of each, or
  # nothing when the whole is more than half a day (a backfill).
  def marked_seconds(entries) do
    total = entries |> Enum.map(fn {len, played} -> max(len - played, 0) end) |> Enum.sum()
    if total > @marked_day_cap, do: 0, else: total
  end

  defp mark_lengths(_uuid, %{type: "movie"} = title, ctxs),
    do: for(_ <- ctxs, do: (title[:minutes] || 0) * 60)

  defp mark_lengths(uuid, title, ctxs) do
    pairs = for c <- ctxs, do: {c.season, c[:tmdb_episode] || c.episode}
    for {_s, _e, minutes} <- episode_minutes(uuid, title, pairs), do: minutes * 60
  end

  @doc """
  How long each episode ran, for the time watched together: `[{season, episode, minutes}]`, an
  episode TMDB gives no length for taking the show's usual one (25 when it has none either).
  """
  def episode_minutes(uuid, title, pairs) do
    by_season =
      pairs
      |> Enum.map(&elem(&1, 0))
      |> Enum.uniq()
      |> Map.new(fn s ->
        case episodes(title.id, s, uuid) do
          {:ok, eps} -> {s, Map.new(eps, &{&1.number, &1.minutes})}
          _ -> {s, %{}}
        end
      end)

    usual = title[:minutes] || 25

    for {s, e} <- pairs do
      minutes = get_in(by_season, [s, e])
      {s, e, if(is_integer(minutes) and minutes > 0, do: minutes, else: usual)}
    end
  end

  @doc """
  The first aired episode after the last one marked watched on this account:
  `%{season, episode, name}`, or nil when there is none (or the show is done).
  """
  def next_unwatched(uuid, %{type: "tv"} = title) do
    ordered =
      for s <- aired_seasons(title),
          {:ok, eps} <- [episodes(title.id, s.number, uuid)],
          e <- eps,
          e.aired?,
          do: {s.number, e.number, e.name}

    watched = watched_pairs(uuid, title)

    last =
      ordered |> Enum.filter(fn {s, e, _} -> MapSet.member?(watched, {s, e}) end) |> List.last()

    from = if last, do: Enum.find_index(ordered, &(&1 == last)) + 1, else: 0

    case Enum.at(ordered, from) do
      {s, e, name} -> %{season: s, episode: e, name: name}
      nil -> nil
    end
  end

  @doc """
  What makes an episode a finale: `%{last: n, series_end?: boolean}` — the number of the last aired
  episode of the season, and whether finishing it finishes a show that has ended.
  """
  def finale_facts(uuid, title, season) do
    with {:ok, eps} <- episodes(title.id, season, uuid) do
      aired = Enum.filter(eps, & &1.aired?)
      last_season = aired_seasons(title) |> Enum.map(& &1.number) |> Enum.max(fn -> nil end)

      %{
        last: aired |> Enum.map(& &1.number) |> Enum.max(fn -> nil end),
        series_end?:
          title[:status] in ["Ended", "Canceled"] and season == last_season and aired == eps
      }
    else
      _ -> nil
    end
  end

  @doc """
  The episodes of a show that have aired and are marked watched on this account:
  `MapSet` of `{season, episode}`, TMDB's numbers.
  """
  def watched_pairs(uuid, %{type: "tv"} = title) do
    aired =
      for s <- aired_seasons(title),
          {:ok, eps} <- [episodes(title.id, s.number, uuid)],
          e <- eps,
          e.aired?,
          do: {s.number, e.number}

    Roki.Laev.run(uuid, fn ->
      for {s, e} <- aired,
          Laev.Position.finished?(build_ctx(title, s, e)),
          into: MapSet.new(),
          do: {s, e}
    end)
  end

  @doc """
  Every episode that is out, across all seasons, marked or cleared. Slow for a long series.

  The show itself is marked too — "Completed", which is what the button under the poster means —
  unless `only_if_over: true` and the show has more to come. That is what a rating asks for: it
  says what has been seen, and a series still airing has not been seen: its mark is the strongest
  one there is, it takes the show off the watchlist, and it would keep the show off it when the
  next episode comes out. The episodes that are out are marked either way.
  """
  def set_series_watched(uuid, title, watched?, opts \\ []) do
    seasons =
      for s <- aired_seasons(title),
          {:ok, eps} <- [episodes(title.id, s.number, uuid)],
          do: {s.number, eps}

    pairs = for {number, eps} <- seasons, e <- eps, e.aired?, do: {number, e.number}

    set_many_watched(uuid, title, pairs, watched?, Keyword.take(opts, [:solo]))

    if watched? and Keyword.get(opts, :only_if_over, false) and
         not (over?(title, seasons) and settled?(title)) do
      :ok
    else
      # The whole series, from the button under the poster: completed or not completed.
      set_completed(uuid, title, watched?)
    end

    library_changed(uuid)
  end

  @doc """
  Has a series nothing left to come? TMDB says it has ended or was cancelled, every episode of every
  season that has started has aired, and no further season is announced.

  `seasons` is `[{number, episodes}]` as `episodes/3` gives them. A series TMDB still calls
  returning is never over, however much of it is watched: that is the one thing about it that can
  change.
  """
  def over?(title, seasons) do
    title[:status] in ["Ended", "Canceled"] and
      Enum.all?(seasons, fn {_number, eps} -> eps != [] and Enum.all?(eps, & &1.aired?) end) and
      Enum.all?(title.seasons, &(&1.number == 0 or &1 in aired_seasons(title)))
  end

  # Anime is kept on MyAnimeList: once an episode is watched, that entry's list count follows,
  # as the terminal app does it. Each entry gets the highest episode of it that was just done
  # (laev never lowers a count MyAnimeList already has) and finishing the last one completes it.
  # Nothing happens without a MyAnimeList login, and a failure never reaches the page.
  # `fresh`: the marks this action made (not ones already there) — only a season one of those
  # finished is dated today (re-marking a whole show when it is rated stamped seasons watched years
  # ago with today: Invasion, 2026-12-02).
  defp scrobble(uuid, ctxs, fresh \\ nil) do
    Task.start(fn ->
      changed? =
        Roki.Laev.run(uuid, fn ->
          if Laev.MAL.authenticated?() do
            ctxs
            |> Enum.filter(&(is_integer(&1[:mal_id]) and is_integer(&1[:episode])))
            |> Enum.group_by(& &1.mal_id, & &1.episode)
            |> Enum.map(fn {mal, eps} ->
              Laev.MAL.set_progress(mal, Enum.max(eps), Laev.Anime.episodes(mal))
              |> follow_list(mal)
            end)
            |> Enum.any?()
          end
        end)

      date_finished_seasons(uuid, fresh || ctxs)
      # laev's copy of the list moved: the stats, the profile and the other devices hear of it.
      if changed?, do: library_changed(uuid)
    end)

    :ok
  rescue
    _ -> :ok
  end

  # What MyAnimeList now says goes into laev's copy of the list too, which is what the site reads
  # (the shelves, the stats' dates): Overgeared stayed "Plan to watch" here with ten episodes
  # marked while MyAnimeList said Watching 10/12 (2026-11-30). `set_status` stamps the entry as
  # watched now.
  @doc false
  def follow_list({:ok, %{status: status}}, mal) when is_binary(status) do
    if Laev.Anime.get(mal) == nil, do: Laev.Anime.learn(mal)

    case Laev.Anime.get(mal) do
      %{status: ^status} -> false
      %{} -> Laev.Anime.set_status(mal, status) && true
      _ -> false
    end
  end

  def follow_list(_answer, _mal), do: false

  # A season whose last episode has just been marked is watched *today*, and that is kept
  # (`Profile.set_season_date_once/5`): rating the season later, or marking more of it, never moves
  # the day it was watched. A season still airing is not finished; neither is one with an episode
  # unmarked. Season 0 (specials) is not dated.
  defp date_finished_seasons(uuid, ctxs) do
    ctxs
    |> Enum.filter(&(&1[:type] == "tv" and is_integer(&1[:season]) and &1[:season] > 0))
    |> Enum.map(&{&1.tmdb_id, &1.season})
    |> Enum.uniq()
    |> Enum.each(fn {id, season} ->
      with {:ok, title} <- title("tv", id, uuid),
           {:ok, eps} when eps != [] <- episodes(id, season, uuid),
           true <- Enum.all?(eps, & &1.aired?),
           done = watched_episodes(uuid, title, season, eps),
           true <- Enum.all?(eps, &MapSet.member?(done, &1.number)) do
        Roki.Profile.set_season_date_once(uuid, "tv", id, season, Date.utc_today())
      end
    end)
  rescue
    _ -> :ok
  end

  # Stats and the shelf's counts read the same marks; the other devices pick them up on a sync.
  defp library_changed(uuid) do
    Roki.Stats.forget(uuid)
    # What was watched changed: the profile reads it again at its next look, not in five minutes.
    Roki.Profile.forget_history(uuid)
    Task.start(fn -> Roki.Laev.run(uuid, fn -> Roki.Laev.serial(&Laev.Sync.live_push/0) end) end)
    :ok
  end

  @doc "Episodes of one season: `{:ok, [%{number, name, overview, still, air_date, minutes, aired?}]}`."
  def episodes(tv_id, season, uuid \\ nil) when is_integer(tv_id) and is_integer(season) do
    today = Date.to_iso8601(Date.utc_today())

    with {:ok, eps} <-
           TTLCache.fetch({:episodes, 2, tv_id, season}, @episodes_ttl, fn ->
             # Kept beside the titles: a season whose episodes have all aired (the last one a
             # fortnight ago) is never read again; one still airing is read again every few days.
             Roki.Kept.fetch(
               "episodes",
               "#{tv_id}:#{season}",
               3 * 24 * 3600,
               fn -> read_episodes(tv_id, season, uuid) end,
               fn eps ->
                 eps != [] and
                   Enum.all?(eps, &aired_by?(&1.air_date, Date.add(Date.utc_today(), -14)))
               end
             )
           end) do
      # Whether an episode is out is counted at the time of asking, not of keeping.
      eps = Enum.map(eps, &Map.put(&1, :aired?, is_binary(&1.air_date) and &1.air_date <= today))
      {:ok, anime_air_dates(eps, tv_id, season, uuid)}
    end
  end

  # An anime season still airing: AniList's dates over TMDB's, which can be days late for a
  # simulcast (`Roki.AnimeAiring`). Only asked while some episode reads as not out yet.
  defp anime_air_dates(eps, tv_id, season, uuid) do
    if Enum.any?(eps, &(not &1.aired?)) do
      parts =
        try do
          Roki.Laev.public(uuid, fn -> Laev.Anime.Parts.parts(tv_id, season) end)
        rescue
          _ -> []
        end

      Roki.AnimeAiring.overlay(eps, if(is_list(parts), do: parts, else: []))
    else
      eps
    end
  end

  defp aired_by?(date, day), do: is_binary(date) and date != "" and date <= Date.to_iso8601(day)

  defp read_episodes(tv_id, season, uuid) do
    Roki.Laev.public(uuid, fn ->
      with {:ok, %{"episodes" => eps}} <- Tmdb.season(tv_id, season) do
        {:ok,
         for e <- eps do
           %{
             number: e["episode_number"],
             name: e["name"],
             overview: blank(e["overview"]),
             still: Tmdb.poster_url(e["still_path"], "w300"),
             air_date: blank(e["air_date"]),
             minutes: e["runtime"]
           }
         end}
      end
    end)
  end

  # ── what is being played ───────────────────────────────────────────

  @doc """
  The play context laev keys everything by (positions, resume, stats): film `type: "movie"`,
  episode `type: "tv"` with `season`/`episode`. An anime season carries its MyAnimeList id,
  because laev records anime under `mal-<id>-e<n>` — which is what keeps its watched marks
  and stats lined up with the terminal app.
  """
  def ctx(uuid, title, season \\ nil, episode \\ nil),
    do:
      Roki.Laev.run(uuid, fn ->
        title
        |> build_ctx(season, episode)
        |> Map.put(:scene, scene_numbering(title, season, episode, uuid))
      end)

  # Needs a laev scope: the season → MyAnimeList mapping is read from the user's files.
  defp build_ctx(title, season, episode) do
    # An anime episode is keyed by its MAL entry and the number inside that entry (laev's
    # `mal-<id>-e<n>`); `tmdb_episode` keeps TMDB's own number for the page.
    {mal, local} =
      case (title.anime? and title.type == "tv") &&
             Laev.Anime.Parts.locate(title.id, season, episode) do
        {mal, local} -> {mal, local}
        _ -> {nil, episode}
      end

    %{
      type: title.type,
      tmdb_id: title.id,
      season: season,
      episode: local,
      tmdb_episode: episode,
      title: title.title,
      poster_path: title.poster_path,
      year: title.year,
      # The title's original language (TMDB), the audio to start with when the account's is absent.
      language: title[:language],
      anime: title.anime? and not is_nil(mal),
      search_title: mal && Laev.Anime.title(mal),
      mal_id: mal
    }
  end

  # A series released in parts (a few episodes now, a few more months later) is one season on TMDB,
  # but its releases number each part as a season of its own: Lupin's sixth episode is the first
  # of "S02", numbered either 6 (the count carries on) or 1 (it starts again), and the part after
  # that is "S03E01". A gap of three months between episodes of a season marks the parts; this is
  # the `[{season, episode}]` the releases are likely to use, or nil when they number as TMDB does.
  @part_gap_days 90
  @doc false
  def scene_numbering(%{type: "tv", id: id} = title, season, episode, uuid)
      when is_integer(season) and is_integer(episode) and season > 0 do
    if Map.get(title, :anime?) do
      nil
    else
      parts = for s <- 1..season, do: season_parts(id, s, uuid)
      before = parts |> Enum.drop(-1) |> Enum.map(&(length(&1) - 1)) |> Enum.sum()

      {part, place} =
        parts
        |> List.last()
        |> Enum.with_index()
        |> Enum.find_value({0, episode}, fn {numbers, i} ->
          if episode in numbers, do: {i, Enum.find_index(numbers, &(&1 == episode)) + 1}
        end)

      scene_season = season + before + part
      carried = if part > 0, do: [{scene_season, episode}], else: []

      case Enum.uniq(carried ++ [{scene_season, place}]) -- [{season, episode}] do
        [] -> nil
        numbers -> numbers
      end
    end
  rescue
    _ -> nil
  end

  def scene_numbering(_title, _season, _episode, _uuid), do: nil

  # The episode numbers of a season, grouped into the parts it was released in.
  defp season_parts(id, season, uuid) do
    case episodes(id, season, uuid) do
      {:ok, eps} ->
        eps
        |> Enum.filter(&(is_binary(&1.air_date) and is_integer(&1.number)))
        |> Enum.map(&{&1.number, Date.from_iso8601!(&1.air_date)})
        |> Enum.chunk_while(
          [],
          fn {n, date}, acc ->
            case acc do
              [{_, last} | _] ->
                if abs(Date.diff(date, last)) > @part_gap_days,
                  do: {:cont, acc |> Enum.map(&elem(&1, 0)) |> Enum.reverse(), [{n, date}]},
                  else: {:cont, [{n, date} | acc]}

              [] ->
                {:cont, [{n, date}]}
            end
          end,
          fn
            [] -> {:cont, []}
            acc -> {:cont, acc |> Enum.map(&elem(&1, 0)) |> Enum.reverse(), []}
          end
        )

      _ ->
        []
    end
    |> then(fn
      [] -> [[]]
      parts -> parts
    end)
  end

  # ── 2. sources ─────────────────────────────────────────────────────

  @doc """
  `{:ok, %{query:, sources:}}` — releases for a film or an episode, ranked best first.
  Shared and cached ten minutes: nothing in it is about the user.
  """
  def sources(title, season, episode, uuid \\ nil, fresh? \\ false) do
    # Retry: the shared ten-minute list would just hand back what was already seen.
    if fresh?, do: TTLCache.delete({:sources, title.type, title.id, season, episode})

    TTLCache.fetch({:sources, title.type, title.id, season, episode}, @sources_ttl, fn ->
      isolated(fn ->
        Roki.Laev.public(uuid, fn -> search_sources(title, season, episode, uuid) end)
      end)
    end)
  end

  # The search asks several sites at once, and one of them being slow or dropping the connection
  # kills the request it was made in — which, run in the page's own process, took the page's
  # search down with it ("no sources") for what is only a flaky upstream. So it runs on its own,
  # may be asked again once, and a failure is an answer (`:search_failed`), never remembered.
  defp isolated(fun, attempts \\ 2) do
    task = Task.Supervisor.async_nolink(Roki.TaskSupervisor, fun)

    case Task.yield(task, 45_000) || Task.shutdown(task, :brutal_kill) do
      {:ok, result} -> result
      _ when attempts > 1 -> isolated(fun, attempts - 1)
      _ -> {:error, :search_failed}
    end
  end

  defp search_sources(%{type: "movie"} = t, _season, _episode, _uuid) do
    [primary | alternates] = t.search.search
    q = join([Sources.query_title(primary), t.year])
    torrentio = t.imdb_id && {:movie, t.imdb_id}

    with {:ok, found} <- search(q, torrentio) do
      extra = Enum.flat_map(alternates, &extra_sources(join([Sources.query_title(&1), t.year])))
      {:ok, %{query: q, sources: finish(found ++ extra, t, :movie)}}
    end
  end

  # An anime season: its releases are fansub groups numbering by the anime's own episode
  # count, found by title and by Kitsu / AniDB id, never by "S02E05".
  defp search_sources(%{type: "tv", anime?: true} = t, season, episode, uuid) do
    located = season && Laev.Anime.Parts.locate(t.id, season, episode)

    if located do
      {mal, local} = located
      name = Laev.Anime.title(mal) || t.title

      # Dubs are often posted only under "<title> dub" / "dual audio": asked beside the search.
      dubs = Task.async(fn -> dub_sources(name) end)

      key = {:sources, t.type, t.id, season, episode}
      arrange = &arrange_anime(&1, t, season, episode == local && name)

      # Laev 0.1.59: the search answers with what the quick sites have (Torrentio, apibay) and
      # hands the slow ones' releases (Nyaa, 8–16 s on a 504) to `on_late`, which lays them into
      # the shared list for the next look; six seconds is the most any site gets.
      {:ok, found, _scope} =
        Sources.anime_episode_search(name, local,
          backend_timeout: 6_000,
          early_ms: 1_200,
          on_late: fn late -> late_sources(key, name, arrange.(late)) end,
          anidb_id: Laev.AnimeMap.anidb(mal),
          kitsu_id: Laev.AnimeMap.kitsu_id(mal),
          # laev reads the season wanted from the entry's name ("2nd Season"); "Cyberpunk:
          # Edgerunners 2" reads as the first, and its "S02E03" releases were dropped. When
          # TMDB's season is the entry's, the season is said outright.
          search_title:
            if(episode == local and is_integer(season) and season > 1,
              do: "#{name} Season #{season}",
              else: name
            )
        )

      dubbed = Task.yield(dubs, 8_000) || Task.shutdown(dubs, :brutal_kill)
      dubbed = with({:ok, list} <- dubbed, do: list, else: (_ -> []))

      {:ok, %{query: name, sources: arrange.(found ++ dubbed)}}
    else
      search_sources(%{t | anime?: false}, season, episode, uuid)
    end
  end

  defp search_sources(%{type: "tv"} = t, season, episode, uuid) do
    [primary | alternates] = t.search.search
    q = Sources.episode_query(Sources.query_title(primary), season, episode)
    torrentio = t.imdb_id && {:series, t.imdb_id, season, episode}

    with {:ok, found} <- search(q, torrentio) do
      extra =
        Enum.flat_map(
          alternates,
          &extra_sources(Sources.episode_query(Sources.query_title(&1), season, episode))
        )

      # Numbered the way its parts are (see `scene_numbering/4`): searched as well.
      scene = scene_sources(t, primary, season, episode, uuid)

      packs =
        if length(found) + length(extra) + length(scene) < @few_sources,
          do: season_packs(primary, season),
          else: []

      {:ok, %{query: q, sources: finish(found ++ extra ++ scene ++ packs, t, :tv)}}
    end
  end

  # Read as anime (laev 0.1.57): an untagged release is the Japanese original, a dub or a
  # dual-audio one is ranked for the language wanted — the "dub" searches' general-tracker
  # results included, which laev would otherwise take for a film's.
  defp arrange_anime(list, t, season, name) do
    list
    |> Enum.uniq_by(& &1.hash)
    |> Enum.filter(&anime_release_ok?(&1, t, season, name))
    |> Sources.rank(anime: true)
  end

  # Releases a slow indexer sent after the search had answered: into the shared ten-minute list,
  # ranked again with what is there, so the next round (or the next person) has them.
  defp late_sources(_key, _name, []), do: :ok

  defp late_sources(key, name, late) do
    case TTLCache.peek(key) do
      {:ok, %{sources: have} = found} ->
        merged = (have ++ late) |> Enum.uniq_by(& &1.hash) |> Sources.rank(anime: true)
        TTLCache.put(key, @sources_ttl, {:ok, %{found | sources: merged}})

      _ ->
        TTLCache.put(key, @sources_ttl, {:ok, %{query: name, sources: late}})
    end

    :ok
  rescue
    _ -> :ok
  end

  # A text search for an anime brings back whatever names a word of it ("Ken to Maou no
  # Cyberpunk" for Cyberpunk: Edgerunners) and every season of it: the release must name this
  # title (Torrentio answers by id, so its releases already do), and when TMDB's season is the
  # MAL entry's (`entry` is that entry's name, nil for a season in cours) it must not be another
  # season's. A later season must also say it is this one — by number ("Season 2", "S02",
  # "S01-02") or by the entry's own name ("Edgerunners 2") — or it is the first season's batch,
  # whose "- 03" passes for this season's third episode.
  @doc false
  def anime_release_ok?(%{name: name} = source, t, season, entry) do
    named? =
      String.starts_with?(source[:provider] || "", "Torrentio") or
        Sources.release_ok?(name, t.search.accept, nil, :tv)

    named? and anime_season_ok?(name, season, entry)
  end

  @doc false
  def anime_season_ok?(_name, _season, entry) when not is_binary(entry), do: true
  def anime_season_ok?(_name, season, _entry) when not is_integer(season), do: true

  def anime_season_ok?(name, season, entry) do
    case seasons_named(name) do
      [] -> season == 1 or squash(name) =~ squash(entry)
      ranges -> Enum.any?(ranges, fn {a, b} -> season in a..b//1 end)
    end
  end

  # The seasons a release says it holds: "S02", "S01-02", "S01-S03", "Season 2", "2nd Season",
  # "[S1 Fin]"; an episode's "S02E03" names its season too.
  defp seasons_named(name) do
    ranges =
      Regex.scan(~r/\bS(\d{1,2})(?:\s*[-~–]\s*S?(\d{1,2}))?(?=E\d|\b)/i, name)
      |> Enum.map(fn
        [_, a, b] when b != "" -> {String.to_integer(a), String.to_integer(b)}
        [_, a | _] -> {String.to_integer(a), String.to_integer(a)}
      end)

    words =
      Regex.scan(~r/\bseason\s*0?(\d{1,2})\b|\b(\d)(?:st|nd|rd|th)\s+season\b/i, name)
      |> Enum.map(fn m -> m |> Enum.drop(1) |> Enum.find(&(&1 != "")) |> String.to_integer() end)
      |> Enum.map(&{&1, &1})

    ranges ++ words
  end

  defp squash(s), do: s |> String.downcase() |> String.replace(~r/[^\p{L}\p{N}]+/u, "")

  # An episode few releases are named for (a later episode of a season released in parts is often
  # only inside the whole-season download) is also looked for among the season packs; the file
  # picker takes the episode out of the one that has it.
  defp scene_sources(t, title, season, episode, uuid) do
    for {s, e} <- scene_numbering(t, season, episode, uuid) || [], reduce: [] do
      acc ->
        query = Sources.episode_query(Sources.query_title(title), s, e)
        torrentio = t.imdb_id && {:series, t.imdb_id, s, e}

        case search(query, torrentio) do
          {:ok, found} -> acc ++ found
          _ -> acc
        end
    end
  end

  defp season_packs(title, season) do
    n = String.pad_leading(Integer.to_string(season || 1), 2, "0")
    pack = ~r/\bS0?#{season || 1}\b(?![ ._-]?E\d)|\bseason[ ._]?0?#{season || 1}\b/i
    single = ~r/\bS\d+[ ._-]?E\d+/i

    extra_sources(join([Sources.query_title(title), "S#{n}"]))
    |> Enum.filter(&(&1.name =~ pack and not (&1.name =~ single)))
  end

  defp search(query, torrentio) do
    opts = if torrentio, do: [backend: :apibay, torrentio: torrentio], else: [backend: :apibay]

    # A site that has not answered after six seconds is left out rather than waited for.
    case Sources.search(query, [backend_timeout: 6_000] ++ opts) do
      {:ok, []} -> {:error, :no_sources}
      {:ok, sources} -> {:ok, sources}
      {:ok, sources, _late} -> {:ok, sources}
      {:error, reason} -> {:error, reason}
    end
  end

  # A second spelling of the title: finding nothing is normal, not a failure.
  # An anime's dubbed releases: what a search for its name with "dub" and "dual audio" finds.
  defp dub_sources(name) do
    ["#{name} dub", "#{name} dual audio"]
    |> Task.async_stream(&extra_sources/1, timeout: 7_000, on_timeout: :kill_task)
    |> Enum.flat_map(fn
      {:ok, list} -> list
      _ -> []
    end)
  end

  defp extra_sources(query) do
    case Sources.search(query, backend: :apibay, backend_timeout: 6_000) do
      {:ok, sources} -> sources
      {:ok, sources, _late} -> sources
      _ -> []
    end
  end

  # Torrentio answers by IMDb id, so what it returns is the right title whatever the uploader
  # called it; everything from a text search has to prove it names this title.
  defp finish(sources, t, kind) do
    sources
    |> Enum.uniq_by(& &1.hash)
    |> Enum.filter(fn
      %{provider: "Torrentio" <> _} -> true
      s -> Sources.release_ok?(s.name, t.search.accept, t.year, kind)
    end)
    |> Sources.rank()
  end

  defp join(parts), do: parts |> Enum.reject(&is_nil/1) |> Enum.join(" ")

  @doc """
  Torrents already in the user's debrid account come first — instant, and certain to play.
  Run in the user's scope; a failure (no Real-Debrid, an error) just means no library.
  """
  def with_library(uuid, query, sources) do
    Roki.Laev.run(uuid, fn ->
      library =
        if Laev.RD.configured?() do
          query |> Laev.RD.library() |> Enum.map(&Sources.account_source/1)
        else
          []
        end

      # The account's own torrents for an anime are read as anime too.
      (library ++ sources)
      |> Enum.uniq_by(& &1.hash)
      |> Sources.rank(anime: Enum.any?(sources, &Map.get(&1, :anime)))
    end)
  rescue
    _ -> sources
  end

  @doc "One round of releases to probe, with a share of every resolution tier, and the rest."
  def probe_page(sources, size \\ @probe_page), do: Sources.probe_page(sources, size)

  @doc "Order probed `{source, stream}` pairs best first (laev's ranking: cached, resolution, size)."
  def rank_playable(pairs), do: Sources.rank_playable(pairs)

  @doc """
  Read each probed release's real audio and subtitle languages from the container (one
  concurrent round trip), let those replace the release-name guess the ranking uses — so a
  release you can watch with your subtitles is not sunk as "wrong language" — and rank.
  Run in the user's scope.
  """
  def attach_and_rank(uuid, playable, opts \\ []) do
    Roki.Laev.run(uuid, fn ->
      playable
      |> attach_tracks(opts)
      |> Enum.map(fn {source, stream} -> {with_track_langs(source, stream), stream} end)
      |> rank_playable()
    end)
  end

  # Reading each file's audio and subtitle tracks from the debrid account costs about two seconds
  # a round, and only decides anything when the language wanted is not English (the names, and
  # the search results' own language tags, already rule out a wrong-language release for English).
  # So when the caller is in a hurry and English is what is wanted, it is left out.
  defp attach_tracks(playable, opts) do
    in_a_hurry? = Keyword.get(opts, :fast, false)
    english? = Laev.Config.lang() == "en" and Laev.Config.subs_lang() in [nil, "en"]

    # A study session needs the real audio of every release, whatever the language — and so does
    # an anime played dubbed: its names do not say the language (`Roki.Laev.dub_wanted/2`).
    if in_a_hurry? and english? and not Roki.Study.active?() and is_nil(Process.get(:roki_dub)),
      do: playable,
      else: Laev.Providers.attach_tracks(playable)
  end

  defp with_track_langs(source, %{tracks: %{audio: audio, subs: subs}}) do
    source = Map.put(source, :subs, Laev.Tracks.rankable(subs))

    case Laev.Tracks.rankable(audio) do
      [] -> source
      langs -> Map.put(source, :langs, langs)
    end
  end

  defp with_track_langs(source, _stream), do: source

  # ── the user's ceiling and the automatic pick ──────────────────────

  @doc """
  The highest resolution to start by itself for this title on this device: what the user last
  picked for it by hand, else the setting for the player in use — laev's ceiling for an
  external player, the site's own browser cap for the page (`browser_limit/2`). The two are
  independent settings. `nil` is no ceiling. Run in the user's scope.
  """
  def ceiling(uuid, ctx, mode, web, caps \\ %{}) do
    limit = browser_limit(web, caps)

    Roki.Laev.run(uuid, fn ->
      pref =
        case Laev.Resume.get(ctx.type, ctx.tmdb_id) do
          %{"pref_resolution" => r} when is_binary(r) -> r
          _ -> nil
        end

      case mode do
        :external -> pref || Laev.Config.max_resolution()
        :browser -> cap_to(pref || limit, limit)
      end
    end)
  end

  @doc """
  The browser player's ceiling on this device: the account's setting (4K by default), held to
  1080p unless the browser said it decodes HEVC or AV1 at 4K itself (`caps`) — above that a
  release it cannot decode would be a re-encode, which never keeps up at 4K.
  """
  def browser_limit(web, caps) do
    setting = web["browser_max_resolution"] || @browser_cap
    device = if Map.get(caps || %{}, :uhd) == true, do: @browser_cap, else: @transcode_cap
    cap_to(setting, device)
  end

  @doc """
  The largest release the browser player takes, in bytes (`nil` is no limit): the account's
  setting, 40 GB unless changed. Every browser play is downloaded whole into the server's cache.
  """
  def size_cap(web) do
    case web["browser_max_size"] do
      "off" -> nil
      gb when is_binary(gb) -> String.to_integer(gb) * 1_073_741_824
      _ -> 40 * 1_073_741_824
    end
  end

  @doc """
  The releases not above the size cap (one of unknown size is kept): `{:ok, kept}`, or
  `{:error, {:too_big, n, gb}}` when the cap leaves nothing of a list that had something.
  """
  def within_size(sources, nil), do: {:ok, sources}

  def within_size(sources, cap) do
    case Enum.reject(sources, &(is_integer(&1[:size]) and &1.size > cap)) do
      [] when sources != [] -> {:error, {:too_big, length(sources), div(cap, 1_073_741_824)}}
      kept -> {:ok, kept}
    end
  end

  @doc "The lower of a ceiling and a limit (`nil` is no ceiling)."
  def cap_to(nil, limit), do: limit
  def cap_to(cap, limit), do: if(Sources.resolution_at_most?(limit, cap), do: limit, else: cap)

  @doc """
  What plays when nobody is asked — laev's own rule: the best release not above the ceiling,
  never a cam rip. `{:play, {source, stream}}` or `{:ask, why}`.
  """
  def auto_choice(playable, cap, caps \\ %{}) do
    # A video this browser does not decode itself (`caps`) is re-encoded on this server by
    # software: a 4K one takes every core and ~7 GB. H.264, and what the browser decodes, is
    # copied for next to nothing. So the pick is the best copied release first, and only
    # without one a re-encode — at most 1080p.
    cheap = Enum.reject(playable, &heavy?(&1, caps))

    with :none <- pick(cheap, cap),
         :none <- pick(playable, at_most_cap(cap)) do
      case Laev.CLI.auto_choice(playable, cap) do
        {:play, pick, _note} -> {:play, pick}
        {:ask, why} -> {:ask, why}
      end
    end
  end

  defp pick([], _cap), do: :none

  defp pick(pairs, cap) do
    case Laev.CLI.auto_choice(pairs, cap) do
      {:play, pick, _note} -> {:play, pick}
      {:ask, _why} -> :none
    end
  end

  # The most we will re-encode, or the user's own ceiling when that is lower.
  defp at_most_cap(cap),
    do: if(Sources.resolution_at_most?(@transcode_cap, cap), do: @transcode_cap, else: cap)

  @doc """
  Which of these titles are not out yet: `%{{type, id} => ~D[2026-12-18]}`. Only titles dated this
  year or later are looked up (the date is in the title details, which are cached for twelve
  hours and shared with the title page and the hover card), a few at a time. A title whose
  date is unknown is left out rather than flagged.
  """
  def upcoming(uuid, items, today \\ Date.utc_today()) do
    year = Integer.to_string(today.year)

    items
    |> Enum.filter(&(is_binary(&1[:year]) and &1.year >= year and &1[:type] in ["movie", "tv"]))
    |> Task.async_stream(&{&1, title(&1.type, &1.id, uuid)},
      max_concurrency: 4,
      timeout: 15_000,
      on_timeout: :kill_task
    )
    |> Enum.reduce(%{}, fn
      {:ok, {item, {:ok, %{date: date} = found}}}, acc when is_binary(date) ->
        with {:ok, d} <- Date.from_iso8601(date),
             true <- not_out?(d, found[:status], today) do
          Map.put(acc, {item.type, item.id}, d)
        else
          _ -> acc
        end

      _other, acc ->
        acc
    end)
  end

  # A date after today is not out yet. A title still in production or post-production whose date is
  # today's is not either: TMDB lists the day it is planned for, and its own status says it is not
  # released.
  @doc false
  def not_out?(%Date{} = d, status, %Date{} = today) do
    case Date.compare(d, today) do
      :gt -> true
      :eq -> status in ["Planned", "In Production", "Post Production", "Rumored"]
      :lt -> false
    end
  end

  @doc "Whether playing this release means re-encoding it here (its video is not h264)."
  defdelegate heavy?(source), to: Laev.Playback

  @doc """
  What plays when the release goes to the user's own player (VLC, mpv): nothing is decoded
  here, so laev's plain rule applies — the best release up to the ceiling, 4K and HEVC included.
  """
  def auto_choice_external(playable, cap), do: pick_or_ask(Laev.CLI.auto_choice(playable, cap))

  defp pick_or_ask({:play, pick, _note}), do: {:play, pick}
  defp pick_or_ask({:ask, why}), do: {:ask, why}

  @doc """
  Hand a probed release to an external player: writes the history entry (so it shows under
  Continue) and returns the direct link. Nothing is remuxed and no ffmpeg runs.
  """
  def external(uuid, ctx, source, stream) do
    Roki.Laev.run(uuid, fn ->
      save_resume(ctx, source)

      %{
        url: stream.url,
        filename: stream.filename,
        name: source.name,
        resolution: source.resolution,
        resume_at: Laev.Position.saved_position(ctx) || 0
      }
    end)
  end

  @doc """
  Take the whole-title mark off a film, a show or an anime entry (`type` as the site's watched
  list names it: `"movie"`, `"tv"`, or `"mal"` with a MyAnimeList id). A show's anime entries
  go with it. What was watched episode by episode stays marked.
  """
  def unmark(uuid, type, id) when type in ["movie", "tv", "mal"] and is_integer(id) do
    Roki.Laev.run(uuid, fn ->
      case type do
        "mal" ->
          Laev.Position.set_watched(%{mal_id: id}, false)

        "tv" ->
          Laev.Position.set_watched(%{type: "tv", tmdb_id: id, season: nil, episode: nil}, false)

          for mal <- Laev.AnimeMap.mal_ids("tv", id),
              do: Laev.Position.set_watched(%{mal_id: mal}, false)

        "movie" ->
          Laev.Position.set_watched(
            %{type: "movie", tmdb_id: id, season: nil, episode: nil},
            false
          )
      end

      Roki.Laev.serial(&Laev.Sync.live_push/0)
    end)

    library_changed(uuid)
  end

  @doc """
  Was an external player opened for this film or episode? The resume entry (written by `external/4`)
  points at it. After a reload of the sources page, this is all that is left of the panel.
  """
  def opened_externally?(uuid, ctx) do
    Roki.Laev.run(uuid, fn ->
      case Laev.Resume.get(ctx.type, ctx.tmdb_id) do
        %{} = entry ->
          entry["season"] == ctx[:season] and entry["episode"] == ctx[:episode] and
            is_map(entry["source"])

        _ ->
          false
      end
    end)
  end

  @doc "`mark_watched/2` unless it is marked already (the feed would say it a second time). `:already` then."
  def mark_watched_once(uuid, ctx) do
    if Roki.Laev.run(uuid, fn -> Laev.Position.finished?(ctx) end),
      do: :already,
      else: mark_watched(uuid, ctx)
  end

  @doc "Mark this episode or film watched (an external player cannot report progress)."
  def mark_watched(uuid, ctx) do
    Roki.Laev.run(uuid, fn ->
      Laev.Position.set_watched(ctx, true)
      Roki.Laev.serial(&Laev.Sync.live_push/0)
    end)
    |> tap(fn _ ->
      Roki.Activity.record(uuid, ctx)
      finished_now(uuid)
      mirror_ctx(uuid, ctx)
    end)
  end

  # A film or an episode just finished: the profile's finished list is copied again at once, and
  # the episode and hour figures are measured again at the next look. Those are laev's statistics,
  # kept ten minutes and refreshed behind the page — so a profile looked at after an episode showed
  # the old figures once more, and the new ones only the time after. (Films went up at once, from
  # the list; Episodes and Hours did not.)
  defp finished_now(uuid) do
    Roki.Stats.forget(uuid)
    Roki.Profile.forget_history(uuid)
  end

  # An episode marked by playing or by "mark watched", carried to the people the show is linked with.
  defp mirror_ctx(uuid, %{type: "tv", tmdb_id: id, season: s} = ctx) when is_integer(s) do
    case ctx[:tmdb_episode] || ctx[:episode] do
      e when is_integer(e) -> Roki.Link.mirror(uuid, id, [{s, e}])
      _ -> :ok
    end
  end

  defp mirror_ctx(_uuid, _ctx), do: :ok

  @doc """
  Whether the sources page starts the best source by itself (with a pop-up that can be
  cancelled): on unless the user set laev's auto-pick to off. Laev's own default asks each time,
  which in a browser would mean a page that never moves.
  """
  def auto_start?(uuid) do
    Roki.Laev.run(uuid, fn ->
      setting =
        Laev.Settings.get("LAEV_AUTO_SOURCE") |> to_string() |> String.downcase() |> String.trim()

      setting not in ["off", "false", "no", "0"]
    end)
  end

  @doc "Whether the user's settings want the best source played without asking."
  def auto_source?(uuid), do: Roki.Laev.run(uuid, &Laev.Config.auto_source?/0)

  @doc "The user's debrid subscription: `:ok` or `{:expired, detail}`. Checked once a day by laev."
  def subscription(uuid) do
    Roki.Laev.run(uuid, fn ->
      cond do
        not Laev.Providers.any_configured?() -> {:error, :no_provider}
        match?({:expired, _}, Laev.Account.ensure()) -> Laev.Account.ensure()
        true -> :ok
      end
    end)
  end

  # ── 4. playing it ──────────────────────────────────────────────────

  @doc """
  Start `stream` for this user and say where to play it from.

  `{:ok, player}` where `player` is `%{url:, hls?:, resume_at:, start:, remux_id:, subtitles:}`:
  a release a browser can read is played directly; anything else is remuxed to HLS by laev
  (ffmpeg) and waited for until the first segments are on disk. Also writes the history entry,
  so the title shows up in the user's History and as the thing to continue.

  A conversion the browser decodes itself begins where the viewer left off (`opts[:from]`
  to say where instead), not at the start of the file; `start` is where it begins, in seconds
  of the film, for the player to count from.
  """
  def start(uuid, ctx, source, stream, caps \\ %{}, opts \\ []) do
    Roki.Laev.with_audio(uuid, ctx, fn ->
      if local_player?(uuid, caps, opts) do
        local_start(uuid, ctx, source, stream, opts)
      else
        server_start(uuid, ctx, source, stream, caps, opts)
      end
    end)
  end

  @doc """
  Whether this device will play the release itself (`assets/js/study/local_player.js`): the page
  said it can (`caps.local`), the account's setting says so, and nothing has asked for the server
  instead.
  """
  def local_player?(uuid, caps, opts \\ []) do
    Map.get(caps || %{}, :local) == true and Keyword.get(opts, :server) != true and
      Roki.Laev.web_settings(uuid)["browser_work"] == "device"
  end

  # Nothing to convert, nothing to wait for: the address the browser reads the release at (its
  # own, or the relay's for a host that forbids cross-origin reads), where to resume, and the
  # account's own language for the audio track. Any conversion left running for this person is
  # ended, as always.
  defp local_start(uuid, ctx, source, stream, opts) do
    with true <- Roki.Keys.allow_play?(uuid) || {:error, :over_limit},
         :ok <- small_enough(uuid, source),
         true <- is_binary(stream[:url]) || {:error, :no_url},
         :ok <- release_previous(uuid) do
      Roki.Keys.record(uuid, :play)

      Roki.Laev.run(uuid, fn ->
        from = Keyword.get(opts, :from) || Laev.Position.saved_position(ctx) || 0
        save_resume(ctx, source)

        {:ok,
         %{
           local: true,
           url: RokiWeb.Relay.url_for(stream.url),
           relay?: not RokiWeb.Relay.direct?(stream.url),
           hls?: false,
           resume_at: from,
           start: 0,
           remux_id: nil,
           filename: stream[:filename],
           filesize: stream[:filesize],
           audio_lang: Laev.Config.lang(),
           subtitles: []
         }}
      end)
    end
  end

  defp server_start(uuid, ctx, source, stream, caps, opts) do
    # A 4K re-encode on software never keeps up with playing, and takes every core trying.
    # A video the browser decodes itself (`caps`) is only copied, and takes no encoder slot.
    copy? = Keyword.get(opts, :direct, true) != false and Roki.Direct.wanted?(source, caps)

    with true <- Roki.Keys.allow_play?(uuid) || {:error, :over_limit},
         :ok <- small_enough(uuid, source),
         :ok <- light_enough(uuid, source, stream, caps, opts),
         :ok <- release_previous(uuid),
         :ok <- if(copy?, do: :ok, else: allowed(source)) do
      Roki.Keys.record(uuid, :play)

      do_start(uuid, ctx, source, stream, caps, opts)
    end
  end

  @doc """
  The same stream again from `from` seconds in — the viewer seeked to before where its
  conversion begins — and where to play it from, as `start/6` says. What was checked when it
  first started (the size, the codec) is not checked again; the conversion it leaves is ended.
  """
  def restart(uuid, ctx, source, stream, caps, from) when is_number(from) do
    :ok = release_previous(uuid)

    Roki.Laev.with_audio(uuid, ctx, fn ->
      do_start(uuid, ctx, source, stream, caps, from: max(0, from))
    end)
  end

  @doc """
  Whether a release's video is more than this browser can take as it is: not H.264, and not a
  codec the browser said it decodes (`caps`). Only a heavy release costs the server a re-encode.
  """
  def heavy?(source, caps), do: heavy?(source) and not Roki.Direct.wanted?(source, caps)

  # A release above the account's size limit never starts in the browser, whatever list it came from.
  defp small_enough(uuid, source) do
    cap = size_cap(Roki.Laev.web_settings(uuid))

    if cap && is_integer(source[:size]) && source.size > cap,
      do:
        {:error,
         {:too_big_one, Float.round(source.size / 1_073_741_824, 1), div(cap, 1_073_741_824)}},
      else: :ok
  end

  # Without the heavy permission only a video the browser can take as it is (or have copied) plays: the
  # name says so for most releases; one that does not is read from the file itself.
  defp light_enough(uuid, source, stream, caps, opts) do
    cond do
      Roki.Keys.heavy?(uuid) or Keyword.get(opts, :allow_heavy, false) -> :ok
      heavy?(source, caps) -> {:error, :needs_heavy}
      String.ends_with?(String.downcase(stream.filename || ""), [".mp4", ".m4v", ".webm"]) -> :ok
      true -> check_video_codec(stream, caps)
    end
  end

  defp check_video_codec(stream, caps) do
    case light_video?(stream, caps) do
      false -> {:error, :needs_heavy}
      :unreachable -> {:error, :unreachable}
      _ -> :ok
    end
  end

  @doc """
  Whether the file's video (read from the file) plays without a re-encode: H.264, or a codec
  this browser decodes (`caps`). `nil` when it could not be read, `:unreachable` when the host
  did not answer.
  """
  def light_video?(stream, caps) do
    case video_codec(stream.url) do
      :unreachable -> :unreachable
      c when c in [nil, ""] -> nil
      "h264" -> true
      c -> Direct.Caps.decodable?(c, caps)
    end
  end

  @doc "Whether the file's video is H.264 (read from the file): `true`, `false`, `nil` when it could not be read, or `:unreachable` when the host did not answer."
  def video_h264?(stream) do
    case video_codec(stream.url) do
      :unreachable -> :unreachable
      c when c in [nil, ""] -> nil
      "h264" -> true
      _ -> false
    end
  end

  # The first video stream's codec, read from the file. A host that stops answering must not hold the
  # request for ever (ffprobe has no time limit of its own): it gives up after 15 s without data,
  # and `timeout` ends it outright after 25 s. `nil` when it could not be read, `:unreachable` when
  # the host never answered.
  defp video_codec(url) do
    args = [
      "25",
      "ffprobe",
      "-v",
      "error",
      "-rw_timeout",
      "15000000",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=codec_name",
      "-of",
      "csv=p=0",
      url
    ]

    case System.cmd("timeout", args, stderr_to_stdout: true) do
      {out, 0} -> out |> String.split() |> List.first()
      {_, 124} -> :unreachable
      {out, _} -> if out =~ ~r/timed out/i, do: :unreachable
    end
  rescue
    _ -> nil
  end

  defp allowed(source) do
    case Laev.Playback.allowed?(source, max_height: 1080, max_encoders: @max_encoders) do
      {:error, :busy} -> {:error, {:busy, encoding_now()}}
      other -> other
    end
  end

  @doc """
  Who is converting what right now: `[%{username:, title:, release:}]`, one per running
  conversion (a conversion started before this was tracked shows as someone unknown).
  """
  def encoding_now do
    Enum.map(Laev.Remux.running(), fn id ->
      info =
        case Roki.TTLCache.fetch({:remux_info, id}, 3 * 3600, fn -> :none end) do
          {:ok, i} -> i
          _ -> %{}
        end

      %{
        username: username(info[:uuid]),
        title: info[:title] || "an unknown video",
        release: info[:release]
      }
    end)
  end

  defp username(nil), do: "someone"

  defp username(uuid) do
    case Roki.Repo.query(
           "select coalesce(nullif(username, ''), 'someone') from phoenix_kit_users where uuid::text = $1",
           [uuid]
         ) do
      {:ok, %{rows: [[name]]}} -> name
      _ -> "someone"
    end
  end

  defp remember_info(uuid, ctx, source, %{kind: :remux, remux_id: id}) do
    ep = if ctx[:season] && ctx[:episode], do: " S#{ctx.season}E#{ctx.episode}", else: ""

    Roki.TTLCache.fetch({:remux_info, id}, 3 * 3600, fn ->
      {:ok, %{uuid: uuid, title: "#{ctx.title}#{ep}", release: source.name}}
    end)
  end

  defp remember_info(_uuid, _ctx, _source, _src), do: :ok

  # One player per person: starting something else ends the conversion left from the last one,
  # which would otherwise sit on an encoder slot (and the CPU) for ten idle minutes.
  defp release_previous(uuid) do
    key = {:remux, uuid}

    case Roki.TTLCache.fetch(key, 3 * 3600, fn -> :none end) do
      {:ok, id} when is_binary(id) ->
        Laev.Remux.stop(id)
        Direct.stop(id)

      _ ->
        :ok
    end

    Roki.TTLCache.delete(key)
    :ok
  end

  defp remember_remux(uuid, %{kind: :remux, remux_id: id}) do
    Roki.TTLCache.delete({:remux, uuid})
    Roki.TTLCache.fetch({:remux, uuid}, 3 * 3600, fn -> {:ok, id} end)
  end

  defp remember_remux(_uuid, _src), do: :ok

  defp do_start(uuid, ctx, source, stream, caps, opts) do
    Roki.Laev.run(uuid, fn ->
      # Where to begin: where this seek asked for, else where the viewer left off.
      from = Keyword.get(opts, :from) || Laev.Position.saved_position(ctx) || 0

      with {:ok, src} <- browser_source(ctx, stream, caps, from, opts),
           true <- src.playable || {:error, src[:reason] || :not_playable},
           :ok <- ready(src) do
        save_resume(ctx, source)
        remember_remux(uuid, src)
        remember_info(uuid, ctx, source, src)
        Roki.Direct.remember_title(src[:remux_id], ctx)

        {:ok,
         %{
           url: stream_url(uuid, src),
           hls?: src.kind == :remux,
           resume_at: from,
           start: part_start(src),
           remux_id: src[:remux_id],
           filename: src.filename,
           subtitles: embedded_subtitles(src)
         }}
      end
    end)
  end

  # The playlist under a signed token (`RokiWeb.StreamToken`), not the cookie-only address: an
  # AirPlay receiver fetches it by itself, and inherits the token through the relative names.
  defp stream_url(uuid, %{kind: :remux, remux_id: id} = src),
    do: RokiWeb.StreamToken.path(uuid, id) <> Direct.part_query(src[:part] || 0)

  defp stream_url(_uuid, src), do: src.url

  # Where the conversion begins, in seconds of the film: a direct part's first fragment says.
  defp part_start(%{kind: :remux, remux_id: id, part: part}) when is_integer(part) and part > 0,
    do: Direct.start_at(id, part)

  defp part_start(_src), do: 0

  # The video copied for a browser that decodes it (`Roki.Direct`), from `from` seconds in,
  # else laev's conversion (from the start).
  # laev's own HLS conversion, straight: `Laev.Playback.browser_source` is not used because it
  # decides an `.mp4` is readable by its name alone.
  defp remux_source(ctx, stream) do
    if Laev.Remux.available?() do
      key = "#{stream.filename}-#{stream[:filesize]}"

      case Laev.Remux.start(stream.url, stream.filename || "", key: key) do
        {:ok, id} ->
          {:ok,
           %{
             kind: :remux,
             remux_id: id,
             dir: Laev.Remux.dir(id),
             url: stream.url,
             playable: true,
             title: ctx.title,
             filename: stream.filename
           }}

        {:error, reason} ->
          {:error, reason}
      end
    else
      {:error, :no_ffmpeg}
    end
  end

  defp browser_source(ctx, stream, caps, from, opts) do
    # `direct: false` asks for laev's own HLS conversion instead of a copied MP4: the addon's
    # files come from a host that resolves them lazily, and a copy that ends (or is refused)
    # must not restart itself under a player that is still reading it. `force_remux` forces
    # laev's conversion even for an `.mp4`, whose container it would otherwise hand over as it
    # is — an HEVC MP4 is not playable in most browsers.
    direct =
      cond do
        Keyword.get(opts, :force_remux, false) -> :force
        Keyword.get(opts, :direct, true) -> Roki.Direct.start(stream, caps, trunc(from))
        true -> :skip
      end

    case direct do
      :force ->
        remux_source(ctx, stream)

      {:ok, id, part} ->
        {:ok,
         %{
           kind: :remux,
           remux_id: id,
           part: part,
           dir: Direct.dir(id),
           url: stream.url,
           playable: true,
           title: ctx.title,
           filename: stream.filename
         }}

      {:error, reason} ->
        {:error, reason}

      :skip ->
        Laev.Playback.browser_source(ctx, stream, title: ctx.title)
    end
  end

  @doc """
  A subtitle in the user's own language from OpenSubtitles or Jimaku, when they have a key
  for one and the release did not carry it. Written next to the stream as WebVTT.
  `{:ok, %{lang:, label:, url:}}` or `:none` (no provider, nothing found — never an error:
  a subtitle problem must not get in the way of watching).
  """
  def external_subtitle(uuid, ctx, play_id, wanted \\ nil) do
    lang = wanted || Roki.Laev.run(uuid, fn -> Laev.Config.subs_lang() end)
    key = {ctx.type, ctx.tmdb_id, ctx[:season], ctx[:episode], lang}

    cond do
      not (is_binary(lang) and lang != "") ->
        :none

      match?({:ok, _}, Roki.SubCache.get_auto(key)) ->
        {:ok, found} = Roki.SubCache.get_auto(key)
        {:ok, place_auto(play_id, lang, found)}

      # Nothing found (or the service said no) a moment ago: do not ask again for hours.
      Roki.TTLCache.cached?({:os_none, key}) ->
        :none

      true ->
        case fetch_auto(uuid, ctx, lang) do
          {:ok, found} ->
            Roki.SubCache.put_auto(key, found)
            {:ok, place_auto(play_id, lang, found)}

          :none ->
            Roki.TTLCache.fetch({:os_none, key}, 6 * 3_600, fn -> {:ok, :none} end)
            :none
        end
    end
  rescue
    _ -> :none
  end

  defp fetch_auto(uuid, ctx, lang) do
    Roki.Laev.run(uuid, fn ->
      with true <- Laev.OpenSubtitles.configured?() or Laev.Jimaku.configured?(),
           {:ok, path, label} <-
             Laev.SubtitleFetch.fetch(Map.put(ctx, :search_title, ctx.search_title), lang),
           {:ok, body} <- File.read(path) do
        source = if String.starts_with?(label, "Jimaku"), do: "Jimaku", else: "OpenSubtitles"

        {:ok,
         %{
           label: "#{language(lang)} · #{source}",
           vtt: Laev.Subtitles.to_vtt(Path.basename(path), body)
         }}
      else
        _ -> :none
      end
    end)
  end

  defp place_auto(play_id, lang, found, file \\ nil)

  defp place_auto(play_id, lang, %{label: label, vtt: vtt}, file) do
    dir = Laev.Remux.dir(play_id)
    File.mkdir_p!(dir)
    file = file || "ext-#{String.slice(lang, 0, 2)}.vtt"
    File.write!(Path.join(dir, file), vtt)
    %{lang: lang, label: label, url: "/stream/#{play_id}/#{file}"}
  end

  @doc """
  What the subtitle menu can offer from OpenSubtitles for this user: `:off` (no key), `:search`
  (a key, so the choices can be listed, but downloading needs the account login too) or `:full`.
  """
  def os_state(uuid) do
    Roki.Laev.run(uuid, &Laev.OpenSubtitles.state/0)
  end

  @doc "The OpenSubtitles files for what is playing, in one language: `{:ok, [%{id, release, downloads}]}`."
  def os_search(uuid, ctx, lang) do
    key = {:os_search, ctx.type, ctx.tmdb_id, ctx[:season], ctx[:episode], lang}

    case Roki.TTLCache.fetch(key, 3_600, fn -> os_search_live(uuid, ctx, lang) end) do
      {:ok, _} = ok -> ok
      other -> other
    end
  end

  defp os_search_live(uuid, ctx, lang) do
    Roki.Laev.run(uuid, fn ->
      case Laev.SubtitleFetch.candidates(ctx, lang, 25) do
        {:ok, found} ->
          {:ok,
           for(
             c <- found,
             c.provider == :opensubtitles,
             do: Map.take(c, [:id, :release, :downloads])
           )}

        {:error, _} ->
          {:error, "OpenSubtitles did not answer. Try again in a moment."}
      end
    end)
  rescue
    _ -> {:error, "OpenSubtitles did not answer. Try again in a moment."}
  end

  @doc "Download one OpenSubtitles file for the player: `{:ok, track}` or `{:error, why}`."
  def os_fetch(uuid, play_id, id, lang, release, media \\ nil)

  def os_fetch(uuid, play_id, id, lang, release, media) when is_integer(id) do
    result =
      case Roki.SubCache.get_file(id) do
        {:ok, vtt} -> {:ok, vtt}
        :miss -> os_download(uuid, id)
      end

    case result do
      {:ok, vtt} ->
        track = place_os(play_id, id, lang, release, vtt)
        if media, do: Roki.SubCache.add_pick(uuid, media, %{id: id, lang: lang, release: release})
        {:ok, track}

      error ->
        error
    end
  end

  def os_fetch(_uuid, _play_id, _id, _lang, _release, _media), do: {:error, "bad request"}

  # One download, ever, per file: the converted text is kept for good.
  defp os_download(uuid, id) do
    Roki.Laev.run(uuid, fn ->
      with true <-
             Laev.OpenSubtitles.can_download?() ||
               {:error, "Add your OpenSubtitles username and password in Settings to download."},
           _ <- Roki.Keys.record(uuid, :subtitle),
           {:ok, srt} <- Laev.OpenSubtitles.download_srt(id) do
        vtt = Laev.Subtitles.to_vtt("#{id}.srt", srt)
        Roki.SubCache.put_file(id, vtt)
        {:ok, vtt}
      else
        {:error, {:opensubtitles_download, 406, _}} ->
          {:error, "Your OpenSubtitles download quota for today is used up."}

        {:error, msg} when is_binary(msg) ->
          {:error, msg}

        _ ->
          {:error, "OpenSubtitles would not give that file. Try another."}
      end
    end)
  rescue
    _ -> {:error, "OpenSubtitles would not give that file. Try another."}
  end

  defp place_os(play_id, id, lang, release, vtt) do
    dir = Laev.Remux.dir(play_id)
    File.mkdir_p!(dir)
    file = "ext-#{String.slice(lang, 0, 3)}-os#{id}.vtt"
    File.write!(Path.join(dir, file), vtt)

    %{
      lang: lang,
      label: "#{language(lang)} · OpenSubtitles · #{String.slice(release || "", 0, 70)}",
      url: "/stream/#{play_id}/#{file}"
    }
  end

  @doc """
  The OpenSubtitles files this user picked for this title before, as tracks again — read from the
  disk cache, never from the service. A file whose copy is gone is left out rather than fetched.
  """
  def os_saved(uuid, media, play_id) do
    for %{id: id, lang: lang, release: release} <- Roki.SubCache.picks(uuid, media),
        {:ok, vtt} <- [Roki.SubCache.get_file(id)] do
      place_os(play_id, id, lang, release, vtt)
    end
  rescue
    _ -> []
  end

  @doc """
  The languages worth fetching from a provider for what is playing, beyond what the release
  carries: the user's own, and — for anime, when a Jimaku key is set — the original Japanese.
  """
  def external_langs(uuid, ctx, tracks, also \\ []) do
    Roki.Laev.run(uuid, fn ->
      have = MapSet.new(tracks, &short_code(&1.lang))
      prefer = short_code(Laev.Config.subs_lang())
      jimaku? = ctx.anime and Laev.Jimaku.configured?()

      ([prefer] ++ Enum.map(also, &short_code/1) ++ if(jimaku?, do: ["ja"], else: []))
      |> Enum.reject(&(&1 in [nil, ""]))
      |> Enum.uniq()
      |> Enum.reject(&MapSet.member?(have, &1))
    end)
  end

  @doc """
  The Japanese subtitle files Jimaku has for this anime episode, as tracks: the one most likely to
  be timed like the release first. Jimaku holds several per episode — the broadcast, Netflix's and
  Amazon's cuts, fansub groups' — and they do not all start at the same second; laev's own fetch
  takes the first it finds, which is often a streaming cut that runs half a minute off a rip. So
  the plausible ones are all offered, each named by where it came from (the sync buttons cover
  the rest). `source_name` is the release being played: a file from the same group comes first.
  """
  def jimaku_tracks(uuid, ctx, play_id, source_name) do
    Roki.Laev.run(uuid, fn ->
      query = ctx[:search_title] || ctx.title

      with true <- Laev.Jimaku.configured?(),
           {:ok, [_ | _] = files} <- Laev.Jimaku.candidates(query, ctx[:episode], source_name, 5) do
        tracks =
          files
          |> Enum.with_index()
          |> Enum.flat_map(fn {file, i} -> jimaku_track(file, i, play_id) end)

        if tracks == [], do: :none, else: {:ok, tracks}
      else
        _ -> :none
      end
    end)
  rescue
    _ -> :none
  end

  defp jimaku_label(name) do
    cond do
      String.match?(name, ~r/^\[([^\]]+)\]/) ->
        hd(Regex.run(~r/^\[([^\]]+)\]/, name, capture: :all_but_first))

      String.contains?(String.downcase(name), "netflix") ->
        "Netflix"

      String.contains?(String.downcase(name), "amazon") ->
        "Amazon"

      String.contains?(String.downcase(name), "crunchyroll") ->
        "Crunchyroll"

      true ->
        "Jimaku"
    end
  end

  defp jimaku_track(%{name: name, url: url}, i, play_id) do
    with {:ok, %{status: 200, body: body}} when is_binary(body) <-
           Req.get(url, receive_timeout: 15_000, retry: :transient, max_retries: 1),
         vtt when is_binary(vtt) <- Laev.Subtitles.to_vtt(name, body) do
      dir = Laev.Remux.dir(play_id)
      File.mkdir_p!(dir)
      file = if i == 0, do: "ext-ja.vtt", else: "ext-ja-#{i + 1}.vtt"
      File.write!(Path.join(dir, file), vtt)

      [
        %{
          lang: "ja",
          label: "Japanese · #{jimaku_label(name)}",
          url: "/stream/#{play_id}/#{file}"
        }
      ]
    else
      _ -> []
    end
  end

  @doc "The user's preferred subtitle language, as a two-letter code (laev's setting)."
  def preferred_subs(uuid), do: Roki.Laev.run(uuid, fn -> Laev.Config.subs_lang() end)

  @doc "Whether the user's setting wants the next episode to start by itself."
  def autoplay?(uuid), do: Roki.Laev.run(uuid, &Laev.Config.autoplay?/0)

  # A conversion that did not get going is stopped, not left to run its two hours.
  defp ready(%{kind: :remux, remux_id: id} = src),
    do: await_segments(id, src[:part] || 0, 180_000)

  defp ready(_), do: :ok

  # Playing can begin once the first two segments (about eight seconds) are written: the converter
  # runs far ahead of playback, and laev's own wait is for four, polled every 0.3 s. A wait that
  # runs out stops the conversion, as laev's does.
  defp await_segments(id, part, timeout) do
    deadline = System.monotonic_time(:millisecond) + timeout
    wait_segments(id, part, deadline)
  end

  defp wait_segments(id, part, deadline) do
    cond do
      segments_ready?(id, part) ->
        :ok

      System.monotonic_time(:millisecond) > deadline ->
        Laev.Remux.stop(id)
        Direct.stop(id)
        {:error, :timeout}

      true ->
        Process.sleep(150)
        wait_segments(id, part, deadline)
    end
  end

  defp segments_ready?(id, part) do
    if Direct.direct?(id), do: Direct.ready?(id, part), else: segments_on_disk?(id)
  end

  defp segments_on_disk?(id) do
    dir = Laev.Remux.dir(id)
    # Several audio tracks: the video is in `s_0.m3u8`, under a master playlist.
    file = if File.exists?(Path.join(dir, "master.m3u8")), do: "s_0.m3u8", else: "index.m3u8"

    case File.read(Path.join(dir, file)) do
      {:ok, pl} -> pl =~ "#EXT-X-ENDLIST" or length(String.split(pl, ".ts")) >= 3
      _ -> false
    end
  end

  defp embedded_subtitles(%{kind: :remux, remux_id: id} = src) do
    part = src[:part] || 0

    # laev lists a track by its basename (`sub0`); ffmpeg writes, and the stream route serves,
    # `sub0.vtt` — without the extension every embedded track is a 400. A direct part has its
    # own copy of each (`sub0-1800.vtt`).
    for t <- Laev.Playback.subtitles(id), is_binary(t[:file]) do
      base = String.replace_suffix(t.file, ".vtt", "")

      file =
        if String.starts_with?(base, "sub"),
          do: Direct.part_name(base, ".vtt", part),
          else: base <> ".vtt"

      %{lang: t.lang, label: language(t.lang), url: "/stream/#{id}/#{file}"}
    end
  end

  defp embedded_subtitles(_), do: []

  # The user's own history: where they are, and the release they chose.
  defp save_resume(ctx, source) do
    entry =
      (Laev.Resume.get(ctx.type, ctx.tmdb_id) || %{})
      |> Map.merge(%{
        "type" => ctx.type,
        "tmdb_id" => ctx.tmdb_id,
        "season" => ctx.season,
        "episode" => ctx.episode,
        "tmdb_episode" => ctx.tmdb_episode,
        "title" => ctx.title,
        "poster_path" => ctx.poster_path,
        "anime" => ctx.anime,
        "search_title" => ctx.search_title,
        "mal_id" => ctx.mal_id,
        "updated_at" => System.os_time(:second)
      })
      |> put_source(source)

    Laev.Resume.put(ctx.type, ctx.tmdb_id, entry)
  end

  defp put_source(entry, nil), do: entry

  defp put_source(entry, source),
    do:
      Map.put(entry, "source", %{
        "name" => source.name,
        "magnet" => source.magnet,
        "hash" => source.hash
      })

  @doc "The 16-hex id PenguPlay stream `id` is known by in `/stream/:id/…` (where its subtitles are put)."
  def pengu_play_id(id),
    do: :crypto.hash(:sha256, "pengu:" <> id) |> Base.encode16(case: :lower) |> binary_part(0, 16)

  @doc "The same kind of id for a Nuvio stream, kept in its own namespace."
  def nuvio_play_id(id),
    do: :crypto.hash(:sha256, "nuvio:" <> id) |> Base.encode16(case: :lower) |> binary_part(0, 16)

  @doc "The subtitle files a Nuvio stream came with, placed beside it the same way as PenguPlay's."
  def nuvio_tracks(play_id, subs), do: pengu_tracks(play_id, subs, "Nuvio")

  @doc "The same kind of id for a PencariMovie stream, kept in its own namespace."
  def pencari_play_id(id),
    do:
      :crypto.hash(:sha256, "pencari:" <> id) |> Base.encode16(case: :lower) |> binary_part(0, 16)

  @doc "The subtitle files a PencariMovie stream came with, placed as PenguPlay's are."
  def pencari_tracks(play_id, subs), do: pengu_tracks(play_id, subs, "PencariMovie")

  @doc """
  The subtitle files a PenguPlay stream came with (`[%{url:, lang:}]`), fetched here, turned into
  WebVTT and placed beside the stream as tracks — a few at a time, each given a few seconds, the
  ones that do not answer left out. Most streams carry none; the account's own language is then
  fetched from OpenSubtitles like for any release (`external_langs/4`).
  """
  def pengu_tracks(play_id, subs, label \\ "PenguPlay") do
    subs
    |> Enum.take(8)
    |> Enum.with_index()
    |> Task.async_stream(&pengu_track(play_id, &1, label),
      max_concurrency: 4,
      timeout: 15_000,
      on_timeout: :kill_task
    )
    |> Enum.flat_map(fn
      {:ok, %{} = track} -> [track]
      _ -> []
    end)
    |> Enum.uniq_by(& &1.url)
  end

  defp pengu_track(play_id, {%{url: url, lang: lang}, i}, label) do
    code = if short_code(lang) =~ ~r/^[a-z]{2,3}$/, do: short_code(lang), else: "und"

    with {:ok, %{status: 200, body: body}}
         when is_binary(body) and byte_size(body) in 1..2_000_000 <-
           Req.get(url, receive_timeout: 10_000, retry: false, decode_body: false),
         vtt when is_binary(vtt) <- Laev.Subtitles.to_vtt("pengu-#{i}.srt", body),
         true <- String.contains?(vtt, "-->") do
      place_auto(
        play_id,
        code,
        %{label: "#{language(code)} · #{label}", vtt: vtt},
        "ext-#{code}-#{i}.vtt"
      )
    else
      _ -> nil
    end
  rescue
    _ -> nil
  end

  @doc """
  A PenguPlay stream starts playing: the title goes into the user's history and as the thing to
  continue, exactly as a release does, and where they got to last time is returned (seconds). Its
  stream is not remembered as the source — it has no magnet, and what the terminal app continues
  from (`entry["source"]`) is left as it was.
  """
  def pengu_start(uuid, ctx) do
    Roki.Laev.run(uuid, fn ->
      save_resume(ctx, nil)
      Laev.Position.saved_position(ctx) || 0
    end)
  end

  @doc "A Nuvio stream starts playing: the same history and resume handling as a PenguPlay stream."
  def nuvio_start(uuid, ctx), do: pengu_start(uuid, ctx)

  @doc "Remember the resolution picked by hand for this title, so its next episode starts there too."
  def remember_resolution(uuid, ctx, %{resolution: r}) when is_binary(r) do
    Roki.Laev.run(uuid, fn ->
      entry = Laev.Resume.get(ctx.type, ctx.tmdb_id)
      if entry, do: Laev.Resume.put(ctx.type, ctx.tmdb_id, Map.put(entry, "pref_resolution", r))
      :ok
    end)
  end

  def remember_resolution(_uuid, _ctx, _source), do: :ok

  @doc """
  Record where the player has got to.

  `opts[:watched]` is how much of the film the page really played since it last reported, which
  the page counts for itself. When it is there, that figure is what is written: a report that
  never arrives — a tab throttled in the background, a socket that dropped, a phone put down —
  then costs nothing but its own lateness, because the seconds are still in the page's counter
  and come with the next one.

  Without it the arithmetic is laev's: the distance between two reports, counted as watching
  when it is small enough to be watching and as a seek when it is not. That is right for the
  terminal app, whose script is inside the player and never misses, and it is what cost the
  browser whole films — one missed report and an hour of watching reads as one jump. Pulse was
  measured at four minutes of two hours that way.

  Either way the position, the 85% finish rule, the day log and the tick log are laev's own, so
  this is exactly what the terminal app writes — including the sessions, which laev assembles
  from its own ticks whatever played the thing (`Roki.Stints` only reads them back). `{:finished, true}` is returned the first time it
  crosses into watched.
  """
  def record_progress(uuid, ctx, position, duration, paused? \\ false, opts \\ [])
      when is_number(position) do
    # Stopped: send the position to the user's other devices now (the terminal app picks it up
    # on its next sync), without making the player wait for the network.
    if paused?,
      do:
        Task.start(fn ->
          Roki.Laev.run(uuid, fn -> Roki.Laev.serial(&Laev.Sync.live_push/0) end)
        end)

    watched = seconds(opts[:watched])

    Roki.Laev.run(uuid, fn ->
      before? = Laev.Position.finished?(ctx)
      mark = mark_word(ctx)

      if watched do
        measured(ctx, position, duration, watched)
      else
        Laev.Playback.progress(ctx, position, duration: duration, interval: 5)
      end

      keep_mark(ctx, mark)
      finished? = Laev.Position.finished?(ctx)
      if finished? and not before?, do: Roki.Laev.serial(&Laev.Sync.live_push/0)
      {:finished, finished? and not before?}
    end)
    |> tap(fn _ -> note_started(uuid, ctx, position) end)
    |> tap(fn _ ->
      Roki.NowWatching.report(
        uuid,
        self(),
        Roki.Activity.describe_ctx(ctx),
        position,
        duration,
        paused?
      )
    end)
    |> tap(fn {:finished, new?} ->
      if new? do
        scrobble(uuid, [ctx])
        Roki.Activity.record(uuid, ctx)
        finished_now(uuid)
        mirror_ctx(uuid, ctx)
      end
    end)
  end

  @doc """
  The player reached the end of the video: it counts as watched even if the progress reports
  never put the playhead close enough to the length (an HLS stream's length is only known at
  the end). Does nothing when it is already marked.
  """
  def ended(uuid, ctx) do
    new? =
      Roki.Laev.run(uuid, fn ->
        if Laev.Position.finished?(ctx) do
          false
        else
          Laev.Position.set_watched(ctx, true)
          Roki.Laev.serial(&Laev.Sync.live_push/0)
          true
        end
      end)

    if new? do
      scrobble(uuid, [ctx])
      Roki.Activity.record(uuid, ctx)
      finished_now(uuid)
      mirror_ctx(uuid, ctx)
    end

    new?
  end

  # The page's own figure, written the way the mpv script writes its own: laev keeps a running
  # total, so what arrives is added to it. What the playhead crossed without being watched is
  # the seek — the distance it moved, less the part that was really played.
  defp measured(ctx, position, duration, watched) do
    played = Laev.Position.played(ctx) || %{watched: 0, skipped: 0, reported: nil}
    previous = played[:reported] || Laev.Position.saved_position(ctx) || 0

    total_watched = played.watched + watched
    skipped = played.skipped + max(trunc(position - previous - watched), 0)

    # Skipping cannot be more than what is left of the video once what was watched is taken off:
    # a jump that the page's position clock made without anyone seeking (a conversion restarting
    # part-way, a resume) must not pile up past the length of the episode. Not known → as it was.
    skipped =
      if is_number(duration) and duration > 0,
        do: min(skipped, max(trunc(duration) - total_watched, 0)),
        else: skipped

    Laev.Position.record(ctx, %{
      position: position,
      duration: duration,
      watched: total_watched,
      skipped: skipped,
      finished: duration > 0 and position >= duration * 0.85 and previous < duration * 0.85,
      log_seconds: watched,
      reported: position
    })
  end

  # A watched mark outlives the progress reports after it. Laev writes "done" in the one report
  # that crosses 85% and the plain position in every report after it, so an episode left by Next
  # in the credits (or any play of something already watched) came out unmarked a few seconds
  # later (ALEX-196: episodes 7–10, each "finished" in the feed, none ticked on the list). The
  # word is put back as it was: "seen" (by hand) stays "seen", so the stats still tell them apart.
  defp keep_mark(ctx, mark) do
    cond do
      is_nil(mark) or mark_word(ctx) == mark ->
        :ok

      mark == "seen" ->
        Laev.Position.set_watched(ctx, true)

      true ->
        played = Laev.Position.played(ctx) || %{watched: 0, skipped: 0, reported: nil}

        Laev.Position.record(ctx, %{
          position: 0,
          watched: played.watched,
          skipped: played.skipped,
          reported: played[:reported],
          finished: true
        })
    end
  end

  # "done" or "seen" when the title or episode is marked watched, else nil — the word in laev's
  # position file (laev's own `key/1` is private; this is the same naming).
  @doc false
  def mark_word(ctx) do
    with key when is_binary(key) <- mark_key(ctx),
         {:ok, body} <- File.read(Path.join([Laev.Scope.dir(), "positions", key])),
         word when word in ["done", "seen"] <- String.trim(body) do
      word
    else
      _ -> nil
    end
  end

  defp mark_key(%{mal_id: mal_id} = ctx) when is_integer(mal_id),
    do: if(ctx[:episode], do: "mal-#{mal_id}-e#{ctx[:episode]}", else: "mal-#{mal_id}")

  defp mark_key(%{type: type, tmdb_id: id} = ctx)
       when type in ["movie", "tv"] and not is_nil(id) do
    base = "#{type}-#{id}"

    cond do
      ctx[:season] && ctx[:episode] -> "#{base}-s#{ctx[:season]}e#{ctx[:episode]}"
      ctx[:episode] -> "#{base}-e#{ctx[:episode]}"
      true -> base
    end
  end

  defp mark_key(_), do: nil

  defp seconds(n) when is_integer(n) and n >= 0, do: n
  defp seconds(n) when is_float(n) and n >= 0, do: trunc(n)
  defp seconds(_n), do: nil

  # Ten minutes in is "started" (once per episode: the guard keeps the 5-second progress ticks off the
  # database).
  defp note_started(uuid, ctx, position) do
    if position >= Roki.Activity.started_after_s() do
      Roki.TTLCache.fetch(
        {:started, uuid, ctx[:type], ctx[:tmdb_id], ctx[:season], ctx[:episode]},
        12 * 3600,
        fn ->
          Roki.Activity.record(uuid, ctx, "started")
          {:ok, true}
        end
      )

      # How far in it is, kept current for the strip (at most once every half minute).
      Roki.TTLCache.fetch(
        {:progress, uuid, ctx[:type], ctx[:tmdb_id], ctx[:season], ctx[:episode]},
        30,
        fn ->
          Roki.Activity.started(uuid, Roki.Activity.describe_ctx(ctx), trunc(position))
          {:ok, true}
        end
      )
    end

    :ok
  rescue
    # Recording activity never gets in the way of saving where you are.
    _ -> :ok
  catch
    :exit, _ -> :ok
  end

  @doc "Where playback should resume, in seconds (0 = from the start)."
  def resume_at(uuid, ctx),
    do: Roki.Laev.run(uuid, fn -> Laev.Position.saved_position(ctx) || 0 end)

  @doc """
  What the season picker lists: one *section* per TMDB season — or, for anime where TMDB has
  merged several cours into one season, one per MyAnimeList entry, numbered the way MAL does.
  `%{key, season, from, count, total, mal, label, short}`: `season` is TMDB's; `from`/`count`
  say which of its episodes the section holds (episode `from + 1` is this section's number 1);
  `short` is the "S2" the buttons use.
  """
  def sections(uuid, title) do
    Roki.Laev.run(uuid, fn -> build_sections(title) end)
  end

  defp build_sections(title) do
    main = Enum.count(title.seasons, &(&1.number > 0))

    Enum.flat_map(title.seasons, fn s ->
      name = s.name || "Season #{s.number}"

      parts =
        if title.anime? and s.number > 0,
          do: Laev.Anime.Parts.parts(title.id, s.number, s.episodes),
          else: []

      case parts do
        [_, _ | _] ->
          last = length(parts)

          {out, _} =
            parts
            |> Enum.with_index(1)
            |> Enum.map_reduce(0, fn {{mal, count}, i}, from ->
              last? = i == last
              n = count || 0

              {%{
                 key: "#{s.number}.#{i}",
                 season: s.number,
                 from: from,
                 count: if(last?, do: nil, else: count),
                 total: if(last?, do: max((s.episodes || 0) - from, n), else: n),
                 mal: mal,
                 label: if(main == 1, do: "Season #{i}", else: "#{name} · Part #{i}"),
                 short: if(main == 1, do: "S#{i}", else: "S#{s.number}P#{i}")
               }, from + n}
            end)

          out

        _ ->
          [
            %{
              key: "#{s.number}",
              season: s.number,
              from: 0,
              count: nil,
              total: s.episodes || 0,
              mal: with([{mal, _}] <- parts, do: mal, else: (_ -> nil)),
              label: name,
              short: "S#{s.number}"
            }
          ]
      end
    end)
  end

  @doc """
  The episode after this one, `{season, episode, tag}` (TMDB's numbers, and the "S2E1" the pages
  call it): the next one that is out in the season, else the first one out of the next season;
  nil at the end (or when TMDB cannot say).
  """
  def next_episode(uuid, title, season, episode)
      when is_integer(season) and is_integer(episode) do
    pick = fn s ->
      with {:ok, eps} <- episodes(title.id, s, uuid), do: Enum.find(eps, & &1.aired?)
    end

    found =
      with {:ok, eps} <- episodes(title.id, season, uuid),
           %{number: n} <- Enum.find(eps, &(&1.number > episode and &1.aired?)) do
        {season, n}
      else
        _ ->
          title.seasons
          |> Enum.filter(&(&1.number > season))
          |> Enum.sort_by(& &1.number)
          |> Enum.find_value(fn s ->
            case pick.(s.number) do
              %{number: n} -> {s.number, n}
              _ -> nil
            end
          end)
      end

    with {s, e} <- found, do: {s, e, episode_tag(uuid, title, s, e)}
  end

  def next_episode(_uuid, _title, _season, _episode), do: nil

  @doc """
  The episode before this one, `{season, episode, tag}`: the last one before it in the season, else
  the last one of the season before (specials, season 0, are not walked into); nil at the start.
  """
  def previous_episode(uuid, title, season, episode)
      when is_integer(season) and is_integer(episode) do
    found =
      with {:ok, eps} <- episodes(title.id, season, uuid),
           %{number: n} <- eps |> Enum.filter(&(&1.number < episode)) |> List.last() do
        {season, n}
      else
        _ ->
          title.seasons
          |> Enum.filter(&(&1.number < season and &1.number > 0))
          |> Enum.sort_by(& &1.number, :desc)
          |> Enum.find_value(fn s ->
            with {:ok, eps} <- episodes(title.id, s.number, uuid),
                 %{number: n} <- List.last(eps) do
              {s.number, n}
            else
              _ -> nil
            end
          end)
      end

    with {s, e} <- found, do: {s, e, episode_tag(uuid, title, s, e)}
  end

  def previous_episode(_uuid, _title, _season, _episode), do: nil

  @doc """
  An episode as the pages call it — "S2E1" — in the numbering of the season picker, so an
  anime whose TMDB season was split reads like the anime list does. Cheap for anything that
  is not split.
  """
  def episode_tag(uuid, title, season, episode) when is_integer(season) and is_integer(episode) do
    with true <- title.anime?,
         [_ | _] = sections <- sections(uuid, title),
         {sec, local} <- locate_section(sections, season, episode) do
      "#{sec.short}E#{local}"
    else
      _ -> "S#{season}E#{episode}"
    end
  end

  def episode_tag(_uuid, _title, _season, _episode), do: nil

  @doc "The section holding a TMDB season's episode, and that episode's number inside it."
  def locate_section(sections, season, tmdb_episode) do
    sec =
      Enum.find(sections, fn x ->
        x.season == season and tmdb_episode > x.from and
          (x.count == nil or tmdb_episode <= x.from + x.count)
      end) || Enum.find(sections, &(&1.season == season))

    if sec, do: {sec, max(tmdb_episode - sec.from, 1)}, else: nil
  end

  @doc """
  Where the big Play button goes and what it says: `%{season, episode, continue?, label}` —
  `season`/`episode` are TMDB's (what the sources page takes), `label` is the section's own
  numbering ("S2.E1").
  """
  def play_info(sections, resume) do
    first = Enum.find(sections, &(&1.season > 0)) || List.first(sections)

    with %{"season" => s, "episode" => e} = r when is_integer(s) and is_integer(e) <- resume,
         tmdb = r["tmdb_episode"] || e,
         {sec, local} <- locate_section(sections, s, tmdb) do
      %{
        season: s,
        episode: tmdb,
        continue?: true,
        verb: "Continue",
        label: "#{sec.short}.E#{local}"
      }
    else
      _ ->
        if first,
          do: %{
            season: first.season,
            episode: first.from + 1,
            continue?: false,
            verb: "Start",
            label: "#{first.short}.E1"
          },
          else: %{season: 1, episode: 1, continue?: false, verb: "Start", label: "S1.E1"}
    end
  end

  @doc """
  Where Continue goes: the sources page asked to start the best source by itself (`?auto=1`), for
  the film, or for the episode Play on the title page would offer (`play_for/4`). `{:ok, path}` or
  `{:error, reason}` when the title cannot be read.
  """
  def continue_path(uuid, "movie", id) do
    with {:ok, _title} <- title("movie", id, uuid), do: {:ok, "/sources/movie/#{id}?auto=1"}
  end

  def continue_path(uuid, "tv", id) do
    with {:ok, title} <- title("tv", id, uuid) do
      linked? = Roki.Laev.connected?(uuid)
      resume = if linked?, do: Roki.Laev.run(uuid, fn -> Laev.Resume.get("tv", id) end)
      sections = sections(uuid, title)

      play =
        if linked?,
          do: play_for(uuid, title, sections, resume),
          else: play_info(sections, resume)

      {:ok, "/sources/tv/#{id}/#{play.season}/#{play.episode}?auto=1"}
    end
  end

  @doc """
  What Play should offer for a series, from what is actually watched rather than only from the
  last thing played: an episode left half-way is "Continue"; otherwise "Next" is the first
  unwatched episode after the last one you finished (the next season's first, when a season is
  done); with nothing watched it is "Start", and with everything watched "Watch again".
  Anything skipped earlier is only offered when nothing lies ahead.
  """
  def play_for(uuid, title, sections, resume) do
    base = play_info(sections, resume)

    if sections == [] do
      base
    else
      counts = section_counts(uuid, title, sections)
      started? = Enum.any?(counts, fn {_key, n} -> n > 0 end)

      cond do
        base.continue? and not episode_done?(uuid, title, base.season, base.episode) ->
          base

        not started? and not base.continue? ->
          base

        true ->
          case next_unseen(uuid, title, sections, counts) do
            {sec, tmdb_ep} ->
              %{
                season: sec.season,
                episode: tmdb_ep,
                continue?: true,
                verb: "Next",
                label: "#{sec.short}.E#{tmdb_ep - sec.from}"
              }

            nil ->
              %{play_info(sections, nil) | verb: "Watch again"}
          end
      end
    end
  end

  @doc """
  Where Study starts a series: the first aired episode after the last one finished (the next
  season's first when a season is done), whatever was last played — an episode only started or a
  stale resume record does not move it. With nothing watched, the first episode.
  `%{season, episode, label}`, `episode` being TMDB's.
  """
  def study_start(uuid, title, sections) do
    counts = section_counts(uuid, title, sections)

    next =
      if Enum.any?(counts, fn {_key, n} -> n > 0 end),
        do: next_unseen(uuid, title, sections, counts)

    case next do
      {sec, tmdb_ep} ->
        %{season: sec.season, episode: tmdb_ep, label: "#{sec.short}.E#{tmdb_ep - sec.from}"}

      nil ->
        Map.take(play_info(sections, nil), [:season, :episode, :label])
    end
  end

  @doc """
  Every episode of a series for the Study dialog, by section: `[{"Season 1", [%{season, number,
  label, name, aired?, watched?}]}]`. `number` is TMDB's, what the player takes.
  """
  def study_episodes(uuid, title, sections) do
    for sec <- sections, sec.season > 0, {:ok, all} <- [episodes(title.id, sec.season, uuid)] do
      eps =
        for e <- all,
            e.number > sec.from and (sec.count == nil or e.number <= sec.from + sec.count),
            do: e

      watched = watched_episodes(uuid, title, sec.season, eps)

      {sec[:label] || sec.short,
       for e <- eps do
         %{
           season: sec.season,
           number: e.number,
           label: "#{sec.short}.E#{e.number - sec.from}",
           name: e[:name],
           aired?: e.aired?,
           watched?: MapSet.member?(watched, e.number)
         }
       end}
    end
  end

  defp episode_done?(uuid, title, season, episode),
    do: MapSet.member?(watched_episodes(uuid, title, season, [%{number: episode}]), episode)

  # The first unwatched, aired episode after the last section with anything watched in it (after
  # its furthest watched episode there); failing that, a gap further back.
  defp next_unseen(uuid, title, sections, counts) do
    real = Enum.filter(sections, &(&1.season > 0))

    last =
      real
      |> Enum.map(&(Map.get(counts, &1.key, 0) > 0))
      |> Enum.reverse()
      |> Enum.find_index(& &1)

    from_idx = if last, do: length(real) - 1 - last, else: 0
    {behind, ahead} = Enum.split(real, from_idx)

    unwatched_in(uuid, title, ahead, counts, true) ||
      unwatched_in(uuid, title, behind, counts, false)
  end

  defp unwatched_in(uuid, title, sections, counts, after_furthest?) do
    sections
    |> Enum.with_index()
    |> Enum.find_value(fn {sec, i} ->
      done? = sec.total > 0 and Map.get(counts, sec.key, 0) >= sec.total

      with false <- done?,
           {:ok, all} <- episodes(title.id, sec.season, uuid) do
        eps =
          for e <- all,
              e.number > sec.from and (sec.count == nil or e.number <= sec.from + sec.count),
              do: e

        watched = watched_episodes(uuid, title, sec.season, eps)

        floor =
          if after_furthest? and i == 0, do: Enum.max(MapSet.to_list(watched) ++ [0]), else: 0

        case Enum.find(
               eps,
               &(&1.aired? and &1.number > floor and not MapSet.member?(watched, &1.number))
             ) do
          nil -> nil
          e -> {sec, e.number}
        end
      else
        _ -> nil
      end
    end)
  end

  @doc "How many episodes of each section are marked watched: `%{key => count}`."
  def section_counts(uuid, title, sections) do
    Roki.Laev.run(uuid, fn ->
      if title.anime? do
        marks = Laev.Position.anime_marks()
        by_season = Map.get(Laev.Position.episode_marks(), {"tv", title.id}, %{})

        # A season with no MyAnimeList entry is marked per episode on TMDB's side.
        Map.new(sections, fn sec ->
          {sec.key,
           if(sec.mal, do: Map.get(marks, sec.mal, 0), else: Map.get(by_season, sec.season, 0))}
        end)
      else
        by_season = Map.get(Laev.Position.episode_marks(), {"tv", title.id}, %{})
        Map.new(sections, &{&1.key, Map.get(by_season, &1.season, 0)})
      end
    end)
  end

  @doc "Which of these episodes the user has watched: a `MapSet` of episode numbers."
  def watched_episodes(uuid, title, season, episodes) do
    Roki.Laev.run(uuid, fn ->
      for e <- episodes,
          Laev.Position.finished?(build_ctx(title, season, e.number)),
          into: MapSet.new(),
          do: e.number
    end)
  end

  # ── small things the page needs ────────────────────────────────────

  @languages %{
    "en" => "English",
    "ja" => "Japanese",
    "fr" => "French",
    "es" => "Spanish",
    "de" => "German",
    "it" => "Italian",
    "pt" => "Portuguese",
    "ru" => "Russian",
    "ko" => "Korean",
    "zh" => "Chinese",
    "ar" => "Arabic",
    "nl" => "Dutch",
    "pl" => "Polish",
    "tr" => "Turkish",
    "sv" => "Swedish",
    "eng" => "English",
    "jpn" => "Japanese",
    "fre" => "French",
    "fra" => "French",
    "spa" => "Spanish",
    "ger" => "German",
    "deu" => "German",
    "ita" => "Italian",
    "por" => "Portuguese",
    "rus" => "Russian",
    "kor" => "Korean",
    "chi" => "Chinese",
    "zho" => "Chinese"
  }

  @doc "A language code (`fr`, `fre`, `jpn`) as a name; unknown codes are shown upper-cased."
  def language(code) when is_binary(code) and code != "",
    do: Map.get(@languages, String.downcase(code), String.upcase(code))

  def language(_), do: "Unknown"

  @doc "The two-letter code for a language code (`fre` → `fr`), for matching the user's setting."
  def short_code(code) when is_binary(code) do
    c = String.downcase(code)

    case c do
      "eng" -> "en"
      "jpn" -> "ja"
      "fre" -> "fr"
      "fra" -> "fr"
      "spa" -> "es"
      "ger" -> "de"
      "deu" -> "de"
      "ita" -> "it"
      "por" -> "pt"
      "rus" -> "ru"
      "kor" -> "ko"
      "chi" -> "zh"
      "zho" -> "zh"
      other -> String.slice(other, 0, 2)
    end
  end

  def short_code(_), do: ""

  @doc "A human reason a source could not be used, from laev's probe errors."
  def why(:known_blocked), do: "taken down"
  def why(:infringing), do: "taken down"
  def why({:rd, 451, _}), do: "taken down"
  def why({:error, reason}), do: why(reason)
  def why(:no_provider), do: "no debrid account connected"
  def why(:no_sources), do: "no releases found"
  def why(:timeout), do: "timed out"
  def why(:needs_reencode), do: "needs re-encoding (not H.264)"
  def why(:another_episode), do: "that release is another episode"
  def why(:no_file_for_episode), do: "that pack has no file for this episode"
  def why({:expired, detail}), do: "your debrid subscription isn't active (#{detail})"
  def why(other) when is_binary(other), do: other
  def why(other), do: "unavailable (#{inspect(other, limit: 3, printable_limit: 60)})"
end
