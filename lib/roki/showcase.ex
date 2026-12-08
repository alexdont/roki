defmodule Roki.Showcase do
  @moduledoc """
  What the profile's showcase draws beyond the favourites themselves (worked out in
  `/lab/profile3d.html`): the recently watched row, the scores this person gave, and — one title at
  a time, when it is opened full screen — what it is: tagline, description, genres, length, who
  made it and who is in it.

  Read from the site's own copies (`Roki.Profile`, `Roki.Titles`, the manga library); only the
  credits of an opened film or show may ask TMDB, once a day per title (`Roki.Credits`).
  """

  alias Roki.Profile

  @doc """
  The last `n` films and shows finished, newest first, each as the showcase draws an item:
  `%{type, id, title, poster, year, at, score}` (`score` from `scores`, nil when unrated).
  """
  def recent(uuid, scores, n \\ 24) when is_binary(uuid) do
    uuid
    |> Profile.history()
    |> Enum.filter(&(&1.type in ["movie", "tv"] and is_integer(&1.id) and is_binary(&1.poster)))
    |> Enum.take(n)
    |> Enum.map(fn i ->
      %{
        type: i.type,
        id: i.id,
        title: i.title,
        # The site's own copy (same origin): a 3D case's picture is a WebGL texture, which a
        # cross-origin picture can fail to become on a phone (grey cases).
        poster: Roki.Images.local(i.poster),
        year: i[:year],
        at: i.at,
        score: Map.get(scores, {i.type, i.id})
      }
    end)
  end

  @doc false
  # On the profile: something of it was finished. Finished or caught up; a film only when finished
  # (a film in progress is one begun); a show or an anime in progress or on hold when an episode of
  # it was finished — a listing made from the episode log (`range`), a season of its own, or a
  # count like "4/10 episodes" / "1/3 seasons" above zero.
  def finished_something?(%{status: s}) when s in ["finished", "up_to_date"], do: true
  def finished_something?(%{type: "movie"}), do: false
  def finished_something?(%{range: r}) when is_binary(r), do: true
  def finished_something?(%{season_no: n}) when is_integer(n), do: true

  def finished_something?(%{note: note}) when is_binary(note) do
    case Regex.run(~r/^(\d+)\s*\//, note) do
      [_, n] -> String.to_integer(n) > 0
      _ -> false
    end
  end

  def finished_something?(_), do: false

  @doc """
  A page of what this person watched, newest first, for the profile's wall and its poster shape:
  `%{items: [%{type, id, title, poster, thumb, at, score, href}], total}` — `poster` the site's copy
  for the wall, `thumb` a 92px copy for the shape.
  """
  def history_page(uuid, scores, offset, limit) when is_binary(uuid) do
    # The watch history page's list, in its order (a show listed again on the day of each season
    # dated, by month of watching), but only what was *finished*: a film watched to the end, a show
    # or an anime with at least one episode finished — never a film or an episode only begun (30
    # seconds of a film put it on the profile). The history page keeps those, with the time
    # watched. Only what has a poster to show.
    all =
      uuid
      |> Profile.history_all()
      |> then(fn items ->
        notes = Profile.season_notes(uuid)

        items
        |> Profile.by_season(notes, scores != nil)
        |> Profile.by_month(Roki.EpisodeLog.by_show(uuid), notes)
      end)
      |> Enum.filter(&(is_binary(&1.poster) and finished_something?(&1)))

    shows = Profile.show_scores(all, scores || %{})

    items =
      all
      |> Enum.drop(max(offset, 0))
      |> Enum.take(min(max(limit, 1), 400))
      |> Enum.map(fn i ->
        %{
          type: i.type,
          id: i.id,
          title: i.title,
          poster: Roki.Images.local(i.poster),
          thumb: Roki.Images.local(Regex.replace(~r"/w\d+/", i.poster, "/w92/")),
          at: i.at,
          # A season listed on its own day carries its number (the wall marks it "S3", so three
          # posters of one show read as seasons, not duplicates). The score as the watch history
          # page shows it: a season's own, an anime's MyAnimeList entry's (GTO), else the title's.
          season: i[:season_no],
          # How much of it: a listing for one dated season is that season, watched; the show's own
          # listing says where it stands ("2/10 episodes", "1/3 seasons", on hold) — the wall marks
          # what was only partly seen, so one episode does not read as the whole series.
          # The episodes of the month this listing stands for ("S1 E1–3", "E7–10 ✓").
          range: i[:range],
          # A rewatch listing: the how-many-th watch (history only).
          rewatch: i[:rewatch],
          status: if(is_nil(i[:season_no]), do: i[:status]),
          note: if(is_nil(i[:season_no]), do: i[:note]),
          score: Profile.score_of(scores || %{}, i),
          # An anime season never rated itself: the show's rating, drawn like its own.
          show_score:
            Profile.inherited_score(shows, Map.put(i, :score, Profile.score_of(scores || %{}, i))),
          scene:
            i[:backdrop] && Roki.Images.local(Regex.replace(~r"/w\d+/", i[:backdrop], "/w500/")),
          href: href(i)
        }
      end)

    %{items: items, total: length(all)}
  end

  defp href(%{type: type, id: id} = i) when type in ["movie", "tv", "anime"] and is_integer(id) do
    type = if type == "movie", do: "movie", else: "tv"

    if is_integer(i[:season_no] || i[:season]),
      do: "/title/#{type}/#{id}?s=#{i[:season_no] || i[:season]}",
      else: "/title/#{type}/#{id}"
  end

  defp href(_), do: nil

  @doc """
  What floats between the profile's sections: this person's own titles — favourites first (what they
  chose to show), then what they watched lately — each with its logo (TMDB's, cached a day) and a
  scene from it, the site's own copies. Films and shows only; up to `n`.
  """
  def decor(uuid, viewer \\ nil, n \\ 10) when is_binary(uuid) do
    case Profile.get(uuid).pieces do
      pieces when is_list(pieces) -> own_decor(pieces, viewer)
      _ -> auto_decor(uuid, viewer, n)
    end
  end

  @doc """
  The titles an owner can pick floating pieces from: their favourites, then what they watched
  lately, each with whichever of a logo and a scene it has. Up to `n`.
  """
  def decor_candidates(uuid, viewer \\ nil, n \\ 30), do: auto_decor(uuid, viewer, n)

  defp auto_decor(uuid, viewer, n) do
    favs =
      uuid
      |> Profile.favorites()
      |> Map.values()
      |> Enum.flat_map(&Enum.take(&1, 4))
      |> Enum.filter(&(&1[:type] in ["movie", "tv"] and is_integer(&1[:id])))
      |> Enum.map(&{&1.type, &1.id})

    recent =
      uuid
      |> Profile.history()
      |> Enum.take(24)
      |> Enum.filter(&(&1.type in ["movie", "tv"] and is_integer(&1.id)))
      |> Enum.map(&{&1.type, &1.id})

    (favs ++ recent)
    |> Enum.uniq()
    |> Enum.take(n * 2)
    |> pieces_for(viewer)
    |> Enum.flat_map(fn
      %{logo: l, scene: sc} = d when is_binary(l) or is_binary(sc) -> [d]
      _ -> []
    end)
    |> Enum.take(n)
  end

  # The owner's own: each piece as chosen (its logo or its scene), with where it was put and its
  # place in the list (`i`, what the editor's events name it by). A piece whose picture is gone
  # is left out.
  defp own_decor(pieces, viewer) do
    found =
      pieces
      |> Enum.map(&{&1["type"], &1["id"]})
      |> Enum.uniq()
      |> pieces_for(viewer)
      |> Map.new(&{{&1.type, &1.id}, &1})

    pieces
    |> Enum.with_index()
    |> Enum.flat_map(fn {p, i} ->
      with %{} = d <- found[{p["type"], p["id"]}],
           pic when is_binary(pic) <- if(p["kind"] == "logo", do: d.logo, else: d.scene) do
        [
          Map.merge(d, %{
            logo: if(p["kind"] == "logo", do: pic),
            scene: if(p["kind"] == "scene", do: pic),
            kind: p["kind"],
            i: i,
            band: p["band"],
            fx: p["fx"],
            fy: p["fy"]
          })
        ]
      else
        _ -> []
      end
    end)
  end

  defp pieces_for(keys, viewer) do
    keys
    |> Task.async_stream(
      fn {type, id} ->
        stored =
          case Roki.Titles.get(type, id) do
            {:ok, t, _} -> t
            _ -> %{}
          end

        logo = Roki.TitleLogo.for_title(type, id, viewer)

        %{
          type: type,
          id: id,
          title: stored[:title],
          logo: logo && Roki.Images.local(logo),
          scene:
            stored[:backdrop] &&
              Roki.Images.local(Regex.replace(~r"/w\d+/", stored[:backdrop], "/w500/")),
          href: "/title/#{type}/#{id}"
        }
      end,
      max_concurrency: 6,
      timeout: 15_000,
      on_timeout: :kill_task
    )
    |> Enum.flat_map(fn
      {:ok, %{} = d} -> [d]
      _ -> []
    end)
  end

  @doc "The favourites as the showcase draws them: each with its score and the link to its page."
  def favorites(favs, scores) when is_map(favs) do
    Map.new(favs, fn {kind, list} ->
      {kind,
       Enum.map(list, fn i ->
         %{
           type: i.type || "manga",
           id: i.id || i[:mal_id],
           title: i.title,
           poster: Roki.Images.local(i[:poster]),
           position: i[:position],
           score: Map.get(scores, {i.type, i.id}),
           href: RokiWeb.PosterComponents.href(i)
         }
       end)}
    end)
  end

  @doc """
  What a title is, for the opened view: `%{overview, tagline, genres, minutes, vote, year, status,
  seasons, episodes, networks, studios, countries, directors, cast, authors, backdrop, logo}` — any of them nil or
  empty when not known. A manga is read from the manga library (`source`/`slug` from its link).
  """
  def details(type, id, viewer \\ nil)

  def details(type, id, viewer) when type in ["movie", "tv"] and is_integer(id) do
    case Roki.Titles.get(type, id) do
      {:ok, t, _} ->
        credits = Roki.Credits.for_title(type, id, viewer)
        seasons = t[:seasons]

        %{
          overview: t[:overview],
          tagline: t[:tagline],
          genres: names(t[:genres]),
          minutes: t[:minutes],
          vote: t[:vote],
          year: t[:year],
          status: t[:status],
          seasons: is_list(seasons) && Enum.count(seasons, &((&1[:number] || 0) > 0)),
          episodes: t[:episodes_total],
          networks: Enum.take(names(t[:networks]), 2),
          studios: Enum.take(names(t[:studios]), 2),
          countries: Enum.take(names(t[:countries]), 2),
          directors: Enum.take(names(credits[:directors]), 2),
          cast: Enum.take(names(credits[:cast]), 5),
          # For the 3D disc (a scene from it, darkened, its logo on it): the site's own copies.
          backdrop: Roki.Images.local(t[:backdrop]),
          logo: Roki.Images.local(Roki.TitleLogo.for_title(type, id, viewer))
        }

      _ ->
        %{}
    end
  end

  def details("manga", href, _viewer) when is_binary(href) do
    with [_, source, slug] <- Regex.run(~r{^/manga/([^/]+)/(.+)$}, href),
         %{} = md <- Roki.Manga.Library.get_manga_metadata(source, URI.decode(slug)),
         m <- Roki.Manga.Library.metadata_to_manga_map(md) do
      %{
        overview: m[:synopsis],
        genres: Enum.take(names(m[:genres]), 5),
        status: m[:status],
        year: m[:year],
        authors: names(List.wrap(m[:written_by]) ++ List.wrap(m[:illustrated_by]))
      }
    else
      _ -> %{}
    end
  end

  def details(_type, _id, _viewer), do: %{}

  # Names from TMDB's lists (strings, or maps with a name).
  @doc """
  What the profile's poster preview shows about one title: its `details/3`, the profile owner's
  side of it (`owner:` — rating, the season, the day, status, hours, favourite) and, for someone
  else signed in, their own (`you:` — rating, watched, saved, friends who saw it).
  """
  def peek(owner, viewer, type, id, season \\ nil)
      when type in ["movie", "tv"] and is_integer(id) do
    details(type, id, viewer || owner)
    |> Map.put(:owner, side(owner, type, id, season, true))
    |> Map.put(:you, if(viewer && viewer != owner, do: you(viewer, type, id)))
  end

  defp side(uuid, type, id, season, owner?) do
    rows = Profile.watched_rows(uuid, type, id)
    row = List.first(rows) || %{}
    seasons = if type == "tv", do: Profile.season_ratings(uuid, id), else: %{}
    s_date = if is_integer(season), do: Profile.season_dates(uuid)[{"tv", id, season}]

    item = %{
      type: type,
      id: id,
      mal_id: Enum.find_value(rows, & &1.mal_id),
      season_no: season,
      season_score: season && seasons[season]
    }

    %{
      score: Profile.score_of(Profile.ratings(uuid), item),
      season: season,
      at: s_date || if(row[:dated?], do: row[:at]),
      status: row[:status],
      note: if(is_nil(season), do: row[:note]),
      hours:
        if owner? do
          case Roki.Stats.title_seconds(uuid, type, id) do
            s when is_integer(s) and s > 0 -> Float.round(s / 3600, 1)
            _ -> nil
          end
        end,
      favorite: owner? and favorite?(uuid, type, id)
    }
  end

  defp favorite?(uuid, type, id) do
    uuid
    |> Profile.favorites()
    |> Map.get(String.to_existing_atom(type), [])
    |> Enum.any?(&(&1[:id] == id))
  rescue
    _ -> false
  end

  defp you(viewer, type, id) do
    mine = side(viewer, type, id, nil, false)

    saved =
      Roki.Laev.connected?(viewer) and
        Roki.Laev.run(viewer, fn -> Laev.Watchlist.has?(type, id) end) == true

    friends =
      Roki.Friends.on_title(viewer, type, id)
      |> Enum.take(3)
      |> Enum.map(&Roki.Friends.describe/1)

    %{
      score: mine.score,
      status: mine.status,
      saved: saved,
      linked: Roki.Laev.connected?(viewer),
      friends: friends
    }
  rescue
    _ -> nil
  end

  defp names(list) when is_list(list) do
    for x <- list, n = if(is_map(x), do: x[:name] || x["name"], else: x), is_binary(n), do: n
  end

  defp names(_), do: []

  @doc """
  The ratings as the 3D piles draw them: per kind (`"all"`, `"movie"`, `"tv"`, `"mal"`), the
  average and the bars with their colours.
  """
  def ratings(counts) when is_map(counts) do
    for {k, kinds} <- [{"all", nil}, {"movie", ["movie"]}, {"tv", ["tv"]}, {"mal", ["mal"]}],
        k == "all" or Map.has_key?(counts, k),
        b = Profile.rating_breakdown(counts, kinds),
        b != nil,
        into: %{} do
      {k,
       %{
         avg_text: Profile.score_text(b.average),
         total: b.total,
         bars:
           for(
             {s, n} <- b.bars,
             do: %{score: s, n: n, color: RokiWeb.ScoreColor.color(s)}
           )
       }}
    end
  end

  def ratings(_), do: %{}
end
