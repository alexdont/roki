defmodule RokiWeb.ProfileLive do
  @moduledoc """
  `/:username` — a user's page: a banner and a few words of their own, and under them their
  top ten of each kind — films, shows, anime, manga — picked from what they watched, the way
  one shows a shelf. Everything they finished is a page of its own (`/:username/watched`).

  Open to everyone: the site is a handful of people who know each other. Everything is
  `Roki.Profile`'s and read from this server; the owner edits on the page itself — the words
  right where they go when there are none yet, the rest (picture, banner, words) from the
  button on the banner.
  """
  use RokiWeb, :live_view
  use PhoenixKitComments.Embed

  import PhoenixKitWeb.Components.Core.UserInfo, only: [user_avatar: 1]

  alias PhoenixKit.Users.Auth.Scope
  alias Roki.Profile

  @impl true
  def mount(%{"username" => username}, _session, socket) do
    scope = socket.assigns[:phoenix_kit_current_scope]
    viewer = if scope && Scope.authenticated?(scope), do: Scope.user_uuid(scope)
    viewer_user = if viewer, do: Scope.user(scope)
    user = Profile.user(username)

    if user == nil do
      {:ok,
       assign(socket,
         page_title: "Profile",
         user: nil,
         username: username,
         owner?: false,
         visible?: false,
         profile: nil
       )}
    else
      profile = Profile.get(user.uuid)
      owner? = viewer == user.uuid

      socket =
        socket
        |> assign(
          page_title: user.username,
          og: Roki.OpenGraph.for_profile(user.username, profile),
          user: user,
          username: user.username,
          uuid: user.uuid,
          owner?: owner?,
          profile: profile,
          viewer: viewer_user,
          friends_on?: Roki.Social.friends_on?(),
          relation: Roki.Social.relationship(viewer, user.uuid),
          friend_count: Roki.Social.friend_count(user.uuid),
          pending_count: if(owner?, do: Roki.Social.pending_count(user.uuid), else: 0),
          visible?: true,
          editing?: false,
          bio_editing?: false,
          error: nil,
          notice: nil,
          stats: nil,
          watched: nil,
          rating_counts: nil,
          country_counts: nil,
          rating_kind: "all",
          films: nil,
          kinds: nil,
          recent: nil,
          scores: %{},
          favorites: nil,
          shelf: nil,
          shelf_error: nil,
          picking: nil,
          pick_list: nil,
          picks: MapSet.new(),
          pick_shown: 60,
          query: ""
        )
        |> then(fn s ->
          if owner?,
            do:
              allow_upload(s, :banner,
                accept: ~w(.jpg .jpeg .png .webp),
                max_entries: 1,
                max_file_size: 12_000_000,
                auto_upload: true
              ),
            else: s
        end)

      socket = if socket.assigns.visible?, do: kept_numbers(socket), else: socket
      {:ok, if(connected?(socket) and socket.assigns.visible?, do: load(socket), else: socket)}
    end
  end

  # The numbers as they were last worked out (`Roki.ProfileNumbers`): the page opens with them —
  # in its first paint — and `load/1` puts the fresh ones in when they come (ALEX-188).
  defp kept_numbers(socket) do
    kept = Roki.ProfileNumbers.get(socket.assigns.uuid)

    socket
    |> then(fn s ->
      case kept[:counts] do
        %{watched: n, films: f} = c -> assign(s, watched: n, films: f, kinds: c[:kinds])
        _ -> s
      end
    end)
    |> then(fn s ->
      if is_map(kept[:ratings]), do: assign(s, :rating_counts, kept[:ratings]), else: s
    end)
    |> then(fn s ->
      if is_map(kept[:countries]), do: assign(s, :country_counts, kept[:countries]), else: s
    end)
    |> then(fn s -> if is_map(kept[:hours]), do: assign(s, :stats, kept[:hours]), else: s end)
  end

  # Everything here is read from this server — the owner's files, the site's tables, the media
  # library — and nothing is asked of TMDB or MyAnimeList.
  defp load(socket) do
    uuid = socket.assigns.uuid

    socket
    |> start_async(:favorites, fn -> Profile.favorites(uuid) end)
    |> start_async(:watched, fn -> keep(uuid, :counts, Profile.counts(uuid)) end)
    |> start_async(:ratings, fn -> keep(uuid, :ratings, Profile.rating_counts(uuid)) end)
    |> start_async(:countries, fn -> keep(uuid, :countries, Profile.country_counts(uuid)) end)
    |> start_async(:decor, fn -> Roki.Showcase.decor(uuid, uuid) end)
    |> start_async(:recent, fn ->
      scores = Profile.ratings(uuid)
      {scores, Roki.Showcase.recent(uuid, scores)}
    end)
    |> then(fn s ->
      if Roki.Laev.connected?(uuid),
        do:
          start_async(s, :stats, fn ->
            with {:ok, h} <- Profile.hours(uuid), do: {:ok, keep(uuid, :hours, h)}
          end),
        else: s
    end)
  end

  # A number worked out is kept for the next opening; a failure is not.
  defp keep(uuid, piece, value) when is_map(value),
    do: Roki.ProfileNumbers.put(uuid, piece, value)

  defp keep(_uuid, _piece, value), do: value

  # ── events: the profile ─────────────────────────────────────────────

  # The opened view asks what a title is (`Roki.Showcase.details/3`): one title at a time, when
  # it is opened, so the page does not carry the descriptions of everything on it.
  @impl true
  def handle_event("item_details", %{"type" => "manga", "href" => href}, socket),
    do: {:reply, Roki.Showcase.details("manga", href), socket}

  # The poster preview: the title, the owner's side of it and — for someone else signed in — theirs.
  def handle_event("item_details", %{"type" => type, "id" => id} = params, socket)
      when type in ["movie", "tv"] do
    viewer = socket.assigns[:viewer] && socket.assigns.viewer.uuid
    season = with s when is_integer(s) <- params["season"], do: s, else: (_ -> nil)

    case Integer.parse(to_string(id)) do
      {n, ""} ->
        {:reply, Roki.Showcase.peek(socket.assigns.uuid, viewer, type, n, season), socket}

      _ ->
        {:reply, %{}, socket}
    end
  end

  # "Save for later" in the preview, for a signed-in visitor with laev connected: their own list.
  def handle_event("peek_save", %{"type" => type, "id" => id}, socket)
      when type in ["movie", "tv"] do
    with %{uuid: viewer} <- socket.assigns[:viewer],
         true <- viewer != socket.assigns.uuid and Roki.Laev.connected?(viewer),
         {n, ""} <- Integer.parse(to_string(id)),
         {:ok, title} <- Roki.Watch.title(type, n, viewer) do
      Roki.Watch.toggle_saved(viewer, title)
      {:reply, %{saved: Roki.Watch.library(viewer, title).saved?}, socket}
    else
      _ -> {:reply, %{}, socket}
    end
  end

  def handle_event("item_details", _params, socket), do: {:reply, %{}, socket}

  # The owner's shape behind the page.
  def handle_event(
        "shape_set",
        %{"shape" => shape},
        %{assigns: %{owner?: true, uuid: uuid}} = socket
      ) do
    case Profile.set_shape(uuid, shape) do
      {:ok, profile} ->
        {:noreply, socket |> assign(profile: profile) |> push_event("pb:shape", %{shape: shape})}

      _ ->
        {:noreply, socket}
    end
  end

  # A choice of how the page looks (the mesh, the name's effect and ground): saved at once, shown at once.
  # (`choice`, not `value`: LiveView fills `value` from the button's own, empty, value.)
  def handle_event(
        "look_set",
        %{"key" => key, "choice" => value},
        %{assigns: %{owner?: true, uuid: uuid}} = socket
      ) do
    case Profile.set_look(uuid, key, value) do
      {:ok, profile} ->
        {:noreply, socket |> assign(profile: profile) |> push_event("pb:look", profile.look)}

      _ ->
        {:noreply, socket}
    end
  end

  # The watched wall and the poster shape ask for the history a page at a time.
  def handle_event(
        "wall_page",
        %{"offset" => offset, "limit" => limit},
        %{assigns: %{uuid: uuid}} = socket
      )
      when is_integer(offset) and is_integer(limit) do
    # The owner's ratings, for every viewer. The first pages are asked for as the page opens —
    # often before the async read of them is back — so they are read here when not yet loaded.
    scores =
      case socket.assigns[:scores] do
        %{} = loaded when map_size(loaded) > 0 -> loaded
        _ -> Profile.ratings(uuid)
      end

    {:reply, Roki.Showcase.history_page(uuid, scores, offset, limit), socket}
  end

  def handle_event("wall_page", _params, socket), do: {:reply, %{items: [], total: 0}, socket}

  def handle_event("edit", _params, %{assigns: %{owner?: true, uuid: uuid}} = socket) do
    editing? = not socket.assigns.editing?

    socket =
      socket
      |> assign(editing?: editing?, error: nil, arranging?: false)
      |> push_event("pb:arrange", %{on: false})

    # What the floating pieces can be picked from: read when the panel opens, once.
    socket =
      if editing? and socket.assigns[:decor_candidates] == nil,
        do:
          start_async(socket, :decor_candidates, fn ->
            Roki.Showcase.decor_candidates(uuid, uuid)
          end),
        else: socket

    {:noreply, socket}
  end

  # ── the floating logos and pictures, the owner's own ──────────────────────────────────────────
  # "My own" starts from what floats now (the automatic ones, as the page draws them: four logos
  # and three scenes), so switching changes nothing until something is changed.
  def handle_event(
        "decor_mode",
        %{"choice" => "own"},
        %{assigns: %{owner?: true, uuid: uuid}} = socket
      ) do
    shown = socket.assigns[:decor] || []
    logos = for d <- shown, d[:logo], do: %{"type" => d.type, "id" => d.id, "kind" => "logo"}
    scenes = for d <- shown, d[:scene], do: %{"type" => d.type, "id" => d.id, "kind" => "scene"}
    seed = Enum.take(logos, 4) ++ Enum.take(scenes, 3)
    pieces_saved(socket, Profile.set_pieces(uuid, seed))
  end

  def handle_event(
        "decor_mode",
        %{"choice" => "auto"},
        %{assigns: %{owner?: true, uuid: uuid}} = socket
      ),
      do: pieces_saved(socket, Profile.set_pieces(uuid, nil))

  def handle_event(
        "decor_add",
        %{"type" => type, "id" => id, "kind" => kind},
        %{assigns: %{owner?: true, uuid: uuid}} = socket
      ) do
    with {n, ""} <- Integer.parse(to_string(id)),
         list when is_list(list) <- socket.assigns.profile.pieces,
         true <- length(list) < Profile.max_pieces() do
      pieces_saved(
        socket,
        Profile.set_pieces(uuid, list ++ [%{"type" => type, "id" => n, "kind" => kind}])
      )
    else
      _ -> {:noreply, socket}
    end
  end

  def handle_event("decor_remove", %{"i" => i}, %{assigns: %{owner?: true, uuid: uuid}} = socket) do
    with {n, ""} <- Integer.parse(to_string(i)),
         list when is_list(list) <- socket.assigns.profile.pieces do
      pieces_saved(socket, Profile.set_pieces(uuid, List.delete_at(list, n)))
    else
      _ -> {:noreply, socket}
    end
  end

  # Put back to be placed by itself (a piece dragged somewhere it should not be).
  def handle_event("decor_unplace", _params, %{assigns: %{owner?: true, uuid: uuid}} = socket) do
    case socket.assigns.profile.pieces do
      list when is_list(list) ->
        pieces_saved(
          socket,
          Profile.set_pieces(
            uuid,
            Enum.map(list, &Map.merge(&1, %{"band" => nil, "fx" => nil, "fy" => nil}))
          )
        )

      _ ->
        {:noreply, socket}
    end
  end

  # Arranging happens on the page as everyone sees it: the panel closes (it sits above the
  # favourites and would shift every gap), a small bar floats with "Done", which opens it again.
  def handle_event("decor_arrange", _params, %{assigns: %{owner?: true}} = socket) do
    on = not (socket.assigns[:arranging?] || false)

    {:noreply,
     socket
     |> assign(arranging?: on, editing?: not on)
     |> push_event("pb:arrange", %{on: on})}
  end

  # A piece dropped while arranging: where it now sits (its gap and the spot in it). The page has
  # it there already, so nothing is redrawn — only the profile's copy is updated.
  def handle_event(
        "decor_place",
        %{"i" => i, "band" => band, "fx" => fx, "fy" => fy},
        %{assigns: %{owner?: true, uuid: uuid}} = socket
      )
      when is_integer(i) and is_integer(band) and is_number(fx) and is_number(fy) do
    case socket.assigns.profile.pieces do
      list when is_list(list) and i >= 0 and i < length(list) ->
        list = List.update_at(list, i, &Map.merge(&1, %{"band" => band, "fx" => fx, "fy" => fy}))
        {:ok, profile} = Profile.set_pieces(uuid, list)
        {:reply, %{ok: true}, assign(socket, :profile, profile)}

      _ ->
        {:reply, %{ok: false}, socket}
    end
  end

  def handle_event("cancel", _params, socket),
    do: {:noreply, assign(socket, editing?: false, error: nil)}

  # The words, written right where they go — only while there are none; once written, the
  # panel on the banner is where they change.
  def handle_event(
        "bio_edit",
        _params,
        %{assigns: %{owner?: true, profile: %{bio: ""}}} = socket
      ),
      do: {:noreply, assign(socket, bio_editing?: true, error: nil)}

  def handle_event("bio_cancel", _params, socket),
    do: {:noreply, assign(socket, bio_editing?: false)}

  def handle_event("bio_save", %{"bio" => bio}, %{assigns: %{owner?: true, uuid: uuid}} = socket) do
    case Profile.update(uuid, %{"bio" => bio}) do
      {:ok, profile} ->
        {:noreply, assign(socket, profile: profile, bio_editing?: false, error: nil)}

      {:error, why} ->
        {:noreply, assign(socket, :error, why)}
    end
  end

  def handle_event("validate", _params, socket), do: {:noreply, socket}

  def handle_event("rating_kind", %{"kind" => kind}, socket) when kind in ~w(all movie tv mal),
    do: {:noreply, assign(socket, :rating_kind, kind)}

  # Friends: the buttons beside the name. Whatever the answer, the page then shows how the two
  # stand now (a request may have been taken back or answered meanwhile).
  def handle_event(
        "friend_" <> action,
        _params,
        %{assigns: %{viewer: %{uuid: me}, owner?: false, uuid: them}} = socket
      )
      when action in ~w(add cancel accept decline remove) do
    _ =
      case action do
        "add" -> Roki.Social.request(me, them)
        "cancel" -> Roki.Social.cancel(me, them)
        "accept" -> Roki.Social.accept(me, them)
        "decline" -> Roki.Social.decline(me, them)
        "remove" -> Roki.Social.remove(me, them)
      end

    {:noreply,
     assign(socket,
       relation: Roki.Social.relationship(me, them),
       friend_count: Roki.Social.friend_count(them)
     )}
  end

  def handle_event(
        "save",
        %{"profile" => attrs},
        %{assigns: %{owner?: true, uuid: uuid}} = socket
      ) do
    with {:ok, profile} <- Profile.update(uuid, attrs),
         {:ok, profile} <- store_banner(socket, profile) do
      {:noreply,
       socket
       |> assign(profile: profile, visible?: true, editing?: false, error: nil, notice: "Saved.")
       |> then(&if(&1.assigns.favorites == nil, do: load(&1), else: &1))}
    else
      {:error, why} -> {:noreply, assign(socket, :error, why)}
    end
  end

  def handle_event("remove_banner", _params, %{assigns: %{owner?: true, uuid: uuid}} = socket) do
    Profile.clear_banner(uuid)
    {:noreply, assign(socket, :profile, Profile.get(uuid))}
  end

  # ── events: the shelves ─────────────────────────────────────────────

  # Edit a shelf: its titles get a cross in a corner and a grip to drag by, and its empty
  # places open the picker.
  def handle_event("shelf_edit", %{"kind" => kind}, %{assigns: %{owner?: true}} = socket) do
    case Profile.shelf(kind) do
      nil ->
        {:noreply, socket}

      shelf ->
        {:noreply,
         assign(socket,
           shelf: if(socket.assigns.shelf == shelf, do: nil, else: shelf),
           picking: nil,
           shelf_error: nil
         )}
    end
  end

  # Numbers on a shelf, or just ten favourites with none above another.
  def handle_event(
        "shelf_ranked",
        %{"kind" => kind},
        %{assigns: %{owner?: true, uuid: uuid, profile: profile}} = socket
      ) do
    case Profile.shelf(kind) do
      shelf when shelf in [:movie, :tv, :anime, :manga] ->
        {:ok, profile} = Profile.set_ranked(uuid, shelf, not Profile.ranked?(profile, shelf))
        {:noreply, assign(socket, :profile, profile)}

      _ ->
        {:noreply, socket}
    end
  end

  def handle_event("shelf_remove", %{"key" => key}, %{assigns: %{owner?: true}} = socket) do
    with {type, n} <- Profile.parse_key(key),
         {:ok, favorites} <- Profile.remove_favorite(socket.assigns.uuid, {type, n}) do
      {:noreply, assign(socket, favorites: favorites, shelf_error: nil)}
    else
      _ -> {:noreply, socket}
    end
  end

  # A drag ended: the shelf is kept in the order it was left in.
  def handle_event(
        "shelf_reorder",
        %{"ordered_ids" => ids, "kind" => kind} = params,
        %{assigns: %{owner?: true}} = socket
      )
      when is_list(ids) do
    with shelf when shelf in [:movie, :tv, :anime, :manga] <- Profile.shelf(kind) do
      {status, favorites} = Profile.reorder_favorites(socket.assigns.uuid, shelf, ids)

      {:noreply,
       socket
       |> assign(favorites: favorites)
       |> push_event("sortable:flash", %{
         uuid: params["moved_id"],
         status: if(status == :ok, do: "ok", else: "error")
       })}
    else
      _ -> {:noreply, socket}
    end
  end

  # The picker: this shelf's own kind of title from what was watched, best rated first.
  def handle_event(
        "pick_open",
        %{"kind" => kind},
        %{assigns: %{owner?: true, favorites: favs}} = socket
      )
      when is_map(favs) do
    case Profile.shelf(kind) do
      shelf when shelf in [:movie, :tv, :anime, :manga] ->
        uuid = socket.assigns.uuid

        {:noreply,
         socket
         |> assign(
           picking: shelf,
           pick_list: nil,
           picks: on_shelf_keys(favs, shelf),
           pick_shown: 60,
           query: "",
           shelf_error: nil
         )
         |> start_async(:pick_list, fn -> {shelf, Profile.picker(uuid, shelf, favs)} end)}

      _ ->
        {:noreply, socket}
    end
  end

  def handle_event("pick_close", _params, socket),
    do:
      {:noreply,
       assign(socket,
         picking: nil,
         pick_list: nil,
         picks: MapSet.new(),
         query: "",
         shelf_error: nil
       )}

  def handle_event("pick_search", %{"q" => q}, socket),
    do: {:noreply, assign(socket, query: String.trim(q), pick_shown: 60)}

  def handle_event("pick_more", _params, socket),
    do: {:noreply, update(socket, :pick_shown, &(&1 + 60))}

  # Tick or untick one. What is on the shelf starts ticked: unticking it takes it off when the
  # picker is saved, and the place it frees can be ticked for something else. No more than
  # the shelf holds can be ticked at once.
  def handle_event(
        "pick_toggle",
        %{"key" => key},
        %{assigns: %{owner?: true, picking: kind}} = socket
      )
      when kind != nil do
    picks = socket.assigns.picks

    cond do
      MapSet.member?(picks, key) ->
        {:noreply, assign(socket, picks: MapSet.delete(picks, key), shelf_error: nil)}

      MapSet.size(picks) >= Profile.top() ->
        {:noreply,
         assign(
           socket,
           :shelf_error,
           "The shelf holds #{Profile.top()}. Untick one to make room."
         )}

      true ->
        {:noreply, assign(socket, picks: MapSet.put(picks, key), shelf_error: nil)}
    end
  end

  # The best rated that fit, in one press: what is ticked stays, the rest of the places are
  # filled from the top of the list.
  def handle_event(
        "pick_best",
        _params,
        %{assigns: %{owner?: true, picking: kind, pick_list: list, picks: picks}} = socket
      )
      when kind != nil and is_list(list) do
    room = Profile.top() - MapSet.size(picks)

    keys =
      list
      |> Enum.reject(&MapSet.member?(picks, &1.key))
      |> Enum.take(max(room, 0))
      |> Enum.map(& &1.key)

    {:noreply,
     assign(socket, picks: Enum.reduce(keys, picks, &MapSet.put(&2, &1)), shelf_error: nil)}
  end

  # Save the picker: what was unticked comes off the shelf, what was newly ticked goes on, in
  # the order the list shows them, the best rated first.
  def handle_event(
        "pick_add",
        _params,
        %{assigns: %{owner?: true, picking: kind, pick_list: list, picks: picks, uuid: uuid}} =
          socket
      )
      when kind != nil and is_list(list) do
    removals = for i <- list, i.on_shelf, not MapSet.member?(picks, i.key), do: i.key
    adds = for i <- list, not i.on_shelf, MapSet.member?(picks, i.key), do: i.key

    Enum.each(removals, fn key ->
      with {type, n} <- Profile.parse_key(key), do: Profile.remove_favorite(uuid, {type, n})
    end)

    result =
      if adds == [],
        do: {:ok, Profile.favorites(uuid), 0},
        else: Profile.add_favorites(uuid, kind, adds)

    case result do
      {:ok, favorites, _n} ->
        {:noreply,
         assign(socket,
           favorites: favorites,
           picking: nil,
           pick_list: nil,
           picks: MapSet.new(),
           query: "",
           shelf_error: nil
         )}

      {:error, why} ->
        {:noreply, assign(socket, favorites: Profile.favorites(uuid), shelf_error: why)}
    end
  end

  def handle_event(_event, _params, socket), do: {:noreply, socket}

  # The keys ("movie:603", "mal:5114") of what is on a shelf, as the picker names them.
  # Which shelves a page shows. A visitor sees the ones with something on them. Manga also
  # needs a signed-in viewer: the covers that are not in the media library are fetched from the
  # sources by this site, which only does that for someone signed in.

  defp on_shelf_keys(favorites, kind) do
    for i <- (favorites || %{})[kind] || [], into: MapSet.new() do
      {type, id} = Profile.favorite_key(i)
      "#{type}:#{id}"
    end
  end

  defp places_left(favorites, kind), do: Profile.top() - length((favorites || %{})[kind] || [])

  # The picture uploaded with the form, if any, becomes the banner.
  defp store_banner(socket, profile) do
    results =
      consume_uploaded_entries(socket, :banner, fn %{path: path}, _entry ->
        {:ok, Profile.store_banner(socket.assigns.uuid, path)}
      end)

    case results do
      [] -> {:ok, profile}
      [{:ok, updated}] -> {:ok, updated}
      [{:error, why}] -> {:error, why}
    end
  end

  # ── async results ──────────────────────────────────────────────────

  @impl true
  def handle_async(:favorites, {:ok, favorites}, socket) when is_map(favorites),
    do: {:noreply, assign(socket, :favorites, favorites)}

  def handle_async(:favorites, _other, socket), do: {:noreply, assign(socket, :favorites, %{})}

  def handle_async(:watched, {:ok, %{watched: n, films: f} = c}, socket),
    do: {:noreply, assign(socket, watched: n, films: f, kinds: c[:kinds])}

  def handle_async(:recent, {:ok, {scores, recent}}, socket),
    do: {:noreply, assign(socket, scores: scores, recent: recent)}

  def handle_async(:recent, _other, socket), do: {:noreply, assign(socket, :recent, [])}

  def handle_async(:decor, {:ok, list}, socket) when is_list(list),
    do: {:noreply, assign(socket, :decor, list)}

  def handle_async(:decor, _other, socket), do: {:noreply, socket}

  def handle_async(:decor_candidates, {:ok, list}, socket) when is_list(list),
    do: {:noreply, assign(socket, :decor_candidates, list)}

  def handle_async(:decor_candidates, _other, socket),
    do: {:noreply, assign(socket, :decor_candidates, [])}

  def handle_async(:watched, _other, socket), do: {:noreply, socket}

  def handle_async(:ratings, {:ok, counts}, socket) when is_map(counts),
    do: {:noreply, assign(socket, :rating_counts, counts)}

  def handle_async(:ratings, _other, socket), do: {:noreply, assign(socket, :rating_counts, %{})}

  def handle_async(:countries, {:ok, counts}, socket) when is_map(counts),
    do: {:noreply, assign(socket, :country_counts, counts)}

  def handle_async(:countries, _other, socket),
    do: {:noreply, assign(socket, :country_counts, %{})}

  def handle_async(:stats, {:ok, {:ok, s}}, socket), do: {:noreply, assign(socket, :stats, s)}
  def handle_async(:stats, _other, socket), do: {:noreply, socket}

  def handle_async(:pick_list, {:ok, {kind, list}}, %{assigns: %{picking: kind}} = socket),
    do: {:noreply, assign(socket, :pick_list, list)}

  def handle_async(:pick_list, _other, socket), do: {:noreply, socket}

  # ── view ───────────────────────────────────────────────────────────

  @months ~w(January February March April May June July August September October November December)

  defp joined(%{inserted_at: %DateTime{} = at}),
    do: "#{Enum.at(@months, at.month - 1)} #{at.year}"

  defp joined(_), do: nil

  # A shelf is "Favorite Movies" — none above another — until its owner turns the numbers on,
  # and then it is "Top 10 Movies".
  defp shelf_title(profile, kind, label) do
    if Profile.ranked?(profile, kind),
      do: "Top #{Profile.top()} #{label}",
      else: "Favorite #{label}"
  end

  # One of the numbers, with thousands separated; a dash while they are not known.
  defp stat(%{episodes: n}, :episodes), do: thousands(n)
  defp stat(%{hours: n}, :hours) when is_number(n), do: thousands(round(n))
  defp stat(_stats, _), do: "…"

  defp thousands(n) when is_integer(n),
    do:
      n
      |> Integer.to_string()
      |> String.reverse()
      |> String.replace(~r/(\d{3})(?=\d)/, "\\1,")
      |> String.reverse()

  defp thousands(n), do: to_string(n)

  # The picker's titles that match what was typed, still best rated first.
  defp matching(list, ""), do: list

  defp matching(list, query) do
    q = String.downcase(query)
    Enum.filter(list, &String.contains?(String.downcase(&1.title || ""), q))
  end

  @impl true
  def render(assigns) do
    assigns = assign(assigns, banner: assigns.profile && Profile.banner_url(assigns.profile))

    ~H"""
    <Layouts.app
      socket={@socket}
      flash={@flash}
      flush
      bleed
      overlay
      phoenix_kit_current_scope={assigns[:phoenix_kit_current_scope]}
      current_path={"/u/#{@username}/profile"}
    >
      <p :if={@user == nil} class="px-4 pb-24 pt-40 text-center text-base-content/60">
        There is no one called <strong>{@username}</strong> here.
      </p>

      <%!-- The profile as things laid on a colour mesh (the profile lab's design, 2026-12-02): the
            ProfileBoard hook brings it alive — the name in dithered pixels, the favourites mixed and
            drifting, the watched wall month by month, the shape the watched posters make behind the
            page and their flight out of it into the wall. The server draws everything a visitor
            without script needs. --%>
      <div
        :if={@visible?}
        id="board"
        phx-hook="ProfileBoard"
        data-name={@username}
        data-shape={@profile.shape}
        data-signed={to_string(@viewer != nil)}
        data-editing={to_string(@owner? and @editing?)}
        data-mesh={@profile.look["mesh"]}
        data-namefx={@profile.look["namefx"]}
        data-nameground={@profile.look["nameground"]}
        data-decor={Jason.encode!(assigns[:decor] || [])}
        data-avgs={Jason.encode!(kind_avgs(@rating_counts))}
        data-hours={@stats && @stats[:hours]}
        data-episodes={@stats && @stats[:episodes]}
        data-films={@kinds && @kinds[:films]}
        data-favorites={
          Jason.encode!(Roki.Showcase.favorites(shown_favorites(@favorites, @viewer), @scores))
        }
      >
        <canvas id="pb-shape" phx-update="ignore" aria-hidden="true"></canvas>
        <div id="pb-veil" phx-update="ignore" hidden></div>
        <div class="pb-wrap">
          <%!-- The owner's way in, in the corner: out of the row under the bio, where showing it (and
                its label turning to "Done") moved what came after. --%>
          <button :if={@owner?} type="button" phx-click="edit" class="pb-pill pb-dark pb-editbtn">
            <.icon
              name={if @editing?, do: "hero-check-micro", else: "hero-pencil-square-micro"}
              class="h-4 w-4"
            />
            {if @editing?, do: "Done", else: "Edit profile"}
          </button>
          <%!-- What floats between the sections (the hook places each in a free spot). --%>
          <div id="pb-loose" phx-update="ignore" aria-hidden="true"></div>
          <section class="pb-hero">
            <div class="pb-me">
              <div class="pb-face"><.user_avatar user={@user} size="xl" /></div>
              <h1 class="pb-name">{@user.username}</h1>
              <canvas id="pb-namefx" class="pb-namefx pb-card" phx-update="ignore" aria-hidden="true"></canvas>
              <p :if={joined(@user)} class="pb-since">On roki since {joined(@user)}</p>
              <p :if={@profile.bio != ""} class="pb-note pb-bio">{@profile.bio}</p>
              <button
                :if={@profile.bio == "" and @owner? and not @bio_editing?}
                type="button"
                phx-click="bio_edit"
                class="pb-note pb-bio pb-bio-empty"
              >
                Say something about yourself — press here to write it
              </button>
              <form :if={@bio_editing?} id="bio-form" phx-submit="bio_save" class="pb-bioform">
                <input
                  type="text"
                  name="bio"
                  maxlength="600"
                  autofocus
                  autocomplete="off"
                  value={@profile.bio}
                  placeholder="A few words, a favourite quote, what you are into…"
                  phx-key="Escape"
                  phx-keydown="bio_cancel"
                />
                <button type="submit" class="pb-pill pb-dark">Done</button>
              </form>
              <div class="pb-acts">
                <.friend_bar
                  :if={@friends_on?}
                  username={@username}
                  owner?={@owner?}
                  signed_in?={@viewer != nil}
                  relation={@relation}
                  count={@friend_count}
                  pending={@pending_count}
                />
                <.link navigate={"/u/#{@username}/watched"} class="pb-pill">See everything watched →</.link>
                <.link :if={@owner?} navigate={"/u/#{@username}/stats"} class="pb-pill">Stats →</.link>
              </div>
            </div>

            <%!-- The numbers, scattered round the banner (the cards lie on it). --%>
            <div class="pb-cluster">
              <div class="pb-banner">
                <img :if={@banner} src={@banner} alt="" />
              </div>
              <div :if={avg_text(@rating_counts)} class="pb-avg">
                <div><b>{avg_text(@rating_counts)}</b><span class="pb-mono">avg</span></div>
              </div>
              <div class="pb-card pb-hours">
                <div class="pb-mono">hours watched</div>
                <b data-count>{stat(@stats, :hours)}</b>
                <%!-- Always there, blank until the hours come: the card keeps its height (no shift). --%>
                <span>{if @stats && @stats[:hours],
                  do: "#{thousands(round(@stats[:hours] / 24))} days of it",
                  else: raw("&nbsp;")}</span>
              </div>
              <div class="pb-card pb-titles">
                <div class="pb-mono">titles</div>
                <b data-count>{if @watched, do: thousands(@watched), else: "…"}</b>
                <%!-- The bar and its line are there from the first paint, empty until the counts come. --%>
                <div class="pb-mix">
                  <i :if={@kinds} style={"flex:#{@kinds[:films] || 0};background:#ff6a13"}></i>
                  <i :if={@kinds} style={"flex:#{@kinds[:shows] || 0};background:#3b82f6"}></i>
                  <i :if={@kinds} style={"flex:#{@kinds[:anime] || 0};background:#d946ef"}></i>
                </div>
                <p :if={!@kinds}>&nbsp;</p>
                <p :if={@kinds}>
                  <i style="background:#ff6a13"></i>{thousands(@kinds[:films] || 0)} films <i style="background:#3b82f6"></i>{thousands(
                    @kinds[:shows] || 0
                  )} shows <i style="background:#d946ef"></i>{thousands(@kinds[:anime] || 0)} anime
                </p>
              </div>
              <%!-- Its place is kept from the first paint (invisible until the number comes): the
                   row it makes would otherwise push the whole cluster when the stats arrive. --%>
              <div class={["pb-note pb-eps", stat(@stats, :episodes) == "…" && "pb-wait"]}>
                <div class="pb-mono">episodes</div>
                <b data-count>{stat(@stats, :episodes)}</b>
              </div>
            </div>
          </section>

          <p :if={@error != nil and not @editing?} class="pb-msg pb-err">{@error}</p>
          <p :if={@notice} class="pb-msg">{@notice}</p>
          <div :if={@owner? and assigns[:arranging?]} class="pb-arrangebar" role="status">
            <.icon name="hero-arrows-pointing-out-micro" class="h-4 w-4" />
            <span>Drag the logos and pictures where you want them — each is saved as you let go.</span>
            <button type="button" phx-click="decor_arrange" class="pb-pill pb-dark">Done</button>
          </div>
          <.edit_panel
            :if={@owner? and @editing?}
            profile={@profile}
            uploads={@uploads}
            error={@error}
            banner={@banner}
            user={@user}
            decor={assigns[:decor] || []}
            candidates={assigns[:decor_candidates]}
            arranging?={assigns[:arranging?] || false}
          />

          <%!-- Favorites: one panel — the favourites mixed and drifting (the hook), the shelves as
                stacks under it that swap the row. Editing a shelf brings back the editor. --%>
          <div class="pb-head">
            <h2>
              Favorites<small :if={@favorites}>{favorites_count(shown_favorites(@favorites, @viewer))}</small>
            </h2>
            <span class="pb-sp"></span>
            <div :if={@owner? and @favorites != nil} class="pb-editkinds">
              <span class="pb-mono">edit</span>
              <button
                :for={{kind, label} <- Profile.shelves()}
                type="button"
                phx-click="shelf_edit"
                phx-value-kind={kind}
                class={["pb-pill", @shelf == kind && "pb-dark"]}
              >
                {label}
              </button>
            </div>
          </div>
          <div :if={@favorites == nil} class="pb-card pb-favpanel pb-loading" aria-busy="true"></div>
          <div
            :if={
              @favorites != nil and @shelf == nil and
                favorites_count(shown_favorites(@favorites, @viewer)) > 0
            }
            id="pb-fav"
            class="pb-card pb-favpanel"
            phx-update="ignore"
          >
            <div class="pb-strip">
              <div class="pb-track"></div>
            </div>
            <div class="pb-stacks" role="tablist"></div>
          </div>
          <div
            :if={
              @favorites != nil and @shelf == nil and
                favorites_count(shown_favorites(@favorites, @viewer)) == 0
            }
            class="pb-card pb-empty"
          >
            <p>{if @owner?, do: "Nothing on your shelves yet", else: "No favorites picked yet"}</p>
            <button
              :if={@owner?}
              type="button"
              phx-click="shelf_edit"
              phx-value-kind="movie"
              class="pb-pill pb-dark"
            >
              <.icon name="hero-plus-micro" class="h-4 w-4" /> Add favorites
            </button>
          </div>
          <.shelf_editor
            :if={@owner? and @shelf != nil and @favorites != nil}
            kind={@shelf}
            profile={@profile}
            favorites={@favorites}
          />

          <%!-- Ratings and the world, as cards. --%>
          <div class="pb-duo">
            <.board_ratings counts={@rating_counts} kind={@rating_kind} username={@username} />
            <.board_world :if={@country_counts != %{}} counts={@country_counts} username={@username} />
          </div>

          <%!-- Recently watched: the wall, month by month as the page comes to it (the hook asks for
                the history a page at a time); every poster rises out of the shape into its place. --%>
          <div class="pb-head" id="pb-wallhead">
            <h2>Recently watched</h2>
            <span class="pb-sp"></span>
            <span class="pb-mono" id="pb-wallcount" phx-update="ignore"></span>
          </div>
          <section id="pb-wall" class="pb-wall" phx-update="ignore">
            <div id="pb-months"></div>
            <div id="pb-more" class="pb-more"><span class="pb-dots"><i></i><i></i><i></i></span></div>
          </section>
        </div>
      </div>

      <.picker
        :if={@owner? and @picking}
        kind={@picking}
        label={Keyword.get(Profile.shelves(), @picking)}
        list={@pick_list}
        picks={@picks}
        query={@query}
        shown={@pick_shown}
        error={@shelf_error}
        left={places_left(@favorites, @picking)}
      />
      <.world_sheet
        :if={assigns[:country_counts] not in [nil, %{}]}
        counts={@country_counts}
        username={@username}
      />
    </Layouts.app>
    """
  end

  defp avg_text(counts) when is_map(counts) and counts != %{} do
    case Roki.Showcase.ratings(counts)["all"] do
      %{avg_text: t} -> t
      _ -> nil
    end
  end

  defp avg_text(_counts), do: nil

  # For the 7.3 disc that turns over: the average of each kind there is.
  defp kind_avgs(counts) when is_map(counts) and counts != %{} do
    r = Roki.Showcase.ratings(counts)

    for {k, label} <- [{"all", "avg"}, {"movie", "films"}, {"tv", "shows"}, {"mal", "anime"}],
        r[k],
        do: [r[k].avg_text, label]
  end

  defp kind_avgs(_counts), do: []

  # Someone not signed in is not shown the manga shelf: its covers are fetched from the sources by
  # this site, and only for someone signed in.
  defp shown_favorites(favs, nil) when is_map(favs), do: Map.delete(favs, :manga)
  defp shown_favorites(favs, _viewer) when is_map(favs), do: favs
  defp shown_favorites(_favs, _viewer), do: %{}

  defp favorites_count(favs) when is_map(favs),
    do: favs |> Map.values() |> Enum.map(&length/1) |> Enum.sum()

  defp favorites_count(_favs), do: 0

  attr :kind, :atom, required: true
  attr :profile, :map, required: true
  attr :favorites, :map, required: true

  # Editing a shelf: a cross in a corner takes one off, the grip drags it to a new place, the empty
  # places open the picker.
  defp shelf_editor(assigns) do
    ~H"""
    <section class="pb-card pb-editor" data-kind={@kind}>
      <div class="pb-editor-head">
        <h3>{shelf_title(@profile, @kind, Keyword.get(Profile.shelves(), @kind))}</h3>
        <label class="pb-rank">
          <input
            type="checkbox"
            class="toggle toggle-primary toggle-sm"
            checked={Profile.ranked?(@profile, @kind)}
            phx-click="shelf_ranked"
            phx-value-kind={@kind}
          /> Rank them 1 to {Profile.top()}
        </label>
        <button type="button" phx-click="pick_open" phx-value-kind={@kind} class="pb-pill">
          <.icon name="hero-squares-plus-micro" class="h-4 w-4" />
          {if @kind == :manga, do: "Choose from read", else: "Choose from watched"}
        </button>
        <span class="pb-sp"></span>
        <button type="button" phx-click="shelf_edit" phx-value-kind={@kind} class="pb-pill pb-dark">
          <.icon name="hero-check-micro" class="h-4 w-4" /> Done
        </button>
      </div>
      <ul
        id={"shelf-#{@kind}"}
        phx-hook="SortableGrid"
        data-sortable-event="shelf_reorder"
        data-sortable-scope-kind={@kind}
        class="pb-editgrid"
      >
        <li
          :for={i <- @favorites[@kind] || []}
          id={"fav-#{@kind}-#{i.type || "mal"}-#{i.id || i.mal_id}"}
          data-id={"#{i.type || "mal"}:#{i.id || i.mal_id}"}
          class="sortable-item cursor-grab touch-none select-none active:cursor-grabbing"
        >
          <div class="pb-editposter">
            <img :if={i.poster} src={Roki.Images.local(i.poster)} alt={i.title} draggable="false" />
            <span :if={!i.poster} class="pb-notitle">{i.title}</span>
            <span :if={Profile.ranked?(@profile, @kind)} class="pb-rankbadge">#{i.position}</span>
            <button
              type="button"
              phx-click="shelf_remove"
              phx-value-key={"#{i.type || "mal"}:#{i.id || i.mal_id}"}
              class="pb-x"
              aria-label={"Take #{i.title} off the shelf"}
            >
              ×
            </button>
          </div>
        </li>
        <li :for={_ <- 1..places_left(@favorites, @kind)//1}>
          <button type="button" phx-click="pick_open" phx-value-kind={@kind} class="pb-addslot">
            <.icon name="hero-plus" class="h-5 w-5" /><span>Add</span>
          </button>
        </li>
      </ul>
    </section>
    """
  end

  attr :counts, :any, required: true, doc: "nil while counting"
  attr :kind, :string, required: true
  attr :username, :string, required: true

  # The ratings card as the lab drew it: the average in a black disc, how many were rated, the kinds as
  # a switch, ten bars (a half score with the whole one below it) filling the card, each the way to
  # the watch history at that score.
  defp board_ratings(assigns) do
    counts = assigns.counts || %{}
    kinds = if assigns.kind == "all", do: nil, else: [assigns.kind]
    b = assigns.counts && Profile.rating_breakdown(counts, kinds)

    by =
      if b,
        do:
          Enum.reduce(b.bars, %{}, fn {score, n}, acc ->
            Map.update(acc, max(1, trunc(score)), n, &(&1 + n))
          end),
        else: %{}

    max = by |> Map.values() |> Enum.max(fn -> 1 end) |> max(1)

    tabs =
      [{"all", "All"}] ++
        for {k, label} <- [{"movie", "Films"}, {"tv", "Shows"}, {"mal", "Anime"}],
            Map.has_key?(counts, k),
            do: {k, label}

    assigns =
      assign(assigns, b: b, by: by, max: max, tabs: tabs, loading?: is_nil(assigns.counts))

    ~H"""
    <section :if={@loading? or @b} class="pb-card pb-rate" aria-label="Ratings">
      <div class="pb-rate-top">
        <div class="pb-avg-s"><b>{if @b, do: Profile.score_text(@b.average), else: "…"}</b></div>
        <div>
          <div class="pb-mono">ratings</div>
          <div class="pb-rated">{if @b, do: "#{thousands(@b.total)} rated", else: "…"}</div>
        </div>
        <div :if={length(@tabs) > 1} class="pb-seg" role="tablist">
          <button
            :for={{k, label} <- @tabs}
            type="button"
            role="tab"
            phx-click="rating_kind"
            phx-value-kind={k}
            aria-pressed={to_string(@kind == k)}
          >
            {label}
          </button>
        </div>
      </div>
      <div class="pb-bars">
        <%= for s <- 1..10 do %>
          <% n = Map.get(@by, s, 0) %>
          <.link
            :if={n > 0}
            navigate={bar_href(@username, s * 1.0, @kind)}
            title={"Rated #{s}: #{n}"}
            aria-label={"Rated #{s}: #{n} — open them in the watch history"}
          >
            <span>{n}</span>
            <i style={"height:#{max(4, n / @max * 100)}%;background:#{RokiWeb.ScoreColor.color(s * 1.0)}"}></i>
          </.link>
          <span :if={n == 0} class="pb-bar0">
            <span></span><i style={"height:2%;background:#{RokiWeb.ScoreColor.color(s * 1.0)}"}></i>
          </span>
        <% end %>
      </div>
      <div class="pb-bars-x"><span :for={s <- 1..10}>{s}</span></div>
    </section>
    """
  end

  attr :counts, :any, required: true, doc: "%{code => n}; nil while counting"
  attr :username, :string, required: true

  # The world card as the lab drew it: how many countries, the map (a click opens the big sheet), the
  # biggest as pills straight to the history of each.
  defp board_world(assigns) do
    counts = assigns.counts || %{}
    top = counts |> Enum.sort_by(fn {_c, n} -> -n end) |> Enum.take(6)
    assigns = assign(assigns, top: top, total: map_size(counts), loading?: is_nil(assigns.counts))

    ~H"""
    <section class="pb-card pb-world" aria-label="Where it was made">
      <button
        :if={!@loading?}
        type="button"
        phx-click={open_world()}
        class="pb-open"
        aria-label="Open the map"
        title="Open the map"
      >
        ⤢
      </button>
      <div class="pb-mono">around the world</div>
      <div class="pb-rated">{if @loading?, do: "…", else: "#{@total} countries"}</div>
      <button
        type="button"
        phx-click={!@loading? && open_world()}
        disabled={@loading?}
        class="pb-mapbtn"
        aria-label="Open the map: every country, its count, and the titles made there"
      >
        <div
          id={if @loading?, do: "pb-world-loading", else: "pb-world-map"}
          phx-hook="WorldMap"
          phx-update="ignore"
          data-src="/data/world-110m.svg"
          data-counts={Jason.encode!(@counts || %{})}
          class="pb-map"
        >
        </div>
      </button>
      <div :if={!@loading?} class="pb-countries">
        <.link
          :for={{code, n} <- @top}
          navigate={"/u/#{@username}/watched?" <> URI.encode_query(country: code)}
          class="pb-pill"
        >
          {Roki.Countries.name(code) || code} <b>{n}</b>
        </.link>
      </div>
    </section>
    """
  end

  defp open_world,
    do: JS.show(to: "#world-sheet", display: "flex") |> JS.focus(to: "#world-sheet-close")

  attr :counts, :map, required: true
  attr :username, :string, required: true

  # The map opened out: big, a country named with its count under the pointer, a click on one
  # opens their watch history filtered to what was made there (`?country=`), and every country
  # as a list under it, most first — the list is how a phone (no pointer) reaches the small ones.
  defp world_sheet(assigns) do
    rows = Enum.sort_by(assigns.counts, fn {c, n} -> {-n, Roki.Countries.name(c) || c} end)
    max = rows |> List.first() |> elem(1)
    assigns = assign(assigns, rows: rows, max: max)

    ~H"""
    <div
      id="world-sheet"
      class="fixed inset-0 z-[70] hidden items-end justify-center bg-black/60 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="Around the world"
      phx-window-keydown={JS.hide(to: "#world-sheet")}
      phx-key="escape"
    >
      <div
        class="flex max-h-[92svh] w-full flex-col overflow-hidden rounded-t-2xl bg-base-100 shadow-2xl sm:max-w-5xl sm:rounded-2xl"
        phx-click-away={JS.hide(to: "#world-sheet")}
      >
        <div class="flex items-start gap-3 border-b border-base-300 p-4 sm:p-5">
          <div class="min-w-0 flex-1">
            <h2 class="text-lg font-bold leading-tight">Around the world</h2>
            <p class="text-sm text-base-content/60">
              Where what {@username} finished was made — {length(@rows)} countries. Pick one to see those titles.
            </p>
          </div>
          <button
            id="world-sheet-close"
            type="button"
            phx-click={JS.hide(to: "#world-sheet")}
            class="btn btn-ghost btn-sm btn-circle"
            aria-label="Close"
          >
            <.icon name="hero-x-mark" class="h-5 w-5" />
          </button>
        </div>
        <div class="overflow-y-auto">
          <div
            id="world-map-big"
            phx-hook="WorldMap"
            phx-update="ignore"
            data-src="/data/world-110m.svg"
            data-counts={Jason.encode!(@counts)}
            data-href={"/u/#{@username}/watched?country="}
            data-interactive
            class="world-map relative aspect-[960/470] w-full bg-base-200/50 p-2 sm:p-4 [&_svg]:h-full [&_svg]:w-full"
          >
          </div>
          <ul class="grid gap-x-6 gap-y-0.5 p-4 sm:grid-cols-2 sm:p-5 lg:grid-cols-3">
            <li :for={{code, n} <- @rows}>
              <.link
                navigate={"/u/#{@username}/watched?country=#{code}"}
                class="group flex items-center gap-3 rounded-lg px-2 py-1.5 text-sm hover:bg-base-200"
              >
                <span class="min-w-0 flex-1 truncate">{Roki.Countries.name(code) || code}</span>
                <span class="h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-base-300">
                  <span
                    class="block h-full rounded-full bg-primary"
                    style={"width: #{max(4, round(n / @max * 100))}%"}
                  ></span>
                </span>
                <span class="w-10 shrink-0 text-right tabular-nums text-base-content/70">{n}</span>
              </.link>
            </li>
          </ul>
        </div>
      </div>
    </div>
    """
  end

  # The watch history with what got this score: the whole number (the history's filter takes a
  # 7 as 7 to 7.9), of the kind the breakdown's tabs stand at.
  defp bar_href(username, score, kind) do
    query =
      [rating: trunc(score)] ++
        case kind do
          "movie" -> [kind: "movie"]
          "tv" -> [kind: "tv"]
          "mal" -> [kind: "anime"]
          _ -> []
        end

    "/u/#{username}/watched?" <> URI.encode_query(query)
  end

  attr :username, :string, required: true
  attr :owner?, :boolean, required: true
  attr :signed_in?, :boolean, required: true

  attr :relation, :any,
    required: true,
    doc: "how the viewer stands with them; nil for oneself or a visitor"

  attr :count, :integer, required: true
  attr :pending, :integer, required: true

  # Beside the name: how many friends, and what the viewer can do about it — ask, take the request
  # back, answer it, or end the friendship. On their own page, the requests waiting for them.
  defp friend_bar(assigns) do
    ~H"""
    <div class="flex flex-wrap items-center gap-2 sm:pb-1">
      <.link navigate={"/u/#{@username}/friends"} class="btn btn-sm btn-ghost -ml-2 gap-1.5 sm:ml-0">
        <.icon name="hero-users" class="h-4 w-4" />
        {@count} {if @count == 1, do: "friend", else: "friends"}
        <span :if={@owner? and @pending > 0} class="badge badge-primary badge-sm">{@pending} new</span>
      </.link>

      <%= if @signed_in? and not @owner? and @relation != nil and not @relation.blocked_by and not @relation.blocked do %>
        <%= cond do %>
          <% @relation.connected -> %>
            <button
              type="button"
              phx-click="friend_remove"
              data-confirm={"Remove #{@username} from your friends?"}
              class="btn btn-sm btn-outline gap-1.5"
            >
              <.icon name="hero-check" class="h-4 w-4" /> Friends
            </button>
          <% @relation.connection_pending == :sent -> %>
            <button type="button" phx-click="friend_cancel" class="btn btn-sm btn-outline gap-1.5">
              <.icon name="hero-clock" class="h-4 w-4" /> Request sent · cancel
            </button>
          <% @relation.connection_pending == :received -> %>
            <button type="button" phx-click="friend_accept" class="btn btn-sm btn-primary gap-1.5">
              <.icon name="hero-check" class="h-4 w-4" /> Accept
            </button>
            <button type="button" phx-click="friend_decline" class="btn btn-sm btn-ghost">Decline</button>
          <% true -> %>
            <button type="button" phx-click="friend_add" class="btn btn-sm btn-primary gap-1.5">
              <.icon name="hero-user-plus" class="h-4 w-4" /> Add friend
            </button>
        <% end %>
      <% end %>
    </div>
    """
  end

  attr :kind, :atom, required: true
  attr :label, :string, required: true
  attr :list, :any, required: true, doc: "nil while loading"
  attr :picks, :any, required: true
  attr :query, :string, default: ""
  attr :shown, :integer, default: 60
  attr :error, :string, default: nil
  attr :left, :integer, required: true

  # The picker: a view of its own over the page — the user's watched titles of the shelf's kind,
  # best rated first, to tick as many as fit and add in one go.
  defp picker(assigns) do
    matches = if is_list(assigns.list), do: matching(assigns.list, assigns.query), else: []

    on =
      if is_list(assigns.list),
        do: for(c <- assigns.list, c.on_shelf, into: MapSet.new(), do: c.key),
        else: MapSet.new()

    added =
      if is_list(assigns.list),
        do:
          Enum.count(assigns.list, &(not &1.on_shelf and MapSet.member?(assigns.picks, &1.key))),
        else: 0

    removed = Enum.count(on, &(not MapSet.member?(assigns.picks, &1)))

    assigns =
      assign(assigns,
        matches: matches,
        selected: MapSet.size(assigns.picks),
        verb: if(assigns.kind == :manga, do: "read", else: "watched"),
        added: added,
        removed: removed
      )

    ~H"""
    <div
      class="fixed inset-0 z-50 flex items-end justify-center sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label={"Choose your favorite #{String.downcase(@label)}"}
      phx-window-keydown="pick_close"
      phx-key="Escape"
    >
      <div class="absolute inset-0 bg-black/60" phx-click="pick_close"></div>
      <div class="relative flex max-h-[94vh] w-full max-w-6xl flex-col overflow-hidden rounded-t-box bg-base-100 shadow-2xl sm:max-h-[90vh] sm:rounded-box">
        <div class="space-y-3 border-b border-base-300 p-4">
          <div class="flex items-start gap-3">
            <div class="min-w-0 flex-1">
              <h2 class="text-lg font-semibold sm:text-xl">
                Choose your favorite {String.downcase(@label)}
              </h2>
              <p class="text-sm text-base-content/60">
                Your {@verb} {String.downcase(@label)}, best rated first. What is on the shelf is ticked: untick it to take it off, tick others to put them on.
              </p>
            </div>
            <button
              type="button"
              phx-click="pick_close"
              class="btn btn-sm btn-circle btn-ghost"
              aria-label="Close"
            >
              <.icon name="hero-x-mark" class="h-5 w-5" />
            </button>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <form
              id="pick-search"
              phx-change="pick_search"
              phx-submit="pick_search"
              class="min-w-0 flex-1 sm:max-w-xs"
            >
              <input
                type="text"
                name="q"
                value={@query}
                placeholder={"Search your #{String.downcase(@label)}…"}
                autocomplete="off"
                phx-debounce="200"
                class="input input-bordered input-sm w-full"
              />
            </form>
            <button type="button" phx-click="pick_best" class="btn btn-sm">
              <.icon name="hero-star" class="h-4 w-4" /> Fill with my best
            </button>
            <span :if={is_list(@list)} class="text-sm text-base-content/60">{length(@matches)} to choose from</span>
          </div>
        </div>

        <div class="min-h-0 flex-1 overflow-y-auto p-4">
          <ul
            :if={@list == nil}
            class="grid grid-cols-3 gap-3 sm:grid-cols-5 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 2xl:grid-cols-8"
            aria-busy="true"
          >
            <li :for={_ <- 1..16} class="skeleton aspect-[2/3] rounded-box"></li>
          </ul>
          <p :if={@list == []} class="py-10 text-center text-base-content/60">
            Nothing {@verb} of this kind yet. What you finish shows up here.
          </p>
          <p
            :if={is_list(@list) and @list != [] and @matches == []}
            class="py-10 text-center text-base-content/60"
          >
            Nothing {@verb} matches "{@query}".
          </p>

          <ul
            :if={@matches != []}
            class="grid grid-cols-3 gap-3 sm:grid-cols-5 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7 2xl:grid-cols-8"
          >
            <li :for={c <- Enum.take(@matches, @shown)}>
              <button
                type="button"
                phx-click="pick_toggle"
                phx-value-key={c.key}
                aria-pressed={to_string(MapSet.member?(@picks, c.key))}
                class={[
                  "group relative block w-full overflow-hidden rounded-box bg-base-300 text-left shadow transition",
                  "aspect-[2/3] focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary",
                  MapSet.member?(@picks, c.key) && "ring-4 ring-primary",
                  c.on_shelf && !MapSet.member?(@picks, c.key) && "opacity-50 grayscale",
                  !MapSet.member?(@picks, c.key) && "hover:scale-[1.02]"
                ]}
              >
                <img
                  :if={c.poster}
                  src={Roki.Images.local(c.poster)}
                  alt=""
                  loading="lazy"
                  class="h-full w-full object-cover"
                  draggable="false"
                />
                <span class="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 to-transparent px-2 pb-1.5 pt-6 text-xs font-medium leading-tight text-white">
                  <span class="line-clamp-2">{c.title}</span>
                </span>
                <span
                  :if={c.score != nil}
                  class="badge badge-warning badge-sm absolute left-1.5 top-1.5 shadow"
                >★ {Profile.score_text(c.score)}</span>
                <span
                  :if={MapSet.member?(@picks, c.key)}
                  class="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-primary text-primary-content shadow"
                >
                  <.icon name="hero-check-micro" class="h-4 w-4" />
                </span>
                <span
                  :if={c.on_shelf and MapSet.member?(@picks, c.key)}
                  class="absolute bottom-9 left-1.5 rounded-full bg-primary px-2 py-0.5 text-[0.65rem] font-semibold text-primary-content shadow"
                >On shelf</span>
                <span
                  :if={c.on_shelf and !MapSet.member?(@picks, c.key)}
                  class="absolute inset-0 flex items-center justify-center bg-black/50 text-xs font-semibold text-white"
                >Coming off</span>
              </button>
            </li>
          </ul>
          <div :if={length(@matches) > @shown} class="flex justify-center pt-4">
            <button type="button" phx-click="pick_more" class="btn btn-ghost btn-sm">Show {min(
              length(@matches) - @shown,
              60
            )} more</button>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-3 border-t border-base-300 bg-base-100 px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3">
          <p id="pick-count" class="min-w-0 flex-1 text-sm">
            <b>{@selected}</b>
            of {Profile.top()} on the shelf <span :if={@error} class="ml-2 text-error">{@error}</span>
          </p>
          <button type="button" phx-click="pick_close" class="btn btn-ghost">Cancel</button>
          <button
            type="button"
            phx-click="pick_add"
            class="btn btn-primary"
            disabled={@added == 0 and @removed == 0}
          >
            {cond do
              @added > 0 and @removed > 0 -> "Save changes"
              @removed > 0 -> "Take #{@removed} off"
              @added > 0 -> "Add #{@added} to the shelf"
              true -> "Save"
            end}
          </button>
        </div>
      </div>
    </div>
    """
  end

  # After the pieces changed: the profile's copy, and the floating ones drawn again from it.
  defp pieces_saved(%{assigns: %{uuid: uuid}} = socket, {:ok, profile}) do
    {:noreply,
     socket
     |> assign(:profile, profile)
     |> start_async(:decor, fn -> Roki.Showcase.decor(uuid, uuid) end)}
  end

  # The owner's panel: the picture (PhoenixKit's own page changes it), the banner, the words.
  attr :profile, :map, required: true
  attr :uploads, :any, required: true
  attr :error, :string, default: nil
  attr :banner, :string, default: nil
  attr :user, :map, required: true
  attr :decor, :list, default: []
  attr :candidates, :any, default: nil
  attr :arranging?, :boolean, default: false

  defp edit_panel(assigns) do
    ~H"""
    <section class="pb-card pb-editpanel" aria-label="Edit profile">
      <div class="pb-ep-head">
        <h2>Edit profile</h2>
        <span class="pb-sp"></span>
        <button type="button" phx-click="cancel" class="pb-pill pb-dark">
          <.icon name="hero-check-micro" class="h-4 w-4" /> Done
        </button>
      </div>

      <%!-- Saved as they are picked: how the page looks. --%>
      <div class="pb-ep-grid">
        <div class="pb-ep-sec">
          <div class="pb-mono">Page background</div>
          <div class="pb-ep-row">
            <button
              :for={m <- Profile.look_options()["mesh"]}
              type="button"
              phx-click="look_set"
              phx-value-key="mesh"
              phx-value-choice={m}
              class={"pb-swatch pb-mesh-#{m}"}
              aria-pressed={to_string(@profile.look["mesh"] == m)}
            >
              <span></span>{String.capitalize(m)}
            </button>
          </div>
        </div>

        <div class="pb-ep-sec">
          <div class="pb-mono">Your name</div>
          <div class="pb-ep-row">
            <button
              :for={
                {v, label} <- [
                  {"dither", "Pixels"},
                  {"none", "Plain"},
                  {"smear", "Colour smear"},
                  {"dots", "Dot matrix"},
                  {"halftone", "Halftone"},
                  {"stripes", "Stripes"},
                  {"ascii", "ASCII"},
                  {"glitch", "Glitch"},
                  {"morse", "Morse"}
                ]
              }
              type="button"
              phx-click="look_set"
              phx-value-key="namefx"
              phx-value-choice={v}
              class="pb-chip"
              aria-pressed={to_string(@profile.look["namefx"] == v)}
            >
              {label}
            </button>
          </div>
          <div :if={@profile.look["namefx"] != "none"} class="pb-ep-row pb-ep-sub">
            <span class="pb-ep-label">Behind it</span>
            <button
              :for={
                {v, label} <- [{"glass", "Glass"}, {"own", "Its own colour"}, {"page", "Nothing"}]
              }
              type="button"
              phx-click="look_set"
              phx-value-key="nameground"
              phx-value-choice={v}
              class="pb-chip"
              aria-pressed={to_string(@profile.look["nameground"] == v)}
            >
              {label}
            </button>
          </div>
        </div>

        <div class="pb-ep-sec">
          <div class="pb-mono">Background shape</div>
          <div class="pb-ep-row">
            <button
              :for={
                {v, label} <- [
                  {"sphere", "● Sphere"},
                  {"heart", "♥ Heart"},
                  {"ring", "◯ Ring"},
                  {"star", "★ Star"},
                  {"smiley", "☺ Smiley"},
                  {"cycle", "✦ Mix"},
                  {"off", "Off"}
                ]
              }
              type="button"
              phx-click="shape_set"
              phx-value-shape={v}
              class="pb-chip"
              aria-pressed={to_string(@profile.shape == v)}
            >
              {label}
            </button>
          </div>
          <small>Made of what you watched, behind your profile.</small>
        </div>

        <div class="pb-ep-sec">
          <div class="pb-mono">Profile picture</div>
          <div class="pb-ep-row pb-ep-pic">
            <.user_avatar user={@user} size="lg" />
            <div>
              <p>Changed on your account page, with your name and password.</p>
              <a href={PhoenixKit.Utils.Routes.user_settings_path()} class="pb-pill">Change picture →</a>
            </div>
          </div>
        </div>
      </div>

      <%!-- Saved with the button: the words and the banner. --%>
      <%!-- The floating logos and pictures: automatic, or the owner's own — which, and where. --%>
      <div class="pb-ep-sec pb-ep-decor">
        <div class="pb-mono">Floating logos &amp; pictures</div>
        <div class="pb-ep-row">
          <button
            :for={{v, label} <- [{"auto", "Automatic"}, {"own", "My own"}]}
            type="button"
            phx-click="decor_mode"
            phx-value-choice={v}
            class="pb-chip"
            aria-pressed={to_string(v == "own" == is_list(@profile.pieces))}
          >
            {label}
          </button>
          <span :if={!is_list(@profile.pieces)} class="pb-ep-label">
            Picked from your favourites and what you watched lately, placed in free spots.
          </span>
        </div>

        <div :if={is_list(@profile.pieces)} class="pb-ep-pieces">
          <div class="pb-ep-row">
            <div :for={d <- Enum.filter(@decor, &is_integer(&1[:i]))} class="pb-ep-piece">
              <img src={d.logo || d.scene} alt="" class={if(d.logo, do: "is-logo", else: "is-scene")} />
              <span>{d.title}<small>{if d.logo, do: "Logo", else: "Picture"}</small></span>
              <button
                type="button"
                phx-click="decor_remove"
                phx-value-i={d.i}
                aria-label={"Remove #{d.title}"}
              >×</button>
            </div>
            <span :if={Enum.count(@decor, &is_integer(&1[:i])) == 0} class="pb-ep-label">
              Nothing floats yet — add some below.
            </span>
          </div>
          <div class="pb-ep-row">
            <button
              type="button"
              phx-click="decor_arrange"
              class="pb-pill"
            >
              <.icon name="hero-arrows-pointing-out-micro" class="h-4 w-4" /> Arrange on the page
            </button>
            <button type="button" phx-click="decor_unplace" class="pb-pill">Place them by themselves</button>
          </div>

          <details class="pb-ep-add" open={length(@profile.pieces) < 3}>
            <summary>
              Add one ({length(@profile.pieces)}/{Profile.max_pieces()})
            </summary>
            <p :if={@candidates == nil} class="pb-ep-label">Finding your titles…</p>
            <div :if={is_list(@candidates)} class="pb-ep-cands">
              <div :for={c <- @candidates} class="pb-ep-cand">
                <div class="pb-ep-candpic">
                  <img :if={c.scene} src={c.scene} alt="" />
                  <img :if={c.logo} src={c.logo} alt="" class="pb-ep-candlogo" />
                </div>
                <span>{c.title}</span>
                <div class="pb-ep-row">
                  <button
                    :if={c.logo}
                    type="button"
                    phx-click="decor_add"
                    phx-value-type={c.type}
                    phx-value-id={c.id}
                    phx-value-kind="logo"
                    class="pb-chip"
                    disabled={
                      length(@profile.pieces) >= Profile.max_pieces() or
                        Enum.any?(
                          @profile.pieces,
                          &(&1["type"] == c.type and &1["id"] == c.id and &1["kind"] == "logo")
                        )
                    }
                  >
                    + Logo
                  </button>
                  <button
                    :if={c.scene}
                    type="button"
                    phx-click="decor_add"
                    phx-value-type={c.type}
                    phx-value-id={c.id}
                    phx-value-kind="scene"
                    class="pb-chip"
                    disabled={
                      length(@profile.pieces) >= Profile.max_pieces() or
                        Enum.any?(
                          @profile.pieces,
                          &(&1["type"] == c.type and &1["id"] == c.id and &1["kind"] == "scene")
                        )
                    }
                  >
                    + Picture
                  </button>
                </div>
              </div>
            </div>
          </details>
        </div>
      </div>

      <form id="profile-form" phx-submit="save" phx-change="validate" class="pb-ep-form">
        <label class="pb-ep-sec">
          <span class="pb-mono">About you</span>
          <textarea
            name="profile[bio]"
            rows="3"
            maxlength="600"
            placeholder="A few words, a favourite quote, what you are into…"
          >{@profile.bio}</textarea>
        </label>

        <div class="pb-ep-sec">
          <div class="pb-mono">Banner</div>
          <div class="pb-ep-banner">
            <div class="pb-ep-bannerpic">
              <img :if={@banner} src={@banner} alt="" />
              <span :if={!@banner}>No banner yet</span>
            </div>
            <div class="pb-ep-bannerctl">
              <label class="pb-pill">
                <.icon name="hero-photo-micro" class="h-4 w-4" />
                {if @banner, do: "Replace", else: "Choose a picture"}
                <.live_file_input upload={@uploads.banner} class="pb-hidden-file" />
              </label>
              <button
                :if={@banner}
                type="button"
                phx-click="remove_banner"
                class="pb-pill pb-ep-remove"
              >
                Remove
              </button>
              <small>A wide picture; resized to 1800 px across, up to 12 MB.</small>
            </div>
          </div>
          <div :for={entry <- @uploads.banner.entries} class="pb-ep-upload">
            <span>{entry.client_name}</span>
            <progress value={entry.progress} max="100"></progress>
            <p :for={err <- upload_errors(@uploads.banner, entry)} class="pb-err">
              {upload_error(err)}
            </p>
          </div>
          <p :for={err <- upload_errors(@uploads.banner)} class="pb-err">{upload_error(err)}</p>
        </div>

        <p :if={@error} class="pb-err">{@error}</p>
        <div class="pb-ep-actions">
          <button type="submit" class="pb-pill pb-dark">Save words and banner</button>
        </div>
      </form>
    </section>
    """
  end

  defp upload_error(:too_large), do: "That file is too large (12 MB at most)."
  defp upload_error(:not_accepted), do: "A JPEG, PNG or WebP picture, please."
  defp upload_error(:too_many_files), do: "One picture at a time."
  defp upload_error(other), do: "Upload failed: #{inspect(other)}"
end
