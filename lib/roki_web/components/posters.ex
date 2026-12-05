defmodule RokiWeb.PosterComponents do
  @moduledoc "The poster card shared by every page that lists titles."
  use Phoenix.Component

  use Phoenix.VerifiedRoutes,
    endpoint: RokiWeb.Endpoint,
    router: RokiWeb.Router,
    statics: RokiWeb.static_paths()

  attr :item, :map,
    required: true,
    doc: "a title: %{title, poster, type, year?, note?, season?, episode?, vote?, seen?}"

  attr :seen, :boolean, default: nil, doc: "watched? Falls back to the item's own :seen"

  attr :cached_titles, :any,
    default: nil,
    doc:
      "accepted for callers that still pass it; a poster no longer marks cached titles (the play button does)"

  attr :upcoming, :any,
    default: nil,
    doc: "map of {type, id} => release date for titles that are not out yet: a red mark"

  attr :friends_seen, :any,
    default: nil,
    doc:
      "map of {type, id} => how many of the viewer's friends have seen it (`Roki.Friends.seen/1`): a small count"

  attr :compact, :boolean,
    default: false,
    doc: "no caption under the poster: progress sits on the poster, the rest on hover"

  attr :rating_corner, :atom,
    default: :bottom_right,
    values: [:bottom_right, :top_left],
    doc:
      "where a compact poster's score sits; the top left gives way to a watched tick or progress"

  attr :title?, :boolean,
    default: true,
    doc: "false: no title line under the poster (it stays as the hover text)"

  attr :mark?, :boolean,
    default: true,
    doc: "false: no eye in the corner of a watched poster (it is greyed out, which says it)"

  def poster(assigns) do
    assigns =
      assign(
        assigns,
        :watched?,
        assigns.seen || (assigns.seen == nil && assigns.item[:seen] == true)
      )

    assigns =
      assign(assigns,
        href: href(assigns.item),
        prog: progress_of(assigns.item),
        due:
          if(is_map(assigns.upcoming),
            do: assigns.upcoming[{assigns.item[:type], assigns.item[:id]}]
          ),
        cached?:
          match?(%MapSet{}, assigns.cached_titles) and
            MapSet.member?(assigns.cached_titles, {assigns.item[:type], assigns.item[:id]}),
        friends:
          is_map(assigns.friends_seen) &&
            Roki.Friends.chip(assigns.friends_seen[{assigns.item[:type], assigns.item[:id]}])
      )

    # The score in the top left corner, when asked for and nothing else holds it.
    assigns =
      assign(
        assigns,
        :score_tl?,
        assigns.compact and assigns.rating_corner == :top_left and
          (not assigns.watched? or not assigns.mark?) and
          not is_binary(assigns.item[:partial]) and rating(assigns.item) != nil
      )

    ~H"""
    <.card href={@href} class={["poster-card group block space-y-1", @watched? && "opacity-50"]}>
      <div
        class="relative aspect-[2/3] overflow-hidden rounded-box bg-base-300 shadow"
        data-peek={peek_key(@item)}
        data-peek-title={@item.title}
        data-peek-progress={@prog && progress_text(@prog, @item)}
        data-peek-resume={@item[:resume_at] && resume_title(@item)}
        data-peek-due={@due && "Not out yet: #{due_text(@due)}"}
        data-peek-friends={@friends && "Seen by #{@friends} of your friends"}
      >
        <img
          :if={@item.poster}
          src={Roki.Images.local(@item.poster)}
          srcset={Roki.Images.srcset(@item.poster)}
          sizes={Roki.Images.poster_sizes()}
          alt={@item.title}
          title={if !@title?, do: @item.title}
          loading="lazy"
          decoding="async"
          class={[
            "h-full w-full object-cover transition group-hover:scale-105",
            @watched? && "grayscale"
          ]}
        />
        <%!-- Started but not finished: how much of it you have watched, top left. --%>
        <span
          :if={@item[:partial] && !@watched?}
          data-partial-mark
          class="absolute left-1.5 top-1.5 rounded-md bg-success/90 px-1.5 py-0.5 text-[0.65rem] font-semibold leading-none text-success-content shadow-sm"
        >
          ✓ {@item[:partial]}
        </span>
        <%!-- Friends who have seen it: a small count, top left (under the progress mark when there
              is one); who and what they gave it is on the hover card. --%>
        <span
          :if={@friends}
          data-friends-mark
          title={"Seen by #{@friends} of your friends"}
          class={[
            "absolute left-1.5 z-10 inline-flex items-center gap-0.5 rounded-md bg-base-100/85 px-1 py-0.5 text-[0.65rem] font-semibold leading-none text-base-content shadow-sm backdrop-blur-sm",
            if(@score_tl? or (@item[:partial] && !@watched?), do: "top-7", else: "top-1.5")
          ]}
        >
          <span class="hero-users-solid h-3 w-3"></span>{@friends}
        </span>
        <%!-- On your saved-for-later list: a bookmark ribbon hanging from the top edge, near the
              corner — just the shape, small and muted so it does not shout, with the notch of a real one. --%>
        <span
          :if={@item[:saved]}
          data-saved-mark
          title="Saved for later"
          class="absolute right-2.5 top-0 z-10 block h-5 w-3 bg-primary/70 saturate-[0.7] drop-shadow-[0_1px_1px_rgb(0_0_0/0.3)] [clip-path:polygon(0_0,100%_0,100%_100%,50%_72%,0_100%)]"
        >
          <span class="sr-only">Saved for later</span>
        </span>
        <span
          :if={@item[:badge]}
          class={[
            "badge badge-primary badge-sm absolute right-1.5 shadow",
            if(@item[:saved], do: "top-8", else: "top-1.5")
          ]}
        >
          {@item[:badge]}
        </span>
        <%!-- Where you are in it, on the poster: episodes or seasons done, and for a film or
              an episode in progress the spot you stopped at. Everything else is on hover. --%>
        <div
          :if={@prog || @item[:resume_at]}
          class="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/55 to-transparent px-2 pb-1.5 pt-8 text-white"
        >
          <div :if={@prog} class="flex items-baseline gap-1 text-xs font-semibold leading-tight">
            <span>{elem(@prog, 0)}<span class="font-normal text-white/60"> / {elem(@prog, 1)}</span></span>
            <span class="text-[0.65rem] font-normal text-white/70">{elem(@prog, 2)}</span>
          </div>
          <div
            :if={@item[:resume_at]}
            class="whitespace-nowrap text-[0.65rem] leading-tight text-white/85"
          >
            ▶ {clock(@item.resume_at)}{if left(@item), do: " · #{left(@item)}"}
          </div>
          <div class="mt-1 h-[3px] w-full overflow-hidden rounded-full bg-white/25">
            <div class="h-full rounded-full bg-primary" style={"width: #{bar(@prog, @item)}%"}></div>
          </div>
        </div>
        <%!-- What this person rated it: the amber mark, in place of TMDB's own score. --%>
        <span
          :if={@item[:my_rating] && !@prog && !@item[:resume_at]}
          title="Your rating"
          class="absolute bottom-1.5 right-1.5 rounded-md bg-warning px-1.5 py-0.5 text-[0.65rem] font-bold leading-none text-warning-content shadow"
        >
          ★ {Roki.Profile.score_text(@item.my_rating)}
        </span>
        <span
          :if={@score_tl?}
          class="absolute left-1.5 top-1.5 flex items-center gap-1 rounded-md bg-black/75 px-1.5 py-1 text-[0.7rem] font-semibold leading-none text-white shadow-sm"
        >
          <span class="text-amber-300" aria-hidden="true">★</span>{rating(@item)}
        </span>
        <span
          :if={
            !@score_tl? && @compact && !@prog && !@item[:resume_at] && !@item[:my_rating] &&
              rating(@item)
          }
          class="absolute bottom-1.5 right-1.5 rounded-md bg-black/65 px-1.5 py-0.5 text-[0.65rem] font-medium leading-none text-white"
        >
          ★ {rating(@item)}
        </span>
        <%!-- Not out yet: a faint red glow along the bottom edge, nothing more. The date is on
              hover (`data-peek-due` above). --%>
        <span
          :if={@due}
          title={"Not out yet: #{due_text(@due)}"}
          class="pointer-events-none absolute inset-x-0 bottom-0 z-10 block h-3 bg-gradient-to-t from-error/45 to-transparent"
        >
          <span class="sr-only">Not out yet: {due_text(@due)}</span>
        </span>
        <span
          :if={@watched? and @mark?}
          class="absolute left-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-success text-success-content shadow"
          title="Watched"
        >
          <span class="hero-eye-solid h-4 w-4" aria-hidden="true"></span>
        </span>
        <div
          :if={!@item.poster}
          class="flex h-full items-center justify-center p-2 text-center text-xs"
        >
          {@item.title}
        </div>
      </div>
      <div :if={@title?} class="truncate text-sm font-medium" title={@item.title}>{@item.title}</div>
      <div :if={!@compact} class="text-xs text-base-content/60">
        {if @watched?, do: "Watched · ", else: ""}{subtitle(@item)}
      </div>
    </.card>
    """
  end

  attr :href, :any, default: nil
  attr :class, :any, default: nil
  slot :inner_block, required: true

  defp card(%{href: nil} = assigns), do: ~H"<div class={@class}>{render_slot(@inner_block)}</div>"

  defp card(assigns),
    do: ~H"<.link navigate={@href} class={@class}>{render_slot(@inner_block)}</.link>"

  @doc "Where a poster leads: the title page (a franchise season entry opens on its season)."
  def href(%{id: id, type: type} = item)
      when is_integer(id) and type in ["movie", "tv", "anime"] do
    type = if type == "movie", do: "movie", else: "tv"

    case item do
      %{season: s} when is_integer(s) -> ~p"/title/#{type}/#{id}?#{[s: s]}"
      _ -> ~p"/title/#{type}/#{id}"
    end
  end

  def href(%{type: "manga", source: source, slug: slug})
      when is_binary(source) and is_binary(slug),
      do: ~p"/manga/#{source}/#{slug}"

  def href(_), do: nil

  # "7/13 episodes" / "1/3 seasons watched" in the note laev writes → {7, 13, "episodes"}.
  defp progress_of(%{note: note}) when is_binary(note) do
    case Regex.run(~r/(\d+)\s*\/\s*(\d+)\s+(episodes|seasons)/, note) do
      [_, done, total, unit] -> {String.to_integer(done), String.to_integer(total), unit}
      _ -> nil
    end
  end

  defp progress_of(_item), do: nil

  defp progress_text({done, total, unit}, item) do
    base = "#{done} of #{total} #{unit} watched"

    case item do
      %{ep_done: d, ep_total: t} when unit == "seasons" -> base <> " · #{d} of #{t} episodes"
      _ -> base
    end
  end

  # The bar: the share of episodes (or seasons) watched, else how far into the film.
  # Seasons are a coarse measure (1 of 3 reads a third however far into the second you are), so
  # when the episode count is known the bar follows episodes while the number keeps saying
  # seasons.
  defp bar(_prog, %{ep_done: d, ep_total: t}) when is_integer(t) and t > 0,
    do: min(round(d * 100 / t), 100)

  defp bar({done, total, _}, _item) when total > 0, do: min(round(done * 100 / total), 100)

  defp bar(nil, %{resume_at: at, runtime: rt}) when is_integer(rt) and rt > 0,
    do: progress(%{resume_at: at, runtime: rt})

  defp bar(_prog, _item), do: 0

  # "18 Dec 2026 (in 57 days)"
  defp due_text(%Date{} = d) do
    days = Date.diff(d, Date.utc_today())

    in_days =
      case days do
        n when n <= 0 -> "today"
        1 -> "tomorrow"
        n -> "in #{n} days"
      end

    "#{Calendar.strftime(d, "%-d %b %Y")} (#{in_days})"
  end

  defp rating(%{vote: v}) when is_number(v) and v > 0, do: Float.round(v * 1.0, 1)
  defp rating(_item), do: nil

  defp peek_key(%{type: type, id: id}) when type in ["movie", "tv", "anime"] and is_integer(id),
    do: "#{if type == "movie", do: "movie", else: "tv"}/#{id}"

  defp peek_key(_item), do: nil

  @doc "Seconds as `59:39`, or `1:02:03` past an hour."
  def clock(secs) when is_integer(secs) do
    h = div(secs, 3600)
    m = div(rem(secs, 3600), 60)
    s = rem(secs, 60)
    pad = &(&1 |> Integer.to_string() |> String.pad_leading(2, "0"))
    if h > 0, do: "#{h}:#{pad.(m)}:#{pad.(s)}", else: "#{m}:#{pad.(s)}"
  end

  @doc "How much is left, when the runtime is known: `37 min left`."
  def left(%{resume_at: at, runtime: rt}) when is_integer(rt) and rt > at do
    mins = div(rt - at + 59, 60)
    if mins >= 60, do: "#{div(mins, 60)} h #{rem(mins, 60)} min left", else: "#{mins} min left"
  end

  def left(_item), do: nil

  defp progress(%{resume_at: at, runtime: rt}), do: min(round(at * 100 / rt), 100)

  defp resume_title(item),
    do:
      "Continue from #{clock(item.resume_at)}" <> if(left(item), do: " · #{left(item)}", else: "")

  @doc "The grey line under a poster — where you are in it, else when it came out."
  def subtitle(%{note: n}) when is_binary(n) and n != "",
    do: n |> String.trim() |> String.trim_leading("·") |> String.trim()

  def subtitle(%{season: s, episode: e}) when is_integer(s) and is_integer(e),
    do: "S#{s} · E#{e}"

  def subtitle(%{episode: e}) when is_integer(e), do: "Episode #{e}"

  def subtitle(%{year: y, vote: v}) when is_binary(y) and y != "" and is_number(v) and v > 0,
    do: "#{y} · ★#{Float.round(v * 1.0, 1)}"

  def subtitle(%{year: y}) when is_binary(y) and y != "", do: y
  def subtitle(%{type: "movie"}), do: "Film"
  def subtitle(%{type: "tv"}), do: "Series"
  def subtitle(_), do: ""

  @doc """
  The card that opens over a poster (the `ShelfRow` and `GridCards` hooks), once for the whole
  page, as a `<template>` in the layout. A hook clones it, places it for a row or a grid, fills
  it for the poster under the pointer from that poster's `li` (`data-title`, `data-year`,
  `data-vote`, `data-title-href`, `data-play-href`, `data-picture`, `data-srcset`,
  `data-signed`) and puts it into that `li`, where the CSS for an open card finds it. Every
  poster once carried a hidden card of its own: eighty of them were more than half of the home
  page's elements. What a card shows beyond the poster comes from `/card/:type/:id`.
  """
  def card_template(assigns) do
    ~H"""
    <template id="card-template">
      <div
        data-card-panel
        class="pointer-events-none absolute z-30 overflow-hidden rounded-xl bg-neutral-900 text-white opacity-0 shadow-2xl ring-1 ring-white/15 transition-opacity duration-200"
      >
        <%!-- Laid out at the card's final width (the hook sets it for a row) from the first frame,
             clipped while the slot widens: at the live width the overview came and went mid-way
             and the row of buttons jumped with it. --%>
        <div data-card-inner class="@container flex h-full flex-col">
          <a
            data-card-title-link
            data-phx-link="redirect"
            data-phx-link-state="push"
            href="#"
            class="relative block min-h-[7rem] flex-1 overflow-hidden bg-neutral-800"
          >
            <img
              data-card-img
              alt=""
              decoding="async"
              class="absolute inset-0 h-full w-full scale-110 object-cover blur-sm"
            />
            <div
              data-card-trailer
              id="card-trailer"
              phx-update="ignore"
              class="absolute inset-0 opacity-0 transition-opacity duration-500"
            >
            </div>
            <div class="absolute inset-0 bg-gradient-to-t from-neutral-900 via-neutral-900/10 to-transparent">
            </div>
            <p
              data-card-title
              class="absolute inset-x-3 bottom-2 truncate text-lg font-bold leading-tight text-shadow-sm"
            >
            </p>
            <%!-- Recommended by Roki users: who vouched, only once the card is open — their picture
                  (or initial), "+2" when others did too. Filled by the hook from `data-rec-*`. --%>
            <%!-- The ring is the circle's own, the same all round; "+N" is a bubble of its own, only
                  when there is a number. --%>
            <span
              data-card-rec
              class="absolute right-2 top-2 hidden flex-row-reverse items-center gap-1 text-[11px] font-semibold text-white"
            >
              <span class="grid h-7 w-7 place-items-center overflow-hidden rounded-full bg-primary text-xs font-bold uppercase text-primary-content shadow-md ring-2 ring-white/80">
                <img data-card-rec-img alt="" class="hidden h-full w-full object-cover" />
                <span data-card-rec-initial></span>
              </span>
              <span
                data-card-rec-more
                class="rounded-full bg-black/55 px-1.5 py-0.5 tabular-nums backdrop-blur-sm empty:hidden"
              ></span>
            </span>
          </a>

          <div class="flex shrink-0 flex-col justify-start gap-3 p-3">
            <div class="flex items-center gap-2">
              <a
                data-card-play
                data-phx-link="redirect"
                data-phx-link-state="push"
                href="#"
                class="flex h-9 w-9 items-center justify-center rounded-full bg-white text-neutral-900 transition hover:scale-105"
                title="Play"
              >
                <RokiWeb.CoreComponents.icon name="hero-play-solid" class="h-5 w-5" />
              </a>
              <a
                data-guest-only
                data-phx-link="redirect"
                data-phx-link-state="push"
                href={~p"/phoenix_kit/users/log-in"}
                class="flex h-9 w-9 items-center justify-center rounded-full border-2 border-white/50 text-white transition hover:border-white"
                aria-label="Log in to save"
                title="Log in to save"
              >
                <RokiWeb.CoreComponents.icon name="hero-plus" class="h-5 w-5" />
              </a>
              <button
                data-signed-only
                type="button"
                data-card-save
                class="flex h-9 w-9 items-center justify-center rounded-full border-2 border-white/50 text-white transition hover:border-white"
                aria-label="Save for later"
                title="Save for later"
              >
                <span data-off class="flex">
                  <RokiWeb.CoreComponents.icon name="hero-plus" class="h-5 w-5" />
                </span>
                <span data-on class="hidden flex">
                  <RokiWeb.CoreComponents.icon name="hero-check" class="h-5 w-5" />
                </span>
              </button>
              <button
                data-signed-only
                type="button"
                data-card-watched
                class="flex h-9 w-9 items-center justify-center rounded-full border-2 border-white/50 text-white transition hover:border-white"
                aria-label="Mark as watched"
                title="Mark as watched"
              >
                <span data-off class="flex">
                  <RokiWeb.CoreComponents.icon name="hero-eye" class="h-5 w-5" />
                </span>
                <span data-on class="hidden flex">
                  <RokiWeb.CoreComponents.icon name="hero-eye-solid" class="h-5 w-5 text-emerald-400" />
                </span>
              </button>
              <a
                data-card-more
                data-phx-link="redirect"
                data-phx-link-state="push"
                href="#"
                class="ml-auto flex h-9 w-9 items-center justify-center rounded-full border-2 border-white/50 text-white transition hover:border-white"
                title="More info"
              >
                <RokiWeb.CoreComponents.icon name="hero-chevron-down" class="h-5 w-5" />
              </a>
            </div>
            <div>
              <p class="flex items-center gap-2 text-xs text-white/80">
                <span data-card-mine class="font-semibold text-amber-300 empty:hidden"></span>
                <span data-card-vote class="font-semibold text-emerald-400"></span>
                <span data-card-year></span>
                <span data-card-runtime></span>
              </p>
              <%!-- Two lines are kept for the overview before its text arrives, so nothing moves when it does. --%>
              <p
                data-card-overview
                class="mt-1 hidden line-clamp-2 text-xs @[323px]:[display:-webkit-box] @[323px]:min-h-[2lh] leading-snug text-white/75"
              >
              </p>
              <p data-card-genres class="mt-0.5 min-h-4 truncate text-xs text-white/50"></p>
            </div>
          </div>
        </div>
      </div>
    </template>
    """
  end
end
